// @effect-diagnostics nodeBuiltinImport:off -- Setup runs before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  checkWindowsWorktreeFiles,
  removeWindowsDependencyStage,
  WindowsWorktreeInspectionError,
  windowsSetupHost,
} from "./windows-worktree-files.ts";
import { SETUP_STEP_LIMIT_MS, setupStep, setupStepSignal } from "./worktree-setup-progress.ts";
import { missingSetupPath, sealSetupTrees } from "./worktree-setup-proof.ts";

/** How many times setup reruns an install that failed only because a file was in use. */
export const INSTALL_BUSY_RETRIES = 1;

const ESC = "\u001b";
const WINDOW_LIMIT = 8_192;
const WINDOW_OVERLAP = 4_096;
const CHUNK_STEP = 4_096;
const EDGE_GUARD = 64;
const HEAD_CAPTURE_LIMIT = 512;

const WARNING_START_DELIM = /^(?:warn|warning)(?:[\s:|\]),]|—|–|\s-|-\s)|^⚠/i;
const WARNING_START_FINAL = /^(?:warn|warning)$/i;
const WARNING_DELIMITED = /(?:[\s:|[(])(?:warn|warning)(?:[\s:|\]),]|—|–|\s-|-\s)|⚠/i;
const WARNING_AT_END = /(?:[\s:|[(])(?:warn|warning)$/i;
const MIETTE_WARNING = /^Diagnostic severity:\s*warning\b/i;
const MIETTE_ERROR = /^(?:Diagnostic severity:\s*error\b|Error:)/i;
const INSTALL_HEADER = /^Error:\s*(?:×\s*)?installing dependencies$/;
const LIFECYCLE_CODE_HEAD =
  /^diagnostic code:\s*ERR_PNPM_(?:EXECUTOR_LIFECYCLE_SCRIPT_FAILED|RECURSIVE_RUN_FIRST_FAIL|LIFECYCLE_SCRIPT_FAILED)\b/;
const ELIFECYCLE_HEAD = /^ELIFECYCLE\b/;
const LIFECYCLE_EXIT_PHRASE =
  /\b(?:exited with (?:exit )?(?:status|code)|Command failed with exit code)\b/;
const BUSY_NODE_FILE = /\bEBUSY: resource busy or locked, [a-z]+ '/;
const IMPORT_PREFIX = /\bfailed to import "[^"\r\n]+" to "[^"\r\n]+": /;
const OS_ERROR_CODE = /\(os error (\d+)\)/;
const TERMINAL_TOKEN =
  /\(os error \d+\)|\bERR_PNPM_[A-Z0-9_]+\b|\bgetaddrinfo[ \t]+[A-Z0-9_]+\b|\bE(?:PERM|ACCES|NOENT|NOSPC|ISDIR|NOTDIR|NOTEMPTY|INVAL|EXIST|MFILE|NFILE|PIPE|TIMEDOUT|CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|ROFS|IO|FAULT|LOOP|NAMETOOLONG|XDEV):/;
const ERROR_LEAD_TOKEN =
  /\b(?:(?:[A-Z][A-Za-z]*)?Error|ERROR|FATAL|DOMException|AssertionError)(?: \[[A-Z0-9_]+\])?:/g;

const minOffset = (current: number | null, candidate: number) =>
  current === null || candidate < current ? candidate : current;

const isErrorLeadBoundary = (char: string) =>
  char === "" || char === ":" || char === "│" || char === "|";

const findErrorLeadOffset = (
  window: string,
  windowStart: number,
  lastNonSpaceBeforeWindow: string,
  scanEnd: number,
) => {
  ERROR_LEAD_TOKEN.lastIndex = 0;
  for (let match = ERROR_LEAD_TOKEN.exec(window); match; match = ERROR_LEAD_TOKEN.exec(window)) {
    if (match.index + match[0].length > scanEnd) break;
    let i = match.index;
    while (i > 0 && (window.charAt(i - 1) === " " || window.charAt(i - 1) === "\t")) i--;
    if (i >= 8 && window.slice(i - 8, i) === "Uncaught") {
      const before = i > 8 ? window.charAt(i - 9) : lastNonSpaceBeforeWindow;
      if (
        (i === 8 && (windowStart === 0 || isErrorLeadBoundary(before))) ||
        (i > 8 && (before === " " || before === "\t" || isErrorLeadBoundary(before)))
      ) {
        i -= 8;
        while (i > 0 && (window.charAt(i - 1) === " " || window.charAt(i - 1) === "\t")) i--;
      }
    }
    if (
      i > 0
        ? isErrorLeadBoundary(window.charAt(i - 1))
        : windowStart === 0 || isErrorLeadBoundary(lastNonSpaceBeforeWindow)
    ) {
      return windowStart + match.index;
    }
  }
  return null;
};

const findWarningOffset = (window: string, windowStart: number, isFinal: boolean) => {
  let found: number | null = null;
  if (windowStart === 0) {
    if (WARNING_START_DELIM.test(window) || (isFinal && WARNING_START_FINAL.test(window))) {
      return 0;
    }
  }
  const delim = WARNING_DELIMITED.exec(window);
  if (delim) found = minOffset(found, windowStart + delim.index);
  if (isFinal) {
    const end = WARNING_AT_END.exec(window);
    if (end) found = minOffset(found, windowStart + end.index);
  }
  return found;
};

const isIncompleteCsi = (tail: string) =>
  tail === ESC || (tail.startsWith(`${ESC}[`) && /^[0-9;? -/]*$/.test(tail.slice(2)));

const lastNonSpaceChar = (text: string, fallback: string) => {
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text.charAt(i);
    if (!/\s/.test(ch)) return ch;
  }
  return fallback;
};

/**
 * Tracks whether a failing install ended due to transient file contention, independent of display
 * tail truncation or stream chunking. pnpm 12 opens each store file before creating the copy and
 * writes package.json last, so a rerun only adds missing files; EPERM stays terminal and os error
 * 32 is Windows-only (POSIX EPIPE). Warnings are ignored and later non-busy errors win.
 */
export const createInstallFailureClassifier = (windows = windowsSetupHost) => {
  let retryable = false;
  let seq = 0;
  let lastDecisionSeq = 0;

  const recordDecision = (next: boolean, decisionSeq: number) => {
    if (decisionSeq < lastDecisionSeq) return;
    lastDecisionSeq = decisionSeq;
    retryable = next;
  };

  type StreamEntry = {
    pendingSeq: () => number | null;
    flushPending: () => void;
    push: (chunk: string) => void;
  };
  const streams: Array<StreamEntry> = [];

  const createStream = () => {
    let inMietteWarning = false;
    let afterCarriageReturn = false;
    let ansiCarry = "";

    let hasLine = false;
    let contentSeq = 0;
    let startsWithSpace = false;
    let nonEmpty = false;
    let leadingTrimmed = "";
    let leadingTrimmedTruncated = false;
    let causedByOffset: number | null = null;
    let causedByHasPayload = false;
    let lifecycleExitSeen = false;
    let warningOffset: number | null = null;
    let busyOffset: number | null = null;
    let terminalOffset: number | null = null;
    let importPending = false;
    let importOffset: number | null = null;
    let importAfterOffset = 0;
    let window = "";
    let windowStart = 0;
    let lastNonSpaceBeforeWindow = "";

    const resetLine = () => {
      hasLine = false;
      contentSeq = 0;
      startsWithSpace = false;
      nonEmpty = false;
      leadingTrimmed = "";
      leadingTrimmedTruncated = false;
      causedByOffset = null;
      causedByHasPayload = false;
      lifecycleExitSeen = false;
      warningOffset = null;
      busyOffset = null;
      terminalOffset = null;
      importPending = false;
      importOffset = null;
      importAfterOffset = 0;
      window = "";
      windowStart = 0;
      lastNonSpaceBeforeWindow = "";
    };

    const scanWindow = (isFinal: boolean) => {
      const scanEnd = isFinal ? window.length : Math.max(0, window.length - EDGE_GUARD);
      const warn = findWarningOffset(window, windowStart, isFinal);
      if (warn !== null) warningOffset = minOffset(warningOffset, warn);

      const busyNode = BUSY_NODE_FILE.exec(window);
      if (busyNode && busyNode.index + busyNode[0].length <= scanEnd) {
        busyOffset = minOffset(busyOffset, windowStart + busyNode.index);
      }

      if (importPending && importOffset !== null) {
        const searchStart = Math.max(0, importAfterOffset - windowStart);
        const code = OS_ERROR_CODE.exec(window.slice(searchStart));
        if (code && searchStart + code.index + code[0].length <= scanEnd) {
          importPending = false;
          if (windows && code[1] === "32") busyOffset = minOffset(busyOffset, importOffset);
          else terminalOffset = minOffset(terminalOffset, importOffset);
        }
      } else if (importOffset === null) {
        const imp = IMPORT_PREFIX.exec(window);
        if (imp && imp.index + imp[0].length <= scanEnd) {
          const absStart = windowStart + imp.index;
          const after = imp.index + imp[0].length;
          importOffset = absStart;
          importAfterOffset = windowStart + after;
          const code = OS_ERROR_CODE.exec(window.slice(after));
          if (code && after + code.index + code[0].length <= scanEnd) {
            if (windows && code[1] === "32") busyOffset = minOffset(busyOffset, absStart);
            else terminalOffset = minOffset(terminalOffset, absStart);
          } else {
            importPending = true;
          }
        }
      }

      if (causedByOffset !== null && !lifecycleExitSeen) {
        const exit = LIFECYCLE_EXIT_PHRASE.exec(window);
        if (exit && exit.index + exit[0].length <= scanEnd) lifecycleExitSeen = true;
      }

      const term = TERMINAL_TOKEN.exec(window);
      if (term && term.index + term[0].length <= scanEnd) {
        terminalOffset = minOffset(terminalOffset, windowStart + term.index);
      }

      const lead = findErrorLeadOffset(window, windowStart, lastNonSpaceBeforeWindow, scanEnd);
      if (lead !== null) terminalOffset = minOffset(terminalOffset, lead);
    };

    const appendText = (text: string, arrivalSeq: number) => {
      if (!text) return;
      for (let offset = 0; offset < text.length; offset += CHUNK_STEP) {
        const part = text.slice(offset, offset + CHUNK_STEP);
        const absBase = windowStart + window.length;
        if (!hasLine) {
          hasLine = true;
          startsWithSpace = /\s/.test(part.charAt(0));
        }

        for (let i = 0; i < part.length; i++) {
          const ch = part.charAt(i);
          const isSpace = /\s/.test(ch);
          if (!isSpace) contentSeq = arrivalSeq;
          if (!nonEmpty) {
            if (isSpace) continue;
            nonEmpty = true;
          }
          if (leadingTrimmed.length < HEAD_CAPTURE_LIMIT) {
            leadingTrimmed += ch;
            if (causedByOffset === null && leadingTrimmed === "Caused by:") {
              causedByOffset = absBase + i - "Caused by:".length + 1;
            }
          } else if (!isSpace) {
            leadingTrimmedTruncated = true;
          }
          if (
            causedByOffset !== null &&
            !causedByHasPayload &&
            !isSpace &&
            absBase + i >= causedByOffset + "Caused by:".length
          ) {
            causedByHasPayload = true;
          }
        }

        window += part;
        if (window.length > WINDOW_LIMIT) {
          scanWindow(false);
          const drop = window.length - WINDOW_OVERLAP;
          lastNonSpaceBeforeWindow = lastNonSpaceChar(
            window.slice(0, drop),
            lastNonSpaceBeforeWindow,
          );
          window = window.slice(drop);
          windowStart += drop;
        }
      }
    };

    const finalizeLine = () => {
      if (!hasLine || !nonEmpty) {
        inMietteWarning = false;
        resetLine();
        return;
      }
      scanWindow(true);
      const lineSeq = contentSeq;
      const head = leadingTrimmed.trimEnd();
      if (MIETTE_WARNING.test(head)) {
        inMietteWarning = true;
        resetLine();
        return;
      }
      if (!startsWithSpace || MIETTE_ERROR.test(head)) inMietteWarning = false;

      if (importPending && importOffset !== null) {
        terminalOffset = minOffset(terminalOffset, importOffset);
      }

      const isWrapper =
        (!leadingTrimmedTruncated && INSTALL_HEADER.test(head)) ||
        LIFECYCLE_CODE_HEAD.test(head) ||
        ELIFECYCLE_HEAD.test(head) ||
        (causedByOffset !== null && lifecycleExitSeen);

      if (!isWrapper && !inMietteWarning) {
        const validBusy =
          busyOffset !== null && (warningOffset === null || busyOffset < warningOffset);
        if (validBusy) {
          recordDecision(true, lineSeq);
        } else {
          const effectiveTerminal =
            causedByOffset !== null && causedByHasPayload
              ? minOffset(terminalOffset, causedByOffset)
              : terminalOffset;
          if (
            effectiveTerminal !== null &&
            (warningOffset === null || effectiveTerminal < warningOffset)
          ) {
            recordDecision(false, lineSeq);
          }
        }
      }
      resetLine();
    };

    const stripAnsiChunk = (chunk: string) => {
      const input = ansiCarry + chunk;
      ansiCarry = "";
      const esc = input.lastIndexOf(ESC);
      if (esc !== -1 && input.length - esc <= 64 && isIncompleteCsi(input.slice(esc))) {
        ansiCarry = input.slice(esc);
        return NodeUtil.stripVTControlCharacters(input.slice(0, esc));
      }
      return NodeUtil.stripVTControlCharacters(input);
    };

    const push = (chunk: string) => {
      if (!chunk) return;
      const arrivalSeq = ++seq;
      const clean = stripAnsiChunk(chunk);
      if (!clean) return;
      let start = 0;
      if (afterCarriageReturn) {
        afterCarriageReturn = false;
        if (clean[0] === "\n") start = 1;
      }
      for (let i = start; i < clean.length; i++) {
        const ch = clean.charAt(i);
        if (ch === "\n" || ch === "\r") {
          if (i > start) appendText(clean.slice(start, i), arrivalSeq);
          finalizeLine();
          if (ch === "\r") {
            if (i + 1 < clean.length) {
              if (clean.charAt(i + 1) === "\n") i++;
            } else {
              afterCarriageReturn = true;
            }
          }
          start = i + 1;
        }
      }
      if (start < clean.length) appendText(clean.slice(start), arrivalSeq);
    };

    const flushPending = () => {
      afterCarriageReturn = false;
      if (ansiCarry) {
        const stray = NodeUtil.stripVTControlCharacters(ansiCarry);
        ansiCarry = "";
        if (stray) appendText(stray, hasLine ? contentSeq : ++seq);
      }
      if (hasLine) finalizeLine();
    };

    const entry: StreamEntry = {
      pendingSeq: () =>
        hasLine && nonEmpty ? contentSeq : ansiCarry ? Number.MAX_SAFE_INTEGER : null,
      flushPending,
      push,
    };
    streams.push(entry);
    return { push };
  };

  const flush = () => {
    const pending = streams
      .map((stream) => ({ stream, seq: stream.pendingSeq() }))
      .filter((entry): entry is { stream: StreamEntry; seq: number } => entry.seq !== null)
      .sort((a, b) => a.seq - b.seq);
    for (const { stream } of pending) stream.flushPending();
  };

  return {
    createStream,
    flush,
    isBusyFileFailure: () => retryable,
  };
};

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
    else if (stage) await removeWindowsDependencyStage(staging, stage.ino);
    else await NodeFSP.rm(staging, { recursive: true, force: true });
  }
};
