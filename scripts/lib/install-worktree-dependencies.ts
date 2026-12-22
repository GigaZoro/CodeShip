// @effect-diagnostics nodeBuiltinImport:off -- Setup runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import {
  checkWindowsWorktreeFiles,
  removeWindowsDependencyStage,
  WindowsWorktreeInspectionError,
  windowsSetupHost,
} from "./windows-worktree-files.ts";
import { SETUP_STEP_LIMIT_MS, setupStep, setupStepSignal } from "./worktree-setup-progress.ts";
import {
  missingSetupPath,
  sealSetupTrees,
  readSetupProof,
  writeSetupProof,
  inspectInstallCopy,
  sameSetupFile,
  setupProofName,
  setupLinkParent,
  matchesSetupProof,
  matchesSetupFiles,
  inspectSetupProof,
} from "./worktree-setup-proof.ts";

const GIT_OUTPUT_LIMIT = 8 * 1024 * 1024;
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_LIMIT,
  }).trimEnd();

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
// Writing the private copy's tree can take minutes; a synchronous call would hold the heartbeat
// and the cancel handler until it returned.
const gitStep = async (cwd: string, ...args: string[]) => {
  const signal = setupStepSignal();
  await execFile("git", args, { cwd, maxBuffer: GIT_OUTPUT_LIMIT, signal }).catch(
    (error: unknown) => {
      throw signal.aborted ? signal.reason : error;
    },
  );
};

const setupStatusArgs = (paths: string[]) => [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "status",
  "--porcelain=v1",
  "-z",
  "--ignored=matching",
  "--untracked-files=all",
  ...(paths.length ? ["--", ...paths] : []),
];
export const setupStatus = (cwd: string, ...paths: string[]) => git(cwd, ...setupStatusArgs(paths));

// Server cleanup and tools wake must not block the event loop on Git or fetch missing objects.
const readGit = async (cwd: string, ...args: string[]) => {
  const result = await execFile(
    "git",
    [
      "--no-replace-objects",
      "--no-optional-locks",
      "-c",
      "protocol.allow=never",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    { cwd, maxBuffer: GIT_OUTPUT_LIMIT, timeout: 30_000 },
  );
  return result.stdout.trimEnd();
};
const readSetupStatus = (cwd: string, ...paths: string[]) =>
  readGit(cwd, ...setupStatusArgs(paths));

export const hasSetupEntry = async (file: string) =>
  (await NodeFSP.lstat(file).catch(missingSetupPath)) !== undefined;

const lifecycle = [
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
];

export const setupCheckout = async (worktree: string, project: string) => {
  const admin = await NodeFSP.realpath(await readGit(worktree, "rev-parse", "--absolute-git-dir"));
  const common = await NodeFSP.realpath(
    await readGit(project, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  if (
    NodePath.dirname(admin) !== NodePath.join(common, "worktrees") ||
    (await NodeFSP.realpath(await readGit(project, "rev-parse", "--absolute-git-dir"))) !==
      common ||
    (await NodeFSP.realpath(await readGit(project, "rev-parse", "--show-toplevel"))) !== project ||
    (await NodeFSP.stat(worktree)).dev !== (await NodeFSP.stat(admin)).dev
  )
    return null;
  const head = await readGit(worktree, "rev-parse", "--verify", "HEAD");
  return { admin, head };
};

const cleanSetupInputs = (status: string) =>
  status
    .split("\0")
    .every(
      (record) =>
        record === "" ||
        record === "!! .t3/" ||
        /^!! \.t3\/setup-(?:running|done|stage\/|owner-[1-9]\d*)$/.test(record),
    );

const onlyAttemptMarkers = async (staging: string, owner: string, ownStage: boolean) => {
  const paths = await NodeFSP.readdir(NodePath.dirname(staging));
  return paths.every(
    (name) =>
      name === "setup-running" ||
      (windowsSetupHost ? name === owner : /^setup-owner-[1-9]\d*$/.test(name)) ||
      (ownStage && name === NodePath.basename(staging)),
  );
};

const stillAbsent = async (cwd: string, name: string) => {
  const dest = NodePath.join(cwd, name);
  return (
    (await NodeFSP.realpath(NodePath.dirname(dest))) === NodePath.dirname(dest) &&
    !(await hasSetupEntry(dest))
  );
};

const readJson = async (file: string): Promise<unknown> =>
  JSON.parse(await NodeFSP.readFile(file, "utf8"));

const relativeInside = (root: string, target: string) => {
  const relative = NodePath.relative(root, target);
  return relative === ".." ||
    relative.startsWith(".." + NodePath.sep) ||
    NodePath.isAbsolute(relative)
    ? undefined
    : relative;
};

const windowsLocalPath = (value: string) => value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");

const windowsStagedPath = async (staged: string, value: string) => {
  const absolute = windowsLocalPath(value);
  if (!NodePath.isAbsolute(absolute)) return undefined;
  const normalized = NodePath.normalize(absolute);
  const resolved = await NodeFSP.realpath(normalized).catch(missingSetupPath);
  if (resolved !== undefined) return relativeInside(staged, resolved);
  const parent = NodePath.dirname(normalized);
  if (parent === normalized) return undefined;
  const resolvedParent = await NodeFSP.realpath(parent).catch(missingSetupPath);
  return resolvedParent === undefined
    ? relativeInside(staged, normalized)
    : relativeInside(staged, NodePath.join(resolvedParent, NodePath.basename(normalized)));
};

const workspaceManifests = async (cwd: string, tracked: readonly string[]) => {
  const source = await NodeFSP.readFile(NodePath.join(cwd, "pnpm-workspace.yaml"), "utf8").catch(
    missingSetupPath,
  );
  const lines = source?.match(/^packages:\r?\n((?:  - [^\r\n]+\r?\n)+)(?=\r?\n|[^ \t]|$)/m)?.[1];
  if (!lines) return null;
  const patterns = lines
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.slice(4));
  if (!patterns.every((pattern) => /^[a-z0-9-]+(?:\/\*)?$/.test(pattern))) return null;
  const folders = patterns.map((pattern) => pattern.split("/"));
  return tracked.filter((name) => {
    if (name === "package.json") return true;
    if (!name.endsWith("/package.json")) return false;
    const parts = name.split("/").slice(0, -1);
    return folders.some(
      (folder) =>
        folder.length === parts.length &&
        folder.every((part, index) => part === "*" || parts[index] === part),
    );
  });
};

const workspaceModuleRoots = (manifests: readonly string[]) =>
  new Set([
    "node_modules",
    ...manifests
      .filter((name) => name !== "package.json")
      .map((name) => name.slice(0, -"package.json".length) + "node_modules"),
  ]);

const localWorkspaceManifests = async (cwd: string) => {
  const files = (await readGit(cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"))
    .split("\0")
    .filter(Boolean);
  return workspaceManifests(cwd, files);
};

const localInstallOverrides = [".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs", ".pnpmfile.js"];
const installManifests = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];

export const windowsInstallInputsUnchanged = async (cwd: string, head: string) => {
  const manifests = await localWorkspaceManifests(cwd);
  if (!manifests) return false;
  const trackedInputs = [
    ...[...installManifests, ...localInstallOverrides].map((name) => `:(glob)**/${name}`),
    ":(glob)patches/**",
    ":(glob)**/*.tgz",
  ];
  if (
    (await readGit(cwd, "ls-files", "-v", "-z", "--", ...trackedInputs))
      .split("\0")
      .some((entry) => entry && !entry.startsWith("H "))
  )
    return false;
  if (
    await readGit(
      cwd,
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "diff",
      "--no-textconv",
      "--no-ext-diff",
      "--name-only",
      "-z",
      head,
      "--",
      ...trackedInputs,
    )
  )
    return false;
  const workspaceFolders = new Set([
    ".",
    ...manifests.map((name) => name.slice(0, -"package.json".length)),
  ]);
  const possibleInputs = [...workspaceFolders].flatMap((folder) =>
    [...installManifests, ...localInstallOverrides].map((name) =>
      NodePath.posix.join(folder, name),
    ),
  );
  return (await readSetupStatus(cwd, ...possibleInputs, "patches", "apps/mobile/deps")) === "";
};

export const windowsInstallTargetsSafe = async (cwd: string, verified: ReadonlySet<string>) => {
  const manifests = await localWorkspaceManifests(cwd);
  if (!manifests) return false;
  for (const name of workspaceModuleRoots(manifests)) {
    const target = NodePath.join(cwd, name);
    const parent = NodePath.dirname(target);
    const realParent = await NodeFSP.realpath(parent).catch(missingSetupPath);
    if (realParent === undefined) continue;
    if (realParent !== parent || (!verified.has(name) && (await hasSetupEntry(target))))
      return false;
  }
  return true;
};

export const inspectWindowsInPlaceModules = async (cwd: string) => {
  const manifests = await localWorkspaceManifests(cwd);
  if (!manifests) return null;
  const modules: string[] = [];
  for (const name of workspaceModuleRoots(manifests)) {
    const entry = await NodeFSP.lstat(NodePath.join(cwd, name)).catch(missingSetupPath);
    if (!entry) continue;
    if (!entry.isDirectory()) return null;
    modules.push(name);
  }
  if (!modules.includes("node_modules")) return null;
  setupStep("Checking the installed dependencies");
  // The in-place install already published these files and only their proof makes them releasable,
  // so a cancelled setup still finishes this check.
  const signal = AbortSignal.timeout(SETUP_STEP_LIMIT_MS);
  await checkWindowsWorktreeFiles(cwd, { modules, targets: modules, signal });
  return sealSetupTrees(cwd, modules, signal);
};

const canRunPreparePrivately = async (cwd: string, manifests: readonly string[]) => {
  for (const manifest of manifests) {
    const data = (await readJson(NodePath.join(cwd, manifest))) as {
      scripts?: Record<string, unknown>;
    };
    if (lifecycle.some((name) => data.scripts?.[name] !== undefined)) return false;
  }
  return true;
};

const relocatePnpmState = async (staged: string, worktree: string) => {
  const modules = NodePath.join(staged, "node_modules");
  const canonicalStage = windowsSetupHost ? await NodeFSP.realpath(staged) : staged;
  const movePath = async (value: string) => {
    if (windowsSetupHost) {
      const relative = await windowsStagedPath(canonicalStage, value);
      return relative === undefined ? undefined : NodePath.join(worktree, relative);
    }
    return value === staged || value.startsWith(staged + NodePath.sep)
      ? worktree + value.slice(staged.length)
      : value;
  };
  const windowsPathSpelling = (value: string) =>
    value.replaceAll("\\\\", "\\").replaceAll("\\", "/").toLowerCase();
  const stageSpellings = [staged, canonicalStage].map(windowsPathSpelling);
  const includesStage = (value: string) => {
    if (!windowsSetupHost) return value.includes(staged);
    const normalized = windowsPathSpelling(value);
    return stageSpellings.some((spelling) => normalized.includes(spelling));
  };
  const modulesPath = NodePath.join(modules, ".modules.yaml");
  if (windowsSetupHost && !(await NodeFSP.lstat(modulesPath)).isFile()) return false;
  const rawLayout = await NodeFSP.readFile(modulesPath, "utf8");
  const layout = JSON.parse(rawLayout) as { virtualStoreDir?: string; nodeLinker?: string };
  if (
    (layout.virtualStoreDir !== undefined && layout.virtualStoreDir !== ".pnpm") ||
    (layout.nodeLinker !== undefined && layout.nodeLinker !== "isolated") ||
    includesStage(rawLayout)
  )
    return false;

  const lockPath = NodePath.join(modules, ".pnpm", "lock.yaml");
  const lock = await NodeFSP.lstat(lockPath).catch(missingSetupPath);
  if (
    lock &&
    (!lock.isFile() ||
      lock.size > 8 * 1024 * 1024 ||
      includesStage(await NodeFSP.readFile(lockPath, "utf8")))
  )
    return false;

  const statePath = NodePath.join(modules, ".pnpm-workspace-state-v1.json");
  if (await hasSetupEntry(statePath)) {
    const stat = await NodeFSP.lstat(statePath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const state = (await readJson(statePath)) as {
      projects: Record<string, unknown>;
      pnpmfiles: string[];
    };
    if (!state.projects || !Array.isArray(state.pnpmfiles)) return false;
    const projects = new Map<string, unknown>();
    for (const [name, entry] of Object.entries(state.projects)) {
      const destination = await movePath(name);
      if (destination === undefined || projects.has(destination)) return false;
      projects.set(destination, entry);
    }
    const pnpmfiles = await Promise.all(state.pnpmfiles.map(movePath));
    if (pnpmfiles.includes(undefined)) return false;
    const relocated = JSON.stringify({
      ...state,
      projects: Object.fromEntries(projects),
      pnpmfiles,
    });
    if (includesStage(relocated)) return false;
    await NodeFSP.writeFile(statePath, relocated);
  }
  return true;
};

const relocateWindowsDependencyLinks = async (
  staged: string,
  worktree: string,
  modules: readonly string[],
) => {
  const canonicalStage = await NodeFSP.realpath(staged);
  // Resolve every target before replacing any link. pnpm can point one junction at another.
  const links: Array<{ file: string; target: string; kind: "junction" | "file" }> = [];
  const pending = modules.map((name) => NodePath.join(staged, name));
  while (pending.length) {
    const file = pending.pop()!;
    const stat = await NodeFSP.lstat(file);
    if (stat.isDirectory()) {
      for (const child of await NodeFSP.readdir(file)) pending.push(NodePath.join(file, child));
    } else if (stat.isSymbolicLink()) {
      const target = windowsLocalPath(await NodeFSP.readlink(file));
      const relative = await windowsStagedPath(
        canonicalStage,
        NodePath.resolve(NodePath.dirname(file), target),
      );
      const resolved = await NodeFSP.realpath(file).catch(missingSetupPath);
      if (
        relative === undefined ||
        !resolved ||
        relativeInside(canonicalStage, resolved) === undefined
      )
        return false;
      if (NodePath.isAbsolute(target)) {
        links.push({
          file,
          target: NodePath.join(worktree, relative),
          kind: (await NodeFSP.stat(file)).isDirectory() ? "junction" : "file",
        });
      }
    }
  }
  for (const { file, target, kind } of links) {
    await NodeFSP.unlink(file);
    await NodeFSP.symlink(target, file, kind);
  }
  return true;
};

export const installWorktreeDependencies = async (
  worktree: string,
  head: string,
  staging: string,
  owner: string,
  install: (cwd: string) => Promise<void>,
  deferCleanup?: (stage: { ino: bigint; birthtimeNs: bigint }) => void,
) => {
  if (
    !cleanSetupInputs(setupStatus(worktree)) ||
    !(await onlyAttemptMarkers(staging, owner, false))
  )
    return null;
  const manifests = git(worktree, "ls-files", "-v", "-z").split("\0").filter(Boolean);
  if (manifests.some((entry) => !entry.startsWith("H "))) return null;
  const packages = await workspaceManifests(
    worktree,
    manifests.map((entry) => entry.slice(2)),
  );
  if (!packages) return null;
  const expectedRoots = workspaceModuleRoots(packages);
  if (!(await canRunPreparePrivately(worktree, packages))) return null;

  // A dead setup leaves at most one private copy, inside its worktree. It may still have an installer.
  await NodeFSP.mkdir(staging, { mode: 0o700 });
  const stage = windowsSetupHost ? await NodeFSP.lstat(staging, { bigint: true }) : undefined;
  try {
    const cwd = NodePath.join(staging, "repo");
    setupStep("Copying the checkout for a private install");
    await gitStep(staging, "clone", "--quiet", "--shared", "--no-checkout", "--", worktree, cwd);
    // Vendored references are for readers in the real checkout, never inputs to the private install.
    await gitStep(
      cwd,
      "-c",
      "core.hooksPath=",
      "sparse-checkout",
      "set",
      "--no-cone",
      "/*",
      "!/.repos/",
    );
    await gitStep(cwd, "-c", "core.hooksPath=", "checkout", "--quiet", "--detach", head);
    setupStep("Installing dependencies in a private copy");
    await install(cwd);
    if (stage) {
      try {
        setupStep("Checking the dependency stage files");
        await checkWindowsWorktreeFiles(staging, { privateStage: true, signal: setupStepSignal() });
      } catch (error) {
        if (!(error instanceof WindowsWorktreeInspectionError)) throw error;
        process.stderr.write(`${error.message} for the dependency stage.\n`);
        return null;
      }
    }
    const modules: string[] = [];
    for (const name of expectedRoots) {
      const entry = await NodeFSP.lstat(NodePath.join(cwd, name)).catch(missingSetupPath);
      if (!entry) continue;
      if (windowsSetupHost && !entry.isDirectory()) return null;
      modules.push(name);
    }
    if (!modules.includes("node_modules"))
      throw new Error("Setup did not install root dependencies");
    const expected = new Set(modules.map((name) => "!! " + name + "/"));
    if (
      setupStatus(cwd)
        .split("\0")
        .some((record) => record !== "" && !expected.has(record))
    )
      return null;
    if (!(await relocatePnpmState(cwd, worktree))) return null;
    if (windowsSetupHost) {
      setupStep("Moving the dependency links");
      if (!(await relocateWindowsDependencyLinks(cwd, worktree, modules))) return null;
    }
    // pnpm hardlinks local file dependencies to their sources. Retire the private source checkout
    // before sealing so unlinking those aliases cannot change the published files' ctimes.
    const payload = NodePath.join(staging, "payload");
    for (const name of modules) {
      const source = NodePath.join(cwd, name);
      const target = NodePath.join(payload, name);
      if (
        (await NodeFSP.realpath(NodePath.dirname(source))) !== NodePath.dirname(source) ||
        !(await NodeFSP.lstat(source)).isDirectory()
      )
        return null;
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      await NodeFSP.rename(source, target);
    }
    await NodeFSP.rm(cwd, { recursive: true });
    setupStep("Sealing the installed dependencies");
    const digests = await sealSetupTrees(payload, modules, setupStepSignal(), staging).catch(
      (error) => {
        process.stderr.write(
          `Dependencies could not be sealed (${error instanceof Error ? error.message : String(error)}).\n`,
        );
        return null;
      },
    );
    if (!digests) return null;

    if (
      git(worktree, "rev-parse", "--verify", "HEAD") !== head ||
      !cleanSetupInputs(setupStatus(worktree)) ||
      !(await onlyAttemptMarkers(staging, owner, true))
    )
      throw new Error("Worktree inputs or setup destinations changed during setup");
    for (const name of modules) {
      if (!(await stillAbsent(worktree, name)))
        throw new Error(`Setup destination already exists: ${name}`);
      await NodeFSP.rename(NodePath.join(payload, name), NodePath.join(worktree, name));
    }
    return digests;
  } finally {
    // The setup owner defers Windows cleanup so a lock cannot mask the install result.
    if (stage && deferCleanup) deferCleanup(stage);
    else if (stage) {
      await removeWindowsDependencyStage(staging, stage.ino, undefined, {
        expectedVolumeSerial: stage.dev,
      });
    } else await NodeFSP.rm(staging, { recursive: true, force: true });
  }
};

// The archive lives beside the original proof so existing release checks keep
// the Git registration until a tools consumer has taken the install back.
const idleName = "t3-idle-install-v1";
const idleStagePrefix = `${idleName}-stage-`;
const archiveName = "dependencies.tar.gz";
const receiptName = "receipt";
const restoreJournalName = "restore-journal.json";
const releaseJournalName = "release-journal.json";
type SetupProofRecord = NonNullable<Awaited<ReturnType<typeof readSetupProof>>>;
type SealedSetupTrees = Awaited<ReturnType<typeof sealSetupTrees>>;
interface RestoreJournal {
  readonly v: 1;
  readonly digest: string;
  readonly hash: string;
  readonly names: readonly string[];
  readonly next: SetupProofRecord;
  readonly roots: Record<string, SealedSetupTrees>;
}
interface ReleaseJournal {
  readonly v: 1;
  readonly phase: "moving" | "removing-original";
  readonly names: readonly string[];
}

const isSafeInstallName = (name: unknown): name is string =>
  typeof name === "string" &&
  name.length > 0 &&
  !NodePath.isAbsolute(name) &&
  !name.split(/[\\/]/).includes("..");

const isReleaseJournal = (value: unknown): value is ReleaseJournal => {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.v === 1 &&
    (candidate.phase === "moving" || candidate.phase === "removing-original") &&
    Array.isArray(candidate.names) &&
    candidate.names.length > 0 &&
    candidate.names.every(isSafeInstallName)
  );
};

const writeReleaseJournal = async (folder: string, journal: ReleaseJournal) => {
  const temp = NodePath.join(folder, `${releaseJournalName}.tmp`);
  const target = NodePath.join(folder, releaseJournalName);
  await NodeFSP.writeFile(temp, JSON.stringify(journal), { mode: 0o600, flush: true });
  await syncSetupPath(temp);
  await NodeFSP.rename(temp, target);
  await syncSetupPath(folder);
};

const readReleaseJournal = async (folder: string): Promise<ReleaseJournal | null> => {
  const file = NodePath.join(folder, releaseJournalName);
  const stat = await NodeFSP.lstat(file).catch(missingSetupPath);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024)
    throw new Error("Unknown offline setup release journal");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await NodeFSP.readFile(file, "utf8"));
  } catch {
    throw new Error("Unreadable offline setup release journal");
  }
  if (!isReleaseJournal(parsed)) throw new Error("Invalid offline setup release journal");
  return parsed;
};

const isRestoreJournal = (value: unknown): value is RestoreJournal => {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.v === 1 &&
    typeof candidate.digest === "string" &&
    /^[a-f0-9]{64}$/.test(candidate.digest) &&
    typeof candidate.hash === "string" &&
    /^[a-f0-9]{64}$/.test(candidate.hash) &&
    Array.isArray(candidate.names) &&
    candidate.names.every((name) => typeof name === "string" && name.length > 0) &&
    typeof candidate.next === "object" &&
    candidate.next !== null &&
    typeof candidate.roots === "object" &&
    candidate.roots !== null
  );
};

const writeRestoreJournal = async (folder: string, journal: RestoreJournal) => {
  const temp = NodePath.join(folder, `${restoreJournalName}.tmp`);
  const target = NodePath.join(folder, restoreJournalName);
  await NodeFSP.writeFile(temp, JSON.stringify(journal), { mode: 0o600, flush: true });
  await syncSetupPath(temp);
  await NodeFSP.rename(temp, target);
  await syncSetupPath(folder);
};

const readRestoreJournal = async (folder: string): Promise<RestoreJournal | null> => {
  const file = NodePath.join(folder, restoreJournalName);
  const stat = await NodeFSP.lstat(file).catch(missingSetupPath);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024)
    throw new Error("Unknown offline setup restore journal");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await NodeFSP.readFile(file, "utf8"));
  } catch {
    throw new Error("Unreadable offline setup restore journal");
  }
  if (!isRestoreJournal(parsed)) throw new Error("Invalid offline setup restore journal");
  return parsed;
};
const signalForInstall = () => AbortSignal.timeout(SETUP_STEP_LIMIT_MS);
const regularInput = async (cwd: string, name: string) => {
  const file = NodePath.join(cwd, name);
  const stat = await NodeFSP.lstat(file).catch(missingSetupPath);
  return stat?.isFile() && (await NodeFSP.realpath(file)) === file;
};
const offlineInputs = async (cwd: string, head: string) =>
  (await Promise.all(installManifests.map((name) => regularInput(cwd, name)))).every(Boolean) &&
  (await windowsInstallInputsUnchanged(cwd, head));

const archiveDigest = async (file: string) => {
  const stat = await NodeFSP.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 20n * 1024n ** 3n)
    throw new Error("Unverified offline setup file");
  const hash = NodeCrypto.createHash("sha256");
  const stream = NodeFS.createReadStream(file, { signal: signalForInstall() });
  for await (const chunk of stream) hash.update(chunk);
  if (!sameSetupFile(stat, await NodeFSP.lstat(file, { bigint: true })))
    throw new Error("Offline setup file changed");
  return hash.digest("hex");
};

const syncSetupPath = async (file: string) => {
  const handle = await NodeFSP.open(file, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    await handle.sync();
    return await handle.stat({ bigint: true });
  } finally {
    await handle.close();
  }
};

const unchanged = async (file: string, original: NodeFS.BigIntStats) => {
  const current = await NodeFSP.lstat(file, { bigint: true }).catch(missingSetupPath);
  return current?.isFile() === true && current.nlink === 1n && sameSetupFile(original, current);
};

const installedStatus = (
  worktree: string,
  proof: NonNullable<Awaited<ReturnType<typeof readSetupProof>>>,
) =>
  readSetupStatus(
    worktree,
    ...Object.keys(proof.modules),
    ".t3",
    ...proof.links.map((link) => link.name),
  );

// An explicit setup can run outside the server's workspace lease. A process
// exit must release this lock without expiring a slow, live restore.
const lockName = "operation";
const lockOfflineInstall = async (folder: string, create = false) => {
  const file = NodePath.join(folder, lockName);
  if (create) await NodeFSP.writeFile(file, "", { flag: "wx", mode: 0o600 });
  const stat = await NodeFSP.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== 0n || (stat.mode & 0o077n) !== 0n)
    throw new Error("Unknown offline setup lock");
  const db = new NodeSqlite.DatabaseSync(file, { timeout: 0 });
  try {
    db.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    if (!(await unchanged(file, stat))) throw new Error("Setup lock changed");
    return db;
  } catch (cause) {
    db.close();
    throw new Error("The offline setup is busy or cannot be locked", { cause });
  }
};

const sweepAbandonedIdleStaging = async (admin: string) => {
  let entries: string[];
  try {
    entries = await NodeFSP.readdir(admin);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of entries) {
    if (!name.startsWith(idleStagePrefix)) continue;
    const stageDir = NodePath.join(admin, name);
    const stat = await NodeFSP.lstat(stageDir).catch(missingSetupPath);
    if (!stat || !stat.isDirectory() || (stat.mode & 0o077) !== 0) continue;
    const lockFile = NodePath.join(stageDir, lockName);
    if (await hasSetupEntry(lockFile)) {
      let lock: NodeSqlite.DatabaseSync;
      try {
        lock = await lockOfflineInstall(stageDir);
      } catch {
        // Busy (live release building here) or unreadable; leave untouched.
        continue;
      }
      try {
        await NodeFSP.rm(stageDir, { recursive: true, force: true });
      } finally {
        lock.close();
      }
    } else if ((await NodeFSP.readdir(stageDir)).length === 0) {
      await NodeFSP.rmdir(stageDir).catch(() => {});
    }
  }
};

// Reconciles an interrupted release or abandoned receiptless folder while holding `folder/operation`.
// Returns "removed" when `folder` was removed (and `lock` closed), or "present" when `folder` stays.
const reconcileLockedIdleFolder = async (
  admin: string,
  worktree: string,
  folder: string,
  lock: NodeSqlite.DatabaseSync,
): Promise<"removed" | "present"> => {
  const detached = NodePath.join(admin, `${idleName}-original`);
  const releaseJournal = await readReleaseJournal(folder);
  if (releaseJournal) {
    if (releaseJournal.phase === "removing-original") {
      await NodeFSP.rm(detached, { recursive: true, force: true });
      await NodeFSP.rm(NodePath.join(folder, `${releaseJournalName}.tmp`), { force: true });
      await NodeFSP.rm(NodePath.join(folder, releaseJournalName), { force: true });
      await syncSetupPath(folder);
      return "present";
    }
    const detachedStat = await NodeFSP.lstat(detached).catch(missingSetupPath);
    if (detachedStat) {
      if (!detachedStat.isDirectory() || (detachedStat.mode & 0o077) !== 0)
        throw new Error("Unverified offline setup backup");
      const worktreeDev = (await NodeFSP.lstat(worktree, { bigint: true })).dev;
      for (const name of [...releaseJournal.names].reverse()) {
        const src = NodePath.join(detached, name);
        const dst = NodePath.join(worktree, name);
        const srcStat = await NodeFSP.lstat(src).catch(missingSetupPath);
        if (!srcStat) continue;
        if (!srcStat.isDirectory()) throw new Error("Setup target changed");
        if (await hasSetupEntry(dst)) continue;
        if (
          !(await setupLinkParent(worktree, name, worktreeDev)) ||
          !(await setupLinkParent(detached, name, worktreeDev))
        )
          throw new Error("Setup target changed");
        await NodeFSP.rename(src, dst);
      }
      await NodeFSP.rm(detached, { recursive: true, force: true });
    }
    try {
      await NodeFSP.rm(folder, { recursive: true, force: true });
    } finally {
      lock.close();
    }
    return "removed";
  }
  const hasRestoreJournal = await hasSetupEntry(NodePath.join(folder, restoreJournalName));
  const hasReceipt = await hasSetupEntry(NodePath.join(folder, receiptName));
  if (!hasRestoreJournal && !hasReceipt) {
    if (await hasSetupEntry(detached)) throw new Error("Incomplete offline setup");
    try {
      await NodeFSP.rm(folder, { recursive: true, force: true });
    } finally {
      lock.close();
    }
    return "removed";
  }
  return "present";
};

export const reconcileIdleInstall = async (
  projectRoot: string,
  worktree: string,
): Promise<boolean> => {
  if (windowsSetupHost) return false;
  const ctx = await setupCheckout(worktree, projectRoot);
  if (!ctx) return false;
  await sweepAbandonedIdleStaging(ctx.admin);
  const folder = NodePath.join(ctx.admin, idleName);
  const info = await NodeFSP.lstat(folder).catch(missingSetupPath);
  if (!info) return false;
  if (
    !info.isDirectory() ||
    (info.mode & 0o077) !== 0 ||
    (await NodeFSP.realpath(folder)) !== NodePath.join(ctx.admin, idleName)
  )
    return false;
  if ((await NodeFSP.readdir(folder)).length === 0) {
    await NodeFSP.rmdir(folder).catch(() => {});
    return true;
  }
  let lock: NodeSqlite.DatabaseSync;
  try {
    lock = await lockOfflineInstall(folder);
  } catch {
    return false;
  }
  let closed = false;
  try {
    const state = await reconcileLockedIdleFolder(ctx.admin, worktree, folder, lock);
    closed = state === "removed";
    return closed;
  } finally {
    if (!closed) lock.close();
  }
};

const withIdleInstall = async <T>(
  projectRoot: string,
  worktree: string,
  use: (receipt: NonNullable<Awaited<ReturnType<typeof readIdleReceipt>>>) => T | Promise<T>,
): Promise<T | null> => {
  if (windowsSetupHost) return null;
  const gitFile = NodePath.join(worktree, ".git");
  const stat = await NodeFSP.lstat(gitFile).catch(missingSetupPath);
  if (!stat?.isFile() || stat.size > 8192) return null;
  const pointer = /^gitdir: (.+)\r?\n?$/.exec(await NodeFSP.readFile(gitFile, "utf8"));
  if (!pointer) return null;
  const folder = NodePath.join(NodePath.resolve(worktree, pointer[1]!), idleName);
  const adminFromGitFile = NodePath.dirname(folder);
  await sweepAbandonedIdleStaging(adminFromGitFile);
  const info = await NodeFSP.lstat(folder).catch(missingSetupPath);
  if (!info) return null;
  const ctx = await setupCheckout(worktree, projectRoot);
  if (
    !ctx ||
    !info.isDirectory() ||
    (info.mode & 0o077) !== 0 ||
    (await NodeFSP.realpath(folder)) !== NodePath.join(ctx.admin, idleName)
  )
    throw new Error("Unverified offline setup location");
  // Recover cleanly if an earlier cleanup crashed between unlinking the lock and rmdir(folder).
  if ((await NodeFSP.readdir(folder)).length === 0) {
    try {
      await NodeFSP.rmdir(folder);
      return null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
  const lock = await lockOfflineInstall(folder);
  let closed = false;
  try {
    const state = await reconcileLockedIdleFolder(ctx.admin, worktree, folder, lock);
    if (state === "removed") {
      closed = true;
      return null;
    }
    const receipt = await readIdleReceipt(ctx.admin, projectRoot, worktree, folder);
    return receipt ? await use(receipt) : null;
  } finally {
    if (!closed) lock.close();
  }
};

const readIdleReceipt = async (
  admin: string,
  projectRoot: string,
  worktree: string,
  folder: string,
) => {
  const proof = await readSetupProof(admin, projectRoot, worktree);
  const journal = await readRestoreJournal(folder);
  // If setup stopped before moving any roots (and no restore journal exists), a complete
  // original is still usable; leave the interrupted copy untouched for inspection.
  if (
    !journal &&
    proof &&
    (await hasSetupEntry(NodePath.join(worktree, "node_modules"))) &&
    (await matchesSetupProof(
      proof,
      worktree,
      await installedStatus(worktree, proof),
      signalForInstall(),
    ))
  )
    return null;
  const receipt = NodePath.join(folder, receiptName);
  const receiptStat = await NodeFSP.lstat(receipt);
  const folderEntries = (await NodeFSP.readdir(folder)).sort();
  const baseEntries = [archiveName, receiptName, lockName];
  const journalExtras = new Set([
    ...baseEntries,
    restoreJournalName,
    `${restoreJournalName}.tmp`,
    setupProofName,
    "updated-proof",
  ]);
  const validFolderEntries = journal
    ? baseEntries.every((name) => folderEntries.includes(name)) &&
      folderEntries.every((name) => journalExtras.has(name))
    : baseEntries.every((name) => folderEntries.includes(name)) &&
      folderEntries.every(
        (name) => baseEntries.includes(name) || name === `${restoreJournalName}.tmp`,
      );
  if (
    !proof ||
    proof.inPlace ||
    !receiptStat.isFile() ||
    receiptStat.size > 1024 ||
    receiptStat.nlink !== 1 ||
    !validFolderEntries
  )
    throw new Error("Incomplete offline setup");
  const record = (await NodeFSP.readFile(receipt, "utf8")).split("\n");
  const [marker, digest, hash, amount] = record;
  const peakBytes = Number(amount);
  if (
    record.length !== 4 ||
    marker !== proof.marker.trim() ||
    !digest ||
    !hash ||
    ![digest, hash].every((x) => /^[a-f0-9]{64}$/.test(x)) ||
    !Number.isSafeInteger(peakBytes) ||
    peakBytes <= 0
  )
    throw new Error("Unknown offline setup receipt");
  return {
    proof,
    journal,
    folder,
    archive: NodePath.join(folder, archiveName),
    receipt,
    admin,
    digest,
    hash,
    peakBytes,
  };
};

export const idleInstallBytes = async (projectRoot: string, worktree: string) =>
  withIdleInstall(projectRoot, worktree, (receipt) => receipt.peakBytes);

const archiveStep = async (cwd: string, args: string[], signal: AbortSignal) => {
  const { stderr } = await execFile("/usr/bin/tar", args, {
    cwd,
    signal,
    env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
  if (stderr) throw new Error("The offline setup copy could not be verified");
};

const moveInstall = async (
  source: string,
  target: string,
  names: string[],
  onAfterEachMove?: (name: string, index: number) => Promise<void> | void,
) => {
  const moved: string[] = [];
  const device = (await NodeFSP.lstat(target, { bigint: true })).dev;
  const move = async (from: string, to: string, name: string) => {
    const dest = NodePath.join(to, name);
    if (
      !(await setupLinkParent(to, name, device)) ||
      !(await setupLinkParent(from, name, device)) ||
      (await hasSetupEntry(dest)) ||
      !(await NodeFSP.lstat(NodePath.join(from, name))).isDirectory()
    )
      throw new Error("Setup target changed");
    await NodeFSP.rename(NodePath.join(from, name), dest);
  };
  const rollback = async () => {
    for (const name of moved.reverse()) await move(target, source, name);
  };
  let hookError: unknown = null;
  try {
    for (let index = 0; index < names.length; index++) {
      const name = names[index]!;
      await move(source, target, name);
      moved.push(name);
      if (onAfterEachMove) {
        try {
          await onAfterEachMove(name, index);
        } catch (error) {
          // A test-injected crash hook aborts without in-memory rollback to mirror a hard crash.
          hookError = error;
          throw error;
        }
      }
    }
    return rollback;
  } catch (error) {
    if (error !== hookError) await rollback();
    throw error;
  }
};

export interface ReleaseIdleInstallOptions {
  /** Test-only hook for injecting hard-crash boundaries during release. */
  readonly onStage?: (
    stage:
      | "after-archive"
      | "after-publish"
      | "after-first-move"
      | "after-all-moves"
      | "after-removing-original-journal",
  ) => Promise<void> | void;
}

export const releaseIdleInstall = async (
  projectRoot: string,
  worktree: string,
  beforeRemove: () => Promise<boolean>,
  reserveCopy?: (bytes: number) => Promise<boolean>,
  options?: ReleaseIdleInstallOptions,
) => {
  if (
    windowsSetupHost ||
    !(await regularInput(worktree, ".t3/setup-done")) ||
    !(await regularInput(worktree, ".git"))
  )
    return false;
  const ctx = await setupCheckout(worktree, projectRoot);
  if (!ctx) return false;
  await reconcileIdleInstall(projectRoot, worktree);
  const folder = NodePath.join(ctx.admin, idleName);
  if (await hasSetupEntry(folder)) return false;
  const proof = await readSetupProof(ctx.admin, projectRoot, worktree);
  if (
    !proof ||
    proof.inPlace ||
    !proof.cacheSlots ||
    !proof.posixMetadataV1 ||
    !proof.markerMetadataV1 ||
    !(await offlineInputs(worktree, proof.head))
  )
    return false;
  const signal = signalForInstall();
  const names = Object.keys(proof.modules);
  const inputsIntact = async () =>
    JSON.stringify(await readSetupProof(ctx.admin, projectRoot, worktree)) ===
      JSON.stringify(proof) && (await offlineInputs(worktree, proof.head));
  // Scope Git's view to the generated paths. Dirty sources must never enter the archive.
  const intact = async () =>
    matchesSetupProof(proof, worktree, await installedStatus(worktree, proof), signal);
  if (!(await intact())) return false;
  const copy = await inspectInstallCopy(worktree, proof, signal, true);
  if (!copy || copy.uniqueBytes <= 8192) return false;
  const needed = 2 * copy.peakBytes + 1024 * 1024;
  const { bavail, bsize } = await NodeFSP.statfs(ctx.admin);
  if (!(bavail * bsize >= needed) || (reserveCopy && !(await reserveCopy(needed)))) return false;

  const detached = NodePath.join(ctx.admin, idleName + "-original");
  if (await hasSetupEntry(detached)) return false;
  const staging = NodePath.join(ctx.admin, `${idleStagePrefix}${NodeCrypto.randomUUID()}`);
  const stagingArchive = NodePath.join(staging, archiveName);
  const stagingReceipt = NodePath.join(staging, receiptName);
  const trial = NodePath.join(staging, "trial");
  const archive = NodePath.join(folder, archiveName);
  const receipt = NodePath.join(folder, receiptName);
  await NodeFSP.mkdir(staging, { mode: 0o700 });
  const lock = await lockOfflineInstall(staging, true);
  let published = false;
  let retain = false;
  let hookError: unknown = null;
  let archiveStamp: NodeFS.BigIntStats | undefined;
  let receiptStamp: NodeFS.BigIntStats | undefined;
  const runHook = async (
    stage: Parameters<NonNullable<ReleaseIdleInstallOptions["onStage"]>>[0],
  ) => {
    if (!options?.onStage) return;
    try {
      await options.onStage(stage);
    } catch (error) {
      // A test-injected crash hook aborts without in-memory rollback to mirror a hard SIGKILL.
      hookError = error;
      throw error;
    }
  };
  try {
    await archiveStep(worktree, ["-czf", stagingArchive, "--", ...names], signal);
    archiveStamp = await syncSetupPath(stagingArchive);
    if (Number(archiveStamp.blocks) * 512 + 4096 >= 0.8 * copy.uniqueBytes) return false;
    await runHook("after-archive");
    const hash = await archiveDigest(stagingArchive);
    await NodeFSP.mkdir(trial);
    await archiveStep(trial, ["-xpf", stagingArchive], signal);
    if ((await inspectInstallCopy(trial, proof, signal, false))?.digest !== copy.digest)
      return false;
    await NodeFSP.rm(trial, { recursive: true });
    await NodeFSP.writeFile(
      stagingReceipt,
      [proof.marker.trim(), copy.digest, hash, copy.peakBytes].join("\n"),
      { mode: 0o600, flag: "wx", flush: true },
    );
    receiptStamp = await syncSetupPath(stagingReceipt);
    // Journal the move phase before publishing so any crash before verification rolls back cleanly.
    await writeReleaseJournal(staging, { v: 1, phase: "moving", names });
    await syncSetupPath(staging);
    await NodeFSP.rename(staging, folder);
    await syncSetupPath(ctx.admin);
    published = true;
    await runHook("after-publish");
    if (
      !(await inputsIntact()) ||
      !(await intact()) ||
      !(await beforeRemove()) ||
      !(await unchanged(receipt, receiptStamp)) ||
      !(await unchanged(archive, archiveStamp))
    )
      return false;
    // The journal owns recovery from here: a rollback that stops part way leaves it for the next entry.
    retain = true;
    await NodeFSP.mkdir(detached, { mode: 0o700 });
    for (const name of names)
      await NodeFSP.mkdir(NodePath.dirname(NodePath.join(detached, name)), { recursive: true });
    const undo = await moveInstall(worktree, detached, names, async (_name, index) => {
      if (index === 0 && names.length > 1) {
        await runHook("after-first-move");
      }
    });
    let verified = false;
    let crashedAfterMove = false;
    try {
      await runHook("after-all-moves");
      verified =
        (await inspectInstallCopy(detached, proof, signal, "detached"))?.digest === copy.digest &&
        (await archiveDigest(archive)) === hash &&
        (await inputsIntact()) &&
        (await beforeRemove()) &&
        (await unchanged(receipt, receiptStamp)) &&
        (await unchanged(archive, archiveStamp));
    } catch (error) {
      if (error === hookError) crashedAfterMove = true;
      throw error;
    } finally {
      if (!verified && !crashedAfterMove) {
        await undo();
        await NodeFSP.rm(detached, { recursive: true });
        retain = false;
      }
    }
    if (!verified) return false;
    await writeReleaseJournal(folder, { v: 1, phase: "removing-original", names });
    await runHook("after-removing-original-journal");
    await NodeFSP.rm(detached, { recursive: true, force: true });
    await NodeFSP.rm(NodePath.join(folder, `${releaseJournalName}.tmp`), { force: true });
    await NodeFSP.rm(NodePath.join(folder, releaseJournalName), { force: true });
    await syncSetupPath(folder);
    return true;
  } finally {
    try {
      if (!retain && hookError === null) {
        await NodeFSP.rm(published ? folder : staging, { recursive: true, force: true });
      }
    } finally {
      lock.close();
    }
  }
};

export interface RestoreIdleInstallOptions {
  /** Test-only hook for injecting hard-crash boundaries during restore reconciliation. */
  readonly onStage?: (
    stage: "after-journal" | "after-first-move" | "after-all-moves" | "after-proof-publish",
  ) => Promise<void> | void;
}

const cleanupIdleFolder = async (folder: string, archive: string, receipt: string) => {
  await NodeFSP.rm(NodePath.join(folder, restoreJournalName), { force: true });
  await NodeFSP.rm(NodePath.join(folder, `${restoreJournalName}.tmp`), { force: true });
  await NodeFSP.rm(NodePath.join(folder, setupProofName), { force: true });
  await NodeFSP.rm(NodePath.join(folder, "updated-proof"), { force: true });
  await NodeFSP.unlink(archive);
  await NodeFSP.unlink(receipt);
  await NodeFSP.unlink(NodePath.join(folder, lockName));
  await NodeFSP.rmdir(folder);
};

const sealRootsIndividually = async (
  root: string,
  names: readonly string[],
  signal: AbortSignal,
): Promise<Record<string, SealedSetupTrees>> => {
  const roots: Record<string, SealedSetupTrees> = {};
  for (const name of names) {
    roots[name] = await sealSetupTrees(root, [name], signal);
  }
  return roots;
};

export const restoreIdleInstall = async (
  projectRoot: string,
  worktree: string,
  options?: RestoreIdleInstallOptions,
) => {
  return (
    (await withIdleInstall(projectRoot, worktree, async (idle) => {
      const { proof, journal, admin, archive, folder, receipt, digest, hash } = idle;
      const signal = signalForInstall();
      const names = Object.keys(proof.modules);
      const inputsValid = async () =>
        (await offlineInputs(worktree, proof.head)) &&
        JSON.stringify(await readSetupProof(admin, projectRoot, worktree)) ===
          JSON.stringify(proof);
      if (!(await inputsValid()) || (await archiveDigest(archive)) !== hash)
        throw new Error("The offline setup inputs have changed");

      // Crash after proof publication but before deleting the idle folder: verify and finish cleanup.
      if (
        journal &&
        journal.digest === digest &&
        journal.hash === hash &&
        JSON.stringify(journal.names) === JSON.stringify(names) &&
        JSON.stringify(proof) === JSON.stringify(journal.next)
      ) {
        if (
          !(await matchesSetupProof(
            proof,
            worktree,
            await installedStatus(worktree, proof),
            signal,
          ))
        )
          throw new Error("Restored install changed during setup");
        await cleanupIdleFolder(folder, archive, receipt);
        return true;
      }

      const missing: string[] = [];
      const keptRoots: Record<string, SealedSetupTrees> = {};
      if (journal) {
        if (
          journal.digest !== digest ||
          journal.hash !== hash ||
          JSON.stringify(journal.names) !== JSON.stringify(names)
        )
          throw new Error("The offline setup restore journal does not match its receipt");
        for (const name of names) {
          const present = await hasSetupEntry(NodePath.join(worktree, name));
          if (!present) {
            missing.push(name);
            continue;
          }
          const sealedRoot = journal.roots[name];
          if (!sealedRoot) throw new Error("Restored install changed during setup");
          const rootProof: SetupProofRecord = { ...proof, ...sealedRoot };
          if (!(await matchesSetupFiles(rootProof, worktree, signal)))
            throw new Error("Restored install changed during setup");
          keptRoots[name] = sealedRoot;
        }
      } else {
        const stillAbsent =
          (await inspectSetupProof(
            proof,
            worktree,
            await installedStatus(worktree, proof),
            signal,
            "release",
          )) === "absent";
        if (!stillAbsent) throw new Error("The offline setup inputs have changed");
        missing.push(...names);
      }

      let next: SetupProofRecord;
      const trial = await NodeFSP.mkdtemp(NodePath.join(admin, idleName + "-restore-"));
      try {
        if (missing.length > 0) {
          await archiveStep(trial, ["-xpf", archive], signal);
          if ((await inspectInstallCopy(trial, proof, signal, false))?.digest !== digest)
            throw new Error("The offline setup no longer matches its proof");
          const trialSealed = await sealSetupTrees(trial, missing, signal);
          if (!trialSealed.posixMetadataV1)
            throw new Error("The offline setup no longer matches its proof");
          const missingRoots = await sealRootsIndividually(trial, missing, signal);
          const mergedModules: Record<string, string> = {};
          const mergedCacheSlots: Record<string, number> = {};
          for (const name of names) {
            const source = keptRoots[name] ?? missingRoots[name];
            if (!source) throw new Error("The offline setup no longer matches its proof");
            mergedModules[name] = source.modules[name]!;
            if (source.cacheSlots?.[name] !== undefined) {
              mergedCacheSlots[name] = source.cacheSlots[name]!;
            }
          }
          const mergedNext: SetupProofRecord =
            missing.length === names.length
              ? { ...proof, ...trialSealed }
              : {
                  ...proof,
                  modules: mergedModules,
                  cacheSlots: mergedCacheSlots,
                  posixMetadataV1: undefined,
                };
          const mergedRoots = { ...keptRoots, ...missingRoots };
          if (
            (await archiveDigest(archive)) !== hash ||
            !(await inputsValid()) ||
            (await Promise.all(missing.map((n) => hasSetupEntry(NodePath.join(worktree, n))))).some(
              Boolean,
            )
          )
            throw new Error("The offline setup no longer matches its proof");
          await writeRestoreJournal(folder, {
            v: 1,
            digest,
            hash,
            names,
            next: mergedNext,
            roots: mergedRoots,
          });
          await options?.onStage?.("after-journal");
          await moveInstall(trial, worktree, missing, async (_name, index) => {
            if (index === 0 && missing.length > 1) {
              await options?.onStage?.("after-first-move");
            }
          });
          await options?.onStage?.("after-all-moves");
          // Verify every already-kept and newly moved root against its sealed identity before sealing combined metadata.
          for (const name of names) {
            const expectedRoot: SetupProofRecord = { ...proof, ...mergedRoots[name]! };
            if (!(await matchesSetupFiles(expectedRoot, worktree, signal)))
              throw new Error("Restored install changed during setup");
          }
          next =
            missing.length === names.length
              ? mergedNext
              : { ...proof, ...(await sealSetupTrees(worktree, names, signal)) };
          if (!next.posixMetadataV1) throw new Error("Restored install changed during setup");
          if (missing.length !== names.length) {
            await writeRestoreJournal(folder, {
              v: 1,
              digest,
              hash,
              names,
              next,
              roots: mergedRoots,
            });
          }
        } else {
          // Every root was moved before the prior crash and matched its journal identity.
          const candidateNext = journal!.next;
          next = candidateNext.posixMetadataV1
            ? candidateNext
            : { ...proof, ...(await sealSetupTrees(worktree, names, signal)) };
          if (!next.posixMetadataV1) throw new Error("Restored install changed during setup");
          if (next !== candidateNext) {
            await writeRestoreJournal(folder, {
              v: 1,
              digest,
              hash,
              names,
              next,
              roots: journal!.roots,
            });
          }
        }
        if (
          !(await matchesSetupFiles(next, worktree, signal)) ||
          (await inspectInstallCopy(worktree, next, signal, true))?.digest !== digest
        )
          throw new Error("Restored install changed during setup");
        const temporary = NodePath.join(folder, "updated-proof");
        await writeSetupProof(folder, temporary, next);
        await syncSetupPath(NodePath.join(folder, setupProofName));
        if (
          JSON.stringify(await readSetupProof(admin, projectRoot, worktree)) !==
          JSON.stringify(proof)
        )
          throw new Error("The setup proof changed during recovery");
        await NodeFSP.rename(
          NodePath.join(folder, setupProofName),
          NodePath.join(admin, setupProofName),
        );
        await syncSetupPath(admin);
        await options?.onStage?.("after-proof-publish");
      } finally {
        await NodeFSP.rm(trial, { recursive: true, force: true });
      }
      await cleanupIdleFolder(folder, archive, receipt);
      return true;
    })) ?? false
  );
};
