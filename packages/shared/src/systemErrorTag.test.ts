// @effect-diagnostics nodeBuiltinImport:off - replaces the Node call behind FileSystem.readDirectory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { vi } from "vite-plus/test";

import { systemErrorTag } from "./systemErrorTag.ts";

it.layer(NodeServices.layer)("systemErrorTag", (it) => {
  it.effect("gives each code Node knows the tag that FileSystem gives an error with it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const readdir = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(NodeFS.promises, "readdir")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const codes = Object.keys(NodeOS.constants.errno);

      const expected = yield* Effect.forEach(codes, (code) => {
        readdir.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
        return Effect.map(Effect.flip(fs.readDirectory("folder")), ({ reason }) => [
          code,
          reason._tag,
        ]);
      });

      assert.include(codes, "EPERM");
      assert.deepStrictEqual(
        codes.map((code) => [code, systemErrorTag(code)]),
        expected,
      );
    }),
  );
});
