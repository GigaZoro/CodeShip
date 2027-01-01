// @effect-diagnostics nodeBuiltinImport:off -- fixtures write a native session database.
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import {
  closeAntigravitySessionDatabases,
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "./AntigravitySessionFiles.ts";

const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const OTHER_SESSION_ID = "9b2b7a98-28db-4422-9f46-70e106319548";

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const protoField = (number: number, value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());

function encodeTrajectoryMetadata(input: {
  readonly sessionId?: string;
  readonly workspaceUris: ReadonlyArray<string>;
}) {
  return proto(
    ...input.workspaceUris.map((uri) => protoField(1, proto(protoField(1, uri)))),
    ...(input.sessionId === undefined ? [] : [protoField(6, input.sessionId)]),
    ...input.workspaceUris.map((uri) => protoField(7, uri)),
  );
}

function writeNativeSessionDb(dbPath: string, blob?: Uint8Array) {
  const database = new NodeSqlite.DatabaseSync(dbPath);
  try {
    database.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
    if (blob !== undefined) {
      database
        .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)")
        .run("main", blob);
    }
  } finally {
    database.close();
  }
}

const makeNativeSessionFixture = Effect.fn("makeNativeSessionFixture")(function* (input: {
  readonly sessionId?: string;
  readonly workspacePaths: ReadonlyArray<string>;
  readonly metadataSessionId?: string;
  readonly corruptBlob?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" });
  const profileDirectory = path.join(root, "profile");
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  const conversations = path.join(acpDirectory, "conversations");
  const annotations = path.join(acpDirectory, "annotations");
  const sessionId = input.sessionId ?? SESSION_ID;
  const brain = path.join(acpDirectory, "brain", sessionId);
  const base = path.join(conversations, sessionId);
  const annotationFile = path.join(annotations, `${sessionId}.pbtxt`);

  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.makeDirectory(annotations, { recursive: true });
  yield* fs.makeDirectory(brain, { recursive: true });

  const blob = input.corruptBlob
    ? Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : encodeTrajectoryMetadata({
        sessionId: input.metadataSessionId ?? sessionId,
        workspaceUris: input.workspacePaths.map((entry) => NodeURL.pathToFileURL(entry).href),
      });
  writeNativeSessionDb(`${base}.db`, blob);
  yield* fs.writeFileString(`${base}.db-wal`, "wal");
  yield* fs.writeFileString(`${base}.db-shm`, "shm");
  yield* fs.writeFileString(path.join(brain, "output.txt"), "artifact");
  yield* fs.writeFileString(annotationFile, "annotation");

  return { root, profileDirectory, base, brain, annotationFile, sessionId };
});

it.layer(NodeServices.layer)("removeAntigravitySessionFiles", (it) => {
  it.effect(
    "removes Antigravity 1.5+ session files without a .meta sidecar when the DB matches cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" });
        const realCwd = yield* fs.realPath(cwd);
        const fixture = yield* makeNativeSessionFixture({
          workspacePaths: [realCwd, cwd],
        });

        yield* removeAntigravitySessionFiles({
          profileDirectory: fixture.profileDirectory,
          sessionId: fixture.sessionId,
          cwd,
        });

        expect(yield* fs.exists(`${fixture.base}.db`)).toBe(false);
        expect(yield* fs.exists(`${fixture.base}.db-wal`)).toBe(false);
        expect(yield* fs.exists(`${fixture.base}.db-shm`)).toBe(false);
        expect(yield* fs.exists(fixture.brain)).toBe(false);
        expect(yield* fs.exists(fixture.annotationFile)).toBe(false);
        expect(yield* fs.exists(path.dirname(fixture.base))).toBe(true);
      }),
  );

  it.effect("matches a symlinked temporary cwd against the canonical path stored in the DB", () =>
    Effect.gen(function* () {
      if (!symlinksSupported) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-symlink-" });
      const targetCwd = path.join(parent, "real-temp");
      const linkCwd = path.join(parent, "link-temp");
      yield* fs.makeDirectory(targetCwd, { recursive: true });
      yield* fs.symlink(targetCwd, linkCwd);
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [yield* fs.realPath(targetCwd)],
      });

      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: fixture.sessionId,
        cwd: linkCwd,
      });

      expect(yield* fs.exists(`${fixture.base}.db`)).toBe(false);
      expect(yield* fs.exists(fixture.brain)).toBe(false);
      expect(yield* fs.exists(fixture.annotationFile)).toBe(false);
    }),
  );

  it.effect("keeps a 1.5+ session DB whose metadata belongs to a different workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-project-" });
      const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-helper-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [projectCwd],
      });

      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: fixture.sessionId,
        cwd: helperCwd,
      });

      expect(yield* fs.exists(`${fixture.base}.db`)).toBe(true);
      expect(yield* fs.exists(fixture.brain)).toBe(true);
      expect(yield* fs.exists(fixture.annotationFile)).toBe(true);
    }),
  );

  it.effect("keeps a 1.5+ session DB that also includes an additional workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-helper-" });
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-attachments-" });
      const fixture = yield* makeNativeSessionFixture({
        workspacePaths: [helperCwd, attachmentsDir],
      });

      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: fixture.sessionId,
        cwd: helperCwd,
      });

      expect(yield* fs.exists(`${fixture.base}.db`)).toBe(true);
      expect(yield* fs.exists(fixture.brain)).toBe(true);
      expect(yield* fs.exists(fixture.annotationFile)).toBe(true);
    }),
  );

  it.effect(
    "keeps a 1.5+ session DB when its embedded session id mismatches or metadata is corrupt",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-helper-" });
        const wrongId = yield* makeNativeSessionFixture({
          workspacePaths: [helperCwd],
          metadataSessionId: OTHER_SESSION_ID,
        });
        const corrupt = yield* makeNativeSessionFixture({
          workspacePaths: [helperCwd],
          corruptBlob: true,
        });

        yield* removeAntigravitySessionFiles({
          profileDirectory: wrongId.profileDirectory,
          sessionId: wrongId.sessionId,
          cwd: helperCwd,
        });
        yield* removeAntigravitySessionFiles({
          profileDirectory: corrupt.profileDirectory,
          sessionId: corrupt.sessionId,
          cwd: helperCwd,
        });

        expect(yield* fs.exists(`${wrongId.base}.db`)).toBe(true);
        expect(yield* fs.exists(`${corrupt.base}.db`)).toBe(true);
      }),
  );
});

it.layer(NodeServices.layer)("retireAntigravityRuntimeTempDirs", (it) => {
  it.effect("moves leftovers aside at once and deletes them, plus older retirees, later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped();
      const runtimeTemp = path.join(parent, "abc123");
      const orphan = path.join(runtimeTemp, "run-orphan", "_MEI123");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
      yield* fs.makeDirectory(path.join(parent, "abc123.old-unfinished", "runtime"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(parent, "other-instance"));

      const removeRetired = yield* retireAntigravityRuntimeTempDirs(runtimeTemp);
      expect(yield* fs.exists(runtimeTemp)).toBe(false);
      const retired = (yield* fs.readDirectory(parent)).filter((entry) =>
        entry.startsWith("abc123.old-"),
      );
      expect(retired).toHaveLength(2);

      yield* removeRetired;
      expect((yield* fs.readDirectory(parent)).toSorted()).toEqual(["other-instance"]);
    }),
  );

  it.effect(
    "deletes leftovers inline when they cannot be moved aside, such as on a full disk",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* fs.makeTempDirectoryScoped();
        const directory = path.join(parent, "abc123");
        yield* fs.makeDirectory(directory);
        yield* fs.writeFileString(path.join(directory, "payload"), "stale");
        const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            makeTempDirectory: () =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "makeTempDirectory",
                  description: "ENOSPC",
                }),
              ),
          }),
        );
        expect(yield* fs.exists(directory)).toBe(false);
        yield* removeRetired;
        expect(yield* fs.readDirectory(parent)).toEqual([]);
      }),
  );
});

// Each test moves its clock on two hours, so each needs its own.
it.layer(NodeServices.layer, { buildPerTest: true })("closeAntigravitySessionDatabases", (it) => {
  /** A session database as a killed runtime leaves it: its rows are only in the log. */
  const leaveOpen = Effect.fn("leaveOpen")(function* (base: string, writtenAt: number) {
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(`${base}.live`)),
          (open) => Effect.sync(() => open.close()),
        );
        database.exec("PRAGMA journal_mode = WAL; CREATE TABLE steps (text TEXT)");
        database.prepare("INSERT INTO steps VALUES (?)").run("kept");
        yield* fs.copyFile(`${base}.live`, `${base}.db`);
        yield* fs.copyFile(`${base}.live-wal`, `${base}.db-wal`);
      }),
    );
    yield* fs.remove(`${base}.live`);
    yield* fs.utimes(`${base}.db`, writtenAt, writtenAt);
    yield* fs.utimes(`${base}.db-wal`, writtenAt, writtenAt);
  });
  const readSteps = (databasePath: string) =>
    Effect.acquireUseRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(databasePath, { readOnly: true })),
      (database) => Effect.sync(() => database.prepare("SELECT text FROM steps").all()),
      (database) => Effect.sync(() => database.close()),
    );

  it.effect("moves an ended session's log into its database and leaves a recent one alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const ended = path.join(conversations, SESSION_ID);
      const recent = path.join(conversations, OTHER_SESSION_ID);
      const broken = path.join(conversations, "broken");
      yield* leaveOpen(ended, 0);
      yield* leaveOpen(recent, 90 * 60);
      yield* fs.writeFileString(`${broken}.db`, "not a database");
      yield* fs.writeFileString(`${broken}.db-wal`, "not a log");
      yield* fs.utimes(`${broken}.db-wal`, 0, 0);
      yield* TestClock.adjust("2 hours");

      yield* closeAntigravitySessionDatabases(profile);

      expect(yield* fs.exists(`${ended}.db-wal`)).toBe(false);
      expect(yield* readSteps(`${ended}.db`)).toEqual([{ text: "kept" }]);
      // Usage without a date of its own counts on the day the file was last written.
      const { mtime } = yield* fs.stat(`${ended}.db`);
      expect(Option.map(mtime, (date) => date.getTime())).toEqual(Option.some(0));
      expect(yield* fs.exists(`${recent}.db-wal`)).toBe(true);
      expect(yield* fs.readFileString(`${broken}.db`)).toBe("not a database");
    }),
  );

  it.effect("leaves a database another process still has open until that process ends", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const idle = path.join(conversations, SESSION_ID);
      yield* leaveOpen(idle, 0);
      yield* TestClock.adjust("2 hours");
      const written = (name: string) =>
        fs.stat(name).pipe(Effect.map(({ mtime, size }) => ({ mtime, size })));
      const messages: Array<unknown> = [];
      const sweep = closeAntigravitySessionDatabases(profile).pipe(
        Effect.provide(
          Logger.layer([Logger.make(({ message }) => messages.push(message))], {
            mergeWithExisting: false,
          }),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const holder = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(`${idle}.db`, { readOnly: true })),
            (open) => Effect.sync(() => open.close()),
          );
          expect(holder.prepare("SELECT text FROM steps").all()).toEqual([{ text: "kept" }]);
          const before = [yield* written(`${idle}.db`), yield* written(`${idle}.db-wal`)];
          yield* sweep;
          expect([yield* written(`${idle}.db`), yield* written(`${idle}.db-wal`)]).toEqual(before);
          expect(messages, "a database in use is not a failure").toEqual([]);
        }),
      );

      yield* sweep;
      expect(yield* fs.exists(`${idle}.db-wal`)).toBe(false);
      expect(yield* readSteps(`${idle}.db`)).toEqual([{ text: "kept" }]);
    }),
  );

  it.effect.skipIf(!symlinksSupported)("follows no link to a database or log elsewhere", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-session-files-" });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const elsewhere = path.join(profile, "elsewhere");
      yield* leaveOpen(elsewhere, 0);
      const linkedDatabase = path.join(conversations, SESSION_ID);
      yield* fs.symlink(`${elsewhere}.db`, `${linkedDatabase}.db`);
      yield* fs.copyFile(`${elsewhere}.db-wal`, `${linkedDatabase}.db-wal`);
      yield* fs.utimes(`${linkedDatabase}.db-wal`, 0, 0);
      const linkedLog = path.join(conversations, OTHER_SESSION_ID);
      yield* fs.copyFile(`${elsewhere}.db`, `${linkedLog}.db`);
      yield* fs.symlink(`${elsewhere}.db-wal`, `${linkedLog}.db-wal`);
      yield* TestClock.adjust("2 hours");

      yield* closeAntigravitySessionDatabases(profile);

      expect(yield* fs.exists(`${elsewhere}.db-wal`)).toBe(true);
      expect(yield* fs.exists(`${linkedDatabase}.db-wal`)).toBe(true);
      expect(yield* fs.readLink(`${linkedLog}.db-wal`)).toBe(`${elsewhere}.db-wal`);
    }),
  );
});
