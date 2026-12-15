// @effect-diagnostics nodeBuiltinImport:off -- File identity and streaming SHA-256 need native metadata and crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  setupCacheRoots,
  type readSetupProof,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import type { ReleaseRequest } from "./WorktreeOwnershipStore.ts";

// Idle cleanup removes the other hard link, changing ctime and the link count. Bind the
// retained cache names and identities while the originals are still available.
export const savedCacheDigest = async (
  saved: string,
  roots: readonly string[],
  signal: AbortSignal,
) => {
  const digest = NodeCrypto.createHash("sha256");
  const pending = [...roots].sort();
  const root = await NodeFSP.lstat(saved, { bigint: true });
  if (!root.isDirectory() || (await NodeFSP.realpath(saved)) !== saved)
    throw new Error("Redirected cache backup");
  const device = root.dev;
  let count = 0;
  while (pending.length) {
    signal.throwIfAborted();
    const batch = pending.splice(-64);
    const entries = await Promise.all(
      batch.map(async (name) => {
        const file = NodePath.join(saved, name);
        const parent = NodePath.dirname(file);
        if ((await NodeFSP.realpath(parent)) !== parent)
          throw new Error("Redirected cache directory");
        const stat = await NodeFSP.lstat(file, { bigint: true });
        if (
          stat.dev !== device ||
          !stat.ino ||
          (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink())
        )
          throw new Error("Uninspectable saved cache");
        const children = stat.isDirectory() ? (await NodeFSP.readdir(file)).sort() : [];
        const stamp = [stat.ino, stat.birthtimeNs, stat.mode, stat.size, stat.mtimeNs].join("/");
        return { name, children, stamp };
      }),
    );
    for (const { name, children, stamp } of entries) {
      digest.update(name).update("\0").update(stamp).update("\0");
      for (const child of children) {
        if (child.includes("\uFFFD") || child.toLowerCase() === ".git")
          throw new Error("Uninspectable saved cache name");
        pending.push(name + "/" + child);
      }
    }
    count += entries.length;
    if (count + pending.length > 2_000_000) throw new Error("Saved cache exceeds entry limit");
  }
  return digest.digest("hex");
};

export const matchesSavedCaches = async (
  saved: string,
  proof: NonNullable<Awaited<ReturnType<typeof readSetupProof>>>,
  caches: NonNullable<ReleaseRequest["savedSetupCaches"]>,
  signal: AbortSignal,
) => {
  const allowed = new Set(setupCacheRoots(proof.cacheSlots ?? {}));
  return (
    caches.roots.length > 0 &&
    caches.roots.every((name) => allowed.delete(name)) &&
    (await savedCacheDigest(saved, caches.roots, signal)) === caches.digest
  );
};
