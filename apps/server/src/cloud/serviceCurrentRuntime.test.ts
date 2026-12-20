import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  pointServiceCurrentRuntime,
  readServiceCurrentVersion,
  serviceCurrentDir,
  serviceCurrentEntryPath,
  serviceCurrentTargetVersion,
} from "./serviceCurrentRuntime.ts";

it.layer(NodeServices.layer)("serviceCurrentRuntime", (it) => {
  it.effect("creates, switches, and reads the stable runtime/current link idempotently", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-current-" });
      for (const version of ["1.0.0", "1.1.0"]) {
        const versionDir = path.join(baseDir, "runtime", "versions", version);
        yield* fs.makeDirectory(versionDir, { recursive: true });
        yield* fs.writeFileString(path.join(versionDir, "t3"), version);
      }

      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBeUndefined();
      expect(yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.0.0"))).toBe(true);
      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.0.0");
      expect(yield* fs.readFileString(path.join(serviceCurrentDir(baseDir, path), "t3"))).toBe(
        "1.0.0",
      );

      // Re-pointing to the same version is a no-op.
      expect(yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.0.0"))).toBe(false);

      // Switching atomically updates what runtime/current resolves to.
      expect(yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.1.0"))).toBe(true);
      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.1.0");
      expect(yield* fs.readFileString(path.join(serviceCurrentDir(baseDir, path), "t3"))).toBe(
        "1.1.0",
      );

      // Reads the version through a symlinked T3 home as well.
      const aliasDir = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-current-alias-" }),
        "home",
      );
      yield* linkDirectory(baseDir, aliasDir);
      expect(yield* Effect.promise(() => readServiceCurrentVersion(aliasDir))).toBe("1.1.0");

      // Still reports the target version even if its version folder was removed.
      yield* fs.remove(path.join(baseDir, "runtime", "versions", "1.1.0"), { recursive: true });
      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.1.0");
    }),
  );

  it.effect("refuses invalid versions and non-link paths at runtime/current", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-current-err-" });

      yield* Effect.promise(() =>
        expect(pointServiceCurrentRuntime(baseDir, "../escape")).rejects.toThrow(
          "not an exact t3 version",
        ),
      );

      const currentDir = serviceCurrentDir(baseDir, path);
      yield* fs.makeDirectory(currentDir, { recursive: true });
      yield* fs.writeFileString(path.join(currentDir, "keep"), "data");

      yield* Effect.promise(() =>
        expect(pointServiceCurrentRuntime(baseDir, "1.0.0")).rejects.toThrow(
          "Refusing to replace non-link path",
        ),
      );
      expect(yield* fs.readFileString(path.join(currentDir, "keep"))).toBe("data");
    }),
  );

  it("formats platform-specific entry paths under runtime/current", () => {
    expect(
      serviceCurrentEntryPath("/home/zoro/.t3", "linux", { join: (...p) => p.join("/") }),
    ).toBe("/home/zoro/.t3/runtime/current/t3");
    expect(
      serviceCurrentEntryPath("C:\\Users\\theo\\.t3", "win32", { join: (...p) => p.join("\\") }),
    ).toBe("C:\\Users\\theo\\.t3\\runtime\\current\\t3.exe");
  });

  it("extracts exact versions from Windows extended-length junction targets and rejects nested paths", () => {
    expect(
      serviceCurrentTargetVersion(
        "C:\\Users\\theo\\.t3\\runtime\\versions",
        "\\\\?\\C:\\Users\\theo\\.t3\\runtime\\versions\\2026.1220.5\\",
        true,
      ),
    ).toBe("2026.1220.5");
    expect(
      serviceCurrentTargetVersion(
        "C:\\Users\\theo\\.t3\\runtime\\versions",
        "c:\\users\\theo\\.t3\\runtime\\versions\\1.2.3-Nightly.1",
        true,
      ),
    ).toBe("1.2.3-Nightly.1");
    expect(
      serviceCurrentTargetVersion(
        "C:\\Users\\theo\\.t3\\runtime\\versions",
        "\\\\?\\C:\\Users\\theo\\.t3\\runtime\\versions\\1.2.3\\nested",
        true,
      ),
    ).toBeUndefined();
    expect(
      serviceCurrentTargetVersion(
        "\\\\server\\share\\.t3\\runtime\\versions",
        "\\\\?\\UNC\\server\\share\\.t3\\runtime\\versions\\1.2.3\\",
        true,
      ),
    ).toBe("1.2.3");
  });
});
