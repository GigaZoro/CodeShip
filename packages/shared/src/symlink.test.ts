import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { realPath } from "./symlink.ts";

it.layer(NodeServices.layer)("realPath", (it) => {
  it.effect.each(["missing", "file/child"])(
    "fails with the tag FileSystem.realPath gives (%s)",
    (name) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-real-path-" });
        yield* fs.writeFileString(path.join(root, "file"), "");
        const target = path.join(root, name);

        const expected = yield* Effect.flip(fs.realPath(target));
        const actual = yield* Effect.flip(realPath(target));

        assert.strictEqual(actual.reason._tag, expected.reason._tag);
      }),
  );
});
