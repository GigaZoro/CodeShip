// @effect-diagnostics nodeBuiltinImport:off - Standalone landing and the server share OS-released SQLite locks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const MiB = 1024 ** 2;
// Peak writes and space to undo them, per operation, until a measurement is available.
const estimates = {
  existing: [4, 4],
  metadata: [8, 8],
  checkout: [256, 32],
  restore: [256, 64],
  setup: [512, 32],
  landing: [2048, 128],
} as const;

export type WorkspaceOperation = keyof typeof estimates;

/** Git reports a dash for a submodule. Include a filesystem block per entry and the index. */
export function estimateCheckoutBytes(objectSizes: string) {
  const block = 4096;
  let bytes = block;
  for (const line of objectSizes.matchAll(/^(.+)$/gm)) {
    const size = line[1] === "-" ? 0 : Number(line[1]);
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("Invalid Git object size");
    bytes += size + block;
  }
  if (!Number.isSafeInteger(bytes)) throw new RangeError("Invalid checkout size");
  return bytes;
}

export function workspaceDemand(
  operation: WorkspaceOperation,
  count = 1,
  peak?: number,
  rollback?: number,
) {
  const [writes, undo] = estimates[operation];
  const peakBytes = (peak ?? writes * MiB) * count;
  const rollbackBytes = (rollback ?? undo * MiB) * count;
  if (
    ![count, peakBytes, rollbackBytes, peakBytes + rollbackBytes].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    throw new RangeError("Invalid workspace space estimate");
  return { peakBytes, rollbackBytes };
}

interface Demand {
  readonly id: string;
  readonly freeBytes: number;
  readonly peakBytes: number;
  readonly rollbackBytes: number;
}

interface Lease {
  readonly bytes: number;
  readonly file?: string;
  readonly release: () => void;
}

export type WorkspaceClaims = Map<string, Lease>;

const ticket = /^([a-f0-9]{64})-([0-9]+)-[0-9a-f-]{36}\.lock$/;
const volumeKey = (id: string) => NodeCrypto.createHash("sha256").update(id).digest("hex");

function tryLock(file: string, timeout: number) {
  const db = new NodeSqlite.DatabaseSync(file, { timeout });
  try {
    // These files only hold locks. A disk journal could be mistaken for a malformed ticket.
    db.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    return db;
  } catch (cause) {
    db.close();
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return null;
    throw cause;
  }
}

function foreignClaims(folder: string, held: WorkspaceClaims | undefined) {
  const amounts = new Map<string, number>();
  const files = NodeFS.readdirSync(folder, { withFileTypes: true });
  if (files.length > 1024) throw new Error("Too many concurrent workspace claims");
  for (const entry of files) {
    if (entry.name === "gate") continue;
    const match = ticket.exec(entry.name);
    if (!match || !entry.isFile()) throw new Error("Unrecognized workspace claim");
    const [, key, size] = match;
    const file = NodePath.join(folder, entry.name);
    if (held?.get(key!)?.file === file) continue;
    // Only a dead owner's file is lockable. PID reuse and wall-clock changes cannot expire a live claim.
    const stale = tryLock(file, 0);
    if (stale) {
      stale.close();
      NodeFS.rmSync(file, { force: true });
      continue;
    }
    const amount = (amounts.get(key!) ?? 0) + Number(size);
    if (!Number.isSafeInteger(amount)) throw new Error("Invalid workspace claim");
    amounts.set(key!, amount);
  }
  return amounts;
}

/** Check every volume before publishing any increase. Only the short comparison holds the gate. */
export function claimWorkspaceCapacity<T extends Demand>(
  demands: ReadonlyArray<T>,
  held: WorkspaceClaims | undefined,
  folder: string | undefined,
  local: Map<string, number>,
) {
  let gate: NodeSqlite.DatabaseSync | undefined;
  const pending: WorkspaceClaims = new Map();
  try {
    if (folder) {
      NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!NodeFS.lstatSync(folder).isDirectory())
        throw new Error("Invalid workspace claims directory");
      const lock = tryLock(NodePath.join(folder, "gate"), 100);
      if (!lock) throw new Error("Workspace claims busy");
      gate = lock;
    }
    const other = folder ? foreignClaims(folder, held) : undefined;
    for (const demand of demands) {
      const key = volumeKey(demand.id);
      const previous = held?.get(key);
      const others = other ? (other.get(key) ?? 0) : (local.get(key) ?? 0) - (previous?.bytes ?? 0);
      const bytes = demand.peakBytes + demand.rollbackBytes;
      if (!Number.isSafeInteger(bytes + others) || demand.freeBytes < bytes + others) {
        return { demand, reservedBytes: others + demand.peakBytes };
      }
      if (!held || bytes <= (previous?.bytes ?? 0)) continue;
      if (folder) {
        const file = NodePath.join(folder, `${key}-${bytes}-${NodeCrypto.randomUUID()}.lock`);
        const db = tryLock(file, 0);
        if (!db) throw new Error("Unable to reserve workspace capacity");
        pending.set(key, { bytes, file, release: () => db.close() });
      } else {
        local.set(key, (local.get(key) ?? 0) + bytes);
        pending.set(key, {
          bytes,
          release() {
            const remaining = (local.get(key) ?? 0) - bytes;
            if (remaining === 0) local.delete(key);
            else local.set(key, remaining);
          },
        });
      }
    }
    for (const [key, lease] of pending) {
      const previous = held!.get(key);
      held!.set(key, lease);
      pending.delete(key);
      previous?.release();
    }
    return null;
  } finally {
    gate?.close();
    for (const lease of pending.values()) lease.release();
  }
}
