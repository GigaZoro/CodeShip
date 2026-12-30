// @effect-diagnostics nodeBuiltinImport:off -- Setup runs before dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { checkError } from "./check-error.ts";
import { inspectPosixMetadata } from "./posix-worktree-metadata.ts";
import { filesystemIdentity, matchesFilesystemIdentity } from "./worktree-identity.ts";
import { windowsSetupHost } from "./windows-worktree-files.ts";

export const setupProofName = "t3-setup-proof-v1";
export const setupStageName = "setup-stage";
/** The private Git folder's archive of installed packages. Its work folders add to this name. */
export const idleInstallName = "t3-idle-install-v1";
export const setupMarkers = {
  running: "setup-running",
  done: "setup-done",
  failed: "setup-failed",
} as const;
export const setupEnvFiles = [".env", "infra/relay/.env"] as const;
const digestPattern = /^[a-f0-9]{64}$/;
const maxProofBytes = 128 * 1024;
// Bit positions are stored in the proof. Keep this order stable.
const cacheNames = [".cache", ".vite", ".vite-temp", ".vitest-cache", ".astro"] as const;

/** Whether build and test tools own this entry of an installed folder and can make it again. */
export const isSetupCache = (name: string) => cacheNames.some((cache) => cache === name);

type CacheSlots = Record<string, number>;
interface TreeScan {
  modules: Record<string, string>;
  cacheSlots: CacheSlots;
  additions: string[];
  portable?: { digest: string; uniqueBytes: number; peakBytes: number };
}

export const missingSetupPath = (error: unknown) => {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
  throw error;
};

export const setupFileStamp = (stat: NodeFS.BigIntStats) =>
  filesystemIdentity(stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mode, stat.size);

export const sameSetupFile = (left: NodeFS.BigIntStats, right: NodeFS.BigIntStats) =>
  left.dev === right.dev && setupFileStamp(left) === setupFileStamp(right);

// A legacy checkout stamp carries the device used in every digest when setup sealed it.
const legacyProofDevice = (checkout: string) => /^(\d+)\//.exec(checkout)?.[1];

const scan = function (
  root: string,
  modules: readonly string[],
  fs: typeof NodeFS,
  path: typeof NodePath,
  crypto: typeof import("node:crypto"),
  stagingPath: string | undefined,
  cacheNames: readonly string[],
  cacheSlots: CacheSlots | "seal" | undefined,
  windows: boolean,
  legacyDevice: bigint | undefined,
  checkError: typeof import("./check-error.ts").checkError,
  portable: "source" | "trial" | false,
): TreeScan {
  const rootDevice = fs.lstatSync(root, { bigint: true }).dev;
  const statEntry = (file: string) => {
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.dev !== rootDevice) throw checkError("Setup output crosses filesystems");
    return stat;
  };
  const validPath = (name: string) =>
    name.length > 0 &&
    !name.includes("\\") &&
    !name.includes("\uFFFD") &&
    !name.includes(":") &&
    name
      .split("/")
      .every(
        (part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git",
      );

  const sameStat = (left: NodeFS.BigIntStats, right: NodeFS.BigIntStats) =>
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.birthtimeNs === right.birthtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeNs === right.mtimeNs &&
    left.size === right.size;
  let count = 0;
  let totalBytes = 0n;
  const buffer = Buffer.allocUnsafe(windows ? 64 * 1024 : 128 * 1024);
  const hashFile = (file: string, stat: NodeFS.BigIntStats) => {
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      if (!sameStat(stat, fs.fstatSync(fd, { bigint: true })))
        throw checkError("Setup file changed before reading");
      const content = crypto.createHash("sha256");
      let remaining = Number(stat.size);
      while (remaining > 0) {
        const read = fs.readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
        if (read === 0) throw checkError("Setup file was truncated while reading");
        content.update(buffer.subarray(0, read));
        remaining -= read;
      }
      if (
        !sameStat(stat, fs.fstatSync(fd, { bigint: true })) ||
        !sameStat(stat, fs.lstatSync(file, { bigint: true }))
      )
        throw checkError("Setup file changed while reading");
      return content.digest("hex");
    } finally {
      fs.closeSync(fd);
    }
  };

  // NTFS hardlink aliases change a file's change time without touching its bytes, so a changed
  // stamp is settled by a second identical read instead of refused.
  const hashWindowsFile = (file: string, stat: NodeFS.BigIntStats) => {
    const fd = fs.openSync(file, "r");
    try {
      const snapshot = () => {
        const current = fs.fstatSync(fd, { bigint: true });
        if (
          !current.isFile() ||
          current.dev !== stat.dev ||
          current.ino !== stat.ino ||
          current.birthtimeNs !== stat.birthtimeNs ||
          current.mtimeNs !== stat.mtimeNs ||
          current.size !== stat.size
        )
          throw checkError("Setup file changed while reading");
        return current.ctimeNs;
      };
      const readBytes = () => {
        const hash = crypto.createHash("sha256");
        let position = 0;
        while (true) {
          const bytes = fs.readSync(fd, buffer, { position });
          if (bytes === 0) break;
          position += bytes;
          if (BigInt(position) > stat.size) throw checkError("Setup file grew while reading");
          hash.update(buffer.subarray(0, bytes));
        }
        if (BigInt(position) !== stat.size) throw checkError("Setup file shrank while reading");
        return hash.digest("hex");
      };
      const before = snapshot();
      const digest = readBytes();
      const after = snapshot();
      if (stat.ctimeNs !== before || before !== after) {
        if (readBytes() !== digest || snapshot() !== after)
          throw checkError("Setup file changed while reading");
      }
      const present = fs.lstatSync(file, { bigint: true });
      if (
        !present.isFile() ||
        present.dev !== stat.dev ||
        present.ino !== stat.ino ||
        present.birthtimeNs !== stat.birthtimeNs ||
        present.mtimeNs !== stat.mtimeNs ||
        present.size !== stat.size
      )
        throw checkError("Setup file was replaced while reading");
      return digest;
    } finally {
      fs.closeSync(fd);
    }
  };

  const results: TreeScan = { modules: {}, cacheSlots: {}, additions: [] };
  const replay = portable ? crypto.createHash("sha256") : undefined;
  const aliases = new Map<bigint, { first: string; remaining: bigint }>();
  let uniqueBytes = 0;
  let peakBytes = 0;
  let reversible = true;
  for (const name of modules) {
    if (!validPath(name) || !/(^|\/)node_modules$/.test(name))
      throw checkError("Invalid setup output path");
    const base = path.join(root, name);
    let parent = root;
    for (const segment of name.split("/").slice(0, -1)) {
      parent = path.join(parent, segment);
      if (!statEntry(parent).isDirectory())
        throw checkError("Setup output has a redirected parent");
    }
    const tree = crypto.createHash("sha256");
    const pending: Array<string | { file: string; stat: NodeFS.BigIntStats }> = [""];
    let slots = cacheSlots === "seal" ? 0 : (cacheSlots?.[name] ?? 0);
    while (pending.length) {
      const relative = pending.pop()!;
      if (typeof relative !== "string") {
        if (!sameStat(relative.stat, fs.lstatSync(relative.file, { bigint: true })))
          throw checkError("Setup directory changed while scanning");
        continue;
      }
      const file = path.join(base, relative);
      const stat = statEntry(file);
      if (stat.ino === 0n || stat.ctimeNs <= 0n)
        throw checkError("Setup entry has no filesystem change stamp");
      // NTFS reports no POSIX owner or mode, and its change time moves with hardlink aliases.
      const stamp = windows
        ? [stat.ino, stat.birthtimeNs]
        : [stat.ino, stat.mode, stat.uid, stat.gid, stat.birthtimeNs];
      if (legacyDevice !== undefined) stamp.unshift(legacyDevice);
      // A root's immediate child list is sealed by the digest. Root times and size can
      // change when a reserved cache is added or when setup publishes the root by rename.
      if (!cacheSlots || relative !== "") stamp.push(stat.mtimeNs, stat.size);
      if (!windows && relative !== "" && (!cacheSlots || !stat.isFile())) stamp.push(stat.ctimeNs);
      let link = "";
      if (stat.isDirectory()) {
        const children = fs.readdirSync(file).sort();
        if (cacheSlots) pending.push({ file, stat });
        if (relative === "" && cacheSlots === "seal") {
          for (const [index, cache] of cacheNames.entries()) {
            if (!children.includes(cache)) slots |= 1 << index;
          }
        }
        for (const child of children) {
          const index = relative === "" && slots !== 0 ? cacheNames.indexOf(child) : -1;
          if (index >= 0 && (slots & (1 << index)) !== 0) {
            const extra = statEntry(path.join(file, child));
            if (!extra.isDirectory() || extra.ino === 0n || extra.ctimeNs <= 0n)
              throw checkError("Uninspectable setup cache");
            results.additions.push(name + "/" + child);
            continue;
          }
          if (!validPath(child)) throw checkError("Uninspectable setup entry");
          pending.push(relative === "" ? child : relative + "/" + child);
        }
      } else if (relative === "") {
        throw checkError("Setup output root is not a directory");
      } else if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(file, { encoding: "buffer" });
        if (portable) {
          const value = target.toString("utf8");
          const escapes = (candidate: string) => {
            const relative = path.relative(root, candidate);
            return (
              relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)
            );
          };
          if (
            path.isAbsolute(value) ||
            value.includes("\uFFFD") ||
            escapes(path.resolve(path.dirname(file), value))
          )
            reversible = false;
          else if (portable === "source") {
            try {
              if (escapes(fs.realpathSync.native(file))) reversible = false;
            } catch {
              reversible = false;
            }
          }
        }
        if (windows && !stagingPath) {
          const relativeTarget = path.relative(root, fs.realpathSync.native(file));
          if (
            relativeTarget === ".." ||
            relativeTarget.startsWith(".." + path.sep) ||
            path.isAbsolute(relativeTarget)
          )
            throw checkError("Dependency links outside the worktree");
        }
        if (stagingPath) {
          const value = target.toString("utf8");
          if (path.isAbsolute(value)) {
            const resolved = path.resolve(value);
            if (resolved === stagingPath || resolved.startsWith(stagingPath + path.sep))
              throw checkError("Dependency links to the private setup checkout");
          }
        }
        if (cacheSlots && !sameStat(stat, fs.lstatSync(file, { bigint: true })))
          throw checkError("Setup link changed while scanning");
        link = target.toString("base64");
      } else if (!stat.isFile()) {
        throw checkError("Setup output contains a special file");
      } else if (cacheSlots || windows) {
        // pnpm can add and remove store aliases at any time, changing a file's ctime.
        totalBytes += stat.size;
        if (stat.size > 512n * 1024n ** 2n || totalBytes > 16n * 1024n ** 3n)
          throw checkError("Setup output exceeds content scan limit");
        if (windows) link = hashWindowsFile(file, stat);
        else link = hashFile(file, stat);
      }
      tree.update(JSON.stringify([relative, stamp.join("/"), link]));
      if (replay) {
        const key = name + "/" + relative;
        const alias = aliases.get(stat.ino);
        if (stat.isFile() && stat.nlink > 1n) {
          if (alias) alias.remaining--;
          else aliases.set(stat.ino, { first: key, remaining: stat.nlink - 1n });
        }
        if (!alias && stat.isFile()) uniqueBytes += Number(stat.blocks * 512n);
        peakBytes += 4096 + (stat.isFile() && !alias ? Number(stat.size) : 0);
        if (
          (stat.mode & 0o7000n) !== 0n ||
          (stat.isSymbolicLink() && stat.nlink !== 1n) ||
          // Nothing can be moved out of or deleted from such a folder.
          (stat.isDirectory() && (stat.mode & 0o700n) !== 0o700n)
        )
          reversible = false;
        replay.update(
          JSON.stringify([
            key,
            Number(stat.mode),
            Number(stat.uid),
            Number(stat.gid),
            alias?.first,
            link,
          ]),
        );
      }
      count++;
      if (count + pending.length > 2_000_000) throw checkError("Setup output exceeds entry limit");
    }
    results.modules[name] = tree.digest("hex");
    results.cacheSlots[name] = slots;
  }
  if (replay && reversible && [...aliases.values()].every((alias) => alias.remaining === 0n))
    results.portable = { digest: replay.digest("hex"), uniqueBytes, peakBytes };
  return results;
};

const scanSetupTrees = (
  root: string,
  modules: readonly string[],
  signal?: AbortSignal,
  stagingPath?: string,
  cacheSlots?: CacheSlots | "seal",
  legacyDevice?: string,
  portable: "source" | "trial" | false = false,
) =>
  new Promise<TreeScan>((resolve, reject) => {
    signal?.throwIfAborted();
    // Keep synchronous filesystem calls off the event loop, including in the single-file CLI.
    const worker = new NodeWorkerThreads.Worker(
      `
        const { parentPort, workerData } = require("node:worker_threads");
        const scan = (${scan.toString()});
        parentPort.postMessage(scan(workerData.root, workerData.modules, require("node:fs"), require("node:path"), require("node:crypto"), workerData.stagingPath, workerData.cacheNames, workerData.cacheSlots, workerData.windows, workerData.legacyDevice, (${checkError.toString()}), workerData.portable));
      `,
      {
        eval: true,
        execArgv: [],
        workerData: {
          root,
          modules,
          stagingPath,
          cacheNames,
          cacheSlots,
          windows: windowsSetupHost,
          legacyDevice: legacyDevice === undefined ? undefined : BigInt(legacyDevice),
          portable,
        },
      },
    );
    // The caller may move or remove these trees next, so an abort settles once the worker has exited
    // and released its open file.
    const abort = () => void worker.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      signal?.removeEventListener("abort", abort);
      reject(
        signal?.aborted
          ? signal.reason
          : checkError(`Setup proof scanner exited without a result (${code})`),
      );
    });
  });

const reservedCaches = (mask: number) =>
  cacheNames.filter((_, index) => (mask & (1 << index)) !== 0);

export const setupCacheRoots = (slots: CacheSlots) =>
  Object.entries(slots).flatMap(([name, mask]) =>
    reservedCaches(mask).map((cache) => name + "/" + cache),
  );

const inspectModuleMetadata = (
  root: string,
  slots: CacheSlots,
  signal: AbortSignal,
  legacyDevice?: string,
) =>
  inspectPosixMetadata(
    root,
    {
      modules: Object.fromEntries(
        Object.entries(slots).map(([name, mask]) => [name, reservedCaches(mask)]),
      ),
    },
    signal,
    legacyDevice,
  );

export const sealSetupMarkers = async (
  cwd: string,
  marker: "setup-running" | "setup-done",
  signal: AbortSignal,
) => (windowsSetupHost ? undefined : inspectPosixMetadata(cwd, { marker }, signal));

export const sealSetupTrees = async (
  root: string,
  modules: readonly string[],
  signal: AbortSignal,
  stagingPath?: string,
) => {
  const sealed = await scanSetupTrees(root, modules, signal, stagingPath, "seal");
  // Missing module metadata only withholds release evidence, so a slow inspection keeps the seal.
  const withoutTimedOutMetadata = (error: unknown) => {
    if (!signal.aborted && error instanceof Error && error.name === "TimeoutError")
      return undefined;
    throw error;
  };
  return {
    modules: sealed.modules,
    cacheSlots: sealed.cacheSlots,
    ...(!windowsSetupHost
      ? {
          posixMetadataV1: await inspectModuleMetadata(root, sealed.cacheSlots, signal).catch(
            withoutTimedOutMetadata,
          ),
        }
      : {}),
  };
};

// An offline copy must reproduce the bytes, modes, link targets and hard link groups.
// Only links entirely inside these roots can be reconstructed independently.
export const inspectInstallCopy = async (
  root: string,
  proof: SetupProof,
  signal: AbortSignal,
  original: boolean | "detached",
) => {
  const names = Object.keys(proof.modules);
  const current = await scanSetupTrees(
    root,
    names,
    signal,
    undefined,
    "seal",
    undefined,
    original === true ? "source" : "trial",
  );
  if (!current.portable) return null;
  if (
    original &&
    (!proof.posixMetadataV1 ||
      !names.every((name) => current.modules[name] === proof.modules[name]) ||
      (await inspectModuleMetadata(root, current.cacheSlots, signal)) !== proof.posixMetadataV1)
  )
    return null;
  return current.portable;
};

export const setupEnvTarget = async (projectRoot: string, name: string) => {
  const source = NodePath.join(projectRoot, name);
  if (
    (await NodeFSP.realpath(NodePath.dirname(source)).catch(() => null)) !==
    NodePath.dirname(source)
  )
    return undefined;
  return (await NodeFSP.lstat(source).catch(missingSetupPath))?.isFile() ? source : undefined;
};

export const setupLinkParent = async (cwd: string, name: string, rootDevice: bigint) => {
  let parent = cwd;
  for (const segment of name.split("/").slice(0, -1)) {
    parent = NodePath.join(parent, segment);
    const stat = await NodeFSP.lstat(parent, { bigint: true }).catch(missingSetupPath);
    if (!stat?.isDirectory() || stat.dev !== rootDevice) return false;
  }
  return (await NodeFSP.realpath(parent)) === parent;
};

export interface SetupProof {
  readonly root: string;
  readonly checkout: string;
  readonly head: string;
  readonly marker: string;
  readonly modules: Record<string, string>;
  readonly cacheSlots?: CacheSlots;
  // Missing on legacy receipts and when this filesystem could not supply release evidence.
  readonly posixMetadataV1?: string | undefined;
  readonly markerMetadataV1?: string | undefined;
  // Setup installed these files in place, so no sealed copy vouches for them. The receipt only
  // lets a retry tell untouched output from changed files.
  readonly inPlace?: true;
  readonly links: ReadonlyArray<{ readonly name: string; readonly stamp: string }>;
}

const stampPattern = /^(?:v2|\d+)\/[1-9]\d*(?:\/\d+){4}$/;
const markerPattern = /^[a-f0-9-]{36}\n$/;
const modulePathPattern = /^(?:[a-z0-9_-]+\/)*node_modules$/i;

/** Whether `value` has the shape setup writes. It says nothing about the checkout it came from. */
export const isSetupProof = (value: unknown): value is SetupProof => {
  const proof = value as SetupProof | null | undefined;
  return (
    typeof proof?.root === "string" &&
    typeof proof.checkout === "string" &&
    stampPattern.test(proof.checkout) &&
    typeof proof.head === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(proof.head) &&
    typeof proof.marker === "string" &&
    markerPattern.test(proof.marker) &&
    (proof.inPlace === undefined || proof.inPlace === true) &&
    [proof.posixMetadataV1, proof.markerMetadataV1].every(
      (digest) =>
        digest === undefined || (typeof digest === "string" && digestPattern.test(digest)),
    ) &&
    !!proof.modules &&
    typeof proof.modules === "object" &&
    Object.hasOwn(proof.modules, "node_modules") &&
    Object.entries(proof.modules).every(
      ([name, digest]) =>
        modulePathPattern.test(name) && typeof digest === "string" && digestPattern.test(digest),
    ) &&
    (proof.cacheSlots === undefined ||
      (!!proof.cacheSlots &&
        Object.keys(proof.cacheSlots).length === Object.keys(proof.modules).length &&
        Object.keys(proof.modules).every((name) => {
          const slots = proof.cacheSlots?.[name];
          return (
            typeof slots === "number" &&
            Number.isInteger(slots) &&
            slots >= 0 &&
            slots < 1 << cacheNames.length
          );
        }))) &&
    Array.isArray(proof.links) &&
    proof.links.length <= setupEnvFiles.length &&
    new Set(proof.links.map((link) => link?.name)).size === proof.links.length &&
    proof.links.every(
      (link) =>
        typeof link?.stamp === "string" &&
        stampPattern.test(link.stamp) &&
        legacyProofDevice(link.stamp) === legacyProofDevice(proof.checkout) &&
        setupEnvFiles.some((candidate) => candidate === link.name),
    )
  );
};

export const readSetupProof = async (admin: string, projectRoot: string, cwd: string) => {
  const file = NodePath.join(admin, setupProofName);
  const stat = await NodeFSP.lstat(file, { bigint: true }).catch(missingSetupPath);
  if (!stat) return null;
  const [directory, checkout, root] = await Promise.all([
    NodeFSP.lstat(admin, { bigint: true }),
    NodeFSP.lstat(NodePath.join(cwd, ".git"), { bigint: true }),
    NodeFSP.lstat(cwd, { bigint: true }),
  ]);
  if (
    !directory.isDirectory() ||
    !root.isDirectory() ||
    !checkout.isFile() ||
    directory.dev !== root.dev ||
    stat.dev !== root.dev ||
    checkout.dev !== root.dev ||
    !stat.isFile() ||
    stat.ino === 0n ||
    stat.nlink !== 1n ||
    stat.size > maxProofBytes ||
    (!windowsSetupHost && ((stat.mode & 0o077n) !== 0n || stat.uid !== directory.uid))
  )
    throw checkError("Unrecognized setup proof");
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  let proof: unknown;
  try {
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (
      BigInt(bytesRead) !== stat.size ||
      !sameSetupFile(await handle.stat({ bigint: true }), stat)
    )
      throw checkError("Setup proof changed while reading");
    proof = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await handle.close();
  }
  if (
    !isSetupProof(proof) ||
    proof.root !== projectRoot ||
    !matchesFilesystemIdentity(setupFileStamp(checkout), proof.checkout)
  )
    throw checkError("Unrecognized setup proof");
  return proof;
};

const setupProofBody = (proof: SetupProof) => {
  const body = JSON.stringify(proof);
  if (Buffer.byteLength(body) > maxProofBytes) throw checkError("Setup proof exceeds size limit");
  return body;
};

export const writeSetupProof = async (admin: string, stagingFile: string, proof: SetupProof) => {
  await NodeFSP.writeFile(stagingFile, setupProofBody(proof), { flag: "wx", mode: 0o600 });
  const destination = NodePath.join(admin, setupProofName);
  if (await NodeFSP.lstat(destination).catch(missingSetupPath))
    throw checkError("Setup proof already exists");
  await NodeFSP.rename(stagingFile, destination);
};

/** Safe to repeat after a crash at any point: `stagingFile` may be left over from the last attempt. */
export const replaceSetupProof = async (admin: string, stagingFile: string, proof: SetupProof) => {
  await NodeFSP.writeFile(stagingFile, setupProofBody(proof), { mode: 0o600, flush: true });
  await NodeFSP.rename(stagingFile, NodePath.join(admin, setupProofName));
};

export const hasSetupOnlyStatus = (proof: SetupProof, status: string) => {
  const paths = new Set([
    ".t3",
    ".t3/setup-done",
    ...Object.keys(proof.modules),
    ...proof.links.map((link) => link.name),
  ]);
  return status
    .split("\0")
    .every(
      (record) =>
        record === "" ||
        (record.startsWith("!! ") && paths.has(record.slice(3).replace(/\/$/, ""))),
    );
};

const inspectSetupFiles = async (
  proof: SetupProof,
  cwd: string,
  signal: AbortSignal,
  expectAbsentModules = false,
) => {
  const rootDevice = (await NodeFSP.lstat(cwd, { bigint: true })).dev;
  const legacyDevice = legacyProofDevice(proof.checkout);
  for (const { name, stamp } of proof.links) {
    const source = await setupEnvTarget(proof.root, name);
    const target = NodePath.join(cwd, name);
    if (!source || !(await setupLinkParent(cwd, name, rootDevice))) return null;
    const link = await NodeFSP.lstat(target, { bigint: true });
    if (
      !link.isSymbolicLink() ||
      link.dev !== rootDevice ||
      !matchesFilesystemIdentity(setupFileStamp(link), stamp) ||
      (await NodeFSP.readlink(target)) !== source
    )
      return null;
  }
  const modules = Object.keys(proof.modules);
  if (expectAbsentModules) {
    // Idle cleanup removes entire dependency roots. Git can hide a recreated root, so
    // verify every parent and the leaf itself, including dangling links.
    for (const name of modules) {
      signal.throwIfAborted();
      if (
        !(await setupLinkParent(cwd, name, rootDevice)) ||
        (await NodeFSP.lstat(NodePath.join(cwd, name)).catch(missingSetupPath))
      )
        return null;
    }
    return [];
  }
  const current = await scanSetupTrees(
    cwd,
    modules,
    signal,
    undefined,
    proof.cacheSlots,
    legacyDevice,
  );
  if (!modules.every((name) => current.modules[name] === proof.modules[name])) return null;
  if (
    !windowsSetupHost &&
    proof.posixMetadataV1 !== undefined &&
    (await inspectModuleMetadata(cwd, current.cacheSlots, signal, legacyDevice)) !==
      proof.posixMetadataV1
  )
    return null;
  return current.additions.sort();
};

export const matchesSetupFiles = async (proof: SetupProof, cwd: string, signal: AbortSignal) =>
  (await inspectSetupFiles(proof, cwd, signal))?.length === 0;

export const hasSetupDone = async (marker: string, expected: string, rootDevice: bigint) => {
  const stat = await NodeFSP.lstat(marker, { bigint: true }).catch(missingSetupPath);
  return (
    stat?.isFile() === true &&
    stat.dev === rootDevice &&
    stat.nlink === 1n &&
    stat.size === BigInt(expected.length) &&
    (await NodeFSP.readFile(marker, "utf8")) === expected
  );
};

// Returned cache roots must be preserved and revalidated by the release caller.
export const inspectSetupProof = async (
  proof: SetupProof,
  cwd: string,
  status: string,
  signal: AbortSignal,
  purpose?: "release",
): Promise<readonly string[] | "absent" | null> => {
  if (proof.inPlace || !hasSetupOnlyStatus(proof, status)) return null;
  const markerDir = NodePath.join(cwd, ".t3");
  const rootDevice = (await NodeFSP.lstat(cwd, { bigint: true })).dev;
  const directory = await NodeFSP.lstat(markerDir, { bigint: true });
  if (!directory.isDirectory() || directory.dev !== rootDevice) return null;
  const markers = await NodeFSP.readdir(markerDir);
  if (
    markers.length !== 1 ||
    markers[0] !== "setup-done" ||
    !(await hasSetupDone(NodePath.join(markerDir, "setup-done"), proof.marker, rootDevice))
  )
    return null;
  if (
    !windowsSetupHost &&
    (!proof.cacheSlots ||
      !proof.posixMetadataV1 ||
      !proof.markerMetadataV1 ||
      (await inspectPosixMetadata(
        cwd,
        { marker: "setup-done" },
        signal,
        legacyProofDevice(proof.checkout),
      )) !== proof.markerMetadataV1)
  )
    return null;
  // Only release may accept a verified marker without an installation. Setup
  // retries must reinstall the dependencies, and a partial installation stays held.
  const entries = status.split("\0").filter(Boolean);
  const isMarker = (entry: string) => entry === "!! .t3/" || entry === "!! .t3/setup-done";
  const markerOnly =
    purpose === "release" &&
    proof.cacheSlots !== undefined &&
    entries.some(isMarker) &&
    entries.every(
      (entry) => isMarker(entry) || proof.links.some((link) => entry === "!! " + link.name),
    );
  const additions = await inspectSetupFiles(proof, cwd, signal, markerOnly);
  return additions && markerOnly ? "absent" : additions;
};

export const matchesSetupProof = async (
  proof: SetupProof,
  cwd: string,
  status: string,
  signal: AbortSignal,
) => (await inspectSetupProof(proof, cwd, status, signal))?.length === 0;
