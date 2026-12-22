import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ENVIRONMENT_DESCRIPTOR_PATH } from "@t3tools/contracts/environment";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { leaderLeavingChild, processPipe } from "@t3tools/shared/testing/leftoverChild";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import { startServerProcess, waitForEnvironment } from "./environment.ts";

const ready = {
  environmentId: "fixture",
  label: "Fixture",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "1.0.0",
  capabilities: { repositoryIdentity: false },
};

const probe = (reply: (attempt: number) => Response | "offline") => {
  let attempts = 0;
  const client = HttpClient.make((request, url) => {
    expect(request.method).toBe("GET");
    expect(url.pathname).toBe(ENVIRONMENT_DESCRIPTOR_PATH);
    expect(request.headers.authorization).toBeUndefined();
    const response = reply(++attempts);
    return response === "offline"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return {
    attempts: () => attempts,
    result: waitForEnvironment("http://127.0.0.1:1234").pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    ),
  };
};

it.effect("waits for the public descriptor through startup before issuing a session", () =>
  Effect.gen(function* () {
    const check = probe((n) => {
      if (n === 1) return "offline";
      if (n === 2) return Response.json({ status: "starting" }, { status: 503 });
      return Response.json(ready);
    });
    const fiber = yield* check.result.pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(fiber)).toEqual(ready);
    expect(check.attempts()).toBe(3);
  }),
);

it.effect("rejects other statuses and invalid descriptors without retrying", () =>
  Effect.gen(function* () {
    for (const status of [401, 500, 200]) {
      const check = probe(() => Response.json({}, { status }));
      const fiber = yield* check.result.pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(fiber);
      expect(check.attempts()).toBe(1);
    }
  }),
);

it.effect("stops waiting for an unavailable fixture after one minute", () =>
  Effect.gen(function* () {
    const check = probe(() => new Response(null, { status: 503 }));
    const fiber = yield* check.result.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("1 minute");
    expect((yield* Fiber.join(fiber))._tag).toBe("EnvironmentError");
    expect(check.attempts()).toBeGreaterThan(1);
  }),
);

it.live.each([
  { server: "still runs", rest: "setInterval(() => {}, 1_000);" },
  { server: "ended by itself", rest: "" },
])("ends what a fixture server that $server left running and keeps its output", ({ rest }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const log = path.join(yield* fs.makeTempDirectoryScoped(), "server.log");
    const leftover = yield* leaderLeavingChild();
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* startServerProcess({
          args: [
            "-e",
            `console.log(process.env.FIXTURE); console.error("warned"); ${leftover.source} ${rest}`,
          ],
          env: { FIXTURE: "started" },
          log,
        });
        yield* leftover.started;
      }),
    );

    yield* leftover.ended;
    const lines = (yield* fs.readFileString(log)).split("\n").filter((line) => line !== "");
    expect(lines.toSorted()).toEqual(["started", "warned"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Windows ends a process without telling it.
it.live.skipIf(isWindowsHost)("keeps what a process the server left running writes last", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const log = path.join(yield* fs.makeTempDirectoryScoped(), "server.log");
    const leftover = yield* processPipe;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* startServerProcess({
          args: [
            "-e",
            'require("node:child_process").spawn(process.execPath, ["-e", process.env.LEFTOVER], { stdio: "inherit" }).unref();',
          ],
          env: {
            LEFTOVER: `process.on("SIGTERM", () => process.stdout.write("stopped", () => process.exit()));
              const pipe = require("node:net").connect(process.env.PIPE, () => pipe.write(String(process.pid)));`,
            PIPE: leftover.path,
          },
          log,
        });
        yield* leftover.started;
      }),
    );

    expect(yield* fs.readFileString(log)).toBe("stopped");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not start a fixture server without its log", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const log = path.join(yield* fs.makeTempDirectoryScoped(), "missing", "server.log");
    const failure = yield* startServerProcess({ args: ["-e", ""], env: {}, log }).pipe(Effect.flip);
    expect(failure._tag).toBe("EnvironmentError");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
