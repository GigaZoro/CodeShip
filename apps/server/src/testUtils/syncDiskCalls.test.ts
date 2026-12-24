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
  // SQLite names a database by its real path. On macOS the temp folder itself is behind a link.
  it.effect.each([{ folder: "a folder" }, { folder: "a link to a folder" }])(
    "names file calls and database use under $folder, only while its scope is open",
    ({ folder }) =>
      Effect.gen(function* () {
        const root = yield* makeFixtureDirectory({ prefix: "t3-sync-calls-" });
        const directory = NodePath.join(root, "used");
        const target = folder === "a folder" ? directory : NodePath.join(root, "target");
        NodeFS.mkdirSync(target);
        if (target !== directory) NodeFS.symlinkSync(target, directory, "junction");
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
