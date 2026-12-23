// @effect-diagnostics nodeBuiltinImport:off -- Backup identity requires native inode numbers, timestamps and file descriptors.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { checkError } from "../../../../scripts/lib/check-error.ts";
import {
  inspectPosixMetadata,
  type InspectedEntry,
} from "../../../../scripts/lib/posix-worktree-metadata.ts";
import { sameSetupFile } from "../../../../scripts/lib/worktree-setup-proof.ts";
import {
  checkWindowsWorktreeFiles,
  windowsSetupHost,
} from "../../../../scripts/lib/windows-worktree-files.ts";

const runFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** A failed backup step, the checkout-relative path of its entry, and which copy of it failed. */
export class WorktreeEntryError extends Schema.TaggedError<WorktreeEntryError>()(
  "WorktreeEntryError",
  {
    relativePath: Schema.String,
    onSavedCopy: Schema.optional(Schema.Boolean),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return "A worktree entry could not be backed up or verified.";
  }
}
export const isWorktreeEntryError = Schema.is(WorktreeEntryError);

type AtEntry = (relativePath: string, side?: "saved") => void;

/** Runs steps on one entry after another, so a failure in any of them carries its entry's path. */
export async function namingEntry<A>(first: string, run: (at: AtEntry) => Promise<A>): Promise<A> {
  let relativePath = first;
  let onSavedCopy = false;
  try {
    return await run((next, side) => {
      relativePath = next;
      onSavedCopy = side === "saved";
    });
  } catch (cause) {
    throw isWorktreeEntryError(cause)
      ? cause
      : new WorktreeEntryError({ relativePath, onSavedCopy, cause });
  }
}

/** Waits for every task, then reports the failure of the first one in the list, not of the fastest. */
export async function allCompleted<A>(tasks: Promise<A>[]) {
  const results = await Promise.allSettled(tasks);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

export const BackupLinks = Context.Reference<{
  limit: (cwd: string, signal: AbortSignal) => Promise<bigint>;
  link: typeof NodeFSP.link;
  lstat?: typeof NodeFSP.lstat;
}>("t3/workspace/BackupLinks", {
  defaultValue: () => ({
    limit: async (cwd, signal) => {
      if (windowsSetupHost) return 1023n;
      const { stdout } = await runFile("/usr/bin/getconf", ["LINK_MAX", "."], {
        cwd,
        signal,
        timeout: 5000,
      });
      if (!/^[1-9]\d*$/.test(stdout.trim())) throw checkError("Indeterminate hard-link limit");
      return BigInt(stdout.trim());
    },
    link: NodeFSP.link,
  }),
});

const fingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const backupName = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (name) =>
      !NodePath.isAbsolute(name) &&
      !name.includes("\0") &&
      !(windowsSetupHost && (name.includes("\\") || name.includes(":"))) &&
      !name
        .split("/")
        .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git"),
  ),
);
export const SavedCopy = Schema.Struct({
  names: Schema.NonEmptyArray(backupName),
  source: fingerprint,
  saved: fingerprint,
  digest: fingerprint,
  // Older POSIX captures required no extended metadata.
  provenance: Schema.optional(fingerprint),
});
export type SavedCopy = typeof SavedCopy.Type;

const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
// Removing another name, even in a different checkout, changes ctime and nlink.
const stamp = (st: NodeFS.BigIntStats) =>
  hash([st.ino, st.birthtimeNs, st.mode, st.uid, st.gid, st.size, st.mtimeNs].join("/"));

const checkParent = async (file: string) => {
  const parent = NodePath.dirname(file);
  if ((await NodeFSP.realpath(parent)) !== parent) throw checkError("Redirected backup directory");
};

const regular = async (file: string) => {
  await checkParent(file);
  const st = await NodeFSP.lstat(file, { bigint: true });
  if (!st.isFile() || !st.ino) throw checkError("Expected an ordinary backup file");
  return st;
};

export async function verifySavedPair(
  source: string,
  target: string,
  copy?: SavedCopy,
  expectedLinks?: number,
) {
  const [a, b] = await Promise.all([
    NodeFSP.lstat(source, { bigint: true }),
    NodeFSP.lstat(target, { bigint: true }),
  ]);
  if (copy) {
    if (
      !a.isFile() ||
      !b.isFile() ||
      !a.ino ||
      !b.ino ||
      a.dev !== b.dev ||
      a.ino === b.ino ||
      stamp(a) !== copy.source ||
      stamp(b) !== copy.saved ||
      b.nlink !== BigInt(expectedLinks ?? copy.names.length)
    )
      throw checkError("Independent backup identity changed");
  } else if (
    !((a.isFile() && b.isFile()) || (a.isSymbolicLink() && b.isSymbolicLink())) ||
    !a.ino ||
    a.ino !== b.ino ||
    a.dev !== b.dev ||
    a.nlink < 2n ||
    b.nlink < 2n
  )
    throw checkError("Ignored file has no matching retained link");
}

const fileDigest = async (file: string, before: NodeFS.BigIntStats, signal: AbortSignal) => {
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!sameSetupFile(before, await handle.stat({ bigint: true })))
      throw checkError("Backup file changed before inspection");
    const digest = NodeCrypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let remaining = before.size;
    while (remaining > 0n) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(Number(remaining), buffer.length),
        null,
      );
      if (!bytesRead) throw checkError("Incomplete independent backup");
      digest.update(buffer.subarray(0, bytesRead));
      remaining -= BigInt(bytesRead);
    }
    if (
      !sameSetupFile(before, await handle.stat({ bigint: true })) ||
      !sameSetupFile(before, await regular(file))
    )
      throw checkError("Backup file changed during inspection");
    return digest.digest("hex");
  } finally {
    await handle.close();
  }
};

const verifyContents = async (
  file: string,
  expected: string,
  copy: SavedCopy,
  signal: AbortSignal,
) => {
  const st = await regular(file);
  if (stamp(st) !== expected || (await fileDigest(file, st, signal)) !== copy.digest)
    throw checkError("Independent backup contents changed");
};

/** Names the entry that an inspection refused. One that never ran blames no entry. */
const inspected = <A>(inspection: Promise<A>, side?: "saved") =>
  inspection.catch((cause: Error & InspectedEntry) => {
    if (cause.entryPath === undefined) throw cause;
    throw new WorktreeEntryError({
      relativePath: cause.entryPath,
      onSavedCopy: side === "saved" || cause.onSavedCopy === true,
      cause,
    });
  });

const checkMetadata = async (
  root: string,
  provenance: ReadonlyMap<string, string | undefined>,
  signal: AbortSignal,
  side?: "saved",
) => {
  const names = [...provenance.keys()];
  await inspected<unknown>(
    windowsSetupHost
      ? checkWindowsWorktreeFiles(root, { targets: names, noWriters: true, signal })
      : inspectPosixMetadata(root, { files: names, provenance }, signal),
    side,
  );
};

export async function verifyCopies(
  cwd: string,
  saved: string,
  copies: readonly SavedCopy[],
  signal: AbortSignal,
  sourcePresent: (name: string) => boolean = () => true,
) {
  const seen = new Set<string>();
  const originals = new Map<string, string | undefined>();
  const retained = new Map<string, string | undefined>();
  for (const copy of copies) {
    const first = copy.names[0];
    retained.set(first, copy.provenance);
    const live = copy.names.find(sourcePresent);
    if (live) originals.set(live, copy.provenance);
    await namingEntry(first, async (at) => {
      for (const name of copy.names) {
        signal.throwIfAborted();
        at(name);
        if (seen.has(name)) throw checkError("Duplicate independent backup name");
        seen.add(name);
        const source = NodePath.join(cwd, name);
        const target = NodePath.join(saved, name);
        if (sourcePresent(name)) {
          await checkParent(source);
          at(name, "saved");
          await checkParent(target);
          at(name);
          await verifySavedPair(source, target, copy);
        } else {
          at(name, "saved");
          const st = await regular(target);
          if (stamp(st) !== copy.saved || st.nlink !== BigInt(copy.names.length))
            throw checkError("Missing retained backup alias");
        }
      }
      if (live) {
        at(live);
        await verifyContents(NodePath.join(cwd, live), copy.source, copy, signal);
      }
      at(first, "saved");
      await verifyContents(NodePath.join(saved, first), copy.saved, copy, signal);
    });
  }
  if (originals.size) await checkMetadata(cwd, originals, signal);
  if (retained.size) await checkMetadata(saved, retained, signal, "saved");
}

export type BackupGroup = {
  names: [string, ...string[]];
  inode: string;
};

export const inodeKey = (st: NodeFS.BigIntStats) => `${st.dev}/${st.ino}`;

export function createEntryBudget(maxEntries: number) {
  let total = 0;
  return {
    seed(initialCount: number): boolean {
      total = initialCount;
      return total > maxEntries;
    },
    add(childCount: number): boolean {
      total += childCount;
      return total > maxEntries;
    },
  };
}

// A failed publication can leave the backup as the only surviving version. Verify both
// versions before removing even one alias, then account for each unlink in the group.
export async function discardCopies(
  cwd: string,
  saved: string,
  copies: readonly SavedCopy[],
  signal: AbortSignal,
) {
  for (const copy of copies) {
    await verifyCopies(cwd, saved, [copy], signal);
    let remaining = copy.names.length;
    await namingEntry(copy.names[0], async (at) => {
      for (const name of copy.names) {
        at(name);
        const source = NodePath.join(cwd, name);
        const target = NodePath.join(saved, name);
        await checkParent(source);
        await checkParent(target);
        await verifySavedPair(source, target, copy, remaining);
        if (remaining === 1) {
          await verifyContents(source, copy.source, copy, signal);
          await verifyContents(target, copy.saved, copy, signal);
        }
        await NodeFSP.unlink(target);
        remaining--;
      }
    });
  }
}

const copyGroup = async (
  cwd: string,
  saved: string,
  group: BackupGroup,
  copies: SavedCopy[],
  signal: AbortSignal,
  at: AtEntry,
) => {
  const { names } = group;
  at(names[0], "saved");
  const source = NodePath.join(cwd, names[0]);
  const target = NodePath.join(saved, names[0]);
  await checkParent(target);
  at(names[0]);
  const stat = await regular(source);
  if (inodeKey(stat) !== group.inode) throw checkError("File changed before independent backup");
  const digest = await fileDigest(source, stat, signal);
  let provenance: string | undefined;
  if (windowsSetupHost) {
    await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
  } else {
    provenance = await inspected(
      inspectPosixMetadata(cwd, { files: [names[0]], copyTo: saved }, signal),
    );
  }
  at(names[0], "saved");
  const retained = await regular(target);
  at(names[0]);
  if (retained.dev !== stat.dev) throw checkError("on another filesystem", { code: "EXDEV" });
  if (
    retained.ino === stat.ino ||
    retained.nlink !== 1n ||
    retained.uid !== stat.uid ||
    retained.gid !== stat.gid ||
    retained.mode !== stat.mode ||
    retained.size !== stat.size ||
    retained.mtimeNs !== stat.mtimeNs
  )
    throw checkError("Independent file backup differs from its original");
  // Keep the rollback inventory current even if creating a later alias fails.
  const placed: [string, ...string[]] = [names[0]];
  copies.push({
    names: placed,
    source: stamp(stat),
    saved: stamp(retained),
    digest,
    ...(provenance === undefined ? {} : { provenance }),
  });
  for (const name of names.slice(1)) {
    signal.throwIfAborted();
    at(name, "saved");
    const alias = NodePath.join(saved, name);
    await checkParent(alias);
    await NodeFSP.link(target, alias);
    placed.push(name);
  }
  return Number(retained.blocks * 512n);
};

export async function preserveGroup(
  cwd: string,
  saved: string,
  group: BackupGroup,
  links: { limit: bigint; link: typeof NodeFSP.link },
  copies: SavedCopy[],
  signal: AbortSignal,
) {
  return namingEntry(group.names[0], async (at) => {
    const { names } = group;
    const original = await regular(NodePath.join(cwd, names[0]));
    if (inodeKey(original) !== group.inode) throw checkError("File changed before backup");
    // libc may report only the POSIX minimum (musl) or a generic bound (glibc).
    // On these mounts let the kernel decide and handle EMLINK as for a concurrent install.
    if (
      links.limit === 8n ||
      links.limit === 127n ||
      original.nlink + BigInt(names.length) < links.limit
    ) {
      let linked = 0;
      for (const name of names) {
        signal.throwIfAborted();
        const source = NodePath.join(cwd, name);
        const target = NodePath.join(saved, name);
        at(name, "saved");
        await checkParent(target);
        at(name);
        if (linked && inodeKey(await regular(source)) !== group.inode)
          throw checkError("File alias changed before backup");
        try {
          await links.link(source, target);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EMLINK") break;
          throw error;
        }
        await verifySavedPair(source, target);
        linked++;
      }
      if (linked === names.length) return Number(original.blocks * 512n);
      // A competing install spent the available links. Never mix live links and a snapshot.
      for (const name of names.slice(0, linked)) {
        at(name);
        const target = NodePath.join(saved, name);
        await checkParent(target);
        await verifySavedPair(NodePath.join(cwd, name), target);
        await NodeFSP.unlink(target);
      }
    }
    return copyGroup(cwd, saved, group, copies, signal, at);
  });
}
