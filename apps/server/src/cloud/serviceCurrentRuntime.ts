// @effect-diagnostics nodeBuiltinImport:off -- Shared with the standalone launcher, which has no Effect runtime.
// @effect-diagnostics globalTimers:off -- Bounded retry for transient Windows file rename locks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SERVICE_STATE_FILE,
  SERVICE_UNIT_RELOAD_PENDING_FILE,
  compareExactServiceVersions,
  decodeServiceUnit,
  encodeServiceTask,
  isExactServiceVersion,
  migrateServiceUnitToCurrent,
  parseServiceState,
  serviceUnitBaseDirOf,
  serviceUnitProgramOf,
  stripWindowsExtendedPrefix,
} from "./serviceProtocol.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

const SERVICE_CURRENT_DIR = "current";
const SERVICE_CURRENT_VERSION_FILE = ".version";

const WINDOWS_RENAME_ATTEMPTS = 10;
const WINDOWS_RENAME_RETRY_MS = 25;

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime, and link syscalls must match the real host OS.
const isWindowsFs = () => NodeOS.platform() === "win32";

const normalizePath = (value: string, windows: boolean) =>
  windows ? stripWindowsExtendedPrefix(value) : value;

const foldPath = (value: string, windows: boolean) =>
  windows ? stripWindowsExtendedPrefix(value).toLowerCase() : value;

const isWindowsTransientLock = (code: string) =>
  code === "EPERM" || code === "EBUSY" || code === "EACCES";

/** Fsyncs a directory after atomic renames; Windows returns EPERM and NTFS journals them itself. */
export async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

/** Writes a file via a synced sibling temp file and atomic rename. */
export async function replaceFileDurably(
  filePath: string,
  contents: string | Uint8Array,
): Promise<void> {
  const directory = NodePath.dirname(filePath);
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export function serviceCurrentDir(
  baseDir: string,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string {
  return pathModule.join(baseDir, "runtime", SERVICE_CURRENT_DIR);
}

export function serviceCurrentEntryPath(
  baseDir: string,
  platform: NodeJS.Platform,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string {
  return pathModule.join(
    serviceCurrentDir(baseDir, pathModule),
    platform === "win32" ? "t3.exe" : "t3",
  );
}

export function serviceCurrentTargetVersion(
  versionsDir: string,
  candidate: string,
  windows = isWindowsFs(),
): string | undefined {
  const pathModule = windows ? NodePath.win32 : NodePath.posix;
  const resolvedDir = pathModule.resolve(normalizePath(versionsDir, windows));
  const resolvedCandidate = pathModule.resolve(normalizePath(candidate, windows));
  const relative = pathModule.relative(
    foldPath(resolvedDir, windows),
    foldPath(resolvedCandidate, windows),
  );
  if (
    relative.length === 0 ||
    relative.startsWith("..") ||
    pathModule.isAbsolute(relative) ||
    relative.includes("/") ||
    relative.includes("\\")
  ) {
    return undefined;
  }
  const version = pathModule.basename(resolvedCandidate);
  return isExactServiceVersion(version) ? version : undefined;
}

export interface ServiceCurrentRuntimeFs {
  readonly mkdir: (
    path: string,
    options?: { readonly recursive?: boolean; readonly mode?: number },
  ) => Promise<unknown>;
  readonly lstat: (path: string) => Promise<NodeFS.Stats>;
  readonly stat: (path: string) => Promise<NodeFS.Stats>;
  readonly link: (existingPath: string, newPath: string) => Promise<void>;
  readonly copyFile: (source: string, destination: string) => Promise<void>;
  readonly symlink: (target: string, path: string) => Promise<void>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
  readonly readlink: (path: string) => Promise<string>;
  readonly realpath: (path: string) => Promise<string>;
  readonly readFileUtf8: (path: string) => Promise<string>;
  readonly replaceFile: (path: string, contents: string) => Promise<void>;
  readonly syncDir: (directory: string) => Promise<void>;
}

const defaultFs: ServiceCurrentRuntimeFs = {
  mkdir: (path, options) => NodeFSP.mkdir(path, options),
  lstat: (path) => NodeFSP.lstat(path),
  stat: (path) => NodeFSP.stat(path),
  link: (existingPath, newPath) => NodeFSP.link(existingPath, newPath),
  copyFile: (source, destination) => NodeFSP.copyFile(source, destination),
  symlink: (target, path) => NodeFSP.symlink(target, path),
  rename: (oldPath, newPath) => NodeFSP.rename(oldPath, newPath),
  unlink: (path) => NodeFSP.unlink(path),
  readlink: (path) => NodeFSP.readlink(path),
  realpath: (path) => NodeFSP.realpath(path),
  readFileUtf8: (path) => NodeFSP.readFile(path, "utf8"),
  replaceFile: (path, contents) => replaceFileDurably(path, contents),
  syncDir: (directory) => syncDirectory(directory),
};

async function renameWithWindowsRetry(
  fs: Pick<ServiceCurrentRuntimeFs, "rename">,
  source: string,
  destination: string,
  retryMs: number,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!isWindowsTransientLock(code) || attempt >= WINDOWS_RENAME_ATTEMPTS) throw error;
      if (retryMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      }
    }
  }
}

async function readLinkTargetVersion(
  baseDir: string,
  currentPath: string,
  windows: boolean,
  fs: Pick<ServiceCurrentRuntimeFs, "readlink" | "realpath">,
): Promise<string | undefined> {
  const linkTarget = await fs.readlink(currentPath);
  const resolvedLink = NodePath.resolve(
    NodePath.dirname(currentPath),
    normalizePath(linkTarget, windows),
  );
  const realTarget = await fs.realpath(currentPath).catch(() => undefined);
  const versionsDir = NodePath.join(baseDir, "runtime", "versions");
  const realVersionsDir = await fs.realpath(versionsDir).catch(() => versionsDir);
  for (const candidate of [realTarget, resolvedLink]) {
    if (candidate === undefined) continue;
    for (const dir of [versionsDir, realVersionsDir]) {
      const version = serviceCurrentTargetVersion(dir, candidate, windows);
      if (version !== undefined) return version;
    }
  }
  return undefined;
}

/**
 * The exact version `<baseDir>/runtime/current` depends on through a symlink or junction.
 * Returns `undefined` when `runtime/current` is missing or is a real directory holding an
 * independent Windows hardlinked/copied executable. Rethrows unexpected I/O errors so pruning
 * fails closed.
 */
export async function readServiceCurrentLinkVersion(
  baseDir: string,
  options?: { readonly windowsFs?: boolean; readonly fs?: Partial<ServiceCurrentRuntimeFs> },
): Promise<string | undefined> {
  const fs = { ...defaultFs, ...options?.fs };
  const windows = options?.windowsFs ?? isWindowsFs();
  const currentPath = serviceCurrentDir(baseDir);
  let stats: NodeFS.Stats;
  try {
    stats = await fs.lstat(currentPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (!stats.isSymbolicLink()) return undefined;
  return readLinkTargetVersion(baseDir, currentPath, windows, fs);
}

/**
 * The exact version currently published at `<baseDir>/runtime/current` — the symlink target on
 * POSIX, or the `.version` stamp inside the Windows `runtime/current` directory.
 */
export async function readServiceCurrentVersion(
  baseDir: string,
  options?: { readonly windowsFs?: boolean; readonly fs?: Partial<ServiceCurrentRuntimeFs> },
): Promise<string | undefined> {
  const fs = { ...defaultFs, ...options?.fs };
  const windows = options?.windowsFs ?? isWindowsFs();
  const currentPath = serviceCurrentDir(baseDir);
  let stats: NodeFS.Stats;
  try {
    stats = await fs.lstat(currentPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    return readLinkTargetVersion(baseDir, currentPath, windows, fs);
  }
  if (!stats.isDirectory()) return undefined;
  const versionPath = NodePath.join(currentPath, SERVICE_CURRENT_VERSION_FILE);
  try {
    const raw = (await fs.readFileUtf8(versionPath)).trim();
    return isExactServiceVersion(raw) ? raw : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw error;
  }
}

export interface PointServiceCurrentOptions {
  /** Target platform for choosing `t3.exe` vs `t3` on Windows directory publication. */
  readonly targetPlatform?: NodeJS.Platform;
  /** On Windows, keep an existing running executable in place when `MoveFileExW` returns a lock error. */
  readonly allowLocked?: boolean;
  /** Override host filesystem mode (for deterministic cross-platform testing). */
  readonly windowsFs?: boolean;
  /** Override retry delay in ms (for deterministic testing). */
  readonly windowsRenameRetryMs?: number;
  /** Override filesystem operations (for deterministic interruption testing). */
  readonly fs?: Partial<ServiceCurrentRuntimeFs>;
}

export interface PointServiceCurrentResult {
  readonly changed: boolean;
  readonly locked: boolean;
}

/**
 * Publishes `<baseDir>/runtime/current` without a missing-path window: atomic symlink rename on
 * POSIX, or atomic in-place `MoveFileExW` over a hardlinked/copied executable on Windows.
 */
export async function pointServiceCurrentRuntime(
  baseDir: string,
  version: string,
  options?: PointServiceCurrentOptions,
): Promise<PointServiceCurrentResult> {
  if (!isExactServiceVersion(version)) {
    throw new Error(`'${version}' is not an exact t3 version.`);
  }
  const fs = { ...defaultFs, ...options?.fs };
  const windows = options?.windowsFs ?? isWindowsFs();
  const runtimeDir = NodePath.join(baseDir, "runtime");
  const currentPath = NodePath.join(runtimeDir, SERVICE_CURRENT_DIR);
  await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });

  if (!windows) {
    const posixRelativeTarget = NodePath.posix.join("versions", version);
    try {
      const stats = await fs.lstat(currentPath);
      if (!stats.isSymbolicLink()) {
        throw new Error(
          `Refusing to replace non-link path ${currentPath}; remove it and run \`t3 service install\`.`,
        );
      }
      const linkTarget = await fs.readlink(currentPath).catch(() => undefined);
      if (linkTarget === posixRelativeTarget) return { changed: false, locked: false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const suffix = `${process.pid}.${NodeCrypto.randomUUID()}`;
    const tempPath = NodePath.join(runtimeDir, `.${SERVICE_CURRENT_DIR}.${suffix}`);
    await fs.symlink(posixRelativeTarget, tempPath);
    try {
      await fs.rename(tempPath, currentPath);
      await fs.syncDir(runtimeDir);
    } finally {
      await fs.unlink(tempPath).catch(() => undefined);
    }
    return { changed: true, locked: false };
  }

  // Windows: keep `runtime/current` a real directory and replace the executable file atomically.
  try {
    const stats = await fs.lstat(currentPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(
        `Refusing to replace unexpected path ${currentPath}; remove it and run \`t3 service install\`.`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await fs.mkdir(currentPath, { recursive: true, mode: 0o700 });
  }

  const entryName = (options?.targetPlatform ?? "win32") === "win32" ? "t3.exe" : "t3";
  const sourceEntry = NodePath.join(runtimeDir, "versions", version, entryName);
  const currentEntry = NodePath.join(currentPath, entryName);
  const versionFile = NodePath.join(currentPath, SERVICE_CURRENT_VERSION_FILE);

  const sourceStats = await fs.stat(sourceEntry);
  if (!sourceStats.isFile()) {
    throw new Error(`Runtime executable ${sourceEntry} is not a regular file.`);
  }

  let existingEntryStats: NodeFS.Stats | undefined;
  try {
    const stats = await fs.lstat(currentEntry);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(
        `Refusing to replace unexpected path ${currentEntry}; remove it and run \`t3 service install\`.`,
      );
    }
    existingEntryStats = stats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const recordedVersion = await readServiceCurrentVersion(baseDir, {
    windowsFs: windows,
    fs,
  }).catch(() => undefined);
  if (
    existingEntryStats !== undefined &&
    recordedVersion === version &&
    existingEntryStats.dev === sourceStats.dev &&
    existingEntryStats.ino === sourceStats.ino &&
    existingEntryStats.ino !== 0
  ) {
    return { changed: false, locked: false };
  }

  const suffix = `${process.pid}.${NodeCrypto.randomUUID()}`;
  const tempEntry = NodePath.join(currentPath, `.${entryName}.${suffix}`);
  try {
    try {
      await fs.link(sourceEntry, tempEntry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        code !== "EXDEV" &&
        code !== "ENOTSUP" &&
        code !== "EPERM" &&
        code !== "EACCES" &&
        code !== "ENOSYS"
      ) {
        throw error;
      }
      await fs.copyFile(sourceEntry, tempEntry);
    }
    try {
      await renameWithWindowsRetry(
        fs,
        tempEntry,
        currentEntry,
        options?.windowsRenameRetryMs ?? WINDOWS_RENAME_RETRY_MS,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        options?.allowLocked === true &&
        existingEntryStats !== undefined &&
        isWindowsTransientLock(code)
      ) {
        return { changed: false, locked: true };
      }
      throw error;
    }
    await fs.replaceFile(versionFile, `${version}\n`);
    return { changed: true, locked: false };
  } finally {
    await fs.unlink(tempEntry).catch(() => undefined);
  }
}

export interface UnitReloadPendingState {
  readonly pending: boolean;
  /** Previously loaded launcher executables that pruning must keep until reload succeeds. */
  readonly programs: ReadonlyArray<string>;
  /** When true, reload state cannot enumerate every still-loaded executable; suspend pruning. */
  readonly suspendPrune: boolean;
}

export function unitReloadPendingPath(
  baseDir: string,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string {
  return pathModule.join(baseDir, "runtime", SERVICE_UNIT_RELOAD_PENDING_FILE);
}

/**
 * Reads `.unit-reload-pending`. Missing files return `pending: false`. Empty or unparseable
 * markers fail closed (`suspendPrune: true`), and unexpected I/O errors rethrow.
 */
export async function readUnitReloadPending(baseDir: string): Promise<UnitReloadPendingState> {
  const markerPath = unitReloadPendingPath(baseDir);
  let raw: string;
  try {
    raw = await NodeFSP.readFile(markerPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { pending: false, programs: [], suspendPrune: false };
    }
    throw error;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { pending: true, programs: [], suspendPrune: true };
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      readonly previousPrograms?: unknown;
      readonly suspendPrune?: unknown;
    };
    const programs = Array.isArray(parsed?.previousPrograms)
      ? parsed.previousPrograms.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
        )
      : undefined;
    if (programs === undefined) {
      return { pending: true, programs: [], suspendPrune: true };
    }
    const suspendPrune = parsed.suspendPrune === true || programs.length === 0;
    return { pending: true, programs, suspendPrune };
  } catch {
    return { pending: true, programs: [], suspendPrune: true };
  }
}

/**
 * Durably records the previously loaded launcher executable(s) before rewriting a unit file,
 * merging with any existing pending reload marker so repeated failed reloads never drop an
 * older manager-held version. Throws on failure so callers abort before rewriting the unit.
 */
export async function recordUnitReloadPending(
  baseDir: string,
  previousPrograms: ReadonlyArray<string>,
  options?: { readonly suspendPrune?: boolean },
): Promise<void> {
  const markerPath = unitReloadPendingPath(baseDir);
  await NodeFSP.mkdir(NodePath.dirname(markerPath), { recursive: true, mode: 0o700 });
  const existing = await readUnitReloadPending(baseDir).catch(() => ({
    pending: true,
    programs: [] as ReadonlyArray<string>,
    suspendPrune: true,
  }));
  const merged = Array.from(
    new Set([...existing.programs, ...previousPrograms.filter((entry) => entry.trim().length > 0)]),
  );
  const suspendPrune =
    existing.suspendPrune || options?.suspendPrune === true || merged.length === 0;
  await replaceFileDurably(
    markerPath,
    `${JSON.stringify({ previousPrograms: merged, suspendPrune }, null, 2)}\n`,
  );
}

export async function clearUnitReloadPending(baseDir: string): Promise<void> {
  await NodeFSP.rm(unitReloadPendingPath(baseDir), { force: true });
}

const canonicalizeSync = (dir: string): string => {
  try {
    return NodeFS.realpathSync(dir);
  } catch {
    return NodePath.resolve(dir);
  }
};

const normalizeComparableProgram = (value: string, windows: boolean): string => {
  const stripped = windows ? stripWindowsExtendedPrefix(value) : value;
  const normalized = stripped.replaceAll("\\", "/").replace(/\/+$/, "");
  return windows ? normalized.toLowerCase() : normalized;
};

function isStableServiceUnitProgram(
  program: string | undefined,
  ownedBaseDirs: ReadonlyArray<string>,
  windowsTask: boolean,
  canonicalizeDir: (dir: string) => string = canonicalizeSync,
): boolean {
  if (program === undefined) return false;
  const actual = normalizeComparableProgram(program, windowsTask);
  const pathModule = windowsTask ? NodePath.win32 : NodePath.posix;
  const platform: NodeJS.Platform = windowsTask ? "win32" : "linux";
  const candidates = new Set<string>();
  for (const dir of ownedBaseDirs) {
    if (dir === "") continue;
    candidates.add(
      normalizeComparableProgram(serviceCurrentEntryPath(dir, platform, pathModule), windowsTask),
    );
    const canonical = canonicalizeDir(dir);
    candidates.add(
      normalizeComparableProgram(
        serviceCurrentEntryPath(canonical, platform, pathModule),
        windowsTask,
      ),
    );
  }
  if (candidates.has(actual)) return true;
  const programDir = pathModule.dirname(normalizePath(program, windowsTask));
  const canonicalProgram = pathModule.join(
    canonicalizeDir(programDir),
    pathModule.basename(normalizePath(program, windowsTask)),
  );
  return candidates.has(normalizeComparableProgram(canonicalProgram, windowsTask));
}

export interface ReconcileServiceUnitInput {
  readonly baseDir: string;
  readonly version: string;
  readonly unit?: {
    readonly path: string;
    readonly reload: () => Promise<void>;
  };
  readonly expectedState?: {
    readonly activeVersion: string;
    readonly updateId: string | undefined;
    readonly updateStatus: string | undefined;
  };
  /** Acquire `statePath` before `unit.path` (canonical order for out-of-launcher callers). */
  readonly lockStateFirst?: boolean;
  readonly allowCurrentDowngrade?: boolean;
  readonly allowLocked?: boolean;
  readonly targetPlatform?: NodeJS.Platform;
  readonly runtimeExists: (baseDir: string, version: string) => Promise<boolean>;
  readonly log: (line: string) => void;
}

/**
 * Reconciles `<baseDir>/runtime/current` and any installed service unit under the cross-process
 * selection lease(s). Migrates validated legacy versioned units (preserving a strictly newer
 * existing runtime through `runtime/current`), persists `.unit-reload-pending` before unit writes,
 * retries failed reloads, and warns without clobbering custom or foreign unit paths.
 */
export async function reconcileInstalledServiceUnit(
  input: ReconcileServiceUnitInput,
): Promise<void> {
  const statePath = NodePath.join(input.baseDir, "runtime", SERVICE_STATE_FILE);
  const unit = input.unit;
  const runBody = async (): Promise<void> => {
    const rawState = await NodeFSP.readFile(statePath, "utf8");
    const selected = parseServiceState(rawState);
    if (selected === undefined) return;
    if (input.expectedState !== undefined) {
      if (
        selected.activeVersion !== input.expectedState.activeVersion ||
        selected.update?.id !== input.expectedState.updateId ||
        selected.update?.status !== input.expectedState.updateStatus
      ) {
        return;
      }
    } else if (selected.activeVersion !== input.version || selected.update?.status === "pending") {
      return;
    }

    const keepNewerExisting = async (candidate: string | undefined): Promise<boolean> =>
      input.allowCurrentDowngrade !== true &&
      candidate !== undefined &&
      isExactServiceVersion(candidate) &&
      compareExactServiceVersions(candidate, input.version) > 0 &&
      (await input.runtimeExists(input.baseDir, candidate));

    const publishOptions: PointServiceCurrentOptions = {
      ...(input.allowLocked === undefined ? {} : { allowLocked: input.allowLocked }),
      ...(input.targetPlatform === undefined ? {} : { targetPlatform: input.targetPlatform }),
    };

    if (unit === undefined) {
      const currentVersion = await readServiceCurrentVersion(input.baseDir).catch(() => undefined);
      if (await keepNewerExisting(currentVersion)) return;
      await pointServiceCurrentRuntime(input.baseDir, input.version, publishOptions);
      return;
    }

    const contents = decodeServiceUnit(await NodeFSP.readFile(unit.path));
    const installedBaseDir = serviceUnitBaseDirOf(contents);
    const real = (dir: string) => NodeFSP.realpath(dir).catch(() => NodePath.resolve(dir));
    if (
      installedBaseDir === undefined ||
      (await real(installedBaseDir)) !== (await real(input.baseDir))
    ) {
      return;
    }

    const ownedBaseDirs = [installedBaseDir, input.baseDir];
    const windowsTask = unit.path.endsWith(".xml") || contents.includes("<Task ");
    const unitPlatform: NodeJS.Platform = input.targetPlatform ?? (windowsTask ? "win32" : "linux");
    const migrated = migrateServiceUnitToCurrent(contents, {
      ownedBaseDirs,
      canonicalizeDir: canonicalizeSync,
    });
    if (migrated !== undefined) {
      const targetVersion = (await keepNewerExisting(migrated.fromVersion))
        ? migrated.fromVersion
        : input.version;
      await pointServiceCurrentRuntime(input.baseDir, targetVersion, {
        ...publishOptions,
        targetPlatform: unitPlatform,
      });
      await recordUnitReloadPending(input.baseDir, [migrated.previousProgram]);
      await replaceFileDurably(
        unit.path,
        unit.path.endsWith(".xml") ? encodeServiceTask(migrated.contents) : migrated.contents,
      );
      input.log(
        `[service-launcher] Migrated ${unit.path} from t3@${migrated.fromVersion} to the stable launcher (t3@${targetVersion}).\n`,
      );
      await unit.reload();
      await clearUnitReloadPending(input.baseDir).catch(() => undefined);
      return;
    }

    const currentVersion = await readServiceCurrentVersion(input.baseDir).catch(() => undefined);
    if (!(await keepNewerExisting(currentVersion))) {
      await pointServiceCurrentRuntime(input.baseDir, input.version, {
        ...publishOptions,
        targetPlatform: unitPlatform,
      });
    }

    const program = serviceUnitProgramOf(contents);
    if (!isStableServiceUnitProgram(program, ownedBaseDirs, windowsTask, canonicalizeSync)) {
      const expected = serviceCurrentEntryPath(
        installedBaseDir,
        windowsTask ? "win32" : "linux",
        windowsTask ? NodePath.win32 : NodePath.posix,
      );
      input.log(
        `[service-launcher] Service unit ${unit.path} starts ${program ?? "(unknown)"} instead of ${expected}; run \`t3 service install\` to repair it.\n`,
      );
    }

    const reloadState = await readUnitReloadPending(input.baseDir).catch(() => ({
      pending: true,
      programs: [] as ReadonlyArray<string>,
      suspendPrune: true,
    }));
    if (reloadState.pending) {
      await unit.reload();
      await clearUnitReloadPending(input.baseDir).catch(() => undefined);
    }
  };

  if (input.lockStateFirst === true && unit !== undefined) {
    const releaseState = await acquireServiceSelectionLock(statePath);
    try {
      const releaseUnit = await acquireServiceSelectionLock(unit.path);
      try {
        await runBody();
      } finally {
        releaseUnit();
      }
    } finally {
      releaseState();
    }
    return;
  }

  const release = await acquireServiceSelectionLock(unit === undefined ? statePath : unit.path);
  try {
    await runBody();
  } finally {
    release();
  }
}
