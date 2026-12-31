import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProcessLimitsApply, timeoutProcessOption } from "@t3tools/shared/processDeadline";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const layer = Layer.merge(VcsProcess.layer, GitVcsDriver.layer).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-process-limits-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

/** Runs a Node script under a limit of a second. */
const runLimited = Effect.fnUntraced(function* (script: string) {
  const vcs = yield* VcsProcess.VcsProcess;
  return yield* vcs.run({
    operation: "processLimits.test.runLimited",
    command: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
    timeoutMs: 1_000,
  });
});

it.layer(layer, { excludeTestServices: true })("on the real clock", (it) => {
  it.effect("a slow process still answers, through a layer that brings its own runner", () =>
    Effect.map(runLimited("setTimeout(() => console.log('answered'), 1500)"), ({ stdout }) =>
      expect(stdout.trim()).toBe("answered"),
    ),
  );

  it.effect("a slow Git command still answers", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const { exitCode } = yield* git.execute({
        operation: "processLimits.test.slowGit",
        args: ["-c", "alias.wait=!sleep 1.5", "wait"],
        cwd: process.cwd(),
        timeoutMs: 1_000,
      });
      expect(exitCode).toBe(0);
    }),
  );

  it.effect("a test that asks for the limits gets them", () =>
    // It never answers: a busy machine could deliver a late answer inside the settle window.
    runLimited("setInterval(() => {}, 1000)").pipe(
      Effect.provideService(ProcessLimitsApply, Effect.succeed(true)),
      Effect.flip,
      Effect.map((error) => expect(error._tag).toBe("VcsProcessTimeoutError")),
    ),
  );
});

describe("on a test clock", () => {
  // A real process would race the virtual minute.
  it.effect("the limits apply when the test moves the clock past them", () =>
    Effect.gen(function* () {
      const answer = yield* Effect.forkChild(
        timeoutProcessOption("1 second")(Effect.sleep("10 seconds")),
      );
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(answer)).toEqual(Option.none());
    }),
  );
});
