// @effect-diagnostics nodeBuiltinImport:off -- Setup runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  extractWindowsFailurePaths,
  logWindowsFileHolders,
  windowsHolderLookupBudgetMs,
} from "./windows-file-holders.ts";
import {
  checkWindowsWorktreeFiles,
  removeWindowsDependencyStage,
  WindowsWorktreeInspectionError,
  windowsSetupHost,
} from "./windows-worktree-files.ts";
import {
  setupCancelSignal,
  setupOptionalDeadline,
  setupStep,
  setupStepSignal,
} from "./worktree-setup-progress.ts";
import { missingSetupPath, sealSetupTrees } from "./worktree-setup-proof.ts";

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
const gitStep = async (cwd: string, signal: AbortSignal, ...args: string[]) => {
  await execFile("git", args, { cwd, maxBuffer: GIT_OUTPUT_LIMIT, signal }).catch(
    (error: unknown) => {
      throw signal.aborted ? signal.reason : error;
    },
  );
};

export const setupStatus = (cwd: string, ...paths: string[]) =>
  git(
    cwd,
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
  );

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
  const admin = await NodeFSP.realpath(git(worktree, "rev-parse", "--absolute-git-dir"));
  const common = await NodeFSP.realpath(
    git(project, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  if (
    NodePath.dirname(admin) !== NodePath.join(common, "worktrees") ||
    (await NodeFSP.realpath(git(project, "rev-parse", "--absolute-git-dir"))) !== common ||
    (await NodeFSP.realpath(git(project, "rev-parse", "--show-toplevel"))) !== project ||
    (await NodeFSP.stat(worktree)).dev !== (await NodeFSP.stat(admin)).dev
  )
    return null;
  const head = git(worktree, "rev-parse", "--verify", "HEAD");
  return { admin, head };
};

const cleanSetupInputs = (status: string) =>
  status
    .split("\0")
    .every(
      (record) =>
        record === "" ||
        record === "!! .t3/" ||
        /^!! \.t3\/setup-(?:running|done|stage\/|stage-cleanup|owner-[1-9]\d*)$/.test(record),
    );

const onlyAttemptMarkers = async (staging: string, owner: string, ownStage: boolean) => {
  const paths = await NodeFSP.readdir(NodePath.dirname(staging));
  return paths.every(
    (name) =>
      name === "setup-running" ||
      (windowsSetupHost ? name === owner : /^setup-owner-[1-9]\d*$/.test(name)) ||
      (ownStage &&
        (name === NodePath.basename(staging) ||
          (windowsSetupHost && name === "setup-stage-cleanup"))),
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

const localWorkspaceManifests = (cwd: string) => {
  const files = git(cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z")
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
    git(cwd, "ls-files", "-v", "-z", "--", ...trackedInputs)
      .split("\0")
      .some((entry) => entry && !entry.startsWith("H "))
  )
    return false;
  if (
    git(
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
  return setupStatus(cwd, ...possibleInputs, "patches", "apps/mobile/deps") === "";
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

// @effect-diagnostics-next-line extendsNativeError:off -- Setup runs before workspace dependencies are installed.
export class InstallerTerminationError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "InstallerTerminationError";
  }
}

// @effect-diagnostics-next-line extendsNativeError:off -- Setup runs before workspace dependencies are installed.
export class SealRetryExhaustedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "SealRetryExhaustedError";
  }
}

const isBusyFileError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error && error.code === "EBUSY";

const busyFileErrorPaths = (error: NodeJS.ErrnoException): string[] => {
  if (typeof error.path === "string" && error.path.length > 0) return [error.path];
  return extractWindowsFailurePaths(error.message);
};

const sealWithWindowsBusyRetry = async (
  root: string,
  modules: readonly string[],
  signal: AbortSignal,
  remainingMs: () => number,
  stagingPath?: string,
) => {
  try {
    return await sealSetupTrees(root, modules, signal, stagingPath);
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (!windowsSetupHost || !isBusyFileError(error)) throw error;
    if (setupCancelSignal.aborted) throw setupCancelSignal.reason;
    process.stderr.write(`Dependencies could not be sealed (${error.message}).\n`);
    const retrySignal = AbortSignal.any([setupCancelSignal, signal]);
    const diagnosticTimeoutMs = windowsHolderLookupBudgetMs(remainingMs());
    const paths = busyFileErrorPaths(error);
    if (paths.length > 0 && diagnosticTimeoutMs > 0) {
      await logWindowsFileHolders(paths, { signal: retrySignal, timeoutMs: diagnosticTimeoutMs });
    }
    if (setupCancelSignal.aborted) throw setupCancelSignal.reason;
    if (signal.aborted) throw signal.reason;
    setupStep("Retrying sealing the installed dependencies");
    try {
      return await sealSetupTrees(root, modules, retrySignal, stagingPath);
    } catch (secondError) {
      if (setupCancelSignal.aborted) throw setupCancelSignal.reason;
      if (signal.aborted) throw signal.reason;
      throw new SealRetryExhaustedError(secondError);
    }
  }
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
  const optional = setupOptionalDeadline();
  await checkWindowsWorktreeFiles(cwd, { modules, targets: modules, signal: optional.signal });
  return sealWithWindowsBusyRetry(cwd, modules, optional.signal, optional.remainingMs);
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
  stageOwnership?: {
    readonly claim: (stage: { ino: bigint; birthtimeNs: bigint }) => void;
    readonly release: (stage: { ino: bigint; birthtimeNs: bigint }) => void;
  },
  totalDeadline?: {
    readonly signal: AbortSignal;
    readonly remainingMs: (nowMs?: number) => number;
  },
) => {
  const ensureTotalBudget = (step: string) => {
    if (totalDeadline && (totalDeadline.signal.aborted || totalDeadline.remainingMs() <= 0)) {
      throw new Error(`The setup reached its time limit before ${step}.`);
    }
  };
  const stepSignal = () =>
    totalDeadline ? AbortSignal.any([setupStepSignal(), totalDeadline.signal]) : setupStepSignal();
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
  ensureTotalBudget("copying the checkout for a private install");
  // A dead setup leaves at most one private copy, inside its worktree. It may still have an installer.
  await NodeFSP.mkdir(staging, { mode: 0o700 });
  const stage = windowsSetupHost ? await NodeFSP.lstat(staging, { bigint: true }) : undefined;
  if (stage && stageOwnership) {
    try {
      stageOwnership.claim(stage);
    } catch (error) {
      await NodeFSP.rmdir(staging).catch(() => {});
      throw error;
    }
  }
  let keepStage = false;
  try {
    const cwd = NodePath.join(staging, "repo");
    setupStep("Copying the checkout for a private install");
    await gitStep(
      staging,
      stepSignal(),
      "clone",
      "--quiet",
      "--shared",
      "--no-checkout",
      "--",
      worktree,
      cwd,
    );
    // Vendored references are for readers in the real checkout, never inputs to the private install.
    await gitStep(
      cwd,
      stepSignal(),
      "-c",
      "core.hooksPath=",
      "sparse-checkout",
      "set",
      "--no-cone",
      "/*",
      "!/.repos/",
    );
    await gitStep(
      cwd,
      stepSignal(),
      "-c",
      "core.hooksPath=",
      "checkout",
      "--quiet",
      "--detach",
      head,
    );
    setupStep("Installing dependencies in a private copy");
    await install(cwd);
    if (stage) {
      ensureTotalBudget("checking the dependency stage files");
      try {
        setupStep("Checking the dependency stage files");
        await checkWindowsWorktreeFiles(staging, { privateStage: true, signal: stepSignal() });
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
    ensureTotalBudget("relocating the dependency stage");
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
    const optional = windowsSetupHost ? setupOptionalDeadline() : undefined;
    const limit = optional ? optional.signal : stepSignal();
    let outOfTime = false;
    const seal = await sealWithWindowsBusyRetry(
      payload,
      modules,
      AbortSignal.any([setupCancelSignal, limit]),
      optional ? optional.remainingMs : () => 0,
      staging,
    ).catch((error) => {
      if (error instanceof SealRetryExhaustedError) throw error;
      outOfTime = windowsSetupHost && error === limit.reason;
      process.stderr.write(
        `Dependencies could not be sealed (${error instanceof Error ? error.message : String(error)}).\n`,
      );
      return null;
    });
    setupCancelSignal.throwIfAborted();
    if (!seal && !outOfTime) return null;
    ensureTotalBudget("publishing the installed dependencies");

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
  } catch (error) {
    if (error instanceof InstallerTerminationError) keepStage = true;
    throw error;
  } finally {
    // The setup owner records `keep` before installing and only promotes to `remove` once confirmed stopped.
    if (stage && stageOwnership) {
      if (!keepStage) stageOwnership.release(stage);
    } else if (keepStage) {
      // Preserve the stage while an installer process could not be confirmed stopped.
    } else if (stage) {
      await removeWindowsDependencyStage(staging, stage.ino, undefined, {
        expectedVolumeSerial: stage.dev,
      });
    } else await NodeFSP.rm(staging, { recursive: true, force: true });
  }
};
