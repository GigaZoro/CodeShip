// @effect-diagnostics nodeBuiltinImport:off -- The service launcher's helper runs without the CLI runtime.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";

/** A hidden subcommand: the installed single executable passes Node flags to the app, not Node. */
export const WAL_PIN_SUBCOMMAND = "__wal-pin";
export const WAL_PIN_INSPECT_HEADER_FLAG = "--inspect-header";
export const WAL_PIN_CLONE_FILE_FLAG = "--clone-file";
export const WAL_PIN_HEADER_WAL = "wal";
export const WAL_PIN_HEADER_NON_WAL = "non-wal";
export const WAL_PIN_PINNED = "pinned:";
export const WAL_PIN_UNPINNABLE = "unpinnable:";
export const WAL_PIN_RELEASE = "release";
export const WAL_PIN_RELEASED = "released";
export const WAL_PIN_REFUSALS = ["not-wal", "busy"] as const;
export type WalPinRefusal = (typeof WAL_PIN_REFUSALS)[number];

export interface WalPinRecord {
  readonly size: number;
  readonly mtimeMs: number;
}

// How long one attempt waits for a reader or writer to move on before the pin starts over.
const ATTEMPT_WAIT_MS = 1_000;

interface CheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

const requireForWalPin = NodeModule.createRequire(import.meta.url);

/**
 * `t3 __wal-pin <database> <wait-ms>`, `t3 __wal-pin --inspect-header <database>`, or
 * `t3 __wal-pin --clone-file <source> <destination>`.
 */
export function runWalPinCommand(args: ReadonlyArray<string>): void {
  if (args[0] === WAL_PIN_CLONE_FILE_FLAG) {
    const source = args[1];
    const destination = args[2];
    if (
      source === undefined ||
      source === "" ||
      destination === undefined ||
      destination === "" ||
      args.length !== 3
    ) {
      process.stderr.write(
        `Usage: t3 ${WAL_PIN_SUBCOMMAND} ${WAL_PIN_CLONE_FILE_FLAG} <source> <destination>\n`,
      );
      process.exit(2);
    }
    void cloneFileStrictDarwin(source, destination).then(
      () => process.exit(0),
      (cause: unknown) => {
        process.stderr.write(
          `Could not clone file strictly: ${cause instanceof Error ? cause.message : String(cause)}\n`,
        );
        process.exit(1);
      },
    );
    return;
  }
  if (args[0] === WAL_PIN_INSPECT_HEADER_FLAG) {
    const dbPath = args[1];
    if (dbPath === undefined || dbPath === "" || args.length !== 2) {
      process.stderr.write(
        `Usage: t3 ${WAL_PIN_SUBCOMMAND} ${WAL_PIN_INSPECT_HEADER_FLAG} <database>\n`,
      );
      process.exit(2);
    }
    try {
      const wal = inspectDatabaseHeaderWal(dbPath);
      process.stdout.write(`${wal ? WAL_PIN_HEADER_WAL : WAL_PIN_HEADER_NON_WAL}\n`);
      process.exit(0);
    } catch (cause) {
      process.stderr.write(
        `Could not inspect SQLite header: ${cause instanceof Error ? cause.message : String(cause)}\n`,
      );
      process.exit(1);
    }
  }
  const [dbPath, waitText] = args;
  const waitMs = Number(waitText);
  if (dbPath === undefined || dbPath === "" || !Number.isFinite(waitMs) || waitMs < 0) {
    process.stderr.write(`Usage: t3 ${WAL_PIN_SUBCOMMAND} <database> <wait-ms>\n`);
    process.exit(2);
  }
  runWalPin(dbPath, waitMs);
}

// Invoke Darwin's clonefile(2) directly so ENOTSUP or EXDEV fails closed without copying bytes.
async function cloneFileStrictDarwin(source: string, destination: string): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher helper has no Effect runtime.
  const platform = process.platform;
  if (platform !== "darwin") {
    throw new Error(`clonefile(2) is unsupported on ${platform}.`);
  }
  if (!NodeFS.lstatSync(source).isFile()) {
    throw new Error("clonefile(2) source must be a regular file.");
  }
  const { DataType, load, open } = requireForWalPin("ffi-rs") as typeof import("ffi-rs");
  open({ library: "t3-walpin-libsystem", path: "/usr/lib/libSystem.B.dylib" });
  const result = await load({
    library: "t3-walpin-libsystem",
    funcName: "clonefile",
    retType: DataType.I32,
    paramsType: [DataType.String, DataType.String, DataType.I32],
    // CLONE_NOFOLLOW: refuse symlinks rather than following a swapped path.
    paramsValue: [source, destination, 0x0001],
    errno: true,
    runInNewThread: true,
  });
  if (typeof result === "number" ? result !== 0 : result.value !== 0) {
    const errno = typeof result === "number" ? undefined : result.errnoCode;
    throw new Error(`clonefile(2) failed${errno === undefined ? "" : ` (errno ${errno})`}.`);
  }
}

// Read the 20-byte SQLite header in this child process so closing the descriptor cannot release
// POSIX fcntl advisory locks held by the running server process. Throw on read errors so callers fail closed.
function inspectDatabaseHeaderWal(dbPath: string): boolean {
  const fd = NodeFS.openSync(dbPath, "r");
  try {
    const header = Buffer.alloc(20);
    const bytesRead = NodeFS.readSync(fd, header, 0, 20, 0);
    return bytesRead === 20 && header[18] === 2 && header[19] === 2;
  } finally {
    try {
      NodeFS.closeSync(fd);
    } catch {
      // Nothing left to release before exit.
    }
  }
}

/**
 * Holds a read transaction on a fully checkpointed WAL, so checkpoints leave the trial's writes in
 * it. The snapshot precedes the checkpoint: a commit between them leaves the checkpoint short and
 * the attempt starts over. Closing checkpoints, so the helper exits without closing unless released.
 */
function runWalPin(dbPath: string, waitMs: number): void {
  const say = (line: string) => process.stdout.write(`${line}\n`);
  const pin = new NodeSqlite.DatabaseSync(dbPath);
  pin.exec(`PRAGMA busy_timeout = ${ATTEMPT_WAIT_MS}`);
  const { journal_mode } = pin.prepare("PRAGMA journal_mode").get() as unknown as {
    journal_mode: string;
  };
  if (journal_mode !== "wal") {
    say(`${WAL_PIN_UNPINNABLE}not-wal`);
    process.exit(0);
  }
  const checkpointer = new NodeSqlite.DatabaseSync(dbPath);
  const deadline = performance.now() + waitMs;
  for (;;) {
    pin.exec("BEGIN");
    pin.prepare("SELECT count(*) FROM sqlite_master").get();
    const remainingMs = Math.ceil(deadline - performance.now());
    checkpointer.exec(
      `PRAGMA busy_timeout = ${Math.max(0, Math.min(ATTEMPT_WAIT_MS, remainingMs))}`,
    );
    const result = checkpointer
      .prepare("PRAGMA wal_checkpoint(FULL)")
      .get() as unknown as CheckpointResult;
    if (result.busy === 0 && result.log === result.checkpointed) break;
    pin.exec("ROLLBACK");
    if (performance.now() >= deadline) {
      say(`${WAL_PIN_UNPINNABLE}busy`);
      process.exit(0);
    }
  }
  // The pin's open read transaction keeps this close from checkpointing or deleting the WAL.
  checkpointer.close();
  const { size, mtimeMs } = NodeFS.statSync(dbPath);
  const record: WalPinRecord = { size, mtimeMs };
  say(`${WAL_PIN_PINNED}${JSON.stringify(record)}`);
  process.stdin.on("data", (chunk) => {
    if (!String(chunk).includes(WAL_PIN_RELEASE)) return;
    pin.close();
    say(WAL_PIN_RELEASED);
    process.exit(0);
  });
  // The launcher died: exit without closing, so the trial's writes stay undoable.
  process.stdin.on("end", () => process.exit(0));
}
