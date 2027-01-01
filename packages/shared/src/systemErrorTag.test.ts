// @effect-diagnostics nodeBuiltinImport:off - replaces the Node call behind FileSystem.readDirectory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { vi } from "vite-plus/test";

import { fileSystemFailure } from "./systemErrorTag.ts";

it.layer(NodeServices.layer)("fileSystemFailure", (it) => {
  it.effect("types an error with each code Node knows exactly as FileSystem types it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const readdir = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(NodeFS.promises, "readdir")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const codes = Object.keys(NodeOS.constants.errno);
      assert.include(codes, "EPERM");

      // The last one is no code of Node's, but every object has a property with that name.
      for (const code of [...codes, "toString"]) {
        const cause = Object.assign(new Error(code), { code, syscall: "scandir" });
        readdir.mockRejectedValueOnce(cause);
        // oxlint-disable-next-line t3code/require-test-input-for-listed-folders -- The mocked call reads no folder.
        const expected = yield* Effect.flip(fs.readDirectory("folder"));
        const actual = fileSystemFailure("readDirectory", "folder")(cause);
        assert.deepStrictEqual({ ...actual.reason }, { ...expected.reason });
      }
    }),
  );
});
