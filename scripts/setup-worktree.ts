// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { spawnTree } from "../.github/scripts/process-tree.cjs";
import { isProcessAlive } from "../packages/shared/src/processProbe.ts";
import {
  PROCESS_START_TIME_TIMEOUT_MS,
  processStartedBeforeRecord,
  processStartTimeCommand,
} from "../packages/shared/src/processStartTime.ts";
import {
  hasSetupEntry,
  InstallerTerminationError,
  installWorktreeDependencies,
  inspectWindowsInPlaceModules,
  SealRetryExhaustedError,
  setupCheckout,
  setupStatus,
  windowsInstallInputsUnchanged,
  windowsInstallTargetsSafe,
} from "./lib/install-worktree-dependencies.ts";
import {
  EXT_FILESYSTEM,
  pnpmInstallRecord,
  pnpmStoreDir,
  sampleCopiedPackages,
  shareStoreFiles,
} from "./lib/pnpm-store-links.ts";
import {
  extractWindowsFailurePaths,
  logWindowsFileHolders,
  windowsHolderLookupBudgetMs,
} from "./lib/windows-file-holders.ts";
import {
  checkWindowsWorktreeFiles,
  removeWindowsDependencyStage,
  WindowsWorktreeInspectionError,
  windowsSetupHost as isWindows,
} from "./lib/windows-worktree-files.ts";
import {
  cancelSetupSteps,
  setupCancelSignal,
  setupCheck,
  setupOptionalLimit,
  setupStep,
  setupTotalDeadline,
  startSetupHeartbeat,
} from "./lib/worktree-setup-progress.ts";
import {
  hasSetupDone,
  hasSetupOnlyStatus,
  matchesSetupFiles,
  readSetupProof,
  sameSetupFile,
  sealSetupMarkers,
  setupEnvFiles,
  setupEnvTarget,
  setupFileStamp,
  setupLinkParent,
  setupMarkers,
  setupProofName,
  setupStageName,
  writeSetupProof,
} from "./lib/worktree-setup-proof.ts";

const worktree = (isWindows ? NodeFS.realpathSync.native : NodeFS.realpathSync)(
  NodePath.dirname(import.meta.dirname),
);
const markerDir = NodePath.join(worktree, ".t3");
const runningMarker = NodePath.join(markerDir, setupMarkers.running);
const doneMarker = NodePath.join(markerDir, setupMarkers.done);
const failedMarker = NodePath.join(markerDir, setupMarkers.failed);
const inPlaceMarker = NodePath.join(markerDir, "setup-install-in-place");
const claimName = `setup-owner-${process.pid}`;
const claim = NodePath.join(markerDir, claimName);
const staging = NodePath.join(markerDir, setupStageName);
const stageReceipt = NodePath.join(markerDir, "setup-stage-cleanup");

// A killed setup leaves its records behind and the OS reuses its pid, so a live pid alone proves nothing.
const ownerAlive = (pid: number, record: string) => {
  if ((pid | 0) !== pid || pid <= 0) throw new Error("Unrecognized setup process");
  if (!isProcessAlive(pid)) return false;
  const recordedAt = NodeFS.lstatSync(record, { throwIfNoEntry: false })?.mtimeMs;
  if (recordedAt === undefined) return false;
  const platform = isWindows ? "win32" : "linux";
  const { command, args, env } = processStartTimeCommand(pid, platform, process.env);
  let started: string | undefined;
  try {
    started = NodeChildProcess.execFileSync(command, args, {
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PROCESS_START_TIME_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch {
    // An unreadable start time leaves the owner standing.
  }
  return processStartedBeforeRecord(started, recordedAt, platform);
};

const readMarker = (file: string, limit: number, allowHardlink = false) => {
  const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || (!allowHardlink && stat.nlink !== 1) || stat.size > limit)
    throw new Error(`Unrecognized setup marker: ${file}`);
  return NodeFS.readFileSync(file, "utf8");
};

type StageIdentity = Pick<NodeFS.BigIntStats, "ino" | "birthtimeNs">;
const stageKey = (stage: StageIdentity) => `${stage.ino}/${stage.birthtimeNs}`;
const stageWarning = (error: unknown) => {
  const reason = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Dependency stage cleanup incomplete in ${markerDir}. ${reason}\n`);
};

// A later fallback can publish its own terminal marker while an orphan installer
// is still writing. Remember that hold outside the stage, just like a removal in progress.
const receiptPattern = /^(remove|keep) ([1-9]\d*\/\d+)(?: (\d+))?\n$/;
const recordStage = (stage: StageIdentity, action: "keep" | "remove", finished?: bigint) => {
  const record = `${action} ${stageKey(stage)}${finished === undefined ? "" : " " + finished}\n`;
  NodeFS.writeFileSync(stageReceipt, record, { flag: "wx", mode: 0o600 });
  return record;
};

// Legacy stages have no receipt. Recognize the local shared, sparse clone made by
// this setup script. Its detached commit can predate the current worktree HEAD.
const verifyLegacyStage = async (admin: string) => {
  const config = "repo/.git/config";
  const revision = "repo/.git/HEAD";
  const alternate = "repo/.git/objects/info/alternates";
  const sparse = "repo/.git/info/sparse-checkout";
  await checkWindowsWorktreeFiles(staging, { targets: [config, revision, alternate, sparse] });
  const names = NodeFS.readdirSync(staging);
  const read = (file: string) => readMarker(NodePath.join(staging, file), 64 * 1024)?.trimEnd();
  const origin = read(config)?.match(/^\[remote "origin"\]\r?\n\s*url = (.+)$/m)?.[1];
  const objects = read(alternate);
  // Some older private copies retained just HEAD and config in .git.
  const minimal =
    NodeFS.readdirSync(NodePath.join(staging, "repo/.git")).length === 2 &&
    NodeFS.lstatSync(NodePath.join(staging, "repo/node_modules"), {
      throwIfNoEntry: false,
    })?.isDirectory();
  const shared =
    objects &&
    NodePath.isAbsolute(objects) &&
    NodePath.relative(NodePath.resolve(admin, "../../objects"), objects) === "" &&
    read(sparse)?.replaceAll("\r\n", "\n") === "/*\n!/.repos/";
  if (
    names.length !== 1 ||
    names[0] !== "repo" ||
    !origin ||
    !NodePath.isAbsolute(origin) ||
    NodePath.relative(worktree, origin) !== "" ||
    (!minimal && !shared) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(read(revision) ?? "")
  )
    throw new Error("Unrecognized or unfinished private clone");
};

// @effect-diagnostics-next-line extendsNativeError:off -- Setup runs before workspace dependencies are installed.
class StageHoldError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "StageHoldError";
  }
}

const hasUnprotectedStage = () => {
  if (!isWindows) return false;
  let stage: NodeFS.BigIntStats | undefined;
  try {
    stage = NodeFS.lstatSync(staging, { bigint: true, throwIfNoEntry: false });
  } catch {
    return true;
  }
  if (!stage || !stage.isDirectory() || stage.ino === 0n) return false;
  try {
    const match = readMarker(stageReceipt, 128)?.match(receiptPattern);
    return match?.[2] !== stageKey(stage);
  } catch {
    return true;
  }
};

const cleanDependencyStage = async (
  source: { owned: StageIdentity } | { terminal: string | undefined; admin: string },
) => {
  try {
    const stage = NodeFS.lstatSync(staging, { bigint: true, throwIfNoEntry: false });
    let receipt = readMarker(stageReceipt, 128);
    if (!stage) {
      if (receipt && receiptPattern.test(receipt)) NodeFS.unlinkSync(stageReceipt);
      return;
    }
    if (!stage.isDirectory() || stage.ino === 0n) throw new Error("Unrecognized stage root");
    if ("owned" in source) {
      if (stageKey(source.owned) !== stageKey(stage)) throw new Error("Dependency stage changed");
    } else {
      const finished =
        source.terminal && NodeFS.lstatSync(source.terminal, { bigint: true }).mtimeNs;
      if (!finished || stage.birthtimeNs > finished || receipt?.startsWith("keep ")) {
        if (receipt === undefined) {
          try {
            recordStage(stage, "keep");
          } catch (holdError) {
            throw new StageHoldError(
              `Could not record hold for interrupted dependency stage at ${staging}: ${holdError instanceof Error ? holdError.message : String(holdError)}`,
              holdError,
            );
          }
        }
        throw new Error("An interrupted installer may still be writing");
      }
      if (receipt === undefined) {
        await verifyLegacyStage(source.admin);
        receipt = recordStage(stage, "remove", finished);
      }
    }
    const match = receipt?.match(receiptPattern);
    if (match?.[1] !== "remove" || match[2] !== stageKey(stage))
      throw new Error("Dependency stage ownership changed");
    const finished = match[3]
      ? BigInt(match[3])
      : NodeFS.lstatSync(stageReceipt, { bigint: true }).mtimeNs;
    setupStep("Removing the dependency stage");
    await removeWindowsDependencyStage(staging, stage.ino, finished, {
      expectedVolumeSerial: stage.dev,
    });
    process.stderr.write(`Removed dependency stage at ${staging}.\n`);
    if (readMarker(stageReceipt, 128) === receipt) NodeFS.unlinkSync(stageReceipt);
  } catch (error) {
    if (error instanceof StageHoldError) throw error;
    stageWarning(error);
  }
};

const clearClaim = (directory: string) => {
  const stat = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return;
  if (
    !stat.isDirectory() ||
    stat.uid !== NodeFS.lstatSync(markerDir).uid ||
    (stat.mode & 0o077) !== 0
  )
    throw new Error(`Unrecognized setup owner: ${directory}`);
  const entries = NodeFS.readdirSync(directory);
  for (const name of entries) {
    const file = NodePath.join(directory, name);
    const entry = NodeFS.lstatSync(file);
    if (
      (name !== "proof" && name !== "done") ||
      !entry.isFile() ||
      entry.uid !== stat.uid ||
      entry.size > 128 * 1024
    )
      throw new Error(`Unrecognized setup owner file: ${file}`);
  }
  for (const name of entries) NodeFS.unlinkSync(NodePath.join(directory, name));
  NodeFS.rmdirSync(directory);
};

const clearEmptyWindowsClaim = async (directory: string) => {
  const before = NodeFS.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!before) return;
  const preserved = `Preserving abandoned setup claim at ${directory}.`;
  if (!before.isDirectory() || before.ino === 0n || NodeFS.readdirSync(directory).length)
    return preserved;
  try {
    await checkWindowsWorktreeFiles(directory, { targets: [] });
  } catch (error) {
    if (!(error instanceof WindowsWorktreeInspectionError)) throw error;
    return `${error.message}. ${preserved}`;
  }
  const current = NodeFS.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!current) return;
  if (!sameSetupFile(current, before)) return preserved;
  try {
    NodeFS.rmdirSync(directory);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOTEMPTY")) throw error;
    return preserved;
  }
};

let cancelSignal: NodeJS.Signals | undefined;
let stopActiveInstall: (() => void) | undefined;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    cancelSignal = signal;
    cancelSetupSteps(`Cancelled by ${signal}.`);
    stopActiveInstall?.();
  });
}
/** Ends a cancelled setup, also when the signal arrived during the synchronous work just done. */
const requireActive = async () => {
  // Node reads signals once per turn of its event loop, and this turn can be past that point.
  await NodeTimersPromises.setImmediate();
  await NodeTimersPromises.setImmediate();
  if (cancelSignal) throw new Error(`Cancelled by ${cancelSignal}.`);
};

const installErrorPaths = (error: Error, output: string): string[] => {
  const paths: string[] = [];
  if ("path" in error && typeof error.path === "string" && error.path.length > 0) {
    paths.push(error.path);
  }
  for (const candidate of extractWindowsFailurePaths(output)) paths.push(candidate);
  for (const candidate of extractWindowsFailurePaths(error.message)) paths.push(candidate);
  return paths;
};

const isConfirmedLaunchFailure = (error: unknown): boolean =>
  error instanceof Error && "processTreePhase" in error && error.processTreePhase === "launch";

const installOnce = async (
  cwd: string,
  totalDeadline: ReturnType<typeof setupTotalDeadline>,
): Promise<{ readonly error: Error; readonly output: string } | undefined> => {
  await requireActive();
  if (totalDeadline.signal.aborted || totalDeadline.remainingMs() <= 0) {
    throw new Error("The setup reached its time limit before starting the dependency install.");
  }
  let tree: ReturnType<typeof spawnTree>;
  try {
    // Closed stdin and --yes keep pnpm unattended. The shell also handles Windows vp shims.
    tree = spawnTree("vp i --frozen-lockfile -- --yes", [], {
      cwd,
      shell: true,
      endOnExit: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        T3CODE_WORKTREE_PATH: cwd,
        ...(isWindows ? { NO_GRAPHICS: "1" } : {}),
      },
    });
  } catch (spawnError) {
    await requireActive();
    if (totalDeadline.signal.aborted) {
      throw new Error("The setup reached its time limit during the dependency install.", {
        cause: spawnError,
      });
    }
    return {
      error: spawnError instanceof Error ? spawnError : new Error(String(spawnError)),
      output: "",
    };
  }
  let output = "";
  for (const [source, target] of [
    [tree.child.stdout, process.stdout],
    [tree.child.stderr, process.stderr],
  ] as const) {
    source?.setEncoding("utf8");
    source?.on("data", (chunk: string) => {
      target.write(chunk);
      output = (output + chunk).slice(-8_000);
    });
  }
  let stopRequested = false;
  let stopError: unknown;
  const requestStop = () => {
    if (stopRequested) return;
    stopRequested = true;
    try {
      tree.stop();
    } catch (error) {
      stopError = error;
    }
  };
  const onDeadline = () => requestStop();
  stopActiveInstall = requestStop;
  totalDeadline.signal.addEventListener("abort", onDeadline, { once: true });
  if (cancelSignal || totalDeadline.signal.aborted) requestStop();
  let result: Awaited<typeof tree.done>;
  try {
    result = await tree.done;
  } catch (error) {
    // Allow any pending process signal to be delivered before classifying the tree.done rejection.
    await NodeTimersPromises.setImmediate();
    await NodeTimersPromises.setImmediate();
    if (!isConfirmedLaunchFailure(error) || stopError !== undefined) {
      const detail = error instanceof Error ? error.message : String(error);
      if (cancelSignal) {
        throw new InstallerTerminationError(
          `Cancelled by ${cancelSignal}, but could not confirm the dependency installer stopped: ${detail}`,
          error,
        );
      }
      if (totalDeadline.signal.aborted) {
        throw new InstallerTerminationError(
          `The setup reached its time limit during the dependency install, and could not confirm the installer stopped: ${detail}`,
          error,
        );
      }
      throw new InstallerTerminationError(
        `Could not confirm the dependency installer stopped: ${detail}`,
        error,
      );
    }
    if (cancelSignal) throw new Error(`Cancelled by ${cancelSignal}.`, { cause: error });
    if (totalDeadline.signal.aborted) {
      throw new Error("The setup reached its time limit during the dependency install.", {
        cause: error,
      });
    }
    return {
      error: error instanceof Error ? error : new Error(String(error)),
      output,
    };
  } finally {
    totalDeadline.signal.removeEventListener("abort", onDeadline);
    stopActiveInstall = undefined;
  }
  if (stopError !== undefined && tree.child.pid !== undefined) {
    const detail = stopError instanceof Error ? stopError.message : String(stopError);
    throw new InstallerTerminationError(
      `Could not confirm the dependency installer stopped: ${detail}`,
      stopError,
    );
  }
  await requireActive();
  if (totalDeadline.signal.aborted) {
    throw new Error("The setup reached its time limit during the dependency install.");
  }
  if (result.code !== 0) {
    const detail =
      output.trimEnd().split("\n").slice(-30).join("\n") ||
      (result.signal
        ? `Dependency install ended by signal ${result.signal}.`
        : `Dependency install exited with code ${result.code ?? "unknown"}.`);
    return {
      error: new Error(detail),
      output,
    };
  }
  return undefined;
};

const install = async (cwd: string, totalDeadline: ReturnType<typeof setupTotalDeadline>) => {
  const first = await installOnce(cwd, totalDeadline);
  if (!first) return;
  if (!isWindows) throw first.error;
  await requireActive();
  const requireRemainingTime = () => {
    if (!totalDeadline.signal.aborted && totalDeadline.remainingMs() > 0) return;
    process.stderr.write(
      "Dependency install failed with no time left inside the setup time limit for a rerun.\n",
    );
    throw first.error;
  };
  requireRemainingTime();
  const diagnosticTimeoutMs = windowsHolderLookupBudgetMs(totalDeadline.remainingMs());
  const paths = installErrorPaths(first.error, first.output);
  if (paths.length > 0 && diagnosticTimeoutMs > 0) {
    await logWindowsFileHolders(paths, {
      signal: AbortSignal.any([setupCancelSignal, totalDeadline.signal]),
      timeoutMs: diagnosticTimeoutMs,
    });
  }
  await requireActive();
  requireRemainingTime();
  setupStep("Retrying the dependency install");
  const second = await installOnce(cwd, totalDeadline);
  if (second) throw second.error;
};

const installInPlace = async (
  verified: ReadonlySet<string>,
  totalDeadline: ReturnType<typeof setupTotalDeadline>,
) => {
  if (totalDeadline.signal.aborted || totalDeadline.remainingMs() <= 0) {
    throw new Error("The setup reached its time limit before falling back to an in-place install.");
  }
  if (isWindows && !(await windowsInstallTargetsSafe(worktree, verified)))
    throw new Error("Existing dependency files could not be verified. Keeping them in place.");
  await NodeFSP.writeFile(inPlaceMarker, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  let keepInPlaceMarker = false;
  try {
    setupStep("Installing dependencies in place");
    await install(worktree, totalDeadline);
  } catch (error) {
    if (error instanceof InstallerTerminationError) keepInPlaceMarker = true;
    throw error;
  } finally {
    if (!keepInPlaceMarker && readMarker(inPlaceMarker, 32) === `${process.pid}\n`) {
      await NodeFSP.unlink(inPlaceMarker);
    }
  }
};

const linkEnvFiles = async (project: string, rootDevice: bigint) => {
  const links: Array<{ name: string; stamp: string }> = [];
  for (const name of setupEnvFiles) {
    const source = await setupEnvTarget(project, name);
    if (!source) continue;
    const target = NodePath.join(worktree, name);
    if (!(await setupLinkParent(worktree, name, rootDevice))) continue;
    try {
      await NodeFSP.symlink(source, target, "file");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
      throw error;
    }
    const link = await NodeFSP.lstat(target, { bigint: true });
    if (!link.isSymbolicLink() || link.dev !== rootDevice)
      throw new Error("Setup link changed before sealing");
    links.push({ name, stamp: setupFileStamp(link) });
  }
  return links;
};

/** Changes when an install writes its record, which names the store it used. */
const installRecordStamp = () => {
  const record = NodeFS.lstatSync(pnpmInstallRecord(worktree), {
    bigint: true,
    throwIfNoEntry: false,
  });
  return record && setupFileStamp(record);
};

/** Lets later worktrees link the packages of the store this install used, and says why this one's are copies. */
const checkStore = async (earlierRecord: string | undefined) => {
  const modules = NodePath.join(worktree, "node_modules");
  // Settings and the install's own environment choose the store, so only the install's record names it.
  // An install that had nothing to do, or keeps its modules elsewhere, leaves an earlier one's record.
  if (installRecordStamp() === earlierRecord) return;
  const storeDir = pnpmStoreDir(worktree);
  if (storeDir === undefined) return;
  const paths = [`  store:    ${storeDir}`, `  worktree: ${worktree}`];
  const warn = (...lines: string[]) => process.stderr.write(["", ...lines, "", ""].join("\n"));
  if (NodeFS.statSync(storeDir).dev !== NodeFS.statSync(modules).dev) {
    warn(
      "WARNING: the pnpm store is on a different filesystem than this worktree.",
      ...paths,
      "pnpm cannot hardlink or clone across filesystems, so it copied every package into node_modules.",
      "Fix: put the store on the worktree's filesystem, for example:",
      `  pnpm config set store-dir ${JSON.stringify(NodePath.join(NodePath.dirname(worktree), ".pnpm-store"))} --global`,
    );
    return;
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Setup runs before workspace dependencies are available.
  if (process.platform === "linux") {
    setupStep("Checking the pnpm store");
    const shared = await shareStoreFiles(
      storeDir,
      process.umask(),
      AbortSignal.any([setupCancelSignal, setupOptionalLimit()]),
    );
    if (shared > 0) {
      process.stdout.write(
        `Let everyone read ${shared} private files and folders of the pnpm store ${storeDir}. pnpm copied such files into this worktree and links them into later ones.\n`,
      );
      return;
    }
  }
  if (NodeFS.statfsSync(modules).type !== EXT_FILESYSTEM) return;
  const { sampled, copied } = sampleCopiedPackages(modules);
  if (copied * 2 > sampled)
    warn(
      "WARNING: most of the packages checked in this worktree are copies, not links to the pnpm store.",
      ...paths,
      `${copied} of ${sampled} checked packages are copies. If the rest are too, this worktree takes gigabytes of its own.`,
      `Fix: compare the modes in ${NodePath.join(storeDir, "files")} with umask ${process.umask().toString(8).padStart(4, "0")}, since pnpm copies a file with other read or run permissions than that gives, and check \`pnpm config get package-import-method\`.`,
    );
};

/** Returns the check for after the install. A record that cannot be read before it fails that check, not the setup. */
const prepareStoreCheck = () => {
  try {
    const earlierRecord = installRecordStamp();
    return () => checkStore(earlierRecord);
  } catch (error) {
    return async () => {
      throw error;
    };
  }
};

const publishDone = (marker: string) => {
  if (marker === "") {
    NodeFS.writeFileSync(doneMarker, marker, { flag: "wx" });
    return;
  }
  const pending = NodePath.join(claim, "done");
  NodeFS.writeFileSync(pending, marker, { flag: "wx" });
  NodeFS.linkSync(pending, doneMarker);
  NodeFS.unlinkSync(pending);
};

const setup = async () => {
  const project = process.env.T3CODE_PROJECT_ROOT;
  if (!project)
    throw new Error("T3CODE_PROJECT_ROOT is not set. Run this through the t3.json setup action.");
  const projectRoot = await NodeFSP.realpath(project);

  NodeFS.mkdirSync(markerDir, { recursive: true });
  const markerDirectory = NodeFS.lstatSync(markerDir, { bigint: true });
  const rootDevice = NodeFS.lstatSync(worktree, { bigint: true }).dev;
  if (
    !markerDirectory.isDirectory() ||
    markerDirectory.dev !== rootDevice ||
    (isWindows && NodePath.relative(markerDir, await NodeFSP.realpath(markerDir)) !== "")
  )
    throw new Error("Setup marker directory is redirected");
  let canRecordProof = true;
  if (isWindows) {
    try {
      await checkWindowsWorktreeFiles(markerDir, {
        targets: [runningMarker, doneMarker, failedMarker, inPlaceMarker, stageReceipt].map(
          (file) => NodePath.basename(file),
        ),
      });
    } catch (error) {
      if (
        !(error instanceof WindowsWorktreeInspectionError) ||
        error.check === "reparse-root" ||
        error.check === "reparse-parent" ||
        !sameSetupFile(await NodeFSP.lstat(markerDir, { bigint: true }), markerDirectory)
      )
        throw error;
      process.stderr.write(`${error.message} for setup markers. Setup proof is unavailable.\n`);
      canRecordProof = false;
    }
  }
  // Register before checking peers. A simultaneous contender either sees us or makes both back off.
  NodeFS.mkdirSync(claim, { mode: 0o700 });
  const ownClaim = isWindows ? NodeFS.lstatSync(claim, { bigint: true }) : undefined;
  let running = false;
  let deferredStage: StageIdentity | undefined;
  const stageOwnership = {
    claim: (stage: StageIdentity) => {
      recordStage(stage, "keep");
    },
    release: (stage: StageIdentity) => {
      const pending = NodePath.join(claim, "stage-cleanup");
      try {
        if (readMarker(stageReceipt, 128) !== `keep ${stageKey(stage)}\n`) {
          throw new Error("Dependency stage ownership changed");
        }
        NodeFS.writeFileSync(pending, `remove ${stageKey(stage)}\n`, {
          flag: "wx",
          mode: 0o600,
        });
        NodeFS.renameSync(pending, stageReceipt);
        deferredStage = stage;
      } catch (error) {
        try {
          NodeFS.unlinkSync(pending);
        } catch {
          // Promotion temp file may not have been created.
        }
        stageWarning(error);
      }
    },
  };
  try {
    let preservedClaim: string | undefined;
    for (const name of NodeFS.readdirSync(markerDir)) {
      if (name === claimName) continue;
      const owner = /^setup-owner-([1-9]\d*)$/.exec(name);
      if (!owner) continue;
      const directory = NodePath.join(markerDir, name);
      if (ownerAlive(Number(owner[1]), directory))
        throw new Error(`Another worktree setup is running. Check ${directory}.`);
      if (isWindows) {
        const reason = await clearEmptyWindowsClaim(directory);
        preservedClaim ??= reason;
      } else clearClaim(directory);
    }
    if (preservedClaim) process.stderr.write(preservedClaim + "\n");
    const previous = readMarker(runningMarker, 32);
    if (
      previous !== undefined &&
      (!/^[1-9]\d*\n$/.test(previous) || ownerAlive(Number(previous), runningMarker))
    )
      throw new Error(`Another worktree setup may still be running. Check ${runningMarker}.`);
    if (await hasSetupEntry(inPlaceMarker))
      throw new Error(
        `An interrupted in-place install may still be writing. Verify its installer has stopped before clearing ${inPlaceMarker}.`,
      );

    let context = await setupCheckout(worktree, projectRoot);
    if (isWindows && context) {
      try {
        await checkWindowsWorktreeFiles(context.admin);
      } catch (error) {
        if (
          (await hasSetupEntry(NodePath.join(context.admin, setupProofName))) ||
          !(error instanceof WindowsWorktreeInspectionError)
        )
          throw error;
        process.stderr.write(`${error.message} for Git setup metadata. Installing in place.\n`);
        context = null;
      }
    }
    const gitFile = await NodeFSP.lstat(NodePath.join(worktree, ".git"), { bigint: true });
    if (context && (!gitFile.isFile() || gitFile.dev !== rootDevice || gitFile.ino === 0n))
      throw new Error("Setup checkout identity could not be verified");
    const priorProof = context && (await readSetupProof(context.admin, projectRoot, worktree));
    const previousDone = readMarker(doneMarker, 128, isWindows);
    if (previousDone !== undefined && previousDone !== "" && previousDone !== priorProof?.marker)
      throw new Error("Unrecognized setup success marker");
    const previousFailure = readMarker(failedMarker, 64 * 1024);
    if (previousFailure !== undefined && !/^Setup exited with code \d+\./.test(previousFailure))
      throw new Error("Unrecognized setup failure marker");

    if (!canRecordProof && (previous !== undefined || previousFailure !== undefined))
      throw new Error("Existing setup markers could not be verified. Keeping them in place.");
    if (isWindows && canRecordProof && context) {
      const terminal =
        previousFailure !== undefined
          ? failedMarker
          : previousDone !== undefined
            ? doneMarker
            : undefined;
      await cleanDependencyStage({ terminal, admin: context.admin });
    }
    if (previous !== undefined) NodeFS.unlinkSync(runningMarker);
    if (previousFailure !== undefined) NodeFS.unlinkSync(failedMarker);
    NodeFS.writeFileSync(runningMarker, `${process.pid}\n`, { flag: "wx" });
    running = true;
    const verifiedModules = new Set<string>();
    if (context && priorProof) {
      const sameFiles = await setupCheck("Checking the installed dependencies", async (signal) => {
        if (isWindows)
          await checkWindowsWorktreeFiles(worktree, {
            modules: Object.keys(priorProof.modules),
            targets: Object.keys(priorProof.modules),
            signal,
          });
        return matchesSetupFiles(priorProof, worktree, signal);
      });
      const canReuse = isWindows
        ? !priorProof.inPlace &&
          (previousDone === priorProof.marker || (previousDone === undefined && canRecordProof)) &&
          (await windowsInstallInputsUnchanged(worktree, priorProof.head))
        : context.head === priorProof.head &&
          hasSetupOnlyStatus(priorProof, setupStatus(worktree)) &&
          !(await hasSetupEntry(staging));
      if (sameFiles && canReuse) {
        await requireActive();
        if (previousDone === priorProof.marker) return;
        // A run that stopped after writing the proof left no success marker.
        if (!(await hasSetupDone(doneMarker, priorProof.marker, rootDevice))) {
          if (previousDone !== undefined) NodeFS.unlinkSync(doneMarker);
          publishDone(priorProof.marker);
        }
        return;
      }
      for (const name of Object.keys(priorProof.modules)) {
        if (sameFiles && isWindows) verifiedModules.add(name);
        else if (!sameFiles && (await hasSetupEntry(NodePath.join(worktree, name))))
          throw new Error(
            "Installed files changed since setup. Resolve local changes before reinstalling.",
          );
      }
    }
    if (isWindows && !(await windowsInstallTargetsSafe(worktree, verifiedModules)))
      throw new Error("Existing dependency files could not be verified. Keeping them in place.");
    if (
      previousDone !== undefined &&
      (!isWindows || (canRecordProof && NodeFS.lstatSync(doneMarker).nlink === 1))
    )
      NodeFS.unlinkSync(doneMarker);
    if (isWindows && (await hasSetupEntry(doneMarker))) canRecordProof = false;
    if (isWindows && !canRecordProof && priorProof)
      throw new Error("Existing setup proof could not be verified. Keeping it in place.");
    if (context && priorProof) await NodeFSP.unlink(NodePath.join(context.admin, setupProofName));
    const checkInstalledStore = prepareStoreCheck();
    const totalDeadline = setupTotalDeadline();
    const installed =
      context &&
      canRecordProof &&
      verifiedModules.size === 0 &&
      (await installWorktreeDependencies(
        worktree,
        context.head,
        staging,
        claimName,
        (cwd) => install(cwd, totalDeadline),
        stageOwnership,
        totalDeadline,
      ));
    if (!installed) {
      await requireActive();
      if (totalDeadline.signal.aborted || totalDeadline.remainingMs() <= 0) {
        throw new Error(
          "The setup reached its time limit before falling back to an in-place install.",
        );
      }
      if (deferredStage !== undefined)
        process.stderr.write(
          "Attempting an in-place install before removing the dependency stage.\n",
        );
      else if (await hasSetupEntry(staging))
        process.stderr.write(
          `Preserving dependency stage at ${staging}. Attempting an in-place install.\n`,
        );
      await installInPlace(verifiedModules, totalDeadline);
    }
    // Once the dependencies are published, only the proof makes them releasable, so nothing that can
    // fail or be cancelled runs between them and the proof.
    const links = await linkEnvFiles(projectRoot, rootDevice);
    const recorded = installed
      ? installed.seal
      : isWindows && canRecordProof && context
        ? await inspectWindowsInPlaceModules(worktree).catch((error) => {
            if (setupCancelSignal.aborted) throw setupCancelSignal.reason;
            if (error instanceof SealRetryExhaustedError) throw error;
            const reason =
              error instanceof WindowsWorktreeInspectionError
                ? error.message
                : error instanceof Error && error.name === "TimeoutError"
                  ? "In-place dependencies could not be verified in time"
                  : "In-place dependencies could not be verified";
            process.stderr.write(`${reason}. Keeping the checkout.\n`);
            return null;
          })
        : null;
    const marker = context && recorded ? NodeCrypto.randomUUID() + "\n" : "";
    if (context && recorded) {
      await writeSetupProof(context.admin, NodePath.join(claim, "proof"), {
        root: projectRoot,
        checkout: setupFileStamp(gitFile),
        head: context.head,
        marker,
        ...recorded,
        ...(!isWindows && recorded.posixMetadataV1
          ? {
              markerMetadataV1: await sealSetupMarkers(
                worktree,
                "setup-running",
                AbortSignal.timeout(30_000),
              ).catch(() => undefined),
            }
          : {}),
        ...(!installed ? { inPlace: true as const } : {}),
        links,
      });
    }
    // A worktree works without this check, only larger, so one that fails is only reported.
    await checkInstalledStore().catch(async (error: unknown) => {
      await requireActive();
      process.stderr.write(
        `The pnpm store could not be checked: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
    await requireActive();
    if (hasUnprotectedStage()) {
      throw new StageHoldError(
        `Refusing to publish setup success while dependency stage at ${staging} has no hold receipt.`,
      );
    }
    if (!(isWindows && (await hasSetupEntry(doneMarker)))) publishDone(marker);
  } catch (error) {
    if (
      running &&
      !hasUnprotectedStage() &&
      !NodeFS.lstatSync(doneMarker, { throwIfNoEntry: false })
    ) {
      const detail = error instanceof Error ? error.message : String(error);
      NodeFS.writeFileSync(failedMarker, `Setup exited with code 1.\n${detail.slice(-8_000)}\n`, {
        flag: "wx",
      });
    }
    throw error;
  } finally {
    if (running && readMarker(runningMarker, 32) === `${process.pid}\n`) {
      if (deferredStage !== undefined) await cleanDependencyStage({ owned: deferredStage });
      NodeFS.unlinkSync(runningMarker);
    }
    if (isWindows) {
      const current = NodeFS.lstatSync(claim, { bigint: true, throwIfNoEntry: false });
      if (
        current?.isDirectory() &&
        ownClaim &&
        current.ino === ownClaim.ino &&
        current.dev === ownClaim.dev &&
        current.birthtimeNs === ownClaim.birthtimeNs &&
        NodeFS.readdirSync(claim).length === 0
      )
        NodeFS.rmdirSync(claim);
    } else clearClaim(claim);
  }
};

const stopHeartbeat = startSetupHeartbeat((text) => process.stderr.write(text));
try {
  await setup();
} finally {
  stopHeartbeat();
}
