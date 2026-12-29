// @effect-diagnostics nodeBuiltinImport:off -- Synchronous failure CLI openers work even when the daemon is stopped.
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

export const SQLITE_BUSY = 5;
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;
// SQLITE_BUSY_SNAPSHOT means a WAL read snapshot is stale and cannot upgrade to write without rollback.
const SQLITE_BUSY_SNAPSHOT = SQLITE_BUSY | (2 << 8);
const BACKOFF_MS: ReadonlyArray<number> = [1, 2, 5, 10, 15, 20, 25, 25, 25, 50, 50, 100];
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function waitSync(ms: number): void {
  if (ms > 0) Atomics.wait(WAIT_BUFFER, 0, 0, ms);
}

/** Matches retryable SQLITE_BUSY lock contention errors and excludes SQLITE_BUSY_SNAPSHOT. */
export function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("errcode" in error)) return false;
  const { errcode } = error;
  return (
    typeof errcode === "number" &&
    Number.isInteger(errcode) &&
    errcode > 0 &&
    (errcode & 0xff) === SQLITE_BUSY &&
    errcode !== SQLITE_BUSY_SNAPSHOT
  );
}

export interface RetrySqliteBusyOptions {
  readonly deadline: number;
  readonly clock?: () => number;
  readonly wait?: (ms: number) => void;
  readonly backoffMs?: ReadonlyArray<number>;
}

/**
 * Retries SQLITE_BUSY until `deadline` on a monotonic clock so OS timer coalescing
 * cannot stretch busy waits past the caller's budget.
 */
export function retrySqliteBusy<T>(operation: () => T, options: RetrySqliteBusyOptions): T {
  const {
    deadline,
    clock = () => performance.now(),
    wait = waitSync,
    backoffMs = BACKOFF_MS,
  } = options;
  if (typeof deadline !== "number" || !Number.isFinite(deadline)) {
    throw new TypeError(`invalid busy-wait deadline: ${String(deadline)}`);
  }
  let steps = BACKOFF_MS;
  if (backoffMs !== BACKOFF_MS) {
    if (!Array.isArray(backoffMs) || backoffMs.length === 0) {
      throw new TypeError(`invalid busy-wait backoffMs: ${String(backoffMs)}`);
    }
    const validated: Array<number> = [];
    for (let i = 0; i < backoffMs.length; i++) {
      const value = backoffMs[i];
      if (
        !(i in backoffMs) ||
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        !(value > 0)
      ) {
        throw new TypeError(`invalid busy-wait backoffMs[${i}]: ${String(value)}`);
      }
      validated.push(value);
    }
    steps = validated;
  }
  let attempt = 0;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      const current = clock();
      if (typeof current !== "number" || !Number.isFinite(current)) {
        throw new TypeError(`invalid busy-wait clock reading: ${String(current)}`, {
          cause: error,
        });
      }
      const left = deadline - current;
      if (!(left > 0)) throw error;
      const step = steps[Math.min(attempt++, steps.length - 1)]!;
      wait(Math.min(step, Math.max(1, Math.ceil(left))));
    }
  }
}

export interface OpenFailureLedgerDbOptions {
  readonly readOnly: boolean;
}

/**
 * Opens the failure ledger with SQLite's built-in busy handler disabled and in-memory
 * temp storage enabled so tight disks never spill temp B-trees with SQLITE_FULL.
 */
export function openFailureLedgerDb(
  dbPath: string,
  options: OpenFailureLedgerDbOptions,
): NodeSqlite.DatabaseSync {
  const location = options.readOnly
    ? dbPath
    : (() => {
        const database = NodeURL.pathToFileURL(dbPath);
        database.searchParams.set("mode", "rw");
        return database.href;
      })();
  const db = new NodeSqlite.DatabaseSync(location, {
    timeout: 0,
    ...(options.readOnly ? { readOnly: true } : {}),
  });
  try {
    db.exec("PRAGMA temp_store = MEMORY;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface WithFailureLedgerDbOptions extends OpenFailureLedgerDbOptions {
  readonly timeoutMs?: number;
  readonly clock?: () => number;
  readonly wait?: (ms: number) => void;
  readonly backoffMs?: ReadonlyArray<number>;
}

/** Opens the failure ledger and runs `operation` under one shared monotonic busy-retry deadline. */
export function withFailureLedgerDb<T>(
  dbPath: string,
  options: WithFailureLedgerDbOptions,
  operation: (db: NodeSqlite.DatabaseSync) => T,
): T {
  const clock = options.clock ?? (() => performance.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new TypeError(`invalid busy-wait timeoutMs: ${String(timeoutMs)}`);
  }
  const start = clock();
  if (typeof start !== "number" || !Number.isFinite(start)) {
    throw new TypeError(`invalid busy-wait clock reading: ${String(start)}`);
  }
  const retryOptions: RetrySqliteBusyOptions = {
    deadline: start + timeoutMs,
    clock,
    ...(options.wait !== undefined ? { wait: options.wait } : {}),
    ...(options.backoffMs !== undefined ? { backoffMs: options.backoffMs } : {}),
  };
  using db = retrySqliteBusy(
    () => openFailureLedgerDb(dbPath, { readOnly: options.readOnly }),
    retryOptions,
  );
  return retrySqliteBusy(() => operation(db), retryOptions);
}
