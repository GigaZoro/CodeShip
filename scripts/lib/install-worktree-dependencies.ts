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
import {
  SETUP_STEP_LIMIT_MS,
  setupCancelSignal,
  setupOptionalLimit,
  setupStep,
  setupStepSignal,
} from "./worktree-setup-progress.ts";
import {
  missingSetupPath,
  sealSetupTrees,
  isSetupProof,
  readSetupProof,
  replaceSetupProof,
  inspectInstallCopy,
  sameSetupFile,
  idleInstallName,
  setupProofName,
  setupLinkParent,
  matchesSetupProof,
  isSetupCache,
  type SetupProof,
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
  const signal = setupOptionalLimit();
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

/** Points pnpm's own records at the worktree. Answers why when they cannot be moved. */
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
  if (windowsSetupHost && !(await NodeFSP.lstat(modulesPath)).isFile())
    return "pnpm's layout record is not a file";
  const layout = JSON.parse(await NodeFSP.readFile(modulesPath, "utf8")) as {
    virtualStoreDir?: string;
    nodeLinker?: string;
  };
  if (layout.nodeLinker !== undefined && layout.nodeLinker !== "isolated")
    return `pnpm used the ${layout.nodeLinker} linker`;
  // pnpm records its store relative to node_modules, except on Windows, where it is absolute.
  const store = NodePath.join(worktree, "node_modules", ".pnpm");
  const absoluteStore =
    windowsSetupHost &&
    layout.virtualStoreDir !== undefined &&
    NodePath.isAbsolute(layout.virtualStoreDir) &&
    (await movePath(layout.virtualStoreDir)) === store;
  if (layout.virtualStoreDir !== undefined && layout.virtualStoreDir !== ".pnpm" && !absoluteStore)
    return "pnpm put its package store outside node_modules/.pnpm";
  if (absoluteStore) layout.virtualStoreDir = store;
  const movedLayout = JSON.stringify(layout, null, 2);
  if (includesStage(movedLayout)) return "pnpm's layout record still names the private copy";
  if (absoluteStore) await NodeFSP.writeFile(modulesPath, movedLayout);

  const lockPath = NodePath.join(modules, ".pnpm", "lock.yaml");
  const lock = await NodeFSP.lstat(lockPath).catch(missingSetupPath);
  if (
    lock &&
    (!lock.isFile() ||
      lock.size > 8 * 1024 * 1024 ||
      includesStage(await NodeFSP.readFile(lockPath, "utf8")))
  )
    return "pnpm's installed lockfile cannot be moved";

  const statePath = NodePath.join(modules, ".pnpm-workspace-state-v1.json");
  if (await hasSetupEntry(statePath)) {
    const stat = await NodeFSP.lstat(statePath);
    const unreadable = "pnpm's workspace record is not in a known form";
    if (!stat.isFile() || stat.size > 1024 * 1024) return unreadable;
    const state = (await readJson(statePath)) as {
      projects: Record<string, unknown>;
      pnpmfiles: string[];
    };
    if (!state.projects || !Array.isArray(state.pnpmfiles)) return unreadable;
    const projects = new Map<string, unknown>();
    for (const [name, entry] of Object.entries(state.projects)) {
      const destination = await movePath(name);
      if (destination === undefined || projects.has(destination))
        return "pnpm's workspace record names a project outside the private copy";
      projects.set(destination, entry);
    }
    const pnpmfiles = await Promise.all(state.pnpmfiles.map(movePath));
    if (pnpmfiles.includes(undefined))
      return "pnpm's workspace record names a pnpmfile outside the private copy";
    const relocated = JSON.stringify({
      ...state,
      projects: Object.fromEntries(projects),
      pnpmfiles,
    });
    if (includesStage(relocated)) return "pnpm's workspace record still names the private copy";
    await NodeFSP.writeFile(statePath, relocated);
  }
  return undefined;
};

const RELOCATION_CONCURRENCY = 8;
/** After one item fails, starts no other and throws once the running ones end. */
const eachConcurrently = async <T>(items: readonly T[], run: (item: T) => Promise<void>) => {
  const queue = items.values();
  let failure: { readonly error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: RELOCATION_CONCURRENCY }, async () => {
      for (const item of queue) {
        if (failure) return;
        await run(item).catch((error: unknown) => {
          failure ??= { error };
        });
      }
    }),
  );
  if (failure) throw failure.error;
};

/**
 * Points the installed junctions and command shims at the worktree: on Windows pnpm writes both with
 * absolute paths. Answers why when one cannot be moved.
 */
const relocateWindowsDependencyPaths = async (
  staged: string,
  worktree: string,
  modules: readonly string[],
) => {
  const canonicalStage = await NodeFSP.realpath(staged);
  const found: string[] = [];
  const shims: string[] = [];
  const pending = modules.map((name) => NodePath.join(staged, name));
  while (pending.length) {
    const folder = pending.pop()!;
    for (const entry of await NodeFSP.readdir(folder, { withFileTypes: true })) {
      const file = NodePath.join(folder, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isSymbolicLink()) found.push(file);
      else if (NodePath.basename(folder) === ".bin") shims.push(file);
    }
  }
  // Resolve every target before replacing any link. pnpm can point one junction at another.
  const links: Array<{ file: string; target: string; kind: "junction" | "file" }> = [];
  let outside: string | undefined;
  await eachConcurrently(found, async (file) => {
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
    ) {
      outside ??= file;
      return;
    }
    if (NodePath.isAbsolute(target)) {
      links.push({
        file,
        target: NodePath.join(worktree, relative),
        kind: (await NodeFSP.stat(file)).isDirectory() ? "junction" : "file",
      });
    }
  });
  if (outside !== undefined)
    return `${NodePath.relative(staged, outside)} links outside the private copy`;
  await eachConcurrently(links, async ({ file, target, kind }) => {
    await NodeFSP.unlink(file);
    await NodeFSP.symlink(target, file, kind);
  });
  // The shims spell the copy's path with either slash and as a WSL mount. Every spelling ends in the
  // worktree's folder name and the copy's place in it.
  const separator = String.raw`[\\/]+`;
  const copyPath = new RegExp(
    `(${RegExp.escape(NodePath.basename(worktree))})${separator}` +
      NodePath.relative(worktree, staged).split(NodePath.sep).map(RegExp.escape).join(separator) +
      String.raw`(?![\w.-])`,
    "gi",
  );
  await eachConcurrently(shims, async (file) => {
    const text = await NodeFSP.readFile(file, "utf8");
    const moved = text.replace(copyPath, "$1");
    if (moved !== text) await NodeFSP.writeFile(file, moved);
  });
  return undefined;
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

  // Rejecting an install that finished costs a second full one, so it always says why.
  const reject = (reason: string) => {
    process.stderr.write(`The private install cannot be used: ${reason}.\n`);
    return null;
  };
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
      if (windowsSetupHost && !entry.isDirectory()) return reject(`${name} is not a folder`);
      modules.push(name);
    }
    if (!modules.includes("node_modules"))
      throw new Error("Setup did not install root dependencies");
    const expected = new Set(modules.map((name) => "!! " + name + "/"));
    const unexpected = setupStatus(cwd)
      .split("\0")
      .find((record) => record !== "" && !expected.has(record));
    if (unexpected !== undefined)
      return reject(`the install changed ${unexpected.slice(3)} outside node_modules`);
    const fixedState = await relocatePnpmState(cwd, worktree);
    if (fixedState !== undefined) return reject(fixedState);
    if (windowsSetupHost) {
      setupStep("Moving the dependency links");
      const fixedPath = await relocateWindowsDependencyPaths(cwd, worktree, modules);
      if (fixedPath !== undefined) return reject(fixedPath);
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
        return reject(`${name} is redirected`);
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      await NodeFSP.rename(source, target);
    }
    await NodeFSP.rm(cwd, { recursive: true });
    setupStep("Sealing the installed dependencies");
    // Running out of time says nothing against the install, and on Windows every link in it was just
    // resolved and moved. It is published without a proof, which only keeps the checkout from release.
    // Elsewhere the seal is the only check of the links, so it keeps its full step.
    const limit = windowsSetupHost ? setupOptionalLimit() : setupStepSignal();
    let outOfTime = false;
    const seal = await sealSetupTrees(
      payload,
      modules,
      AbortSignal.any([setupCancelSignal, limit]),
      staging,
    ).catch((error) => {
      outOfTime = windowsSetupHost && error === limit.reason;
      process.stderr.write(
        `Dependencies could not be sealed (${error instanceof Error ? error.message : String(error)}).\n`,
      );
      return null;
    });
    setupCancelSignal.throwIfAborted();
    if (!seal && !outOfTime) return null;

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
    return { seal };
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

// The archive stands in for the installed dependencies: a restore puts back what the checkout would
// still hold had it never been archived, whatever changed around it since. Release and setup judge
// whether that install still fits, as for any other. It lives beside the original proof so release
// checks keep the Git registration until a tools consumer has taken the install back.
const idleStagePrefix = `${idleInstallName}-stage-`;
const archiveName = "dependencies.tar.gz";
const receiptName = "receipt.json";
const journalName = "journal.json";
const trialName = "trial";
const maxRecordBytes = 256 * 1024;

interface IdleReceipt {
  readonly v: 1;
  readonly digest: string;
  readonly hash: string;
  readonly peakBytes: number;
  readonly proof: SetupProof;
}
// Written before the first change of a phase that the next entry has to finish or undo.
type IdleJournal =
  | { readonly v: 1; readonly phase: "moving" | "removing-original"; readonly names: string[] }
  | { readonly v: 1; readonly phase: "restoring"; readonly next: SetupProof };

const readRecord = async (file: string): Promise<unknown> => {
  const stat = await NodeFSP.lstat(file).catch(missingSetupPath);
  if (!stat?.isFile() || stat.size > maxRecordBytes) return undefined;
  const body = await NodeFSP.readFile(file, "utf8");
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

const isInstallPath = (name: unknown) =>
  typeof name === "string" &&
  name.length > 0 &&
  !NodePath.isAbsolute(name) &&
  !name.split(/[\\/]/).includes("..");

const isIdleJournal = (value: unknown): value is IdleJournal => {
  const journal = value as Partial<Record<"v" | "phase" | "names" | "next", unknown>> | null;
  if (journal?.v !== 1) return false;
  if (journal.phase === "restoring") return isSetupProof(journal.next);
  return (
    (journal.phase === "moving" || journal.phase === "removing-original") &&
    Array.isArray(journal.names) &&
    journal.names.length > 0 &&
    journal.names.every(isInstallPath)
  );
};

const writeIdleJournal = async (folder: string, journal: IdleJournal) => {
  const temporary = NodePath.join(folder, `${journalName}.tmp`);
  await NodeFSP.writeFile(temporary, JSON.stringify(journal), { mode: 0o600, flush: true });
  await NodeFSP.rename(temporary, NodePath.join(folder, journalName));
  await syncSetupPath(folder);
};

const readIdleJournal = async (folder: string) => {
  const file = NodePath.join(folder, journalName);
  if (!(await hasSetupEntry(file))) return null;
  const journal = await readRecord(file);
  if (!isIdleJournal(journal)) throw new Error("Unknown offline setup journal");
  return journal;
};

/** Null when nothing usable is left of the receipt. */
const readIdleReceipt = async (folder: string) => {
  const receipt = (await readRecord(NodePath.join(folder, receiptName))) as
    | Partial<IdleReceipt>
    | null
    | undefined;
  return receipt?.v === 1 &&
    [receipt.digest, receipt.hash].every(
      (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    ) &&
    Number.isSafeInteger(receipt.peakBytes) &&
    receipt.peakBytes! > 0 &&
    isSetupProof(receipt.proof)
    ? (receipt as IdleReceipt)
    : null;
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

/** Null when `file` is no archive this module could have written. */
const archiveDigest = async (file: string) => {
  const stat = await NodeFSP.lstat(file, { bigint: true }).catch(missingSetupPath);
  if (!stat?.isFile() || stat.size > 20n * 1024n ** 3n) return null;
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

const installedStatus = (worktree: string, proof: SetupProof) =>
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

const isPermissionError = (error: unknown) =>
  ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

// A recursive rm reports its first error while it still deletes the rest, so folders vanish here.
const unlockFolders = async (folder: string): Promise<void> => {
  await NodeFSP.chmod(folder, 0o700).catch(missingSetupPath);
  const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch(missingSetupPath);
  for (const entry of entries ?? [])
    if (entry.isDirectory()) await unlockFolders(NodePath.join(folder, entry.name));
};

// Nothing can be deleted from a folder its owner cannot write to, and a package may ship one.
const removeInstallCopy = async (copy: string) => {
  try {
    await NodeFSP.rm(copy, { recursive: true, force: true });
  } catch (error) {
    // Changing the permissions of a link would change the folder it leads to.
    if (!isPermissionError(error) || !(await NodeFSP.lstat(copy)).isDirectory()) throw error;
    await unlockFolders(copy);
    await NodeFSP.rm(copy, { recursive: true, force: true });
  }
};

// A leftover only takes up disk, so it must not stop the turn that found it. Each entry tries again.
const removeLeftover = async (leftover: string) => {
  try {
    await removeInstallCopy(leftover);
  } catch (error) {
    process.stderr.write(`Could not delete unused dependencies at ${leftover}: ${String(error)}\n`);
  }
};

const sweepAbandonedIdleStaging = async (admin: string) => {
  const entries = (await NodeFSP.readdir(admin).catch(missingSetupPath)) ?? [];
  for (const name of entries) {
    if (!name.startsWith(idleStagePrefix)) continue;
    const stage = NodePath.join(admin, name);
    const stat = await NodeFSP.lstat(stage).catch(missingSetupPath);
    if (!stat?.isDirectory() || (stat.mode & 0o077) !== 0) continue;
    const contents = await NodeFSP.readdir(stage).catch(missingSetupPath);
    if (!contents) continue;
    if (contents.length === 0) {
      await NodeFSP.rmdir(stage).catch(() => {});
      continue;
    }
    // The lock is the first file in a stage, so other files without it are a half-finished deletion.
    let lock: NodeSqlite.DatabaseSync | undefined;
    const lockFile = await NodeFSP.lstat(NodePath.join(stage, lockName)).catch(missingSetupPath);
    if (lockFile?.isFile()) {
      try {
        lock = await lockOfflineInstall(stage);
      } catch {
        // Busy (live release building here) or unreadable; leave untouched.
        continue;
      }
    }
    try {
      await removeLeftover(stage);
    } finally {
      lock?.close();
    }
  }
};

// Dying while deleting the folder in place would leave an archive that no later entry can explain.
// Safe to repeat: a folder that is gone was discarded on an earlier attempt.
const discardIdleFolder = async (admin: string, folder: string) => {
  if (!(await hasSetupEntry(folder))) return;
  const discarded = NodePath.join(admin, `${idleStagePrefix}${NodeCrypto.randomUUID()}`);
  await NodeFSP.rename(folder, discarded);
  await syncSetupPath(admin);
  await removeLeftover(discarded);
};

// @effect-diagnostics-next-line extendsNativeError:off - runs before workspace dependencies are installed without an Effect runtime.
export class IdleInstallBlockedError extends Error {
  override readonly name = "IdleInstallBlockedError";
  constructor(paths: readonly string[]) {
    super(
      `CodeShip could not put the installed dependencies back at ${paths.join(", ")}. ` +
        "Move away what is there now, then try again.",
    );
  }
}

// Git removes a package folder with its last tracked file, which it could not have done with the
// dependencies still inside.
const makeSetupParent = async (root: string, name: string) => {
  let parent = root;
  for (const segment of name.split("/").slice(0, -1)) {
    parent = NodePath.join(parent, segment);
    const stat = await NodeFSP.lstat(parent).catch(missingSetupPath);
    if (!stat) await NodeFSP.mkdir(parent);
    else if (!stat.isDirectory()) return false;
  }
  return setupLinkParent(root, name, (await NodeFSP.lstat(root, { bigint: true })).dev);
};

// A tool still running in the folder can recreate its cache where the dependencies were.
// Returns false, having deleted nothing else, when the destination holds anything more.
const clearSetupTarget = async (root: string, name: string) => {
  if (!(await makeSetupParent(root, name))) return false;
  const target = NodePath.join(root, name);
  const stat = await NodeFSP.lstat(target).catch(missingSetupPath);
  if (!stat) return true;
  if (!stat.isDirectory()) return false;
  const entries = await NodeFSP.readdir(target);
  if (!entries.every(isSetupCache)) return false;
  try {
    for (const entry of entries) await removeInstallCopy(NodePath.join(target, entry));
    await NodeFSP.rmdir(target);
    return true;
  } catch (error) {
    // Something else arrived since the listing, or a person has to move it.
    if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY" || isPermissionError(error))
      return false;
    throw error;
  }
};

// The caller may delete `setAside` only once this returns: a folder that cannot go back stays there.
// Safe to repeat: a folder that is no longer set aside went back on an earlier attempt.
const putBackInstall = async (setAside: string, root: string, names: readonly string[]) => {
  const blocked: string[] = [];
  for (const name of names) {
    const source = NodePath.join(setAside, name);
    if (!(await hasSetupEntry(source))) continue;
    if (await clearSetupTarget(root, name)) await NodeFSP.rename(source, NodePath.join(root, name));
    else blocked.push(NodePath.join(root, name));
  }
  if (blocked.length > 0) throw new IdleInstallBlockedError(blocked);
};

// Finishes or undoes whatever was interrupted while holding `folder/operation`.
// Returns "removed" when the dependencies are back in the checkout and `folder` is gone.
const reconcileLockedIdleFolder = async (
  admin: string,
  worktree: string,
  folder: string,
): Promise<"removed" | "present"> => {
  const journal = await readIdleJournal(folder);
  const trial = NodePath.join(folder, trialName);
  if (journal?.phase === "restoring") {
    await putBackInstall(trial, worktree, Object.keys(journal.next.modules));
    await replaceSetupProof(admin, NodePath.join(folder, setupProofName), journal.next);
    await syncSetupPath(admin);
    await discardIdleFolder(admin, folder);
    return "removed";
  }
  await discardIdleFolder(admin, trial);
  if (!journal) return "present";
  const detached = NodePath.join(admin, `${idleInstallName}-original`);
  if (journal.phase === "removing-original") {
    await discardIdleFolder(admin, detached);
    await NodeFSP.rm(NodePath.join(folder, journalName));
    await syncSetupPath(folder);
    return "present";
  }
  const stat = await NodeFSP.lstat(detached).catch(missingSetupPath);
  if (stat) {
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0)
      throw new Error("Unverified offline setup backup");
    await putBackInstall(detached, worktree, journal.names);
    await discardIdleFolder(admin, detached);
  }
  await discardIdleFolder(admin, folder);
  return "removed";
};

export const reconcileIdleInstall = async (
  projectRoot: string,
  worktree: string,
): Promise<boolean> => {
  if (windowsSetupHost) return false;
  const ctx = await setupCheckout(worktree, projectRoot);
  if (!ctx) return false;
  await sweepAbandonedIdleStaging(ctx.admin);
  const folder = NodePath.join(ctx.admin, idleInstallName);
  const info = await NodeFSP.lstat(folder).catch(missingSetupPath);
  if (
    !info?.isDirectory() ||
    (info.mode & 0o077) !== 0 ||
    (await NodeFSP.realpath(folder)) !== folder
  )
    return false;
  let lock: NodeSqlite.DatabaseSync;
  try {
    lock = await lockOfflineInstall(folder);
  } catch {
    return false;
  }
  try {
    return (await reconcileLockedIdleFolder(ctx.admin, worktree, folder)) === "removed";
  } finally {
    lock.close();
  }
};

// Runs `use` on an archive that nothing was interrupted on, holding its lock. Null without one.
const withIdleInstall = async <T>(
  projectRoot: string,
  worktree: string,
  use: (admin: string, folder: string) => Promise<T>,
): Promise<T | null> => {
  if (windowsSetupHost) return null;
  const gitFile = NodePath.join(worktree, ".git");
  const stat = await NodeFSP.lstat(gitFile).catch(missingSetupPath);
  if (!stat?.isFile() || stat.size > 8192) return null;
  const pointer = /^gitdir: (.+)\r?\n?$/.exec(await NodeFSP.readFile(gitFile, "utf8"));
  if (!pointer) return null;
  const folder = NodePath.join(NodePath.resolve(worktree, pointer[1]!), idleInstallName);
  const adminFromGitFile = NodePath.dirname(folder);
  await sweepAbandonedIdleStaging(adminFromGitFile);
  const info = await NodeFSP.lstat(folder).catch(missingSetupPath);
  if (!info) return null;
  const ctx = await setupCheckout(worktree, projectRoot);
  if (
    !ctx ||
    !info.isDirectory() ||
    (info.mode & 0o077) !== 0 ||
    (await NodeFSP.realpath(folder)) !== NodePath.join(ctx.admin, idleInstallName)
  )
    throw new Error("Unverified offline setup location");
  const lock = await lockOfflineInstall(folder);
  try {
    if ((await reconcileLockedIdleFolder(ctx.admin, worktree, folder)) === "removed") return null;
    return await use(ctx.admin, folder);
  } finally {
    lock.close();
  }
};

/** The free disk space a restore needs, or null when there is no install to restore. */
export const idleInstallBytes = async (projectRoot: string, worktree: string) =>
  withIdleInstall(
    projectRoot,
    worktree,
    async (_admin, folder) => (await readIdleReceipt(folder))?.peakBytes ?? null,
  );

// Whether the copy came out right is decided by its digest, not by what tar says.
const archiveStep = (cwd: string, args: string[], signal: AbortSignal) =>
  execFile("/usr/bin/tar", args, {
    cwd,
    signal,
    env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
    maxBuffer: GIT_OUTPUT_LIMIT,
  });

export const releaseIdleInstall = async (
  projectRoot: string,
  worktree: string,
  beforeRemove: () => Promise<boolean>,
  reserveCopy?: (bytes: number) => Promise<boolean>,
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
  const folder = NodePath.join(ctx.admin, idleInstallName);
  if (await hasSetupEntry(folder)) return false;
  // Every sweep would add a copy next to a leftover that cannot be deleted.
  if ((await NodeFSP.readdir(ctx.admin)).some((name) => name.startsWith(idleStagePrefix)))
    return false;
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

  const detached = NodePath.join(ctx.admin, `${idleInstallName}-original`);
  if (await hasSetupEntry(detached)) return false;
  const staging = NodePath.join(ctx.admin, `${idleStagePrefix}${NodeCrypto.randomUUID()}`);
  const stagingArchive = NodePath.join(staging, archiveName);
  const stagingReceipt = NodePath.join(staging, receiptName);
  const trial = NodePath.join(staging, trialName);
  const archive = NodePath.join(folder, archiveName);
  await NodeFSP.mkdir(staging, { mode: 0o700 });
  const lock = await lockOfflineInstall(staging, true);
  let published = false;
  try {
    await archiveStep(worktree, ["-czf", stagingArchive, "--", ...names], signal);
    const archiveStamp = await syncSetupPath(stagingArchive);
    if (Number(archiveStamp.blocks) * 512 + 4096 >= 0.8 * copy.uniqueBytes) return false;
    const hash = await archiveDigest(stagingArchive);
    if (hash === null) return false;
    await NodeFSP.mkdir(trial, { mode: 0o700 });
    await archiveStep(trial, ["-xpf", stagingArchive], signal);
    if ((await inspectInstallCopy(trial, proof, signal, false))?.digest !== copy.digest)
      return false;
    // What cannot be deleted here could not be deleted from the checkout either.
    await removeInstallCopy(trial);
    const receipt: IdleReceipt = {
      v: 1,
      digest: copy.digest,
      hash,
      peakBytes: copy.peakBytes,
      proof,
    };
    await NodeFSP.writeFile(stagingReceipt, JSON.stringify(receipt), { mode: 0o600, flush: true });
    const receiptStamp = await syncSetupPath(stagingReceipt);
    const recordsIntact = async () =>
      (await unchanged(NodePath.join(folder, receiptName), receiptStamp)) &&
      (await unchanged(archive, archiveStamp));
    // Journaled before it is published, so an entry after a crash puts back whatever was moved.
    await writeIdleJournal(staging, { v: 1, phase: "moving", names });
    await NodeFSP.rename(staging, folder);
    published = true;
    await syncSetupPath(ctx.admin);
    if (
      !(await inputsIntact()) ||
      !(await intact()) ||
      !(await beforeRemove()) ||
      !(await recordsIntact())
    )
      return false;
    await NodeFSP.mkdir(detached, { mode: 0o700 });
    const { dev } = await NodeFSP.lstat(detached, { bigint: true });
    for (const name of names) {
      const source = NodePath.join(worktree, name);
      if (
        !(await setupLinkParent(worktree, name, dev)) ||
        !(await NodeFSP.lstat(source)).isDirectory()
      )
        return false;
      await NodeFSP.mkdir(NodePath.dirname(NodePath.join(detached, name)), { recursive: true });
      await NodeFSP.rename(source, NodePath.join(detached, name));
    }
    if (
      (await inspectInstallCopy(detached, proof, signal, "detached"))?.digest !== copy.digest ||
      (await archiveDigest(archive)) !== hash ||
      !(await inputsIntact()) ||
      !(await beforeRemove()) ||
      !(await recordsIntact())
    )
      return false;
    await writeIdleJournal(folder, { v: 1, phase: "removing-original", names });
    return true;
  } finally {
    try {
      // The journal says whether the release is finished here or undone.
      if (published) await reconcileLockedIdleFolder(ctx.admin, worktree, folder);
      else await removeLeftover(staging);
    } finally {
      lock.close();
    }
  }
};

/**
 * Null when nothing is archived. False when the archive was damaged: it is gone, and the caller has
 * to run setup, which installs the dependencies again.
 */
export const restoreIdleInstall = async (projectRoot: string, worktree: string) =>
  withIdleInstall(projectRoot, worktree, async (admin, folder) => {
    const signal = signalForInstall();
    const receipt = await readIdleReceipt(folder);
    const archive = NodePath.join(folder, archiveName);
    if (!receipt || (await archiveDigest(archive)) !== receipt.hash) {
      // Setup refuses to install over a folder it once sealed, even one with only a cache in it now.
      // It judges anything else there, and a proof that cannot be read, itself.
      const sealed = await readSetupProof(admin, projectRoot, worktree).catch(() => null);
      for (const name of Object.keys(sealed?.modules ?? {})) await clearSetupTarget(worktree, name);
      await discardIdleFolder(admin, folder);
      return false;
    }
    const { proof } = receipt;
    const names = Object.keys(proof.modules);
    const blocked: string[] = [];
    for (const name of names)
      if (!(await clearSetupTarget(worktree, name))) blocked.push(NodePath.join(worktree, name));
    if (blocked.length > 0) throw new IdleInstallBlockedError(blocked);

    const trial = NodePath.join(folder, trialName);
    try {
      await NodeFSP.mkdir(trial, { mode: 0o700 });
      await archiveStep(trial, ["-xpf", archive], signal);
      if ((await inspectInstallCopy(trial, proof, signal, false))?.digest !== receipt.digest) {
        await discardIdleFolder(admin, folder);
        return false;
      }
      const next = { ...proof, ...(await sealSetupTrees(trial, names, signal)) };
      await writeIdleJournal(folder, { v: 1, phase: "restoring", next });
    } catch (error) {
      // Once journaled, the unpacked copy is the install. Before that it only takes up the disk.
      if (!(await hasSetupEntry(NodePath.join(folder, journalName)))) await removeLeftover(trial);
      throw error;
    }
    await reconcileLockedIdleFolder(admin, worktree, folder);
    return true;
  });
