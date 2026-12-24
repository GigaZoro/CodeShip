import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { expect } from "vite-plus/test";

import { makeAsyncRotatingFileSink } from "./logging.ts";

const openSink = Effect.fnUntraced(function* (
  filePath: string,
  maxBytes: number,
  maxFiles: number,
  deny: (source: string, target: string) => boolean = () => false,
  denyRemove: (path: string) => boolean = () => false,
) {
  const fs = yield* FileSystem.FileSystem;
  const denied = (source: string) =>
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "rename",
      pathOrDescriptor: source,
    });
  return yield* makeAsyncRotatingFileSink({ filePath, maxBytes, maxFiles }).pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      rename: (source, target) =>
        deny(source, target) ? Effect.fail(denied(source)) : fs.rename(source, target),
      remove: (name, options) =>
        denyRemove(name) ? Effect.fail(denied(name)) : fs.remove(name, options),
    }),
  );
});

effectIt.layer(NodeServices.layer)("log rotation recovery", (it) => {
  it.effect.each([
    { active: false, backup: false },
    { active: true, backup: true },
  ])("recovers staged history with active=$active and backup=$backup", ({ active, backup }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const filePath = path.join(directory, "provider.log");
      yield* fs.writeFileString(`${filePath}.rotating`, "staged");
      if (active) yield* fs.writeFileString(filePath, "active");
      if (backup) yield* fs.writeFileString(`${filePath}.1`, "backup");

      const sink = yield* openSink(filePath, 6, 3);
      yield* sink.write("next");

      expect(yield* fs.exists(`${filePath}.rotating`)).toBe(false);
      expect(yield* fs.readFileString(filePath)).toBe("next");
      expect(yield* fs.readFileString(`${filePath}.1`)).toBe(active ? "active" : "staged");
      if (active) expect(yield* fs.readFileString(`${filePath}.2`)).toBe("staged");
      if (backup) expect(yield* fs.readFileString(`${filePath}.3`)).toBe("backup");
    }),
  );

  it.effect.each(["stage", "publish"] as const)(
    "preserves every backup when %s fails and writes after it clears",
    (phase) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const filePath = path.join(directory, "provider.log");
        const history = [
          [filePath, "active"],
          [`${filePath}.1`, "previous"],
          [`${filePath}.2`, "oldest"],
        ] as const;
        for (const [name, content] of history) yield* fs.writeFileString(name, content);
        let denials = 0;
        const sink = yield* openSink(
          filePath,
          6,
          2,
          (source, target) =>
            (phase === "stage"
              ? source === filePath
              : source === `${filePath}.rotating` && target === `${filePath}.1`) && denials++ < 2,
        );

        for (const attempt of [1, 2]) {
          const failed = yield* sink.write("next").pipe(Effect.flip);
          expect(failed).toMatchObject({ operation: "rotate" });
          expect(denials).toBe(attempt);
          for (const [name, content] of history) {
            expect(yield* fs.readFileString(name)).toBe(content);
          }
        }
        yield* sink.write("next");
        expect(yield* fs.readFileString(filePath)).toBe("next");
        expect(yield* fs.readFileString(`${filePath}.1`)).toBe("active");
        expect(yield* fs.readFileString(`${filePath}.2`)).toBe("previous");
        expect((yield* fs.readDirectory(directory)).sort()).toEqual([
          "provider.log",
          "provider.log.1",
          "provider.log.2",
        ]);
      }),
  );

  it.effect("retries blocked recovery before writing after reopen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const filePath = path.join(directory, "provider.log");
      yield* fs.writeFileString(filePath, "active");
      yield* fs.writeFileString(`${filePath}.1`, "previous");
      yield* fs.writeFileString(`${filePath}.2`, "oldest");
      let locked = true;
      const deny = (source: string, target: string) =>
        locked &&
        target === `${filePath}.1` &&
        (source === `${filePath}.rotating` || source === `${filePath}.2`);
      const sink = yield* openSink(filePath, 9, 2, deny);
      expect(yield* sink.write("next").pipe(Effect.flip)).toMatchObject({ operation: "rotate" });

      const reopened = yield* openSink(filePath, 9, 2, deny);
      expect(yield* reopened.write("ok").pipe(Effect.flip)).toMatchObject({ operation: "rotate" });
      expect(yield* fs.exists(filePath)).toBe(false);
      expect(yield* fs.readFileString(`${filePath}.rotating`)).toBe("active");
      expect(yield* fs.readFileString(`${filePath}.2`)).toBe("previous");
      expect(yield* fs.readFileString(`${filePath}.rotating.oldest`)).toBe("oldest");

      locked = false;
      yield* reopened.write("ok");
      expect(yield* fs.readFileString(filePath)).toBe("activeok");
      expect(yield* fs.readFileString(`${filePath}.1`)).toBe("previous");
      expect(yield* fs.readFileString(`${filePath}.2`)).toBe("oldest");
      expect((yield* fs.readDirectory(directory)).sort()).toEqual([
        "provider.log",
        "provider.log.1",
        "provider.log.2",
      ]);
    }),
  );

  it.effect.each([".oldest", ".json"])(
    "appends while committed cleanup of %s is blocked",
    (suffix) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const filePath = path.join(directory, "provider.log");
        const blockedPath = `${filePath}.rotating${suffix}`;
        yield* fs.writeFileString(filePath, "active");
        yield* fs.writeFileString(`${filePath}.1`, "previous");
        let locked = true;
        const denyRemove = (name: string) => locked && name === blockedPath;
        const sink = yield* openSink(filePath, 6, 1, undefined, denyRemove);
        yield* sink.write("first");
        const reopened = yield* openSink(filePath, 6, 1, undefined, denyRemove);
        yield* reopened.write("second");
        expect(yield* fs.readFileString(filePath)).toBe("firstsecond");
        expect(yield* fs.readFileString(`${filePath}.1`)).toBe("active");
        expect(yield* fs.exists(blockedPath)).toBe(true);

        locked = false;
        yield* reopened.write("third");
        expect(yield* fs.readFileString(filePath)).toBe("third");
        expect(yield* fs.readFileString(`${filePath}.1`)).toBe("firstsecond");
        expect(yield* fs.exists(blockedPath)).toBe(false);
      }),
  );
});
