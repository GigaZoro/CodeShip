// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite reads the native session database read-only.
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import { protoFields } from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import { removeTree } from "../../process/removeTree.ts";

const LOG_SUFFIX = "-wal";

const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decodeSessionMetadata = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

// Field numbers from the runtime's TrajectoryMetadata proto in trajectory_metadata_blob.
const TRAJECTORY_WORKSPACES = 1;
const WORKSPACE_URI = 1;
const TRAJECTORY_SESSION_ID = 6;
const TRAJECTORY_WORKSPACE_URIS = 7;
const MAX_METADATA_BLOB_BYTES = 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeTrajectoryOwnership(blob: Uint8Array):
  | {
      readonly sessionId: string | undefined;
      readonly workspaceUris: ReadonlyArray<string>;
    }
  | undefined {
  try {
    let sessionId: string | undefined;
    const workspaceUris: Array<string> = [];
    for (const [field, value] of protoFields(blob)) {
      if (field === TRAJECTORY_SESSION_ID && sessionId === undefined) {
        const decoded = utf8Decoder.decode(value).trim();
        if (decoded.length > 0) sessionId = decoded;
      } else if (field === TRAJECTORY_WORKSPACES) {
        for (const [nestedField, nestedValue] of protoFields(value)) {
          if (nestedField !== WORKSPACE_URI) continue;
          const uri = utf8Decoder.decode(nestedValue).trim();
          if (uri.length > 0) workspaceUris.push(uri);
        }
      } else if (field === TRAJECTORY_WORKSPACE_URIS) {
        const uri = utf8Decoder.decode(value).trim();
        if (uri.length > 0) workspaceUris.push(uri);
      }
    }
    return { sessionId, workspaceUris };
  } catch {
    return undefined;
  }
}

/**
 * When the runtime last saved a tool file, or 0 when it has none. It saves one file per MCP tool
 * while it opens a session, each time under the same names, so only their times show progress.
 */
export const antigravityToolFilesSavedAt = Effect.fn("antigravityToolFilesSavedAt")(
  function* (profileDirectory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(profileDirectory, "antigravity-acp", "mcp");
    let savedAt = 0;
    for (const name of yield* fileSystem.readDirectory(directory, { recursive: true })) {
      const { mtime } = yield* fileSystem.stat(path.join(directory, name));
      if (Option.isSome(mtime)) savedAt = Math.max(savedAt, mtime.value.getTime());
    }
    return savedAt;
  },
  Effect.catch((error) =>
    (error.reason._tag === "NotFound"
      ? Effect.void
      : Effect.logWarning("Could not read Antigravity's tool files.", error)
    ).pipe(Effect.as(0)),
  ),
);

async function readDatabaseWorkspacePaths(
  profileDirectory: string,
  sessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const profileRoot = await antigravityProfileRoot(profileDirectory);
  if (profileRoot === undefined) return undefined;
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${sessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;

  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 2")
      .all(MAX_METADATA_BLOB_BYTES);
    if (rows.length !== 1) return undefined;
    const row = rows[0];
    if (
      row === null ||
      typeof row !== "object" ||
      !("data" in row) ||
      !(row.data instanceof Uint8Array)
    ) {
      return undefined;
    }
    const metadata = decodeTrajectoryOwnership(row.data);
    if (
      metadata === undefined ||
      metadata.workspaceUris.length === 0 ||
      (metadata.sessionId !== undefined && metadata.sessionId !== sessionId)
    ) {
      return undefined;
    }
    return metadata.workspaceUris.map((uri) => NodeURL.fileURLToPath(uri));
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

// The runtime may store the resolved path (macOS `/var` -> `/private/var`) or another drive-letter case.
const pathKey = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  const resolved = yield* fs
    .realPath(target)
    .pipe(Effect.orElseSucceed(() => path.resolve(target)));
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
});

/** Call after the process closes. The unique temporary cwd proves which session we own. */
export const removeAntigravitySessionFiles = Effect.fn("removeAntigravitySessionFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string | undefined;
    readonly cwd: string;
  }) {
    const { sessionId } = input;
    if (sessionId === undefined || !isNativeSessionId(sessionId)) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
    const base = path.join(acpDirectory, "conversations", sessionId);

    if (yield* fs.exists(`${base}.meta`)) {
      const metadata = yield* fs
        .readFileString(`${base}.meta`)
        .pipe(Effect.flatMap(decodeSessionMetadata));
      if (metadata.cwd !== input.cwd) {
        return;
      }
    } else {
      // Antigravity CLI 1.5+ writes no `.meta` sidecar; workspace URIs live in the session DB.
      const workspacePaths = yield* Effect.promise(() =>
        readDatabaseWorkspacePaths(input.profileDirectory, sessionId),
      );
      if (workspacePaths === undefined || workspacePaths.length === 0) {
        return;
      }
      const cwdKey = yield* pathKey(fs, path, input.cwd);
      for (const workspacePath of workspacePaths) {
        if ((yield* pathKey(fs, path, workspacePath)) !== cwdKey) {
          return;
        }
      }
    }

    for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
      yield* fs.remove(`${base}${suffix}`, { force: true });
    }
    yield* removeTree(path.join(acpDirectory, "brain", sessionId), {
      queue: "foreground",
      force: true,
    });
    yield* fs.remove(path.join(acpDirectory, "annotations", `${sessionId}.pbtxt`), {
      force: true,
    });
  },
  Effect.catch(() => Effect.logWarning("Could not remove temporary Antigravity session files.")),
);

/** Longer than a running session goes without writing, so its own writes are never held up. */
const SESSION_LOG_IDLE = Duration.hours(1);

/** Fails with a lock timeout, and changes nothing, while any process has the database open. */
const moveLogIntoDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 0`;
  // Reading first opens the log's index file, which the close then removes with the log.
  yield* sql`SELECT count(*) FROM sqlite_schema`;
  // Whoever has the database open holds a shared lock on it, so only an unused one takes this.
  yield* sql`PRAGMA locking_mode = EXCLUSIVE`;
  yield* sql.withTransaction(Effect.void);
  yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
});

/**
 * The runtime ends by a signal, so SQLite never closes its session databases and each keeps a log
 * of up to 32 MB. Opening and closing one removes its log. A database some process still has open
 * waits for a later sweep. The file date stays: the usage reader counts undated usage on that day.
 */
export const closeAntigravitySessionDatabases = Effect.fn("closeAntigravitySessionDatabases")(
  function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const conversations = ["antigravity-acp", "conversations"];
    const root = yield* Effect.promise(() => antigravityProfileRoot(profileDirectory));
    if (root === undefined) return;
    const directory = yield* Effect.promise(() =>
      antigravityManagedPath(root, conversations, "directory"),
    );
    if (directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    let closed = 0;
    let freedBytes = 0;
    const failures: Array<unknown> = [];
    for (const name of yield* fs.readDirectory(directory.path)) {
      if (!name.endsWith(LOG_SUFFIX)) continue;
      const databaseName = name.slice(0, -LOG_SUFFIX.length);
      const [log, database] = yield* Effect.promise(() =>
        Promise.all([
          antigravityManagedPath(root, [...conversations, name], "file"),
          antigravityManagedPath(root, [...conversations, databaseName], "file"),
        ]),
      );
      if (log === undefined || database === undefined) continue;
      if (now - log.info.mtimeMs < Duration.toMillis(SESSION_LOG_IDLE)) continue;
      // A session deleted since it was listed must stay deleted, so this never creates a database.
      const existing = NodeURL.pathToFileURL(database.path);
      existing.searchParams.set("mode", "rw");
      yield* moveLogIntoDatabase.pipe(
        Effect.provide(
          NodeSqliteClient.layer({
            filename: existing.href,
            writerWorker: true,
            checkpointWorker: false,
          }),
        ),
        // After the close: Windows dates a file again when a handle that wrote to it closes.
        Effect.andThen(fs.utimes(database.path, database.info.atime, database.info.mtime)),
        Effect.map(() => {
          closed++;
          freedBytes += log.info.size;
        }),
        Effect.catch((error) =>
          isSqlError(error) && error.reason._tag === "LockTimeoutError"
            ? Effect.void
            : Effect.sync(() => failures.push(error)),
        ),
      );
    }
    if (closed > 0) {
      yield* Effect.logInfo("Closed Antigravity session databases a stopped process left open.", {
        closed,
        freedBytes,
      });
    }
    if (failures.length > 0) {
      yield* Effect.logWarning("Could not close some Antigravity session databases.", {
        failed: failures.length,
        firstCause: failures[0],
      });
    }
  },
  Effect.catch((error) =>
    Effect.logWarning("Could not read Antigravity's session databases.", error),
  ),
);

const warnRuntimeTempLeftovers = Effect.logWarning(
  "Could not remove leftover Antigravity runtime temp files.",
);

/**
 * Sweep only private runtimes before launch; Windows does not protect live extracted data files from deletion.
 * Moves leftovers aside and returns their slow deletion (seconds on Windows) to run off the startup path.
 */
export const retireAntigravityRuntimeTempDirs = Effect.fn("retireAntigravityRuntimeTempDirs")(
  function* (tempDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(tempDirectory);
    const prefix = `${path.basename(tempDirectory)}.old-`;
    if (yield* fs.exists(tempDirectory)) {
      yield* fs.makeTempDirectory({ directory: parent, prefix }).pipe(
        Effect.flatMap((retired) => fs.rename(tempDirectory, path.join(retired, "runtime"))),
        Effect.catch(() => removeTree(tempDirectory, { queue: "foreground", force: true })),
      );
    }
    const entries = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []));
    return Effect.forEach(
      entries.filter((entry) => entry.startsWith(prefix)),
      (entry) =>
        removeTree(path.join(parent, entry), { queue: "bulk", force: true }).pipe(
          Effect.catch(() => warnRuntimeTempLeftovers),
        ),
      { discard: true },
    );
  },
  Effect.catch(() => warnRuntimeTempLeftovers.pipe(Effect.as(Effect.void))),
);
