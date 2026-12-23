// @effect-diagnostics nodeBuiltinImport:off - Standalone landing and the server share OS-released SQLite locks.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { tryLockFile, type FileLock } from "./fileLocks.ts";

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
  readonly release: () => Promise<void>;
}

export type WorkspaceClaims = Map<string, Lease>;

// The gate is held for a few file reads. A longer wait means that its holder is stuck.
const GATE_TIMEOUT_MS = 5_000;
const ticket = /^([a-f0-9]{64})-([0-9]+)-[0-9a-f-]{36}\.lock$/;
const volumeKey = (id: string) => NodeCrypto.createHash("sha256").update(id).digest("hex");

async function foreignClaims(folder: string, held: WorkspaceClaims | undefined) {
  const amounts = new Map<string, number>();
  const files = await NodeFSP.readdir(folder, { withFileTypes: true });
  let ticketCount = 0;
  for (const entry of files) {
    const match = ticket.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    if (++ticketCount > 1024) throw new Error("Too many concurrent workspace claims");
    const [, key, size] = match;
    const file = NodePath.join(folder, entry.name);
    if (held?.get(key!)?.file === file) continue;
    // Only a dead owner's file is lockable. PID reuse and wall-clock changes cannot expire a live claim.
    const stale = await tryLockFile(file);
    if (stale) {
      await stale.close();
      await NodeFSP.rm(file, { force: true });
      continue;
    }
    const amount = (amounts.get(key!) ?? 0) + Number(size);
    if (!Number.isSafeInteger(amount)) throw new Error("Invalid workspace claim");
    amounts.set(key!, amount);
  }
  return amounts;
}

// A claim waiting for the gate holds up the lock worker, so the claim that has the gate must be done first.
let lastClaim: Promise<unknown> = Promise.resolve();
function afterOtherClaims<T>(claim: () => Promise<T>) {
  const result = lastClaim.then(claim);
  lastClaim = result.catch(() => {});
  return result;
}

/**
 * Check every volume before publishing any increase. Only the short comparison holds the gate. An aborted claim
 * publishes nothing, so `held` can be released right after the abort.
 */
export function claimWorkspaceCapacity<T extends Demand>(
  demands: ReadonlyArray<T>,
  held: WorkspaceClaims | undefined,
  folder: string | undefined,
  local: Map<string, number>,
  signal?: AbortSignal,
) {
  // Without a folder nothing here waits before the claim is published.
  const claim = async () => {
    signal?.throwIfAborted();
    let gate: FileLock | null = null;
    const unused: WorkspaceClaims = new Map();
    try {
      if (folder) {
        await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
        if (!(await NodeFSP.lstat(folder)).isDirectory())
          throw new Error("Invalid workspace claims directory");
        gate = await tryLockFile(NodePath.join(folder, "gate"), GATE_TIMEOUT_MS);
        if (!gate) throw new Error("Workspace claims busy");
      }
      const other = folder ? await foreignClaims(folder, held) : undefined;
      for (const demand of demands) {
        const key = volumeKey(demand.id);
        const previous = held?.get(key);
        const others = other
          ? (other.get(key) ?? 0)
          : (local.get(key) ?? 0) - (previous?.bytes ?? 0);
        const bytes = demand.peakBytes + demand.rollbackBytes;
        if (!Number.isSafeInteger(bytes + others) || demand.freeBytes < bytes + others) {
          return { demand, reservedBytes: others + demand.peakBytes };
        }
        if (!held || bytes <= (previous?.bytes ?? 0)) continue;
        if (folder) {
          const file = NodePath.join(folder, `${key}-${bytes}-${NodeCrypto.randomUUID()}.lock`);
          const lock = await tryLockFile(file);
          if (!lock) throw new Error("Unable to reserve workspace capacity");
          unused.set(key, { bytes, file, release: lock.close });
        } else {
          local.set(key, (local.get(key) ?? 0) + bytes);
          unused.set(key, {
            bytes,
            release: async () => {
              const remaining = (local.get(key) ?? 0) - bytes;
              if (remaining === 0) local.delete(key);
              else local.set(key, remaining);
            },
          });
        }
      }
      signal?.throwIfAborted();
      for (const [key, lease] of unused) {
        const previous = held!.get(key);
        held!.set(key, lease);
        if (previous) unused.set(key, previous);
        else unused.delete(key);
      }
      return null;
    } finally {
      await Promise.all([
        gate?.close(),
        ...Array.from(unused.values(), (lease) => lease.release()),
      ]);
    }
  };
  return folder ? afterOtherClaims(claim) : claim();
}
