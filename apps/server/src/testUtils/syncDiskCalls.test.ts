// @effect-diagnostics nodeBuiltinImport:off - Makes the calls the recorder has to see.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeFixtureDirectory } from "./fixtureDirectory.ts";
import { recordSyncDiskCalls } from "./syncDiskCalls.ts";

describe("recordSyncDiskCalls", () => {
  it.effect(
    "names file calls and database use under the prefix, only while its scope is open",
    () =>
      Effect.gen(function* () {
        const directory = yield* makeFixtureDirectory({ prefix: "t3-sync-calls-" });
        const file = NodePath.join(directory, "log");
        const database = NodePath.join(directory, "state.sqlite");
        const useDisk = Effect.sync(() => {
          NodeFS.writeFileSync(file, "line");
          NodeFS.existsSync(import.meta.dirname);
          new NodeSqlite.DatabaseSync(database).close();
          new NodeSqlite.DatabaseSync(":memory:").close();
        });

        const calls = yield* Effect.scoped(
          recordSyncDiskCalls(directory).pipe(Effect.tap(() => useDisk)),
        );
        yield* useDisk;

        assert.deepEqual(calls, [`writeFileSync ${file}`, `DatabaseSync.close ${database}`]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
