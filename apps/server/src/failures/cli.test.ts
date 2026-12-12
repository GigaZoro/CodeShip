// @effect-diagnostics nodeBuiltinImport:off -- Supply the gate's JSON on the CLI's actual input stream.
import * as NodeStream from "node:stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";
import { cli } from "../binCli.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

it.live("records a gate from stdin without flags and accepts each read mode independently", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "failure-cli-" });
    const filename = path.join(baseDir, "userdata", "statev2.sqlite");
    yield* Effect.scoped(Layer.build(SqlitePersistence.layerFromPath(filename)));
    const run = (...args: string[]) =>
      Effect.gen(function* () {
        const before = (yield* TestConsole.logLines).length;
        yield* Command.runWith(cli, { version: "0.0.0" })([...args, "--base-dir", baseDir]);
        return (yield* TestConsole.logLines).slice(before).map((line) => JSON.parse(String(line)));
      });
    const input = JSON.stringify({
      attemptId: "gate:one",
      producer: "codeship_gate",
      stage: "landing",
      class: "required_operation_failed",
      code: "exit_1",
      occurredAt: DateTime.formatIso(yield* DateTime.now),
    });
    using stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(NodeStream.Readable.from([Buffer.from(input)]) as typeof process.stdin);
    expect(yield* run("report-failure")).toEqual([]);
    expect(yield* run("report-failure", "--audit")).toMatchObject([
      { drills: { session: true, required: true, schedule: true, stall: true, gate: true } },
    ]);
    expect(yield* run("report-failure", "--summary")).toMatchObject([
      [{ events: 1, signatures: 1, overflow: 0 }],
    ]);
    expect(yield* run("failure-receipts", "--after", "0")).toMatchObject([
      { head: 1, deadLetters: 0, receipts: [{ kind: "gate", seq: 1 }] },
    ]);
    expect(stdin).toHaveBeenCalledTimes(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  ),
);
