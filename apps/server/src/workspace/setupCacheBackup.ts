// @effect-diagnostics nodeBuiltinImport:off -- File identity and streaming SHA-256 need native metadata and crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import {
  setupCacheRoots,
  type readSetupProof,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import type { ReleaseRequest } from "./WorktreeOwnershipStore.ts";
import { createEntryBudget } from "./worktreeBackup.ts";

class SetupCacheError extends Schema.TaggedError<SetupCacheError>()("SetupCacheError", {
  detail: Schema.String,
  relativePath: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

export const isSetupCacheError = Schema.is(SetupCacheError);

// Idle cleanup removes the other hard link, changing ctime and the link count. Bind the
// retained cache names and identities while the originals are still available.
export const savedCacheDigest = async (
  saved: string,
  roots: readonly string[],
  signal: AbortSignal,
  lstat: typeof NodeFSP.lstat = NodeFSP.lstat,
  maxEntries = 2_000_000,
) => {
  const digest = NodeCrypto.createHash("sha256");
  const pending = [...roots].sort();
  const root = await NodeFSP.lstat(saved, { bigint: true });
  if (!root.isDirectory() || (await NodeFSP.realpath(saved)) !== saved)
    throw new SetupCacheError({ detail: "Redirected cache backup" });
  const device = root.dev;
  const budget = createEntryBudget(maxEntries);
  if (budget.seed(pending.length)) {
    throw new SetupCacheError({ detail: "Saved cache exceeds entry limit" });
  }
  while (pending.length) {
    signal.throwIfAborted();
    const batch = pending.splice(-64);
    const entries = await Promise.all(
      batch.map(async (name) => {
        try {
          const file = NodePath.join(saved, name);
          const parent = NodePath.dirname(file);
          if ((await NodeFSP.realpath(parent)) !== parent)
            throw new SetupCacheError({ detail: "Redirected cache directory", relativePath: name });
          const stat = await lstat(file, { bigint: true });
          if (
            stat.dev !== device ||
            !stat.ino ||
            (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink())
          )
            throw new SetupCacheError({ detail: "Uninspectable saved cache", relativePath: name });
          const children = stat.isDirectory() ? (await NodeFSP.readdir(file)).sort() : [];
          const stamp = [stat.ino, stat.birthtimeNs, stat.mode, stat.size, stat.mtimeNs].join("/");
          return { name, children, stamp };
        } catch (cause) {
          if (isSetupCacheError(cause)) throw cause;
          throw new SetupCacheError({
            detail: "Saved cache entry could not be inspected",
            relativePath: name,
            cause,
          });
        }
      }),
    );
    for (const { name, children, stamp } of entries) {
      digest.update(name).update("\0").update(stamp).update("\0");
      for (const child of children) {
        if (child.includes("\uFFFD") || child.toLowerCase() === ".git")
          throw new SetupCacheError({
            detail: "Uninspectable saved cache name",
            relativePath: name + "/" + child,
          });
      }
      if (budget.add(children.length)) {
        throw new SetupCacheError({
          detail: "Saved cache exceeds entry limit",
          relativePath: name,
        });
      }
      for (const child of children) {
        pending.push(name + "/" + child);
      }
    }
  }
  return digest.digest("hex");
};

export const matchesSavedCaches = async (
  saved: string,
  proof: NonNullable<Awaited<ReturnType<typeof readSetupProof>>>,
  caches: NonNullable<ReleaseRequest["savedSetupCaches"]>,
  signal: AbortSignal,
  maxEntries = 2_000_000,
) => {
  const allowed = new Set(setupCacheRoots(proof.cacheSlots ?? {}));
  return (
    caches.roots.length > 0 &&
    caches.roots.every((name) => allowed.delete(name)) &&
    (await savedCacheDigest(saved, caches.roots, signal, NodeFSP.lstat, maxEntries)) ===
      caches.digest
  );
};
