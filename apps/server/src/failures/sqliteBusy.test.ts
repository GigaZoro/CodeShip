// @effect-diagnostics nodeBuiltinImport:off -- Exercises native SQLite lock contention, pragmas, and failure CLI source invariants directly.
// @test-input ./*.ts
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { captureAudit } from "./captureCheck.ts";
import { readReceipts } from "./receipts.ts";
import { dailyFailureVolume, reportFailure } from "./report.ts";
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_BUSY,
  isSqliteBusy,
  openFailureLedgerDb,
  retrySqliteBusy,
  withFailureLedgerDb,
} from "./sqliteBusy.ts";

const busyError = (errcode: number = SQLITE_BUSY) =>
  Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode });

function stripComments(source: string): string {
  let out = "";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      if (i < source.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

function extractDatabaseSyncCallArgs(code: string): Array<string> {
  const calls: Array<string> = [];
  const pattern = /\bnew\s+(?:[A-Za-z_$][\w$]*\s*\.\s*)*DatabaseSync\s*\(/gu;
  for (const match of code.matchAll(pattern)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let quote: string | null = null;
    let escaped = false;
    let end = -1;
    for (let i = start; i < code.length; i++) {
      const ch = code[i]!;
      if (quote !== null) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end !== -1) calls.push(code.slice(start, end));
  }
  return calls;
}

const SQLITE_IDENT = `(?:[A-Za-z_]\\w*|\\\\?"[^"\\\\]+\\\\?"|\\\\?'[^'\\\\]+\\\\?'|\\[[^\\]]+\\]|\`[^\`]+\`)`;
const SQLITE_BUSY_TIMEOUT_NAME = `(?:busy_timeout|\\\\?"busy_timeout\\\\?"|\\\\?'busy_timeout\\\\?'|\\[busy_timeout\\]|\`busy_timeout\`)`;
const PRAGMA_BUSY_TIMEOUT_PATTERN = new RegExp(
  `\\bPRAGMA\\s+(?:${SQLITE_IDENT}\\s*\\.\\s*)?${SQLITE_BUSY_TIMEOUT_NAME}\\s*(?:=\\s*(?:\\\\?'([^'\\\\]*)\\\\?'|\\\\?"([^"\\\\]*)\\\\?"|([^;\\s"'\`)\\r\\n\\\\]+))|\\(([^)]*)\\))`,
  "giu",
);

function unwrapQuotedLiteral(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^\\(["'])/u, "$1")
    .replace(/\\(["'])$/u, "$1");
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function findDisallowedBusyTimeoutPragmas(code: string): Array<string> {
  const disallowed: Array<string> = [];
  for (const match of code.matchAll(PRAGMA_BUSY_TIMEOUT_PATTERN)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4] ?? "";
    if (unwrapQuotedLiteral(raw) !== "0") disallowed.push(match[0]);
  }
  return disallowed;
}

function findDisallowedTimeoutOptions(args: string): Array<string> {
  const disallowed: Array<string> = [];
  for (const match of args.matchAll(/\btimeout\s*:\s*([^,}]+)/gu)) {
    if (match[1]!.trim() !== "0") disallowed.push(match[0]);
  }
  return disallowed;
}

function withMigratedLedger<E>(run: (filename: string) => Effect.Effect<void, E>) {
  return Effect.gen(function* () {
    using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "failure-busy-"));
    const filename = NodePath.join(dir.path, "statev2.sqlite");
    yield* Effect.scoped(Layer.build(SqlitePersistence.layerFromPath(filename)));
    yield* run(filename);
  }).pipe(Effect.provide(NodeServices.layer));
}

it("matches retryable SQLITE_BUSY codes and refuses SQLITE_BUSY_SNAPSHOT or non-busy errors", () => {
  expect(isSqliteBusy(busyError(SQLITE_BUSY))).toBe(true);
  expect(isSqliteBusy(busyError(SQLITE_BUSY | (1 << 8)))).toBe(true);
  expect(isSqliteBusy(busyError(SQLITE_BUSY | (3 << 8)))).toBe(true);
  expect(isSqliteBusy(busyError(SQLITE_BUSY | (2 << 8)))).toBe(false);
  expect(isSqliteBusy(busyError(6))).toBe(false);
  expect(isSqliteBusy(busyError(26))).toBe(false);
  expect(isSqliteBusy({ errcode: -251 })).toBe(false);
  expect(isSqliteBusy({ errcode: 5.5 })).toBe(false);
  expect(isSqliteBusy(new Error("boom"))).toBe(false);
  expect(isSqliteBusy(null)).toBe(false);
  expect(isSqliteBusy(undefined)).toBe(false);
});

it("stops at the monotonic deadline under stretched sleeps instead of inflating past the budget", () => {
  let now = 1_000;
  const waits: Array<number> = [];
  const budget = DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  const deadline = now + budget;
  let attempts = 0;

  expect(() =>
    retrySqliteBusy(
      () => {
        attempts++;
        throw busyError();
      },
      {
        deadline,
        clock: () => now,
        wait: (ms) => {
          waits.push(ms);
          // Simulate OS background-QoS timer coalescing stretching each wait by 180 ms.
          now += ms + 180;
        },
      },
    ),
  ).toThrow("database is locked");

  const nominalSum = waits.reduce((sum, ms) => sum + ms, 0);
  expect(attempts).toBe(waits.length + 1);
  expect(nominalSum).toBeLessThan(budget / 2);
  expect(now - 1_000).toBeGreaterThanOrEqual(budget);
  expect(now - 1_000).toBeLessThan(budget + 300);
});

it("clamps the final wait to remaining time and succeeds when contention clears before the deadline", () => {
  let now = 500;
  const waits: Array<number> = [];
  let attempts = 0;

  const value = retrySqliteBusy(
    () => {
      attempts++;
      if (attempts <= 2) throw busyError();
      return "recovered";
    },
    {
      deadline: 525,
      backoffMs: [10, 50],
      clock: () => now,
      wait: (ms) => {
        waits.push(ms);
        now += ms + (waits.length === 2 ? 150 : 0);
      },
    },
  );

  expect(value).toBe("recovered");
  expect(waits).toEqual([10, 15]);
  expect(attempts).toBe(3);
});

it("does not silently retry SQLITE_BUSY_SNAPSHOT in place, including on a real WAL snapshot conflict", () => {
  const noSleep = () => {
    throw new Error("unexpected busy retry wait");
  };
  const snapshotErr = busyError(SQLITE_BUSY | (2 << 8));
  let attempts = 0;

  expect(() =>
    retrySqliteBusy(
      () => {
        attempts++;
        throw snapshotErr;
      },
      { deadline: 5_000, clock: () => 0, wait: noSleep },
    ),
  ).toThrow(snapshotErr);
  expect(attempts).toBe(1);

  using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "failure-snapshot-"));
  const file = NodePath.join(dir.path, "wal.sqlite");
  using writer = new NodeSqlite.DatabaseSync(file, { timeout: 0 });
  writer.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES(1);",
  );
  using reader = new NodeSqlite.DatabaseSync(file, { timeout: 0 });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM t").all();
  writer.exec("INSERT INTO t VALUES(2)");

  let realAttempts = 0;
  expect(() =>
    retrySqliteBusy(
      () => {
        realAttempts++;
        reader.exec("INSERT INTO t VALUES(3)");
      },
      { deadline: 5_000, clock: () => 0, wait: noSleep },
    ),
  ).toThrow("database is locked");
  expect(realAttempts).toBe(1);
});

it("always attempts once on zero or elapsed budgets and rejects invalid retry arguments before running", () => {
  const noSleep = () => {
    throw new Error("unexpected busy retry wait");
  };

  expect(retrySqliteBusy(() => "ok", { deadline: 100, clock: () => 200, wait: noSleep })).toBe(
    "ok",
  );

  let ran = 0;
  const op = () => {
    ran++;
    return "ok";
  };
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(() => retrySqliteBusy(op, { deadline: bad, wait: noSleep })).toThrow(TypeError);
  }
  const sparse: Array<number> = new Array(2);
  sparse[0] = 5;
  for (const badBackoff of [[], [0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], sparse]) {
    expect(() =>
      retrySqliteBusy(op, {
        deadline: 1_000,
        clock: () => 0,
        wait: noSleep,
        backoffMs: badBackoff,
      }),
    ).toThrow(TypeError);
  }
  for (const badClock of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(() =>
      retrySqliteBusy(
        () => {
          throw busyError();
        },
        { deadline: 1_000, clock: () => badClock, wait: noSleep },
      ),
    ).toThrow(TypeError);
  }
  expect(ran).toBe(0);
});

it("opens failure ledger handles with timeout: 0 and PRAGMA temp_store = MEMORY (2), and retries real SQLITE_BUSY", () => {
  using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "failure-open-"));
  const file = NodePath.join(dir.path, "ledger.sqlite");
  using seed = new NodeSqlite.DatabaseSync(file);
  seed.exec("CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES(42);");

  {
    using readOnlyDb = openFailureLedgerDb(file, { readOnly: true });
    expect(readOnlyDb.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(0);
    expect(readOnlyDb.prepare("PRAGMA temp_store").get()?.temp_store).toBe(2);
  }

  {
    using readWriteDb = openFailureLedgerDb(file, { readOnly: false });
    expect(readWriteDb.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(0);
    expect(readWriteDb.prepare("PRAGMA temp_store").get()?.temp_store).toBe(2);
  }

  // mode=rw must fail on a missing file instead of creating a new empty ledger.
  const missingFile = NodePath.join(dir.path, "does-not-exist.sqlite");
  expect(() => openFailureLedgerDb(missingFile, { readOnly: false })).toThrow();
  expect(NodeFS.existsSync(missingFile)).toBe(false);

  // Real read contention under BEGIN EXCLUSIVE retries and succeeds once the lock releases.
  seed.exec("BEGIN EXCLUSIVE");
  let readNow = 100;
  const readWaits: Array<number> = [];
  const rows = withFailureLedgerDb(
    file,
    {
      readOnly: true,
      timeoutMs: DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
      clock: () => readNow,
      wait: (ms) => {
        readWaits.push(ms);
        readNow += ms;
        if (readWaits.length === 2) seed.exec("COMMIT");
      },
    },
    (db) => db.prepare("SELECT id FROM items").all(),
  );
  expect(readWaits).toEqual([1, 2]);
  expect(rows).toEqual([{ id: 42 }]);

  // Real write contention in WAL mode retries BEGIN IMMEDIATE and commits once the writer finishes.
  seed.exec("PRAGMA journal_mode = WAL;");
  seed.exec("BEGIN IMMEDIATE");
  let writeNow = 100;
  const writeWaits: Array<number> = [];
  withFailureLedgerDb(
    file,
    {
      readOnly: false,
      timeoutMs: DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
      clock: () => writeNow,
      wait: (ms) => {
        writeWaits.push(ms);
        writeNow += ms;
        if (writeWaits.length === 2) seed.exec("COMMIT");
      },
    },
    (db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO items VALUES(99)").run();
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction !== false) db.exec("ROLLBACK");
        throw error;
      }
    },
  );
  expect(writeWaits).toEqual([1, 2]);
  expect(seed.prepare("SELECT id FROM items ORDER BY id").all()).toEqual([{ id: 42 }, { id: 99 }]);

  // When a lock never clears, withFailureLedgerDb stops at its monotonic timeout and throws SQLITE_BUSY.
  seed.exec("BEGIN IMMEDIATE");
  let timeoutNow = 100;
  const timeoutWaits: Array<number> = [];
  try {
    expect(() =>
      withFailureLedgerDb(
        file,
        {
          readOnly: false,
          timeoutMs: 1_000,
          clock: () => timeoutNow,
          wait: (ms) => {
            timeoutWaits.push(ms);
            timeoutNow += ms + 250;
          },
        },
        (db) => {
          db.exec("BEGIN IMMEDIATE");
        },
      ),
    ).toThrow("database is locked");
  } finally {
    seed.exec("COMMIT");
  }
  expect(timeoutWaits.length).toBeLessThanOrEqual(4);
  expect(timeoutNow - 100).toBeGreaterThanOrEqual(1_000);
  expect(timeoutNow - 100).toBeLessThan(1_350);

  for (const badTimeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() =>
      withFailureLedgerDb(file, { readOnly: true, timeoutMs: badTimeout }, () => "ok"),
    ).toThrow(TypeError);
  }
});

it.effect(
  "opens all four failure CLI entrypoints with busy_timeout = 0 and PRAGMA temp_store = MEMORY (2)",
  () =>
    withMigratedLedger((filename) =>
      Effect.gen(function* () {
        const observed: Array<{ readonly busyTimeout: unknown; readonly tempStore: unknown }> = [];
        const seen = new WeakSet<NodeSqlite.DatabaseSync>();
        const origPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
        using _spy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (this.location() !== null && !seen.has(this)) {
              seen.add(this);
              observed.push({
                busyTimeout: origPrepare.call(this, "PRAGMA busy_timeout").get()?.timeout,
                tempStore: origPrepare.call(this, "PRAGMA temp_store").get()?.temp_store,
              });
            }
            return origPrepare.call(this, sql);
          });

        const validReport = JSON.stringify({
          attemptId: "gate:busy-check",
          producer: "codeship_gate",
          stage: "landing",
          class: "required_operation_failed",
          code: "exit_1",
          occurredAt: "2026-12-29T09:00:00.000Z",
        });

        const checkEntrypoint = async (name: string, run: () => unknown | Promise<unknown>) => {
          const before = observed.length;
          await run();
          const opened = observed.slice(before);
          expect(opened.length, `${name} opened file database`).toBeGreaterThanOrEqual(1);
          for (const handle of opened) {
            expect(handle.busyTimeout, `${name} busy_timeout`).toBe(0);
            expect(handle.tempStore, `${name} temp_store (MEMORY = 2)`).toBe(2);
          }
        };

        yield* Effect.promise(async () => {
          await checkEntrypoint("reportFailure(valid)", () =>
            reportFailure(filename, NodeStream.Readable.from([Buffer.from(validReport)])),
          );
          await checkEntrypoint("reportFailure(invalid)", async () => {
            await expect(
              reportFailure(filename, NodeStream.Readable.from([Buffer.from("{bad")])),
            ).rejects.toThrow("Invalid failure report.");
          });
          await checkEntrypoint("captureAudit", () =>
            captureAudit(filename, Date.parse("2026-12-29T09:10:00.000Z")),
          );
          await checkEntrypoint("readReceipts", () => readReceipts(filename, 0));
          await checkEntrypoint("dailyFailureVolume", () => dailyFailureVolume(filename));
        });
      }),
    ),
);

function withoutIsTransaction(
  db: NodeSqlite.DatabaseSync,
  onExec: (sql: string, run: () => void) => void,
): NodeSqlite.DatabaseSync {
  return new Proxy({} as NodeSqlite.DatabaseSync, {
    has(_target, prop) {
      return prop === "isTransaction" ? false : Reflect.has(db, prop);
    },
    get(_target, prop) {
      if (prop === "isTransaction") return undefined;
      if (prop === "exec") {
        return (sql: string) => onExec(sql, () => db.exec(sql));
      }
      const value: unknown = Reflect.get(db, prop, db);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
}

it.effect(
  "recovers invalid-report quarantine from SQLITE_BUSY at COMMIT without DatabaseSync.isTransaction and aborts on failed rollback",
  () =>
    withMigratedLedger((filename) =>
      Effect.promise(async () => {
        let onExec: (sql: string, run: () => void) => void = (_sql, run) => run();
        let now = 0;
        let waits: Array<number> = [];

        vi.resetModules();
        vi.doMock("./sqliteBusy.ts", () => ({
          DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
          SQLITE_BUSY,
          isSqliteBusy,
          openFailureLedgerDb,
          retrySqliteBusy,
          withFailureLedgerDb: <T>(
            dbPath: string,
            options: Parameters<typeof withFailureLedgerDb>[1],
            operation: (db: NodeSqlite.DatabaseSync) => T,
          ) =>
            withFailureLedgerDb(
              dbPath,
              {
                ...options,
                clock: () => now,
                wait: (ms) => {
                  waits.push(ms);
                  now += ms;
                },
              },
              (db) => {
                const hidden = withoutIsTransaction(db, (sql, run) => onExec(sql, run));
                expect("isTransaction" in hidden).toBe(false);
                expect(hidden.isTransaction).toBeUndefined();
                return operation(hidden);
              },
            ),
        }));

        try {
          const { reportFailure: reportFailureWithoutGetter } = await import("./report.ts");

          // 1. Busy COMMIT when DatabaseSync.isTransaction is absent (Node 23.11) rolls back and retries cleanly.
          let commits = 0;
          let rollbacks = 0;
          waits = [];
          now = 0;
          onExec = (sql, run) => {
            if (sql === "COMMIT") {
              commits++;
              if (commits === 1) throw busyError();
            }
            if (sql === "ROLLBACK") rollbacks++;
            run();
          };
          await expect(
            reportFailureWithoutGetter(
              filename,
              NodeStream.Readable.from([Buffer.from("{busy-commit")]),
            ),
          ).rejects.toThrow("Invalid failure report.");
          expect(commits).toBe(2);
          expect(rollbacks).toBe(1);
          expect(waits).toEqual([1]);

          using checkDb = openFailureLedgerDb(filename, { readOnly: true });
          expect(checkDb.prepare("SELECT attempts FROM failure_invalid").all()).toEqual([
            { attempts: 1 },
          ]);

          // 2. Non-busy failure after SQLite auto-aborted preserves the original error without isTransaction.
          const diskFull = Object.assign(new Error("database or disk is full"), {
            code: "ERR_SQLITE_ERROR",
            errcode: 13,
          });
          waits = [];
          now = 0;
          onExec = (sql, run) => {
            if (sql === "COMMIT") throw diskFull;
            if (sql === "ROLLBACK") {
              run();
              // Run a second ROLLBACK to produce SQLite's real "no transaction is active" error.
              run();
              return;
            }
            run();
          };
          await expect(
            reportFailureWithoutGetter(
              filename,
              NodeStream.Readable.from([Buffer.from("{disk-full")]),
            ),
          ).rejects.toThrow(diskFull);
          expect(waits).toEqual([]);

          // 3. Unexpected rollback failure aborts instead of retrying BEGIN IMMEDIATE on an active transaction.
          let begins = 0;
          waits = [];
          now = 0;
          onExec = (sql, run) => {
            if (sql === "BEGIN IMMEDIATE") begins++;
            if (sql === "COMMIT") throw busyError();
            if (sql === "ROLLBACK") {
              throw Object.assign(new Error("disk I/O error"), {
                code: "ERR_SQLITE_ERROR",
                errcode: 10,
              });
            }
            run();
          };
          await expect(
            reportFailureWithoutGetter(
              filename,
              NodeStream.Readable.from([Buffer.from("{rollback-fail")]),
            ),
          ).rejects.toThrow("Could not roll back failure report transaction.");
          expect(begins).toBe(1);
          expect(waits).toEqual([]);
        } finally {
          vi.doUnmock("./sqliteBusy.ts");
          vi.resetModules();
        }
      }),
    ),
);

it("validates both SQLite busy_timeout pragma forms and rejects non-zero timeouts across apps/server/src/failures/", () => {
  expect(findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA busy_timeout = 0");')).toEqual([]);
  expect(findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA busy_timeout =   0");')).toEqual([]);
  expect(findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA busy_timeout(0)");')).toEqual([]);
  expect(findDisallowedBusyTimeoutPragmas("db.exec(\"PRAGMA busy_timeout('0')\");")).toEqual([]);
  expect(findDisallowedBusyTimeoutPragmas("db.exec('PRAGMA busy_timeout(\"0\")');")).toEqual([]);
  expect(
    findDisallowedBusyTimeoutPragmas("db.exec('PRAGMA \"main\".\"busy_timeout\"(\\'0\\')');"),
  ).toEqual([]);
  expect(findDisallowedBusyTimeoutPragmas('db.prepare("PRAGMA busy_timeout").get();')).toEqual([]);
  expect(findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA busy_timeout = 5000");')).toHaveLength(
    1,
  );
  expect(findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA busy_timeout(5000)");')).toHaveLength(1);
  expect(
    findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA main.busy_timeout(5000)");'),
  ).toHaveLength(1);
  expect(
    findDisallowedBusyTimeoutPragmas("db.exec('PRAGMA \"main\".busy_timeout(5000)');"),
  ).toHaveLength(1);
  expect(
    findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA \\"main\\".busy_timeout(5000)");'),
  ).toHaveLength(1);
  expect(
    findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA [main].[busy_timeout] = 5000");'),
  ).toHaveLength(1);
  expect(findDisallowedBusyTimeoutPragmas('db.exec("PRAGMA `busy_timeout`(5000)");')).toHaveLength(
    1,
  );
  expect(
    findDisallowedBusyTimeoutPragmas("db.exec(\"PRAGMA busy_timeout('5000')\");"),
  ).toHaveLength(1);
  expect(
    findDisallowedBusyTimeoutPragmas("db.exec(\"PRAGMA busy_timeout = '5000'\");"),
  ).toHaveLength(1);
  expect(findDisallowedBusyTimeoutPragmas("db.exec(`PRAGMA busy_timeout = ${ms}`);")).toHaveLength(
    1,
  );
  expect(findDisallowedTimeoutOptions("path, { readOnly: true, timeout: 0 }")).toEqual([]);
  expect(findDisallowedTimeoutOptions("path, { timeout: 5000 }")).toHaveLength(1);
  expect(findDisallowedTimeoutOptions("path, { timeout: 0.5 }")).toHaveLength(1);

  const dir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const productionFiles = NodeFS.readdirSync(dir)
    .filter(
      (file) =>
        file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".fixtures.ts"),
    )
    .toSorted();

  expect(productionFiles).toEqual(
    expect.arrayContaining(["captureCheck.ts", "receipts.ts", "report.ts", "sqliteBusy.ts"]),
  );

  for (const file of productionFiles) {
    const code = stripComments(NodeFS.readFileSync(NodePath.join(dir, file), "utf8"));
    expect(
      findDisallowedBusyTimeoutPragmas(code),
      `${file} must not set a non-zero PRAGMA busy_timeout`,
    ).toEqual([]);

    // Every file-backed DatabaseSync constructor in failures/ must disable SQLite's built-in busy handler.
    for (const args of extractDatabaseSyncCallArgs(code)) {
      if (/^\s*["']:memory:["']\s*$/u.test(args)) continue;
      expect(args, `${file} file DatabaseSync must pass timeout: 0`).toMatch(
        /\btimeout\s*:\s*0\b/u,
      );
      expect(
        findDisallowedTimeoutOptions(args),
        `${file} file DatabaseSync must not pass a non-zero timeout`,
      ).toEqual([]);
    }
  }
});
