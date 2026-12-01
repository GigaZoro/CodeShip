import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  type GitCommandFailureReason,
  type VcsCreateWorktreeInput,
  type VcsRef,
} from "@t3tools/contracts/git";
import type {
  ReviewBranchCommitsInput,
  ReviewDiffFileContentsInput,
  ReviewDiffPreviewInput,
  ReviewDiffFileStat,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { MIN_AUTOMATIC_GIT_FETCH_INTERVAL } from "@t3tools/contracts/settings";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { dedupeRemoteBranchesWithLocalMatches, gitOutputLine } from "@t3tools/shared/git";
import { summarizeChangedFiles } from "@t3tools/shared/changedFileKind";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compactTraceAttributes } from "@t3tools/shared/observability";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import { timeoutProcessOption } from "../process/processDeadline.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  existingWorkspacePath,
  foldedWorkspacePath,
  resolveWorkspacePath,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  directoryEntryExists,
  releaseReservesWorktree,
} from "../workspace/worktreeReleaseReceipt.ts";
import { familyCheckoutHook } from "./familyWorktreeCheckout.ts";
import { countGitSpawn } from "./GitSpawnBudget.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";
import { explicitBareRepositoryEnv, gitConfigEnv } from "./VcsProcess.ts";
import { listWindowsRemovalStages, prepareLinkedWorktreeRemoval } from "./worktreeRemoval.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../git/remoteRefs.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
/** T3's record of the branch, named as on the host, that a branch was cut from. */
const branchBaseConfigKey = (branch: string) => `branch.${branch}.t3-merge-base`;
/**
 * Where T3 kept that record before it had a key of its own, for every host alike: the GitHub
 * CLI's key, which branches cut before then still carry instead.
 */
const legacyBranchBaseConfigKey = (branch: string) => `branch.${branch}.gh-merge-base`;
const gitProcesses = Semaphore.makeUnsafe(8);
const WORKTREE_REMOVE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES = 49_000;
const RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES = 59_000;
const REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES = 120_000;
const REVIEW_METADATA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Temporary-index git add scales poorly (50k files took ~30 s); report incomplete totals above this cap.
const REVIEW_UNTRACKED_MAX_FILES = 5_000;
const REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES = 1024 * 1024;
const REVIEW_BRANCH_COMMIT_LIMIT = 100;
const REVIEW_BRANCH_SUBJECT_LIMIT = 300;
const REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES = 128 * 1024;
// Client patch parsers require a/ and b/ prefixes; override user diff prefix settings.
export const PATCH_RENDER_PREFIX_ARGS = ["--src-prefix=a/", "--dst-prefix=b/"] as const;
const REVIEW_DIFF_ARGS = [
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  ...PATCH_RENDER_PREFIX_ARGS,
];
const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(5);
const STATUS_UPSTREAM_FETCH_TIMEOUT = Duration.minutes(5);

const STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN = Duration.seconds(30);
const STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN = Duration.minutes(15);
const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_TTL = Duration.minutes(10);
const REPOSITORY_PATHS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const NON_REPOSITORY_PATHS_CACHE_TTL = Duration.seconds(1);
const LIST_REFS_SNAPSHOT_CACHE_CAPACITY = 64;
const LIST_REFS_SNAPSHOT_CACHE_TTL = Duration.minutes(2);
const LIST_REFS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const LIST_REFS_REFRESH_FAILURE_COOLDOWN = Duration.seconds(30);
const STATUS_DEFAULT_BRANCH_CACHE_TTL = Duration.minutes(5);
const STATUS_ORIGIN_EXISTS_CACHE_TTL = Duration.minutes(5);
// Unattended git commands fail instead of waiting for a credential prompt nobody can answer.
export const NON_INTERACTIVE_GIT_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);
const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;

/**
 * What `git fetch <remote> <sha>` prints when the remote does not have that object: GitHub's
 * reply, then Azure DevOps's, whose other TF401035 replies name some other object.
 */
const remoteLacksObject = (stderr: string, sha: string) =>
  /upload-pack: not our ref [0-9a-f]+/.test(stderr) ||
  stderr.toLowerCase().includes(`tf401035: the object '${sha.toLowerCase()}' does not exist`);
/**
 * What a protocol v0 server without uploadpack.allow*SHA1InWant prints for every SHA it does not
 * advertise, whether it has the object or not.
 */
const REMOTE_REFUSES_UNADVERTISED_OBJECT = /Server does not allow request for unadvertised object/;
/**
 * Fetches read what they fetched from refs under here, one prefix per fetch, then delete them.
 * A prefix is named `<epoch ms>-<uuid>` from when its fetch started.
 */
const SCRATCH_FETCH_REF_ROOT = "refs/t3code/fetch";
/**
 * Far past any fetch's timeout: a prefix this old outlived its fetch, which a restart cut or whose
 * delete failed, and nothing else would ever delete it.
 */
const SCRATCH_FETCH_REF_MAX_AGE_MS = Duration.toMillis(Duration.hours(1));
/** The `refs/t3code/fetch/<name>` a scratch ref sits under. */
const scratchRefPrefix = (ref: string): string => {
  const end = ref.indexOf("/", SCRATCH_FETCH_REF_ROOT.length + 1);
  return end === -1 ? ref : ref.slice(0, end);
};
/** A prefix without a start time was named before prefixes carried one, so it is left over too. */
const isLeftoverScratchPrefix = (prefix: string, now: number): boolean => {
  const startedAt = /^(\d+)-/.exec(prefix.slice(SCRATCH_FETCH_REF_ROOT.length + 1))?.[1];
  return startedAt === undefined || now - Number(startedAt) > SCRATCH_FETCH_REF_MAX_AGE_MS;
};
const pickPrimaryRemoteName = (remoteNames: ReadonlyArray<string>): string | null =>
  remoteNames.includes("origin") ? "origin" : (remoteNames[0] ?? null);
const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;
const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});
const NON_REPOSITORY_REMOTE_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
  isRepo: false,
  defaultBranch: null,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});

type TraceTailState = {
  processedChars: number;
  remainder: string;
};

class StatusRemoteRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  remoteName: string;
}> {}

function statusUpstreamRefreshFailureCooldown(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const cooldownMs =
    Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(cooldownMs), STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN);
}

class GitRefsSnapshotCacheKey extends Data.Class<{
  gitCommonDir: string;
  epoch: number;
}> {}

class GitRefsRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  generation: number;
}> {}

interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | undefined;
  readonly currentBranch: string | null;
}

interface GitRefsSnapshot {
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
}

interface ExecuteGitOptions {
  stdin?: string | undefined;
  timeoutMs?: number | null | undefined;
  forceKillAfterMs?: number | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorDetail?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
  writesSharedConfig?: boolean | undefined;
  /** A failure then carries the shapes of Git's own lines, their values removed. */
  quoteGitLines?: boolean | undefined;
}

function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

function parseReviewNumstat(stdout: string): ReviewDiffFileStat[] {
  const fields = stdout.split("\0");
  const files: ReviewDiffFileStat[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!match) continue;
    const previousPath = match[3] === "" ? fields[++index]! : null;
    const path = previousPath !== null ? fields[++index]! : match[3]!;
    files.push({
      path,
      previousPath,
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return files;
}

// Space-separated fields precede the path in each porcelain v2 record type. The path itself
// may contain spaces, so it is everything after them.
const PORCELAIN_V2_FIELDS_BEFORE_PATH: Record<string, number> = {
  "1": 8,
  "2": 9,
  u: 10,
  "?": 1,
  "!": 1,
};

function parsePorcelainPath(record: string): string | null {
  const fieldsBeforePath = PORCELAIN_V2_FIELDS_BEFORE_PATH[record[0] ?? ""];
  if (fieldsBeforePath === undefined) return null;
  const filePath = record.split(" ").slice(fieldsBeforePath).join(" ");
  return filePath.length > 0 ? filePath : null;
}

function filterBranchesForListQuery(
  refs: ReadonlyArray<VcsRef>,
  query?: string,
): ReadonlyArray<VcsRef> {
  if (!query) {
    return refs;
  }

  const normalizedQuery = query.toLowerCase();
  return refs.filter((refName) => refName.name.toLowerCase().includes(normalizedQuery));
}

function paginateBranches(input: {
  refs: ReadonlyArray<VcsRef>;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT;
  const totalCount = input.refs.length;
  const refs = input.refs.slice(cursor, cursor + limit);
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;

  return {
    refs,
    nextCursor,
    totalCount,
  };
}

function parseWorktreeBranchPaths(stdout: string): ReadonlyMap<string, string> {
  const worktreePaths = new Map<string, string>();
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null && currentBranch !== null && !currentPrunable) {
      worktreePaths.set(currentBranch, currentPath);
    }
    currentPath = null;
    currentBranch = null;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field === "") {
      flush();
    } else if (field.startsWith("worktree ")) {
      currentPath = field.slice("worktree ".length);
    } else if (field.startsWith("branch refs/heads/")) {
      currentBranch = field.slice("branch refs/heads/".length);
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return worktreePaths;
}

function splitNullSeparatedPaths(input: string, truncated: boolean): string[] {
  const parts = input.split("\0");
  if (parts.length === 0) return [];

  if (truncated && parts[parts.length - 1]?.length) {
    parts.pop();
  }

  return parts.filter((value) => value.length > 0);
}

export function splitNullSeparatedGitStdoutPaths(
  result: Pick<GitVcsDriver.ExecuteGitResult, "stdout" | "stdoutTruncated">,
): string[] {
  return splitNullSeparatedPaths(result.stdout, result.stdoutTruncated);
}

// Checkout/worktree add parse leading dashes as options; pre-2.44 Git cannot guard with --end-of-options.
// A lone - still means previous checkout.
const refuseOptionLikeRefName = (operation: string, cwd: string, refName: string | undefined) =>
  refName !== undefined && refName !== "-" && refName.startsWith("-")
    ? Effect.fail(
        new GitCommandError({
          operation,
          command: "git",
          cwd,
          detail: "Ref names cannot start with '-'.",
        }),
      )
    : Effect.void;

function sanitizeRemoteName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "fork";
}

function parseRemoteFetchUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(trimmed);
    if (!match) continue;
    const [, remoteName = "", remoteUrl = "", direction = ""] = match;
    if (direction !== "fetch" || remoteName.length === 0 || remoteUrl.length === 0) {
      continue;
    }
    remotes.set(remoteName, remoteUrl);
  }
  return remotes;
}

function parseUpstreamRefWithRemoteNames(
  upstreamRef: string,
  remoteNames: ReadonlyArray<string>,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const parsed = parseRemoteRefWithRemoteNames(upstreamRef, remoteNames);
  if (!parsed) {
    return null;
  }

  return {
    upstreamRef,
    remoteName: parsed.remoteName,
    branchName: parsed.branchName,
  };
}

function parseUpstreamRefByFirstSeparator(
  upstreamRef: string,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const separatorIndex = upstreamRef.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === upstreamRef.length - 1) {
    return null;
  }

  const remoteName = upstreamRef.slice(0, separatorIndex);
  const branchName = upstreamRef.slice(separatorIndex + 1);
  if (remoteName.length === 0 || branchName.length === 0) {
    return null;
  }

  return {
    upstreamRef,
    remoteName,
    branchName,
  };
}

function parseTrackingBranchByUpstreamRef(stdout: string, upstreamRef: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const [branchName = "", candidateUpstreamRef = ""] = line.split("\t");
    if (branchName.length === 0 || candidateUpstreamRef.length === 0) {
      continue;
    }
    if (candidateUpstreamRef === upstreamRef) {
      return branchName;
    }
  }

  return null;
}

function deriveLocalBranchNameFromRemoteRef(branchName: string): string | null {
  const separatorIndex = branchName.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === branchName.length - 1) {
    return null;
  }
  const localBranch = branchName.slice(separatorIndex + 1);
  return localBranch.length > 0 ? localBranch : null;
}

function gitCommandContext(
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
) {
  return {
    operation: input.operation,
    command: "git",
    cwd: input.cwd,
    argumentCount: input.args.length,
  } as const;
}

// Stderr can echo credentials from argv/URLs; classify fixed patterns without exposing matched text.
const TRANSIENT_FAILURE_RETRIES = 10;
const TRANSIENT_FAILURE_RETRY_DELAY = "50 millis";

const GIT_FAILURE_REASON_PATTERNS: ReadonlyArray<readonly [RegExp, GitCommandFailureReason]> = [
  [/would clobber existing tag/i, "tag_would_be_clobbered"],
  [/is already (?:used by worktree at|checked out at)/i, "branch_checked_out_in_worktree"],
  [/a branch named .+ already exists/i, "branch_already_exists"],
  // The same prefix also reports permission errors, which retrying cannot fix.
  [/could not lock config file .+: File exists/i, "config_locked"],
  // On Windows a reader that opens .git/config while another git renames config.lock over it
  // gets an access error instead of ENOENT. Git dies before it acts, so repeating is safe.
  [/unknown error occurred while reading the configuration files/i, "config_unreadable"],
  // Git (seen on 2.39) lists every worktree to refuse a branch checked out twice, and dies on
  // one a parallel `worktree add` is still registering. It dies before creating anything.
  [
    /^fatal: failed to read (?:[^\r\n]*[\\/])?worktrees[\\/][^\\/\r\n]+[\\/](?:commondir|gitdir)\b/im,
    "worktree_registration_incomplete",
  ],
  [
    /(?:authentication failed|could not read Username|could not read Password|permission denied \([a-z-]+(?:,[a-z-]+)*\)|permission denied, please try again)/i,
    "authentication_failed",
  ],
  [/host key verification failed/i, "host_key_unverified"],
  [
    /(?:could not read from remote repository|does not appear to be a git repository|repository .+ not found)/i,
    "remote_unreachable",
  ],
  // Unquoted already-exists errors also describe ref/tag collisions; require quoted paths.
  [/fatal: '[^']+' already exists|destination path .+ already exists/i, "path_already_exists"],
  // Ambiguous revision/path and pathspec failures can name files, so omit them.
  // Anchor to a diagnostic line to avoid matching quoted paths in other errors.
  [
    /^fatal: (?:invalid reference: |not a valid object name|needed a single revision|bad revision |'.+' is not a commit and a branch '.+' cannot be created from it)/im,
    "ref_not_found",
  ],
  // `[remote rejected]` is only printed for a push. The remote's explanation
  // follows in parentheses; it is server text, so it is never quoted.
  [/^[ \t]*![ \t]+\[remote rejected\]/im, "push_rejected_by_remote"],
  // A fetch into a diverged local branch prints the same `[rejected]` line, but
  // only a push goes on to report "failed to push some refs".
  [
    /^[ \t]*![ \t]+\[rejected\][^\n]*\((?:non-fast-forward|fetch first)\)[\s\S]*^error: failed to push some refs/im,
    "push_rejected_non_fast_forward",
  ],
];

// Reasons the user can act on get a sentence in place of the generic detail.
const GIT_FAILURE_REASON_DETAILS: Partial<Record<GitCommandFailureReason, string>> = {
  push_rejected_by_remote:
    "The remote rejected the push. Push this branch from a terminal to see the server's message.",
  push_rejected_non_fast_forward:
    "The remote has commits this branch doesn't have. Pull or rebase, then push again.",
  config_locked:
    "Another Git process kept the repository's config locked. Wait for it to finish, then retry.",
  config_unreadable:
    "Git could not read the repository's config while another Git process replaced it. Retry.",
  worktree_registration_incomplete:
    "Git refused while another worktree of this repository was still being created. Retry.",
};

function gitFailureDetail(reason: GitCommandFailureReason | null): string {
  return (
    (reason === null ? undefined : GIT_FAILURE_REASON_DETAILS[reason]) ??
    "Git command exited with a non-zero status."
  );
}

// Existing non-commit objects share the missing-ref fatal diagnostic; Git
// distinguishes them with a separate error line.
const GIT_NOT_A_COMMIT_PATTERN = /^error: .+(?:, not a commit|expected commit type)/im;

// Trust only Git's diagnostic prefixes: local hooks can write indistinguishable text.
// Exclude `remote:` too, since it prefixes remote hook output as well as server diagnostics.
const GIT_DIAGNOSTIC_LINE_PATTERN = /^(?:fatal|error):|^!\s|^\s+!\s/;
// SSH credential refusals are unprefixed; Git's later generic error would otherwise misclassify them as unreachable.
const SSH_TRANSPORT_REFUSAL_PATTERN =
  /Permission denied \((?:publickey|password|keyboard-interactive)|Permission denied, please try again|Host key verification failed/i;

function classifyGitFailure(stderr: string): GitCommandFailureReason | null {
  const diagnostics = stderr
    .split(/\r?\n/)
    .filter(
      (line) =>
        GIT_DIAGNOSTIC_LINE_PATTERN.test(line) ||
        (!/^remote:/.test(line) && SSH_TRANSPORT_REFUSAL_PATTERN.test(line)),
    )
    .join("\n");
  if (diagnostics.length === 0) return null;
  if (isNonRepositoryGitStderr(diagnostics)) return "not_a_repository";
  for (const [pattern, reason] of GIT_FAILURE_REASON_PATTERNS) {
    if (!pattern.test(diagnostics)) continue;
    if (reason === "ref_not_found" && GIT_NOT_A_COMMIT_PATTERN.test(diagnostics)) continue;
    return reason;
  }
  return null;
}

// `--short` and `--abbrev-ref` print `heads/<name>` when a tag shares the branch's name, so
// branch reads take the full ref and strip the prefix themselves.
function branchNameFromHeadRef(value: string): string | null {
  const ref = gitOutputLine(value);
  return ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length
    ? ref.slice("refs/heads/".length)
    : null;
}

function parseDefaultBranchFromRemoteHeadRef(value: string, remoteName: string): string | null {
  const ref = gitOutputLine(value);
  const prefix = `refs/remotes/${remoteName}/`;
  if (!ref.startsWith(prefix)) {
    return null;
  }
  const refName = ref.slice(prefix.length);
  return refName.length > 0 ? refName : null;
}

function isMissingGitCwdError(error: GitCommandError): boolean {
  if (!(error.cause instanceof PlatformError.PlatformError)) {
    return false;
  }

  const reason = error.cause.reason;
  if (reason._tag === "NotFound") {
    return reason.pathOrDescriptor === error.cwd;
  }

  return (
    reason._tag === "BadResource" &&
    reason.pathOrDescriptor === error.cwd &&
    typeof reason.cause === "object" &&
    reason.cause !== null &&
    "code" in reason.cause &&
    reason.cause.code === "ENOTDIR"
  );
}

export function isNonRepositoryGitStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  // Git for Windows words a .git file that names a missing directory this way.
  return (
    normalized.includes("not a git repository") ||
    normalized.includes("does not point to a valid repository") ||
    // `git -C <dir>` on a folder that is gone, such as a removed worktree a turn still names.
    (normalized.includes("cannot change to") && normalized.includes("no such file or directory"))
  );
}
function isUnbornHeadStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("bad revision 'head'") ||
    (normalized.includes("unknown revision") && normalized.includes("path not in the working tree"))
  );
}

// Git reports missing worktree registrations and registered-but-deleted paths differently.
function isMissingWorktreeStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("is not a working tree") ||
    normalized.includes("cannot remove working tree")
  );
}

const GIT_COMMAND_TIMED_OUT_DETAIL = "Git command timed out.";

/** A remote command that could not resolve or connect to the remote host: the network, not the repository. */
export const GIT_REMOTE_UNREACHABLE_DETAIL =
  "Git could not reach the remote. Check the server's network connection and remote host, then retry.";

/** A remote command that got no answer in time, from the remote or from a credential helper that needs the network. */
export const GIT_REMOTE_TIMED_OUT_DETAIL =
  "Git got no answer in time. Check the server's network connection and Git credential helper, then retry.";

/** A remote command failed for the network, which works again once it is back, as after a wake from sleep. */
export function isLostConnection(error: GitCommandError): boolean {
  return (
    error.detail === GIT_REMOTE_UNREACHABLE_DETAIL || error.detail === GIT_REMOTE_TIMED_OUT_DETAIL
  );
}

/** A remote command's failure for a person: the cause, then the phase that hung and what Git said. */
export function remoteFailureText(error: GitCommandError): string {
  return error.diagnostics ? `${error.detail} ${error.diagnostics}` : error.detail;
}

// Git's own diagnostics; credential helpers and the remote (`remote:`) can print anything.
const GIT_OWN_DIAGNOSTIC_LINE = /^(?:fatal|error|warning): /;
const MAX_FETCH_DIAGNOSTIC_LINES = 3;

const HTTP_ERROR_STATUSES = [400, 401, 403, 404, 407, 429, 500, 502, 503, 504];

// The messages a failure may quote, after Git's own `fatal: `, `error: ` or `warning: `. Each …
// is a value Git fills in (a URL, host, path, ref, name or e-mail) and is never quoted. The first
// fit wins, so a narrower shape comes before a wider one.
const GIT_MESSAGE_SHAPES = [
  "unable to access '…': Could not resolve host: …",
  "unable to access '…': Failed to connect to …",
  ...HTTP_ERROR_STATUSES.map(
    (status) => `unable to access '…': The requested URL returned error: ${status}`,
  ),
  "unable to access '…': SSL certificate problem: …",
  "unable to access '…': …",
  "Authentication failed for '…'",
  "could not read Username for '…': terminal prompts disabled",
  "could not read Password for '…': terminal prompts disabled",
  "Could not resolve host: …",
  "repository '…' not found",
  "'…' does not appear to be a git repository",
  "… does not appear to be a git repository",
  "… not valid: is this a git repository?",
  "Could not read from remote repository.",
  "the remote end hung up unexpectedly",
  "early EOF",
  "index-pack failed",
  "RPC failed; …",
  "couldn't find remote ref …",
  "Server does not allow request for unadvertised object …",
  "remote error: upload-pack: not our ref …",
  "remote error: …",
  "failed to push some refs to '…'",
  "redirecting to …",
  "…: Permission denied (publickey).",
  "…: Permission denied (…).",
  "Host key verification failed.",
  "ssh: Could not resolve hostname …",
  "ssh: connect to host …",
  "not a valid branch point: '…'",
  "empty ident name (for <…>) not allowed",
  "unable to auto-detect email address (got '…')",
  "detected dubious ownership in repository at '…'",
  "not a git repository (or any of the parent directories): …",
  "not a git repository: …",
  "bad config line … in file …",
  "ambiguous argument '…': unknown revision or path not in the working tree.",
  "bad revision '…'",
  "bad object …",
  "invalid reference: …",
  "Needed a single revision",
  "not a valid object name: '…'",
  "Not a valid object name …",
  "'…' is not a commit and a branch '…' cannot be created from it",
  "pathspec '…' did not match any file(s) known to git",
  "'…' is not a working tree",
  // Why `git worktree remove` refused, which storage cleanup shows.
  "'…' is a main working tree",
  "'…' contains modified or untracked files, use --force to delete it",
  "cannot remove a locked working tree, lock reason: …",
  "cannot remove a locked working tree;",
  "working trees containing submodules cannot be moved or removed",
  "validation failed, cannot remove working tree: …",
  // Git prints these two through die_errno, which appends `: <strerror>`.
  "failed to run 'git status' on '…', code …",
  "failed to run 'git status' on '…': …",
  "failed to delete '…': …",
  "a branch named '…' already exists",
  "'…' is already checked out at '…'",
  "'…' is already used by worktree at '…'",
  "'…' already exists",
  "destination path '…' already exists and is not an empty directory.",
  "could not create work tree dir '…': …",
  "You appear to have cloned an empty repository.",
  "your current branch '…' does not have any commits yet",
  "Unable to create '…': File exists.",
  "cannot lock ref '…': …",
  "fetching ref … failed: incorrect old value provided",
  "fetching ref … failed: reference already exists",
  "index file corrupt",
  "failed to remove …: …",
].map((shape) => shape.split("…"));

// Each literal part is taken at its first place after the last one, which finds a fit whenever
// there is one, in time linear in the line; every value holds at least one character.
function fitsShape(message: string, parts: ReadonlyArray<string>): boolean {
  const first = parts[0] ?? "";
  if (parts.length === 1) return message === first;
  if (!message.startsWith(first)) return false;
  let end = first.length;
  for (const part of parts.slice(1, -1)) {
    const at = message.indexOf(part, end + 1);
    if (at === -1) return false;
    end = at + part.length;
  }
  const last = parts.at(-1) ?? "";
  return message.length - last.length > end && message.endsWith(last);
}

// Apple's Command Line Tools git prints this, with or without its path, when a sandbox refuses its
// process group; the command still succeeds, so callers that refuse any stderr must never see it.
const APPLE_GIT_SETPGID_NOTICE =
  /^(?:\/[^\n:]*\/)?git: child setpgid \(\d+ to \d+\): Operation not permitted(?:\r?\n|$)/gm;

/**
 * One line Git printed, for a person or a log: its shape with every value removed, or only its
 * severity when it fits no shape, since Git, a hook, a credential helper or the remote can print
 * anything there.
 */
export function gitDiagnosticLine(line: string): string {
  const trimmed = line.trim();
  const severity = GIT_OWN_DIAGNOSTIC_LINE.exec(trimmed)?.[0] ?? "";
  const message = trimmed.slice(severity.length);
  const shape = GIT_MESSAGE_SHAPES.find((parts) => fitsShape(message, parts));
  return `${severity}${shape === undefined ? "(message withheld)" : shape.join("…")}`;
}

/** The last lines Git itself printed, each as gitDiagnosticLine gives it, for a failure message. */
export function gitErrorLines(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .filter((line) => GIT_OWN_DIAGNOSTIC_LINE.test(line))
    .slice(-MAX_FETCH_DIAGNOSTIC_LINES)
    .map(gitDiagnosticLine)
    .join(" | ");
}

/**
 * What a failed Git command leaves on its error: the exit code, the output sizes, and with
 * `quoteGitLines` the shapes of Git's last lines, their values removed (gitDiagnosticLine). A
 * classified failure never quotes them: its reason already says what went wrong.
 */
export function gitFailureFacts(
  result: {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
  },
  options: { readonly quoteGitLines?: boolean | undefined } = {},
) {
  const reason = classifyGitFailure(result.stderr);
  const lines = reason === null && options.quoteGitLines ? gitErrorLines(result.stderr) : "";
  const diagnostics = [
    result.exitCode === null ? "" : `Exit code ${result.exitCode}.`,
    lines === "" ? "" : `Git said: ${lines}`,
  ]
    .filter((part) => part !== "")
    .join(" ");
  return {
    ...(reason === null ? {} : { reason }),
    ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
    stdoutLength: result.stdout.length,
    stderrLength: result.stderr.length,
    ...(diagnostics === "" ? {} : { diagnostics }),
  } as const;
}

const formatSeconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)} s`;

/** Where a remote command spent its time and what Git said, for its failure message. */
function makeRemoteTimeline() {
  let processStartedAtMs: number | null = null;
  const helpers: Array<{ helper: string; startedAtMs: number; finishedAtMs: number | null }> = [];
  const gitLines: Array<string> = [];
  const progress: GitVcsDriver.ExecuteGitProgress = {
    onProcessStarted: () =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          processStartedAtMs = now;
        }),
      ),
    onStderrLine: (line) =>
      Effect.sync(() => {
        if (!GIT_OWN_DIAGNOSTIC_LINE.test(line)) return;
        gitLines.push(gitDiagnosticLine(line));
        if (gitLines.length > MAX_FETCH_DIAGNOSTIC_LINES) gitLines.shift();
      }),
    onCredentialHelperStarted: (helper) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => helpers.push({ helper, startedAtMs: now, finishedAtMs: null })),
      ),
    onCredentialHelperFinished: (helper) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const run = helpers.findLast(
            (candidate) => candidate.helper === helper && candidate.finishedAtMs === null,
          );
          if (run) run.finishedAtMs = now;
        }),
      ),
  };
  const describe = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      if (processStartedAtMs === null) return "Phases: Git had not started.";
      let helperMs = 0;
      const phases = helpers.map(({ helper, startedAtMs: helperStartedAtMs, finishedAtMs }) => {
        const durationMs = (finishedAtMs ?? now) - helperStartedAtMs;
        helperMs += durationMs;
        return finishedAtMs === null
          ? `credential helper ${helper} still running after ${formatSeconds(durationMs)}`
          : `credential helper ${helper} ${formatSeconds(durationMs)}`;
      });
      if (phases.length === 0) phases.push("no credential helper ran");
      phases.push(`transfer ${formatSeconds(now - processStartedAtMs - helperMs)}`);
      const said = gitLines.length === 0 ? "" : ` Git said: ${gitLines.join(" | ")}`;
      return `Phases: ${phases.join("; ")}.${said}`;
    }),
  );
  return { progress, describe };
}

// Remote stderr can carry credentials; the detail is a fixed diagnosis, and
// makeRemoteTimeline keeps only Git's own lines with URL credentials removed.
function remoteFailureDetail(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.some((line) =>
      /^(?:fatal: (?:Authentication failed|could not read (?:Username|Password))\b|\S+: Permission denied \(publickey)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  }
  if (
    lines.some((line) =>
      /^(?:(?:fatal: |ssh: )?Could not resolve host(?:name)?\b|fatal: unable to access .+: (?:Could not resolve host|Failed to connect)\b|ssh: connect to host \S+ port \d+: (?:Connection timed out|Connection refused|Network is unreachable)\b)/i.test(
        line,
      ),
    )
  ) {
    return GIT_REMOTE_UNREACHABLE_DETAIL;
  }
  if (
    lines.some((line) =>
      /^(?:remote: Repository not found\.?$|fatal: repository .+ not found$|fatal: .+ does not appear to be a git repository$)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not access the remote repository. Check the remote URL and repository permissions on the server.";
  }
  if (isRefLockFailure(stderr)) {
    return "Git could not update a local reference. Another Git operation or a stale lock may be blocking the fetch; check the repository on the server, then retry.";
  }
  return undefined;
}

// Git 2.53+ reports ref races as fetching-ref failures; older versions say cannot lock ref.
function isRefLockFailure(stderr: string): boolean {
  return stderr
    .split(/\r?\n/)
    .some((line) =>
      /^(?:(?:error|fatal): cannot lock ref\b|fatal: Unable to create ['"].+\.lock['"]:|error: fetching ref \S+ failed: (?:incorrect old value provided|reference already exists)$)/i.test(
        line.trim(),
      ),
    );
}

interface Trace2Monitor {
  readonly env: NodeJS.ProcessEnv;
  readonly flush: Effect.Effect<void, never>;
}

const nowUnixNano = DateTime.now.pipe(
  Effect.map((now) => BigInt(DateTime.toEpochMillis(now)) * 1_000_000n),
);

const addCurrentSpanEvent =
  /* This helper annotates the existing operation span. */
  Effect.fnUntraced(
    function* (name: string, attributes: Record<string, unknown>) {
      const span = yield* Effect.currentSpan;
      const timestamp = yield* nowUnixNano;
      yield* Effect.sync(() => {
        span.event(name, timestamp, compactTraceAttributes(attributes));
      });
    },
    Effect.catchTags({
      NoSuchElementError: () => Effect.void,
    }),
  );

// Nested Git processes share the trace file but reuse child IDs in their own sessions.
function trace2ChildKey(record: Record<string, unknown>): string | null {
  const childId = record.child_id;
  if (typeof childId === "number" || typeof childId === "string") {
    return typeof record.sid === "string" ? `${record.sid}\n${childId}` : String(childId);
  }
  const hookName = record.hook_name;
  return typeof hookName === "string" && hookName.trim().length > 0 ? hookName.trim() : null;
}

const CREDENTIAL_HELPER_ACTIONS = new Set(["get", "store", "erase"]);

// Git runs a credential helper through the shell as one unclassified "<helper> <action>" argument.
function credentialHelperFromTrace2(record: Record<string, unknown>): string | null {
  const argv = record.argv;
  if (record.child_class !== "?" || record.use_shell !== true) return null;
  if (!Array.isArray(argv) || argv.length !== 1) return null;
  const [command] = argv;
  if (typeof command !== "string") return null;
  const words = command.trim().split(/\s+/);
  const action = words.at(-1) ?? "";
  if (words.length < 2 || !CREDENTIAL_HELPER_ACTIONS.has(action)) return null;
  const program = words[0]?.split(/[\\/]/).at(-1) ?? "";
  const name = program === "git" && words.length > 2 ? `git-${words[1]}` : program;
  // An inline shell helper's text can hold a secret, so only a plain program name is kept.
  return `${/^[\w.+-]+$/.test(name) ? name : "inline helper"} ${action}`;
}

const Trace2Record = Schema.Record(Schema.String, Schema.Unknown);
const decodeTrace2Record = decodeJsonResult(Trace2Record);

const createTrace2Monitor = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  progress: GitVcsDriver.ExecuteGitProgress | undefined,
): Effect.fn.Return<
  Trace2Monitor,
  PlatformError.PlatformError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
> {
  if (
    !progress?.onHookStarted &&
    !progress?.onHookFinished &&
    !progress?.onCredentialHelperStarted &&
    !progress?.onCredentialHelperFinished
  ) {
    return {
      env: {},
      flush: Effect.void,
    };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const traceFilePath = yield* fs.makeTempFileScoped({
    prefix: `t3code-git-trace2-${process.pid}-`,
    suffix: ".json",
  });
  const hookStartByChildKey = new Map<string, { hookName: string; startedAtMs: number }>();
  const credentialHelperByChildKey = new Map<string, string>();
  const traceTailState = yield* Ref.make<TraceTailState>({
    processedChars: 0,
    remainder: "",
  });

  const handleTraceLine = Effect.fn("handleTraceLine")(function* (line: string) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      return;
    }

    const traceRecord = decodeTrace2Record(trimmedLine);
    if (Result.isFailure(traceRecord)) {
      yield* Effect.logDebug(
        `GitVcsDriver.trace2: failed to parse trace line for ${input.operation} in ${input.cwd} (${input.args.length} arguments)`,
        traceRecord.failure,
      );
      return;
    }

    const event = traceRecord.success.event;
    const childKey = trace2ChildKey(traceRecord.success);
    if (childKey === null) {
      return;
    }
    const credentialHelper =
      event === "child_start"
        ? credentialHelperFromTrace2(traceRecord.success)
        : credentialHelperByChildKey.get(childKey);
    if (credentialHelper != null) {
      if (event === "child_start") {
        credentialHelperByChildKey.set(childKey, credentialHelper);
        if (progress.onCredentialHelperStarted) {
          yield* progress.onCredentialHelperStarted(credentialHelper);
        }
      } else if (event === "child_exit") {
        credentialHelperByChildKey.delete(childKey);
        if (progress.onCredentialHelperFinished) {
          yield* progress.onCredentialHelperFinished(credentialHelper);
        }
      }
      return;
    }
    const started = hookStartByChildKey.get(childKey);
    const hookNameFromEvent =
      typeof traceRecord.success.hook_name === "string" ? traceRecord.success.hook_name.trim() : "";
    const hookName = hookNameFromEvent.length > 0 ? hookNameFromEvent : (started?.hookName ?? "");
    if (hookName.length === 0) {
      return;
    }

    if (event === "child_start") {
      if (traceRecord.success.child_class !== "hook") {
        return;
      }
      const now = yield* DateTime.now;
      hookStartByChildKey.set(childKey, { hookName, startedAtMs: DateTime.toEpochMillis(now) });
      yield* addCurrentSpanEvent("git.hook.started", {
        hookName,
      });
      if (progress.onHookStarted) {
        yield* progress.onHookStarted(hookName);
      }
      return;
    }

    if (event === "child_exit" && started) {
      hookStartByChildKey.delete(childKey);
      const code = traceRecord.success.code;
      const exitCode = typeof code === "number" && Number.isInteger(code) ? code : null;
      const now = yield* DateTime.now;
      const durationMs = Math.max(0, DateTime.toEpochMillis(now) - started.startedAtMs);
      yield* addCurrentSpanEvent("git.hook.finished", {
        hookName: started.hookName,
        exitCode,
        durationMs,
      });
      if (progress.onHookFinished) {
        yield* progress.onHookFinished({
          hookName: started.hookName,
          exitCode,
          durationMs,
        });
      }
    }
  });

  const deltaMutex = yield* Semaphore.make(1);
  const readTraceDelta = deltaMutex.withPermit(
    fs.readFileString(traceFilePath).pipe(
      Effect.flatMap((contents) =>
        Effect.uninterruptible(
          Ref.modify(traceTailState, ({ processedChars, remainder }) => {
            if (contents.length <= processedChars) {
              return [[], { processedChars, remainder }];
            }

            const appended = contents.slice(processedChars);
            const combined = remainder + appended;
            const lines = combined.split("\n");
            const nextRemainder = lines.pop() ?? "";

            return [
              lines.map((line) => line.replace(/\r$/, "")),
              {
                processedChars: contents.length,
                remainder: nextRemainder,
              },
            ];
          }).pipe(
            Effect.flatMap((lines) => Effect.forEach(lines, handleTraceLine, { discard: true })),
          ),
        ),
      ),
      Effect.ignore({ log: true }),
    ),
  );
  const traceFileName = path.basename(traceFilePath);
  yield* Stream.runForEach(fs.watch(traceFilePath), (event) => {
    const eventPath = event.path;
    const isTargetTraceEvent =
      eventPath === traceFilePath ||
      eventPath === traceFileName ||
      path.basename(eventPath) === traceFileName;
    if (!isTargetTraceEvent) return Effect.void;
    return readTraceDelta;
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  const finalizeTrace2Monitor = Effect.fn("finalizeTrace2Monitor")(function* () {
    yield* readTraceDelta;
    const finalLine = yield* Ref.modify(traceTailState, ({ processedChars, remainder }) => [
      remainder.trim(),
      {
        processedChars,
        remainder: "",
      },
    ]);
    if (finalLine.length > 0) {
      yield* handleTraceLine(finalLine);
    }
  });

  yield* Effect.addFinalizer(finalizeTrace2Monitor);

  return {
    env: {
      GIT_TRACE2_EVENT: traceFilePath,
    },
    flush: readTraceDelta,
  };
});

const GIT_CHECKOUT_PROGRESS_LINE = /Updating files:\s+(\d+)%\s+\((\d+)\/(\d+)\)/;

export function parseGitCheckoutProgressLine(
  line: string,
): { percent: number; completed: number; total: number } | null {
  const match = GIT_CHECKOUT_PROGRESS_LINE.exec(line);
  if (!match) return null;
  const percent = Number(match[1]);
  const completed = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isFinite(percent) || !Number.isFinite(completed) || !Number.isFinite(total)) {
    return null;
  }
  return { percent: Math.max(0, Math.min(100, percent)), completed, total };
}

const OUTPUT_LINE_SEPARATOR = /\r\n|\r|\n/;

const collectOutput = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxOutputBytes: number,
  appendTruncationMarker: boolean,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
  keepLineCallbacksAfterTruncation = false,
): Effect.fn.Return<{ readonly text: string; readonly truncated: boolean }, GitCommandError> {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const lineDecoder = keepLineCallbacksAfterTruncation && onLine ? new TextDecoder() : null;
  let bytes = 0;
  let text = "";
  let lineBuffer = "";
  let truncated = false;
  // Bound newline-free output; oversized lines are not useful to callbacks.
  const maxPendingLineBytes = 64 * 1024;

  // Git redraws progress with bare CR; treat it as a line break.
  const emitCompleteLines = Effect.fnUntraced(function* (flush: boolean) {
    let separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    while (separator) {
      const line = lineBuffer.slice(0, separator.index);
      lineBuffer = lineBuffer.slice(separator.index + separator[0].length);
      if (line.length > 0 && onLine) {
        yield* onLine(line);
      }
      separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    }

    if (flush) {
      const trailing = lineBuffer;
      lineBuffer = "";
      if (trailing.length > 0 && onLine) {
        yield* onLine(trailing);
      }
    }
  });

  const processChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
    if (appendTruncationMarker && truncated) {
      if (lineDecoder) {
        lineBuffer += lineDecoder.decode(chunk, { stream: true });
        yield* emitCompleteLines(false);
        if (lineBuffer.length > maxPendingLineBytes) lineBuffer = "";
      }
      return;
    }
    const nextBytes = bytes + chunk.byteLength;
    if (!appendTruncationMarker && nextBytes > maxOutputBytes) {
      return yield* new GitCommandError({
        ...gitCommandContext(input),
        detail: `Git output exceeded ${maxOutputBytes} bytes and was truncated.`,
        outputLength: nextBytes,
      });
    }

    const chunkToDecode =
      appendTruncationMarker && nextBytes > maxOutputBytes
        ? chunk.subarray(0, Math.max(0, maxOutputBytes - bytes))
        : chunk;
    bytes += chunkToDecode.byteLength;
    truncated = appendTruncationMarker && nextBytes > maxOutputBytes;

    const decoded = decoder.decode(chunkToDecode, { stream: !truncated });
    text += decoded;
    if (onLine) {
      lineBuffer += lineDecoder ? lineDecoder.decode(chunk, { stream: true }) : decoded;
      yield* emitCompleteLines(false);
    }
  });

  yield* Stream.runForEach(stream, processChunk).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new GitCommandError({
          ...gitCommandContext(input),
          detail: "Failed to read Git process output.",
          cause,
        }),
    }),
  );

  const remainder = truncated ? "" : decoder.decode();
  text += remainder;
  if (onLine) {
    lineBuffer += remainder;
    if (lineDecoder) lineBuffer += lineDecoder.decode();
    yield* emitCompleteLines(true);
  }
  return {
    text,
    truncated,
  };
});

/** Windows Git needs core.longpaths beyond MAX_PATH (260); OS LongPathsEnabled alone is insufficient. */
export const windowsLongPathConfigEnv = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv =>
  platform === "win32" ? gitConfigEnv(env, "core.longpaths", "true", platform) : {};

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { worktreesDir, stateDir } = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const crypto = yield* Crypto.Crypto;
  const hostPlatform = yield* HostProcess.Platform;
  const serviceScope = yield* Effect.scope;
  const statusFetches = new Map<string, Fiber.Fiber<void, GitCommandError>>();
  const statusFetchProcesses = yield* Semaphore.make(4);

  const executeRaw: GitVcsDriver.GitVcsDriver["Service"]["execute"] = Effect.fnUntraced(
    function* (input) {
      const commandInput = {
        ...input,
        args: [...input.args],
      } as const;
      const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const appendTruncationMarker = input.appendTruncationMarker ?? false;
      // Starting Git and running it each get the whole limit, so a slow start does not shorten the run.
      const withDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        timeoutMs === null
          ? effect
          : effect.pipe(
              timeoutProcessOption(timeoutMs),
              Effect.flatMap((result) =>
                Effect.fromOption(
                  result,
                  () =>
                    new GitCommandError({
                      ...gitCommandContext(commandInput),
                      detail: GIT_COMMAND_TIMED_OUT_DETAIL,
                    }),
                ),
              ),
            );

      const startGitProcess = Effect.fnUntraced(function* () {
        const trace2Monitor = yield* createTrace2Monitor(commandInput, input.progress).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Failed to create Git trace monitor.",
                cause,
              }),
          ),
        );
        const baseEnv = {
          ...process.env,
          // Concurrent status polls must not take index.lock to save refreshed indexes.
          GIT_OPTIONAL_LOCKS: "0",
          ...input.env,
          ...trace2Monitor.env,
        };
        const env = { ...baseEnv, ...explicitBareRepositoryEnv(baseEnv, hostPlatform) };
        const spawnEnv = { ...env, ...windowsLongPathConfigEnv(hostPlatform, env) };
        const resolved = yield* resolveSpawnCommand("git", [], {
          cwd: commandInput.cwd,
          env: spawnEnv,
        });
        // cmd wrappers truncate multiline commits; leave git.cmd handling to Node lookup.
        const executable = resolved.shell ? "git" : resolved.command;
        const child = yield* commandSpawner
          .spawn(
            ChildProcess.make(executable, commandInput.args, {
              cwd: commandInput.cwd,
              env: spawnEnv,
              forceKillAfter: input.forceKillAfterMs,
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new GitCommandError({
                  ...gitCommandContext(commandInput),
                  detail: "Failed to spawn Git process.",
                  cause,
                }),
            ),
          );
        return { trace2Monitor, child };
      });

      const runGitCommand = Effect.fn("runGitCommand")(function* () {
        const { trace2Monitor, child } = yield* withDeadline(startGitProcess());
        const waitForExit = Effect.fnUntraced(function* () {
          if (input.progress?.onProcessStarted) yield* input.progress.onProcessStarted();
          return yield* Effect.all(
            [
              collectOutput(
                commandInput,
                child.stdout,
                maxOutputBytes,
                appendTruncationMarker,
                input.progress?.onStdoutLine,
                input.keepLineCallbacksAfterTruncation,
              ),
              collectOutput(
                commandInput,
                child.stderr,
                maxOutputBytes,
                appendTruncationMarker,
                input.progress?.onStderrLine,
                input.keepLineCallbacksAfterTruncation,
              ),
              child.exitCode.pipe(
                Effect.mapError(
                  (cause) =>
                    new GitCommandError({
                      ...gitCommandContext(commandInput),
                      detail: "Failed to read Git process exit code.",
                      cause,
                    }),
                ),
              ),
              input.stdin === undefined
                ? Effect.void
                : Stream.run(Stream.encodeText(Stream.make(input.stdin)), child.stdin).pipe(
                    Effect.mapError(
                      (cause) =>
                        new GitCommandError({
                          ...gitCommandContext(commandInput),
                          detail: "Failed to write Git process input.",
                          cause,
                        }),
                    ),
                  ),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.map(([stdout, stderr, exitCode]) => [stdout, stderr, exitCode] as const));
        });
        const [stdout, stderr, exitCode] = yield* withDeadline(waitForExit());
        yield* trace2Monitor.flush;

        const stderrText = stderr.text.replace(APPLE_GIT_SETPGID_NOTICE, "");
        if (!input.allowNonZeroExit && exitCode !== 0) {
          const facts = gitFailureFacts({ exitCode, stdout: stdout.text, stderr: stderrText });
          return yield* new GitCommandError({
            ...gitCommandContext(commandInput),
            ...facts,
            detail: gitFailureDetail(facts.reason ?? null),
          });
        }

        return {
          exitCode,
          stdout: stdout.text,
          stderr: stderrText,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies GitVcsDriver.ExecuteGitResult;
      });

      return yield* runGitCommand().pipe(Effect.scoped);
    },
  );

  const sharedConfigLocks = new Map<string, Semaphore.Semaphore>();
  const withSharedConfigLock = <A, E>(cwd: string, effect: Effect.Effect<A, E>) =>
    resolveRepositoryPaths(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((repositoryPaths) => {
        if (repositoryPaths === null) return effect;
        let lock = sharedConfigLocks.get(repositoryPaths.gitCommonDir);
        if (lock === undefined) {
          lock = Semaphore.makeUnsafe(1);
          sharedConfigLocks.set(repositoryPaths.gitCommonDir, lock);
        }
        return lock.withPermit(effect);
      }),
    );

  // Git reads its config before doing anything, so a command that died reading it did nothing.
  const executeRetryingUnreadableConfig = (
    input: GitVcsDriver.ExecuteGitInput,
    attemptsLeft = TRANSIENT_FAILURE_RETRIES,
  ): ReturnType<GitVcsDriver.GitVcsDriver["Service"]["execute"]> => {
    const again = Effect.sleep(TRANSIENT_FAILURE_RETRY_DELAY).pipe(
      Effect.andThen(
        Effect.suspend(() => executeRetryingUnreadableConfig(input, attemptsLeft - 1)),
      ),
    );
    return executeRaw(input).pipe(
      Effect.filterOrElse(
        (result) =>
          attemptsLeft <= 0 ||
          result.exitCode === 0 ||
          classifyGitFailure(result.stderr) !== "config_unreadable",
        () => again,
      ),
      Effect.catchIf(
        (error) => attemptsLeft > 0 && error.reason === "config_unreadable",
        () => again,
      ),
    );
  };

  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
    Effect.andThen(countGitSpawn, executeRetryingUnreadableConfig(input)).pipe(
      withMetrics({
        counter: gitCommandsTotal,
        timer: gitCommandDuration,
        attributes: {
          operation: input.operation,
        },
      }),
      (execution) =>
        input.timeoutMs === null || (input.timeoutMs ?? DEFAULT_TIMEOUT_MS) > DEFAULT_TIMEOUT_MS
          ? execution
          : gitProcesses.withPermits(1)(execution),
      Effect.withSpan(input.operation, {
        kind: "client",
        attributes: {
          "git.operation": input.operation,
          "git.cwd": input.cwd,
          "git.args_count": input.args.length,
        },
      }),
      // Outside the process permit: resolving the repository may itself need one.
      (execution) =>
        input.writesSharedConfig ? withSharedConfigLock(input.cwd, execution) : execution,
    );

  const executeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    execute({
      operation,
      cwd,
      args,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      allowNonZeroExit: true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.forceKillAfterMs !== undefined
        ? { forceKillAfterMs: options.forceKillAfterMs }
        : {}),
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options.progress ? { progress: options.progress } : {}),
      ...(options.writesSharedConfig ? { writesSharedConfig: true } : {}),
    }).pipe(
      Effect.flatMap((result) => {
        if (options.allowNonZeroExit || result.exitCode === 0) {
          return Effect.succeed(result);
        }
        const facts = gitFailureFacts(result, { quoteGitLines: options.quoteGitLines });
        return Effect.fail(
          new GitCommandError({
            ...gitCommandContext({ operation, cwd, args }),
            ...facts,
            detail: options.fallbackErrorDetail ?? gitFailureDetail(facts.reason ?? null),
          }),
        );
      }),
    );

  const unexpectedExit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    result: GitVcsDriver.ExecuteGitResult,
  ) => {
    const facts = gitFailureFacts(result);
    return new GitCommandError({
      ...gitCommandContext({ operation, cwd, args }),
      ...facts,
      detail: gitFailureDetail(facts.reason ?? null),
    });
  };

  // Exit 1 is how these probes say "absent"; any other failure (128 on an unreadable ref store)
  // must not read as absence, or a broken repository looks like one without the ref.
  const probeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    absentExitCode: number,
    options: ExecuteGitOptions = {},
  ): Effect.Effect<boolean, GitCommandError> =>
    executeGit(operation, cwd, args, { ...options, allowNonZeroExit: true }).pipe(
      Effect.flatMap((result) => {
        if (result.exitCode === 0) return Effect.succeed(true);
        if (result.exitCode === absentExitCode) return Effect.succeed(false);
        return Effect.fail(unexpectedExit(operation, cwd, args, result));
      }),
    );

  const executeGitWithStableDiagnostics = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    executeGit(operation, cwd, args, {
      ...options,
      env: {
        ...options.env,
        LC_ALL: "C",
      },
    });

  // Untraced: execute already spans each command.
  const runRemote = Effect.fnUntraced(function* (input: GitVcsDriver.ExecuteRemoteGitInput) {
    const timeline = makeRemoteTimeline();
    const result = yield* executeGitWithStableDiagnostics(input.operation, input.cwd, input.args, {
      env: NON_INTERACTIVE_GIT_ENV,
      allowNonZeroExit: true,
      progress: timeline.progress,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    }).pipe(
      Effect.catchIf(
        (error) => error.detail === GIT_COMMAND_TIMED_OUT_DETAIL,
        () =>
          Effect.flatMap(timeline.describe, (diagnostics) =>
            Effect.fail(
              new GitCommandError({
                ...gitCommandContext(input),
                detail: GIT_REMOTE_TIMED_OUT_DETAIL,
                diagnostics,
              }),
            ),
          ),
      ),
    );
    return { ...result, diagnostics: result.exitCode === 0 ? "" : yield* timeline.describe };
  });

  const remoteFailure = (
    input: GitVcsDriver.ExecuteRemoteGitInput,
    result: GitVcsDriver.ExecuteGitResult & { readonly diagnostics: string },
  ) =>
    new GitCommandError({
      ...gitCommandContext(input),
      detail: remoteFailureDetail(result.stderr) ?? input.fallbackErrorDetail,
      diagnostics: result.diagnostics,
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });

  const executeRemote: GitVcsDriver.GitVcsDriver["Service"]["executeRemote"] = (input) =>
    runRemote(input).pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0,
        (result) => remoteFailure(input, result),
      ),
    );

  const runGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<void, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(Effect.asVoid);

  const runGitStdout = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
      Effect.map((result) => result.stdout),
    );

  // Pre-2.36 Git rejects worktree list -z; normalize its line fallback to NUL records.
  const executeWorktreeList = Effect.fn("executeWorktreeList")(function* (
    operation: string,
    cwd: string,
    gitArgs: readonly string[],
    options: ExecuteGitOptions = {},
  ) {
    const args = [...gitArgs, "worktree", "list", "--porcelain"];
    const result = yield* executeGit(operation, cwd, [...args, "-z"], {
      ...options,
      allowNonZeroExit: true,
    });
    if (result.exitCode === 0) return result;
    const lineResult = yield* executeGit(operation, cwd, args, options);
    return { ...lineResult, stdout: lineResult.stdout.replaceAll("\n", "\0") };
  });

  const runGitStdoutWithOptions = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(
      Effect.map((result) =>
        result.stdoutTruncated ? `${result.stdout}${OUTPUT_TRUNCATED_MARKER}` : result.stdout,
      ),
    );

  const branchExists = (cwd: string, refName: string): Effect.Effect<boolean, GitCommandError> =>
    probeGit(
      "GitVcsDriver.branchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      1,
      { timeoutMs: 5_000 },
    );

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    requestedBranch: string,
  ) {
    // A branch at a parent path (such as `t3`) blocks every ref nested under it, so no suffix
    // would help; flatten to a sibling the way temporary worktree branches already do.
    const segments = requestedBranch.split("/");
    let blockedByParent = false;
    for (let index = 1; index < segments.length && !blockedByParent; index += 1) {
      blockedByParent = yield* branchExists(cwd, segments.slice(0, index).join("/"));
    }
    const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
    // A branch nested under the name (`t3-fix/child`) blocks it as surely as one with the name.
    const isBranchNameTaken = (name: string) =>
      Effect.zipWith(
        branchExists(cwd, name),
        runGitStdout(
          "GitVcsDriver.branchExists",
          cwd,
          ["for-each-ref", "--count=1", "--format=%(refname)", `refs/heads/${name}/`],
          true,
        ),
        (exists, nested) => exists || nested.trim().length > 0,
      );

    const isDesiredTaken = yield* isBranchNameTaken(desiredBranch);
    if (!isDesiredTaken) {
      return desiredBranch;
    }

    for (let suffix = 1; suffix <= 100; suffix += 1) {
      const candidate = `${desiredBranch}-${suffix}`;
      const isCandidateTaken = yield* isBranchNameTaken(candidate);
      if (!isCandidateTaken) {
        return candidate;
      }
    }

    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.renameBranch",
        cwd,
        args: ["branch", "-m", "--", desiredBranch],
      }),
      detail: `Could not find an available branch name for '${desiredBranch}'.`,
    });
  });

  const readCurrentUpstreamRef = Effect.fn("readCurrentUpstreamRef")(function* (cwd: string) {
    const upstreamRef = yield* runGitStdout(
      "GitVcsDriver.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      true,
    ).pipe(Effect.map(gitOutputLine));

    if (upstreamRef.length === 0 || upstreamRef === "@{upstream}") {
      return null;
    }
    return upstreamRef;
  });

  const resolveCurrentUpstream = Effect.fn("resolveCurrentUpstream")(function* (
    cwd: string,
    knownUpstreamRef?: string,
  ) {
    const upstreamRef = knownUpstreamRef ?? (yield* readCurrentUpstreamRef(cwd));
    if (upstreamRef === null) {
      return null;
    }

    const remoteNames = yield* runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    return (
      parseUpstreamRefWithRemoteNames(upstreamRef, remoteNames) ??
      parseUpstreamRefByFirstSeparator(upstreamRef)
    );
  });

  const fetchRemoteForStatus = Effect.fn("GitVcsDriver.fetchRemoteForStatus.wait")(function* (
    gitCommonDir: string,
    remoteName: string,
  ) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    // `--no-auto-gc` (a synonym of `--no-auto-maintenance` that older Git also knows) keeps
    // this poll from starting `git gc --auto`. When that gc fails, for example on a repository
    // with missing objects, Git retries it on every fetch and leaves a full-size `tmp_pack_*`
    // behind each time, so a background poll could fill the disk.
    const args = [
      "--git-dir",
      gitCommonDir,
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-auto-gc",
      "--",
      remoteName,
    ];
    const key = `${gitCommonDir}\0${remoteName}`;
    const failure = statusRemoteRefreshFailures.get(key);
    if (failure && (yield* Clock.currentTimeMillis) < failure.retryAt) return;
    const fiber = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const pending = statusFetches.get(key);
        if (pending) return pending;
        // Frequent poll deadlines and disconnected clients must not interrupt a
        // healthy writer. A separate safety limit prevents a hung transport from
        // occupying its worker slot indefinitely.
        const started = yield* executeGit("GitVcsDriver.fetchRemoteForStatus", fetchCwd, args, {
          env: NON_INTERACTIVE_GIT_ENV,
          fallbackErrorDetail: "Background Git fetch exited with a non-zero status.",
          timeoutMs: Duration.toMillis(STATUS_UPSTREAM_FETCH_TIMEOUT),
          forceKillAfterMs: 1_000,
        }).pipe(
          Effect.asVoid,
          Effect.tap(() =>
            Effect.sync(() => {
              statusRemoteRefreshFailures.delete(key);
            }),
          ),
          Effect.tapError(() => recordStatusRemoteRefreshFailure(key)),
          Effect.tapCause((cause) => Effect.logWarning("Background Git fetch failed", cause)),
          statusFetchProcesses.withPermits(1),
          Effect.onExit(() =>
            Effect.sync(() => {
              statusFetches.delete(key);
            }),
          ),
          Effect.forkIn(serviceScope, { startImmediately: false, uninterruptible: false }),
        );
        statusFetches.set(key, started);
        return started;
      }),
    );
    const result = yield* Fiber.join(fiber).pipe(
      Effect.timeoutOption(STATUS_UPSTREAM_REFRESH_TIMEOUT),
    );
    if (Option.isNone(result)) {
      yield* Effect.logDebug(
        "Background Git fetch is still running; using the last fetched references.",
      );
    }
  });

  const readGitCommonDir = Effect.fn("readGitCommonDir")(function* (cwd: string) {
    // Git reports relative paths from the physical cwd, which can differ from a symlink.
    const commonDirResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    if (commonDirResult.exitCode !== 0) {
      const stderr = commonDirResult.stderr.trim();
      if (isNonRepositoryGitStderr(stderr)) {
        return null;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.resolveRepositoryPaths.commonDir",
          cwd,
          args: ["rev-parse", "--git-common-dir"],
        }),
        ...gitFailureFacts(commonDirResult, { quoteGitLines: true }),
        detail: "Failed to resolve the Git common directory.",
      });
    }

    const commonDirOutput = commonDirResult.stdout.trim();
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const resolvedGitCommonDir = path.isAbsolute(commonDirOutput)
      ? path.normalize(commonDirOutput)
      : path.resolve(physicalCwd, commonDirOutput);
    return yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(Effect.orElseSucceed(() => resolvedGitCommonDir));
  });

  const resolveRepositoryPathsUncached = Effect.fn("resolveRepositoryPathsUncached")(function* (
    cwd: string,
  ) {
    const gitCommonDir = yield* readGitCommonDir(cwd);
    if (gitCommonDir === null) return null;
    const [worktreeRootResult, currentBranchResult] = yield* Effect.all(
      [
        executeGit(
          "GitVcsDriver.resolveRepositoryPaths.worktreeRoot",
          cwd,
          ["rev-parse", "--show-toplevel"],
          {
            timeoutMs: 5_000,
            allowNonZeroExit: true,
          },
        ),
        executeGit(
          "GitVcsDriver.resolveRepositoryPaths.currentBranch",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          {
            timeoutMs: 5_000,
            allowNonZeroExit: true,
          },
        ),
      ],
      { concurrency: 2 },
    );
    // Git terminates --show-toplevel with exactly one "\n" on every platform (stdout is
    // binary mode on Windows). Whitespace before it belongs to the path and must survive,
    // because this root becomes the editor target for every repository-relative status path.
    const worktreeRootOutput = worktreeRootResult.stdout.endsWith("\n")
      ? worktreeRootResult.stdout.slice(0, -1)
      : worktreeRootResult.stdout;
    const worktreeRoot =
      worktreeRootResult.exitCode === 0 && worktreeRootOutput.length > 0
        ? path.normalize(
            path.isAbsolute(worktreeRootOutput)
              ? worktreeRootOutput
              : path.resolve(cwd, worktreeRootOutput),
          )
        : null;
    // Git reports physical roots, so resolve project aliases before comparing.
    const isAtRepositoryRoot =
      worktreeRoot === null
        ? undefined
        : yield* fileSystem.realPath(cwd).pipe(
            Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
            Effect.orElseSucceed(() => undefined),
          );
    const currentBranch =
      currentBranchResult.exitCode === 0 ? branchNameFromHeadRef(currentBranchResult.stdout) : null;

    return {
      gitCommonDir,
      worktreeRoot,
      isAtRepositoryRoot,
      currentBranch,
    } satisfies GitRepositoryPaths;
  });

  const repositoryPathsCache = yield* Cache.makeWith(
    (cwd: string) => resolveRepositoryPathsUncached(cwd),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null ? NON_REPOSITORY_PATHS_CACHE_TTL : REPOSITORY_PATHS_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const repositoryPathsRefreshCache = yield* Cache.makeWith(
    (cwd: string) =>
      Cache.invalidate(repositoryPathsCache, cwd).pipe(
        Effect.andThen(Cache.get(repositoryPathsCache, cwd)),
      ),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null
            ? NON_REPOSITORY_PATHS_CACHE_TTL
            : REPOSITORY_PATHS_REFRESH_COALESCE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const normalizeRepositoryPathsCacheKey = (cwd: string) => path.normalize(path.resolve(cwd));
  const resolveRepositoryPaths = (cwd: string, refresh = false) => {
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    return Cache.get(refresh ? repositoryPathsRefreshCache : repositoryPathsCache, cacheKey);
  };

  const defaultBranchCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        const remotes = yield* executeGit(
          "GitVcsDriver.statusDetails.defaultBranchRemotes",
          fetchCwd,
          ["--git-dir", gitCommonDir, "remote"],
          { allowNonZeroExit: true },
        );
        const remoteName =
          remotes.exitCode === 0
            ? pickPrimaryRemoteName(parseRemoteNamesInGitOrder(remotes.stdout))
            : null;
        if (remoteName === null) return null;
        return yield* executeGit(
          "GitVcsDriver.statusDetails.defaultBranch",
          fetchCwd,
          ["--git-dir", gitCommonDir, "symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
          { allowNonZeroExit: true },
        ).pipe(
          Effect.map((result) => {
            if (result.exitCode !== 0) return null;
            return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
          }),
        );
      }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => STATUS_DEFAULT_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const primaryRemoteExistsCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* executeGit(
          "GitVcsDriver.statusDetails.primaryRemoteExists",
          fetchCwd,
          ["--git-dir", gitCommonDir, "remote"],
          { allowNonZeroExit: true },
        ).pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim().length > 0));
      }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => STATUS_ORIGIN_EXISTS_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const invalidateStatusStaticCaches = Effect.fn("GitVcsDriverCore.invalidateStatusStaticCaches")(
    function* (cwd: string, gitCommonDir?: string | null) {
      const commonDir =
        gitCommonDir === undefined
          ? (yield* resolveRepositoryPaths(cwd).pipe(
              Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
            ))?.gitCommonDir
          : gitCommonDir;
      const cacheKey = commonDir ?? normalizeRepositoryPathsCacheKey(cwd);
      yield* Cache.invalidate(defaultBranchCache, cacheKey);
      yield* Cache.invalidate(primaryRemoteExistsCache, cacheKey);
    },
  );

  const resolveGitCommonDir = Effect.fn("resolveGitCommonDir")(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd);
    if (repositoryPaths !== null) {
      return repositoryPaths.gitCommonDir;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
      }),
      detail: "Cannot resolve a Git common directory outside a repository.",
    });
  });

  const statusRemoteRefreshFailures = new Map<string, { count: number; retryAt: number }>();
  const statusRemoteRefreshFailureKey = (cacheKey: StatusRemoteRefreshCacheKey) =>
    `${cacheKey.gitCommonDir}\0${cacheKey.remoteName}`;
  const recordStatusRemoteRefreshFailure = Effect.fn(
    "GitVcsDriver.recordStatusRemoteRefreshFailure",
  )(function* (key: string) {
    const nextCount = (statusRemoteRefreshFailures.get(key)?.count ?? 0) + 1;
    const now = yield* Clock.currentTimeMillis;
    statusRemoteRefreshFailures.delete(key);
    statusRemoteRefreshFailures.set(key, {
      count: nextCount,
      retryAt: now + Duration.toMillis(statusUpstreamRefreshFailureCooldown(nextCount)),
    });
    if (statusRemoteRefreshFailures.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = statusRemoteRefreshFailures.keys().next().value;
      if (oldestKey !== undefined) {
        statusRemoteRefreshFailures.delete(oldestKey);
      }
    }
  });
  const refreshStatusRemoteCacheEntry = Effect.fn("refreshStatusRemoteCacheEntry")(function* (
    cacheKey: StatusRemoteRefreshCacheKey,
  ) {
    return yield* fetchRemoteForStatus(cacheKey.gitCommonDir, cacheKey.remoteName).pipe(
      Effect.as(true as const),
    );
  });

  const statusRemoteRefreshCache = yield* Cache.makeWith(refreshStatusRemoteCacheEntry, {
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    // Cache/back off failed fetches while status uses old refs; repeated mounts must not cause subprocess storms.
    timeToLive: (exit, cacheKey) =>
      Exit.isSuccess(exit)
        ? MIN_AUTOMATIC_GIT_FETCH_INTERVAL
        : statusUpstreamRefreshFailureCooldown(
            statusRemoteRefreshFailures.get(statusRemoteRefreshFailureKey(cacheKey))?.count ?? 1,
          ),
  });

  const refreshStatusUpstreamIfStale = Effect.fn("refreshStatusUpstreamIfStale")(function* (
    cwd: string,
  ) {
    const upstream = yield* resolveCurrentUpstream(cwd);
    if (!upstream) return;
    const gitCommonDir = yield* resolveGitCommonDir(cwd);
    yield* Cache.get(
      statusRemoteRefreshCache,
      new StatusRemoteRefreshCacheKey({
        gitCommonDir,
        remoteName: upstream.remoteName,
      }),
    ).pipe(Effect.ignore);
  });

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    executeGit(
      "GitVcsDriver.resolveDefaultBranchName",
      cwd,
      ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
      }),
    );

  const remoteBranchExists: GitVcsDriver.GitVcsDriver["Service"]["remoteBranchExists"] = (input) =>
    probeGit(
      "GitVcsDriver.remoteBranchExists",
      input.cwd,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${input.remoteName}/${input.refName}`],
      1,
    );

  const remoteExists: GitVcsDriver.GitVcsDriver["Service"]["remoteExists"] = (input) =>
    probeGit(
      "GitVcsDriver.remoteExists",
      input.cwd,
      ["remote", "get-url", "--", input.remoteName],
      2,
    );

  const listRemoteNames = (cwd: string): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNamesInGitOrder),
    );

  const resolvePublishBranchName = Effect.fn("resolvePublishBranchName")(function* (
    cwd: string,
    branchName: string,
  ) {
    const remoteNames = yield* listRemoteNames(cwd).pipe(Effect.orElseSucceed(() => []));
    const parsedRemoteRef = parseRemoteRefWithRemoteNames(branchName, remoteNames);
    return parsedRemoteRef?.branchName ?? branchName;
  });

  const findPrimaryRemoteName = Effect.fn("findPrimaryRemoteName")(function* (cwd: string) {
    return pickPrimaryRemoteName(yield* listRemoteNames(cwd));
  });

  const resolvePrimaryRemoteDefaultBranchName = Effect.fn("resolvePrimaryRemoteDefaultBranchName")(
    function* (cwd: string) {
      const remoteName = yield* findPrimaryRemoteName(cwd);
      return remoteName === null ? null : yield* resolveDefaultBranchName(cwd, remoteName);
    },
  );

  const resolvePrimaryRemoteName = Effect.fn("resolvePrimaryRemoteName")(function* (cwd: string) {
    const remoteName = yield* findPrimaryRemoteName(cwd);
    if (remoteName !== null) return remoteName;
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolvePrimaryRemoteName",
        cwd,
        args: ["remote"],
      }),
      detail: "No git remote is configured for this repository.",
    });
  });

  const resolvePushRemoteName = Effect.fn("resolvePushRemoteName")(function* (
    cwd: string,
    refName: string,
  ) {
    const branchPushRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.branchPushRemote",
      cwd,
      ["config", "--get", `branch.${refName}.pushRemote`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }

    const pushDefaultRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.remotePushDefault",
      cwd,
      ["config", "--get", "remote.pushDefault"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (pushDefaultRemote.length > 0) {
      return pushDefaultRemote;
    }

    return yield* resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
  });

  const ensureRemote: GitVcsDriver.GitVcsDriver["Service"]["ensureRemote"] = Effect.fn(
    "ensureRemote",
  )(function* (input) {
    const preferredName = sanitizeRemoteName(input.preferredName);
    const normalizedTargetUrl = sourceControlDefinitions.repositoryKeyFromRemote(input.url);
    const listRemoteFetchUrls = runGitStdout(
      "GitVcsDriver.ensureRemote.listRemoteUrls",
      input.cwd,
      ["remote", "-v"],
    ).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));
    const findMatchingRemote = (remoteFetchUrls: Map<string, string>) =>
      Array.from(remoteFetchUrls.entries()).find(
        ([, remoteUrl]) =>
          sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) === normalizedTargetUrl,
      )?.[0];

    const remoteFetchUrls = yield* listRemoteFetchUrls;
    const existing = findMatchingRemote(remoteFetchUrls);
    if (existing !== undefined) return existing;

    let remoteName = preferredName;
    let suffix = 1;
    while (remoteFetchUrls.has(remoteName)) {
      remoteName = `${preferredName}-${suffix}`;
      suffix += 1;
    }

    return yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.ensureRemote.add",
      input.cwd,
      ["remote", "add", "--", remoteName, input.url],
      { writesSharedConfig: true },
    ).pipe(
      retryWhileConfigLocked,
      Effect.as(remoteName),
      // A parallel launch for the same fork may have added it since the listing above.
      Effect.catch((error) =>
        listRemoteFetchUrls.pipe(
          Effect.flatMap((current) => {
            const added = findMatchingRemote(current);
            return added === undefined ? Effect.fail(error) : Effect.succeed(added);
          }),
        ),
      ),
    );
  });

  const resolveComparisonBaseRef = Effect.fn("resolveComparisonBaseRef")(function* (
    cwd: string,
    baseRef: string,
  ) {
    const comparisonRef =
      baseRef.startsWith("refs/heads/") || baseRef.startsWith("refs/remotes/")
        ? baseRef
        : baseRef.includes("/") && !baseRef.startsWith("refs/")
          ? `refs/remotes/${baseRef}`
          : null;
    if (comparisonRef === null) return null;
    const exists = yield* probeGit(
      "GitVcsDriver.resolveComparisonBaseRef",
      cwd,
      ["show-ref", "--verify", "--quiet", comparisonRef],
      1,
    );
    return exists ? { baseRef, comparisonRef } : null;
  });

  // Tracking may point to a different remote than the primary one. Resolve its
  // full ref so a similarly named local branch or tag cannot shadow it.
  const resolveTrackedRemoteBaseRef = Effect.fn("resolveTrackedRemoteBaseRef")(function* (
    cwd: string,
    refName: string,
  ) {
    const upstream = yield* executeGit(
      "GitVcsDriver.resolveTrackedRemoteBaseRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", `${refName}@{upstream}`],
      { allowNonZeroExit: true },
    );
    const comparisonRef = gitOutputLine(upstream.stdout);
    if (upstream.exitCode !== 0 || !comparisonRef.startsWith("refs/remotes/")) return null;
    return { baseRef: comparisonRef.slice("refs/remotes/".length), comparisonRef };
  });

  const resolveBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream")(function* (
    cwd: string,
    // A detached HEAD (null) has no branch config, so only the default branch candidates apply.
    refName: string | null,
    options?: {
      readonly allowRemoteOfCurrent?: boolean;
      readonly knownDefaultBranch?: string | null;
    },
  ) {
    const configuredBaseRef = refName === null ? null : yield* readBranchBaseRef(cwd, refName);
    if (
      configuredBaseRef?.startsWith("refs/heads/") ||
      configuredBaseRef?.startsWith("refs/remotes/")
    ) {
      const base = yield* resolveComparisonBaseRef(cwd, configuredBaseRef);
      if (base !== null) {
        const shortRef = configuredBaseRef.replace(/^refs\/remotes\//, "");
        return {
          ...base,
          baseRef: (yield* branchExists(cwd, shortRef)) ? configuredBaseRef : shortRef,
        };
      }
    }

    const configuredBaseBranch =
      (refName === null ? null : yield* readBranchBase(cwd, refName)) ?? "";
    const configuredBase = yield* resolveComparisonBaseRef(cwd, configuredBaseBranch);
    if (
      configuredBase !== null &&
      configuredBaseBranch.includes("/") &&
      !configuredBaseBranch.startsWith("refs/") &&
      (yield* branchExists(cwd, configuredBaseBranch))
    ) {
      const comparisonRef = `refs/heads/${configuredBaseBranch}`;
      return { baseRef: comparisonRef, comparisonRef };
    }
    if (configuredBase !== null) return configuredBase;

    const primaryRemoteName = yield* findPrimaryRemoteName(cwd);
    const candidates = [
      Effect.succeed(configuredBaseBranch),
      primaryRemoteName === null
        ? Effect.succeed(null)
        : options?.knownDefaultBranch != null
          ? Effect.succeed(options.knownDefaultBranch)
          : resolveDefaultBranchName(cwd, primaryRemoteName),
      ...DEFAULT_BASE_BRANCH_CANDIDATES.map(Effect.succeed),
    ];

    for (const readCandidate of candidates) {
      const candidate = yield* readCandidate;
      if (!candidate) {
        continue;
      }

      const remotePrefix =
        primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
      const normalizedCandidate = candidate.startsWith("origin/")
        ? candidate.slice("origin/".length)
        : remotePrefix && candidate.startsWith(remotePrefix)
          ? candidate.slice(remotePrefix.length)
          : candidate;
      if (normalizedCandidate.length === 0) {
        continue;
      }
      if (normalizedCandidate === refName) {
        if (options?.allowRemoteOfCurrent) {
          const trackedRemoteBase = yield* resolveTrackedRemoteBaseRef(cwd, refName);
          if (trackedRemoteBase !== null) return trackedRemoteBase;
          if (
            primaryRemoteName &&
            (yield* remoteBranchExists({
              cwd,
              remoteName: primaryRemoteName,
              refName: normalizedCandidate,
            }))
          ) {
            return {
              baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
              comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
            };
          }
        }
        continue;
      }

      if (
        primaryRemoteName &&
        (yield* remoteBranchExists({
          cwd,
          remoteName: primaryRemoteName,
          refName: normalizedCandidate,
        }))
      ) {
        return {
          baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
          comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
        };
      }

      if (yield* branchExists(cwd, normalizedCandidate)) {
        return { baseRef: normalizedCandidate, comparisonRef: `refs/heads/${normalizedCandidate}` };
      }
    }

    return null;
  });

  const computeAheadCountAgainstBase = Effect.fn("computeAheadCountAgainstBase")(function* (
    cwd: string,
    refName: string,
    options?: { readonly knownDefaultBranch: string | null },
  ) {
    const base = yield* resolveBaseBranchForNoUpstream(cwd, refName, options);
    if (!base) {
      return 0;
    }

    const result = yield* executeGit(
      "GitVcsDriver.computeAheadCountAgainstBase",
      cwd,
      ["rev-list", "--count", "--end-of-options", `${base.comparisonRef}..HEAD`],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      return 0;
    }

    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  });

  const readStatusDetailsRemote = Effect.fn("readStatusDetailsRemote")(function* (cwd: string) {
    const branchResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetailsRemote.branch",
      cwd,
      ["rev-parse", "--symbolic-full-name", "HEAD"],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

    if (branchResult === null) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    let branch: string | null;
    if (branchResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(branchResult.stderr)) {
        return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
      }
      if (!isUnbornHeadStderr(branchResult.stderr)) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.branch",
            cwd,
            args: ["rev-parse", "--symbolic-full-name", "HEAD"],
          }),
          ...gitFailureFacts(branchResult, { quoteGitLines: true }),
          detail: "Git branch lookup failed.",
        });
      }

      const branchValue = yield* runGitStdout(
        "GitVcsDriver.statusDetailsRemote.unbornBranch",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
      );
      branch = branchNameFromHeadRef(branchValue);
    } else {
      branch = branchNameFromHeadRef(branchResult.stdout);
    }
    const currentUpstreamRef = yield* readCurrentUpstreamRef(cwd);
    let upstreamRef =
      currentUpstreamRef === null
        ? null
        : (parseUpstreamRefByFirstSeparator(currentUpstreamRef)?.upstreamRef ?? null);
    // Trimming a remote that starts with Unicode whitespace can leave a leading slash.
    if (currentUpstreamRef?.startsWith("/")) {
      upstreamRef = (yield* resolveCurrentUpstream(cwd, currentUpstreamRef))?.upstreamRef ?? null;
    }
    let aheadCount = 0;
    let behindCount = 0;

    if (upstreamRef) {
      const divergence = yield* executeGit(
        "GitVcsDriver.statusDetailsRemote.divergence",
        cwd,
        ["rev-list", "--left-right", "--count", `HEAD...${upstreamRef}`],
        { allowNonZeroExit: true },
      );
      if (divergence.exitCode === 0) {
        const [aheadRaw, behindRaw] = divergence.stdout.trim().split(/\s+/);
        const parsedAhead = Number.parseInt(aheadRaw ?? "0", 10);
        const parsedBehind = Number.parseInt(behindRaw ?? "0", 10);
        aheadCount = Number.isFinite(parsedAhead) ? Math.max(0, parsedAhead) : 0;
        behindCount = Number.isFinite(parsedBehind) ? Math.max(0, parsedBehind) : 0;
      }
    } else if (branch) {
      aheadCount = yield* computeAheadCountAgainstBase(cwd, branch).pipe(
        Effect.orElseSucceed(() => 0),
      );
    }

    const defaultBranch = yield* resolvePrimaryRemoteDefaultBranchName(cwd);
    const isDefaultBranch =
      branch !== null &&
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master")));
    const aheadOfDefaultCount =
      branch && !isDefaultBranch
        ? upstreamRef === null
          ? aheadCount
          : yield* computeAheadCountAgainstBase(cwd, branch, {
              knownDefaultBranch: defaultBranch,
            }).pipe(Effect.orElseSucceed(() => 0))
        : 0;

    return {
      isRepo: true,
      defaultBranch,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const readStatusDetailsLocal = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    options?: GitVcsDriver.GitLocalStatusOptions,
  ) {
    const includeDivergence = options?.includeDivergence !== false;
    const statusArgs = [
      "status",
      "--porcelain=2",
      "--branch",
      "-z",
      ...(includeDivergence ? [] : ["--no-ahead-behind"]),
      ...(options?.listAllChanges ? ["--untracked-files=all", "--ignore-submodules=none"] : []),
    ];
    const indexResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetails.indexPath",
      cwd,
      ["rev-parse", "--git-path", "index"],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (indexResult === null) return NON_REPOSITORY_STATUS_DETAILS;
    if (indexResult.exitCode === 0) {
      const lockPath = `${path.resolve(cwd, indexResult.stdout.trim())}.lock`;
      const lockError = new GitCommandError({
        operation: "GitVcsDriver.statusDetails.indexPath",
        command: "git",
        cwd,
        detail: "Git index is locked. Status will resume when the index lock is removed.",
      });
      // Status can succeed while locked, repeatedly running LFS clean filters without caching.
      if (
        yield* fileSystem.exists(lockPath).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...lockError,
                detail: "Failed to check the Git index lock.",
                cause,
              }),
          ),
        )
      ) {
        return yield* lockError;
      }
    }
    const repositoryPaths = yield* resolveRepositoryPaths(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    const statusCacheKey = repositoryPaths?.gitCommonDir;
    const readStatus = executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetails.status",
      cwd,
      statusArgs,
      {
        allowNonZeroExit: true,
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    // diff-index does not read status output, so both spawn together; a non-repository discards it.
    const [statusResult, numstatResult, defaultBranch, hasPrimaryRemote] = yield* Effect.all(
      [
        readStatus,
        // Porcelain diff rewrites indexes despite GIT_OPTIONAL_LOCKS=0; plumbing with -M preserves rename detection.
        executeGitWithStableDiagnostics(
          "GitVcsDriver.statusDetails.numstat",
          cwd,
          ["diff-index", "-M", "--numstat", "-z", "HEAD", "--"],
          { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
        ).pipe(
          Effect.flatMap((result) => {
            if (result.exitCode === 0) return Effect.succeed(parseReviewNumstat(result.stdout));
            if (isUnbornHeadStderr(result.stderr)) {
              return Effect.map(
                Effect.all([
                  runGitStdoutWithOptions(
                    "GitVcsDriver.statusDetails.numstat.unborn",
                    cwd,
                    ["diff-files", "--numstat", "-z"],
                    { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
                  ),
                  runGitStdoutWithOptions(
                    "GitVcsDriver.statusDetails.numstat.unborn.staged",
                    cwd,
                    ["diff", "--cached", "--numstat", "-z"],
                    { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
                  ),
                ]),
                ([unstagedStdout, stagedStdout]) => [
                  ...parseReviewNumstat(stagedStdout),
                  ...parseReviewNumstat(unstagedStdout),
                ],
              );
            }
            return Effect.fail(
              new GitCommandError({
                ...gitCommandContext({
                  operation: "GitVcsDriver.statusDetails.numstat",
                  cwd,
                  args: ["diff-index", "-M", "--numstat", "-z", "HEAD", "--"],
                }),
                ...gitFailureFacts(result, { quoteGitLines: true }),
                detail: "git diff-index HEAD --numstat failed.",
              }),
            );
          }),
          Effect.result,
        ),
        statusCacheKey
          ? Cache.get(defaultBranchCache, statusCacheKey).pipe(Effect.orElseSucceed(() => null))
          : resolvePrimaryRemoteDefaultBranchName(cwd).pipe(Effect.orElseSucceed(() => null)),
        statusCacheKey
          ? Cache.get(primaryRemoteExistsCache, statusCacheKey).pipe(
              Effect.orElseSucceed(() => false),
            )
          : listRemoteNames(cwd).pipe(
              Effect.map((remoteNames) => remoteNames.length > 0),
              Effect.orElseSucceed(() => false),
            ),
      ],
      { concurrency: "unbounded" },
    );
    if (statusResult === null) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }

    if (statusResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(statusResult.stderr)) {
        return NON_REPOSITORY_STATUS_DETAILS;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.statusDetails.status",
          cwd,
          args: statusArgs,
        }),
        ...gitFailureFacts(statusResult, { quoteGitLines: true }),
        detail: "Git status failed.",
      });
    }

    const numstatEntries = yield* Effect.fromResult(numstatResult);
    const statusStdout = statusResult.stdout;

    let refName: string | null = null;
    let upstreamRef: string | null = null;
    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;
    let hasWorkingTreeChanges = false;
    const changedFilesWithoutNumstat = new Set<string>();
    const untrackedRoots: string[] = [];

    let ambiguousHeadValue = false;
    const statusRecords = statusStdout.split("\0");
    for (let index = 0; index < statusRecords.length; index++) {
      const line = statusRecords[index]!;
      if (line.startsWith("# branch.head ")) {
        const value = line.slice("# branch.head ".length);
        if (value === "(detached)" || value === "(initial)") {
          refName = null;
          ambiguousHeadValue = true;
        } else {
          refName = value;
        }
        continue;
      }
      if (line.startsWith("# branch.upstream ")) {
        const value = line.slice("# branch.upstream ".length);
        upstreamRef = value.length > 0 ? value : null;
        continue;
      }
      if (includeDivergence && line.startsWith("# branch.ab ")) {
        const value = line.slice("# branch.ab ".length).trim();
        const parsed = parseBranchAb(value);
        aheadCount = parsed.ahead;
        behindCount = parsed.behind;
        continue;
      }
      if (line.length > 0 && !line.startsWith("#")) {
        hasWorkingTreeChanges = true;
        const pathValue = parsePorcelainPath(line);
        if (pathValue) {
          changedFilesWithoutNumstat.add(pathValue);
          if (line.startsWith("? ")) untrackedRoots.push(pathValue);
        }
        // A rename record is followed by its original path as a separate record. Listing it
        // keeps the deletion selectable when committing only some files.
        if (line.startsWith("2 ")) {
          const originalPath = statusRecords[++index];
          if (originalPath) changedFilesWithoutNumstat.add(originalPath);
        }
      }
    }
    if (ambiguousHeadValue) {
      const headRef = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.localStatus.currentBranch",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
        { timeoutMs: 5_000, allowNonZeroExit: true },
      ).pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? branchNameFromHeadRef(result.stdout) : null,
        ),
        Effect.orElseSucceed(() => null),
      );
      refName = headRef;
    }

    const isDefaultBranch =
      refName !== null &&
      (refName === defaultBranch ||
        (defaultBranch === null && (refName === "main" || refName === "master")));
    const needsFallbackAhead = includeDivergence && !upstreamRef && refName !== null;
    const needsAheadOfDefault = includeDivergence && refName !== null && !isDefaultBranch;
    const [baseAheadCount, branchChanges] = yield* Effect.all(
      [
        refName !== null && (needsFallbackAhead || needsAheadOfDefault)
          ? computeAheadCountAgainstBase(cwd, refName, {
              knownDefaultBranch: defaultBranch,
            }).pipe(Effect.orElseSucceed(() => 0))
          : Effect.succeed(0),
        options?.includeBranchChanges
          ? readBranchChangeTotals(repositoryPaths?.worktreeRoot ?? cwd, refName, {
              knownDefaultBranch: defaultBranch,
              untrackedRoots,
            }).pipe(Effect.orElseSucceed(() => undefined))
          : Effect.undefined,
      ],
      { concurrency: "unbounded" },
    );

    if (needsFallbackAhead) {
      aheadCount = baseAheadCount;
      behindCount = 0;
    }
    if (needsAheadOfDefault) {
      aheadOfDefaultCount = baseAheadCount;
    }

    const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of numstatEntries) {
      const stat = fileStatMap.get(entry.path) ?? { insertions: 0, deletions: 0 };
      stat.insertions += entry.additions;
      stat.deletions += entry.deletions;
      fileStatMap.set(entry.path, stat);
    }

    let insertions = 0;
    let deletions = 0;
    const files = Array.from(fileStatMap.entries()).map(([filePath, stat]) => {
      insertions += stat.insertions;
      deletions += stat.deletions;
      return { path: filePath, insertions: stat.insertions, deletions: stat.deletions };
    });

    for (const filePath of changedFilesWithoutNumstat) {
      if (fileStatMap.has(filePath)) continue;
      files.push({ path: filePath, insertions: 0, deletions: 0 });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    return {
      isRepo: true,
      hasOriginRemote: hasPrimaryRemote,
      isDefaultBranch,
      branch: refName,
      upstreamRef,
      hasWorkingTreeChanges,
      workingTree: {
        ...(repositoryPaths?.worktreeRoot ? { rootPath: repositoryPaths.worktreeRoot } : {}),
        files,
        insertions,
        deletions,
      },
      ...(branchChanges ? { branchChanges } : {}),
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const statusDetailsLocal: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsLocal"] = Effect.fn(
    "statusDetailsLocal",
  )(function* (cwd, options) {
    return yield* readStatusDetailsLocal(cwd, options);
  });

  const statusDetails: GitVcsDriver.GitVcsDriver["Service"]["statusDetails"] = Effect.fn(
    "statusDetails",
  )(function* (cwd) {
    yield* refreshStatusUpstreamIfStale(cwd).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
      }),
      Effect.ignoreCause({ log: true }),
    );
    return yield* readStatusDetailsLocal(cwd);
  });

  const statusDetailsRemote: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsRemote"] =
    Effect.fn("statusDetailsRemote")(function* (cwd, options) {
      if (options?.refreshUpstream !== false) {
        yield* refreshStatusUpstreamIfStale(cwd).pipe(
          Effect.catchTags({
            GitCommandError: (error) =>
              isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
          }),
          Effect.ignoreCause({ log: true }),
        );
      }
      return yield* readStatusDetailsRemote(cwd);
    });

  const status: GitVcsDriver.GitVcsDriver["Service"]["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        isRepo: details.isRepo,
        hasPrimaryRemote: details.hasOriginRemote,
        isDefaultRef: details.isDefaultBranch,
        refName: details.branch,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr: null,
      })),
    );

  const stageCommitChanges = Effect.fnUntraced(function* (
    cwd: string,
    filePaths?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) {
    const config = env
      ? ["-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never"]
      : [];
    if (filePaths && filePaths.length > 0) {
      if (env) {
        const head = yield* executeGit(
          "GitVcsDriver.prepareCommitContext.head",
          cwd,
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        // Even with GIT_INDEX_FILE, reset clears the repository's merge state.
        yield* runGit(
          "GitVcsDriver.prepareCommitContext.readTree",
          cwd,
          [...config, "read-tree", ...(head.exitCode === 0 ? ["HEAD"] : ["--empty"])],
          { env },
        );
      } else {
        const mergeHeadPath = yield* runGitStdout("GitVcsDriver.commit.mergeHead", cwd, [
          "rev-parse",
          "--git-path",
          "MERGE_HEAD",
        ]);
        const isMerging = yield* fileSystem.exists(path.resolve(cwd, mergeHeadPath.trim())).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation: "GitVcsDriver.commit.mergeHead",
                command: "git commit",
                cwd,
                detail: "Could not check whether a merge is in progress.",
                cause,
              }),
          ),
        );
        // Like git commit --only, reject partial merges before reset can discard their ancestry.
        if (isMerging) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.commit",
            command: "git commit",
            cwd,
            detail:
              "Cannot commit selected files during a merge. Commit all files to finish the merge.",
          });
        }
        yield* runGit("GitVcsDriver.commit.reset", cwd, ["reset", "--quiet"]);
      }
      yield* runGit(
        "GitVcsDriver.commit.addSelected",
        cwd,
        // Status paths are repository-relative, while cwd can be a subdirectory.
        [...config, "add", "-A", "--", ...filePaths.map((file) => `:(top,literal)${file}`)],
        env ? { env } : {},
      );
    } else {
      yield* runGit(
        "GitVcsDriver.commit.addAll",
        cwd,
        [...config, "add", "-A"],
        env ? { env } : {},
      );
    }
  });

  const prepareCommitContext: GitVcsDriver.GitVcsDriver["Service"]["prepareCommitContext"] =
    Effect.fn("prepareCommitContext")(function* (cwd, filePaths, options) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const indexValue = yield* runGitStdout(
            "GitVcsDriver.prepareCommitContext.indexPath",
            cwd,
            ["rev-parse", "--git-path", "index"],
          );
          const indexPath = path.resolve(cwd, indexValue.trim());
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-commit-index-",
          });
          const tempIndexPath = path.join(directory, "index");
          const env = { GIT_INDEX_FILE: tempIndexPath } satisfies NodeJS.ProcessEnv;
          const config = [
            "-c",
            "core.splitIndex=false",
            "-c",
            "splitIndex.sharedIndexExpire=never",
          ];
          if (yield* fileSystem.exists(indexPath)) {
            const { mtime } = yield* fileSystem.stat(indexPath);
            yield* fileSystem.copyFile(indexPath, tempIndexPath);
            const indexTime = Option.isSome(mtime)
              ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
              : 0;
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.expandSplitIndex",
              cwd,
              [...config, "update-index", "--no-split-index"],
              { env },
            );
          } else {
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.emptyIndex",
              cwd,
              [...config, "read-tree", "--empty"],
              { env },
            );
          }
          yield* stageCommitChanges(cwd, filePaths, env);

          const stagedSummary = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedSummary",
            cwd,
            ["diff", "--cached", "--name-status"],
            { env, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
          ).pipe(Effect.map((stdout) => stdout.trim()));
          if (stagedSummary.length === 0) {
            return null;
          }

          // A user-supplied message needs change detection, but no patch for generation.
          if (options?.includePatch === false) return { stagedSummary, stagedPatch: "" };

          const stagedPatch = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedPatch",
            cwd,
            ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--patch", "--minimal"],
            {
              env,
              maxOutputBytes: PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
              appendTruncationMarker: true,
            },
          );

          return {
            stagedSummary,
            stagedPatch,
          };
        }),
      ).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.prepareCommitContext",
              command: "git",
              cwd,
              detail: "Failed to prepare the temporary commit index.",
              cause,
            }),
        }),
      );
    });

  const commit: GitVcsDriver.GitVcsDriver["Service"]["commit"] = Effect.fn("commit")(function* (
    cwd,
    subject,
    body,
    options?: GitVcsDriver.GitCommitOptions,
  ) {
    if (options?.stage !== undefined) {
      yield* stageCommitChanges(cwd, options.stage.filePaths);
    }
    const args = ["commit", "-m", subject];
    const trimmedBody = body.trim();
    if (trimmedBody.length > 0) {
      args.push("-m", trimmedBody);
    }
    const progress =
      options?.progress?.onOutputLine === undefined
        ? options?.progress
        : {
            ...options.progress,
            onStdoutLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stdout", text: line }) ?? Effect.void,
            onStderrLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stderr", text: line }) ?? Effect.void,
          };
    yield* executeGit("GitVcsDriver.commit.commit", cwd, args, {
      maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(progress ? { progress } : {}),
    }).pipe(Effect.asVoid);
    const commitSha = yield* runGitStdout("GitVcsDriver.commit.revParseHead", cwd, [
      "rev-parse",
      "HEAD",
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });

  // `push -u` exits 0 without the upstream when another writer holds the config lock.
  const recordPushedUpstream = Effect.fn("recordPushedUpstream")(
    function* (cwd: string, branch: string, remoteName: string, publishBranch: string) {
      // Without a prior upstream, Git ignores a merge ref with no remote, so losing the second
      // write leaves none rather than a wrong one.
      yield* writeConfigValue({
        cwd,
        key: `branch.${branch}.merge`,
        value: `refs/heads/${publishBranch}`,
      });
      yield* writeConfigValue({ cwd, key: `branch.${branch}.remote`, value: remoteName });
      // Matches what `push -u` sets for a remote upstream.
      const autoSetupRebase = yield* readConfigValue(cwd, "branch.autoSetupRebase");
      if (autoSetupRebase === "always" || autoSetupRebase === "remote") {
        yield* writeConfigValue({ cwd, key: `branch.${branch}.rebase`, value: "true" });
      }
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("pushed, but could not record the branch upstream", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    const details = yield* statusDetails(cwd);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push from detached HEAD.",
      });
    }

    const requestedRemoteName = options?.remoteName?.trim() || null;
    if (requestedRemoteName) {
      const publishBranch = yield* resolvePublishBranchName(cwd, branch);
      yield* runGit(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        ["push", "--", requestedRemoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${requestedRemoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, requestedRemoteName, publishBranch),
      };
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    if (hasNoLocalDelta) {
      if (details.hasUpstream) {
        return {
          status: "skipped_up_to_date" as const,
          branch,
          ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
        };
      }

      const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (comparableBaseBranch) {
        const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (!publishRemoteName) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        const publishBranch = yield* resolvePublishBranchName(cwd, branch);
        // The configured diff base can contain HEAD while the publish branch is still behind.
        const publishContainsHead = yield* executeGit(
          "GitVcsDriver.pushCurrentBranch.publishContainsHead",
          cwd,
          [
            "merge-base",
            "--is-ancestor",
            "HEAD",
            `refs/remotes/${publishRemoteName}/${publishBranch}`,
          ],
          { allowNonZeroExit: true },
        ).pipe(
          Effect.map((result) => result.exitCode === 0),
          Effect.orElseSucceed(() => false),
        );
        if (publishContainsHead) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (!details.hasUpstream) {
      const publishRemoteName = yield* resolvePushRemoteName(cwd, branch);
      if (!publishRemoteName) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pushCurrentBranch",
            cwd,
            args: ["push"],
          }),
          detail: "Cannot push because no git remote is configured for this repository.",
        });
      }
      const publishBranch = yield* resolvePublishBranchName(cwd, branch);
      yield* runGit(
        "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        ["push", "--", publishRemoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${publishRemoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, publishRemoteName, publishBranch),
      };
    }

    const currentUpstream = yield* resolveCurrentUpstream(cwd).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (currentUpstream) {
      // Differently named upstreams are bases, not publish targets; pushing HEAD there would write features to shared branches.
      const isAliasOfUpstreamHead =
        branch === currentUpstream.branchName ||
        (branch.endsWith(`/${currentUpstream.branchName}`) &&
          currentUpstream.upstreamRef.endsWith(`/${branch}`));
      if (!isAliasOfUpstreamHead) {
        const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
          Effect.orElseSucceed(() => null),
        );
        const remoteName = publishRemoteName ?? currentUpstream.remoteName;
        const publishBranch = yield* resolvePublishBranchName(cwd, branch);
        // Publishing retargets the upstream, so preserve its comparison base first.
        if ((yield* readBranchBase(cwd, branch)) === null) {
          yield* writeConfigValue({
            cwd,
            key: branchBaseConfigKey(branch),
            value: currentUpstream.branchName,
          });
          if (!(yield* readBranchBaseRef(cwd, branch))) {
            yield* writeConfigValue({
              cwd,
              key: `branch.${branch}.t3-merge-base-ref`,
              value: `refs/remotes/${currentUpstream.upstreamRef}`,
            });
          }
        }
        yield* runGit(
          "GitVcsDriver.pushCurrentBranch.pushOwnBranch",
          cwd,
          ["push", "--", remoteName, `HEAD:refs/heads/${publishBranch}`],
          { timeoutMs: null },
        );
        return {
          status: "pushed" as const,
          branch,
          upstreamBranch: `${remoteName}/${publishBranch}`,
          setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName, publishBranch),
        };
      }

      yield* runGit(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        ["push", "--", currentUpstream.remoteName, `HEAD:refs/heads/${currentUpstream.branchName}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: currentUpstream.upstreamRef,
        setUpstream: false,
      };
    }

    yield* runGit("GitVcsDriver.pushCurrentBranch.push", cwd, ["push"], { timeoutMs: null });
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  const pullCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (cwd) {
    const details = yield* readStatusDetailsLocal(cwd);
    const refName = details.branch;
    if (!refName) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Cannot pull from detached HEAD.",
      });
    }
    if (!details.hasUpstream) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Current branch has no upstream configured. Push with upstream first.",
      });
    }
    const remote = yield* readConfigValue(cwd, `branch.${refName}.remote`);
    if (remote) {
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const pending = statusFetches.get(`${gitCommonDir}\0${remote}`);
      // The status wait can finish while its fetch still owns reference locks.
      // Let our existing writer finish before starting the pull's fetch.
      if (pending) yield* Fiber.await(pending);
    }
    const beforeSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.beforeSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    // After a successful pull, HEAD before and after decides the result, so its output is not
    // needed. A large fast-forward's diffstat can exceed the output cap, which must not fail a
    // pull Git applied.
    const options = {
      timeoutMs: 30_000,
      appendTruncationMarker: true,
      allowNonZeroExit: true,
    };
    let args = ["pull", "--ff-only"];
    let result = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.pullCurrentBranch.pull",
      cwd,
      args,
      options,
    );
    if (result.exitCode !== 0 && isRefLockFailure(result.stderr)) {
      const [remote, mergeRefs, currentBranch, currentSha] = yield* Effect.all([
        readConfigValue(cwd, `branch.${refName}.remote`),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.mergeRefs",
          cwd,
          ["config", "--get-all", `branch.${refName}.merge`],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim().split("\n").filter(Boolean))),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.currentBranch",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          true,
        ).pipe(Effect.map(branchNameFromHeadRef)),
        runGitStdout("GitVcsDriver.pullCurrentBranch.currentSha", cwd, ["rev-parse", "HEAD"]).pipe(
          Effect.map((stdout) => stdout.trim()),
        ),
      ]);
      // A full fetch can fail on an unrelated branch's lock. Keep that fetch as the
      // default, but retry only the configured upstream before any checkout movement.
      const [mergeRef] = mergeRefs;
      if (
        remote &&
        mergeRef &&
        mergeRefs.length === 1 &&
        currentBranch === refName &&
        currentSha === beforeSha
      ) {
        args = ["pull", "--ff-only", "--", remote, mergeRef];
        result = yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.pullCurrentBranch.pull",
          cwd,
          args,
          options,
        );
      }
    }
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pullCurrentBranch.pull", cwd, args }),
        ...gitFailureFacts(result, { quoteGitLines: true }),
        detail: remoteFailureDetail(result.stderr) ?? "git pull failed",
      });
    }
    const afterSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.afterSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    const refreshed = yield* readStatusDetailsLocal(cwd);
    return {
      status: beforeSha.length > 0 && beforeSha === afterSha ? "skipped_up_to_date" : "pulled",
      refName,
      upstreamRef: refreshed.upstreamRef,
    };
  });

  const readRangeContext: GitVcsDriver.GitVcsDriver["Service"]["readRangeContext"] = Effect.fn(
    "readRangeContext",
  )(function* (cwd, baseRef) {
    const commitRange = `${baseRef}..HEAD`;
    const diffRange = `${baseRef}...HEAD`;
    const [commitSummary, diffSummary, diffPatch] = yield* Effect.all(
      [
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.log",
          cwd,
          ["log", "--oneline", "--end-of-options", commitRange],
          {
            maxOutputBytes: RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffStat",
          cwd,
          ["diff", "--stat", "--end-of-options", diffRange],
          {
            maxOutputBytes: RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffPatch",
          cwd,
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--patch",
            "--minimal",
            "--end-of-options",
            diffRange,
          ],
          {
            maxOutputBytes: RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
      ],
      { concurrency: "unbounded" },
    );

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    };
  });

  const prepareReviewIndex = Effect.fn("prepareReviewIndex")(function* (
    cwd: string,
    untrackedPaths: ReadonlyArray<string>,
  ) {
    const [stagedDeletionsStdout, indexValue] = yield* Effect.all(
      [
        runGitStdoutWithOptions(
          "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.stagedDeletions",
          cwd,
          ["diff", "--cached", "--name-only", "--diff-filter=D", "-z", "HEAD", "--"],
          { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
        ),
        runGitStdout("GitVcsDriver.readUnifiedWorkingTreeReviewDiff.indexPath", cwd, [
          "rev-parse",
          "--git-path",
          "index",
        ]),
      ],
      { concurrency: 2 },
    );
    const stagedDeletions = new Set(stagedDeletionsStdout.split("\0").filter(Boolean));
    const pathsToAdd = untrackedPaths.filter((relativePath) => !stagedDeletions.has(relativePath));
    if (pathsToAdd.length === 0) return undefined;

    const indexPath = path.isAbsolute(indexValue.trim())
      ? indexValue.trim()
      : path.resolve(cwd, indexValue.trim());
    const tempIndexPath = yield* fileSystem.makeTempFileScoped({
      prefix: `t3code-review-index-${process.pid}-`,
    });
    const indexExists = yield* fileSystem.exists(indexPath);
    if (indexExists) {
      const { mtime } = yield* fileSystem.stat(indexPath);
      yield* fileSystem.copyFile(indexPath, tempIndexPath);
      // stat truncates bigint times to ms; floor seconds to avoid making preceding-second files racy.
      const indexTime = Option.isSome(mtime)
        ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
        : 0;
      yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
    }
    const env = { GIT_INDEX_FILE: tempIndexPath } satisfies NodeJS.ProcessEnv;
    const tempIndexConfig = [
      "-c",
      "core.splitIndex=false",
      "-c",
      "splitIndex.sharedIndexExpire=never",
    ];
    if (!indexExists) {
      yield* executeGit("GitVcsDriver.review.emptyIndex", cwd, ["read-tree", "--empty"], { env });
    }
    yield* executeGit(
      "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.expandSplitIndex",
      cwd,
      [...tempIndexConfig, "update-index", "--no-split-index"],
      { env },
    );
    yield* executeGit(
      "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.addUntracked",
      cwd,
      [
        ...tempIndexConfig,
        // Avoid redundant tracked-entry pathspec matching in this disposable index.
        "-c",
        "core.preloadIndex=false",
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env, stdin: `${pathsToAdd.join("\0")}\0` },
    );
    return env;
  });

  const readEmptyTreeHash = Effect.fn("readEmptyTreeHash")(function* (cwd: string) {
    const stdout = yield* runGitStdout("GitVcsDriver.review.emptyTree", cwd, [
      "hash-object",
      "-t",
      "tree",
      (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null",
    ]);
    return stdout.trim();
  });

  const prepareUntrackedReviewIndex = Effect.fn("prepareUntrackedReviewIndex")(function* (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    onlyPath?: string,
  ) {
    const untracked = yield* executeGit(
      "GitVcsDriver.review.listUntracked",
      cwd,
      ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathArgs],
      { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
    ).pipe(
      Effect.catchIf(
        (error) => error.outputLength === undefined,
        () => Effect.succeed(null),
      ),
    );
    if (untracked === null) return null;
    const paths = splitNullSeparatedGitStdoutPaths(untracked).filter(
      (candidate) => onlyPath === undefined || candidate === onlyPath,
    );
    if (paths.length === 0) return { env: undefined };
    if (paths.length > REVIEW_UNTRACKED_MAX_FILES) return null;
    const env = yield* prepareReviewIndex(cwd, paths).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.prepareReviewIndex",
              cwd,
              command: "git diff",
              detail: "Could not prepare the review index.",
              cause,
            }),
          ),
      }),
    );
    return { env };
  });

  const resolveReviewMergeBase = Effect.fn("resolveReviewMergeBase")(function* (
    cwd: string,
    branch: string | null,
    explicitBaseRef?: string,
    knownDefaultBranch: string | null = null,
  ) {
    const base =
      explicitBaseRef !== undefined
        ? ((yield* resolveComparisonBaseRef(cwd, explicitBaseRef)) ?? {
            baseRef: explicitBaseRef,
            comparisonRef:
              !explicitBaseRef.startsWith("refs/") && (yield* branchExists(cwd, explicitBaseRef))
                ? `refs/heads/${explicitBaseRef}`
                : explicitBaseRef,
          })
        : branch
          ? yield* resolveBaseBranchForNoUpstream(cwd, branch, {
              allowRemoteOfCurrent: true,
              knownDefaultBranch,
            }).pipe(Effect.orElseSucceed(() => null))
          : null;
    if (base === null) return { baseRef: null, mergeBase: "HEAD" };
    const { baseRef, comparisonRef } = base;
    const args = ["merge-base", "--end-of-options", comparisonRef, "HEAD"];
    const result = yield* executeGit("GitVcsDriver.resolveReviewMergeBase", cwd, args, {
      allowNonZeroExit: true,
    });
    const mergeBase = result.stdout.trim();
    if (result.exitCode !== 0 || mergeBase.length === 0) {
      const head = yield* executeGit(
        "GitVcsDriver.resolveReviewMergeBase.head",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      if (explicitBaseRef === undefined && head.exitCode !== 0) {
        return { baseRef: null, mergeBase: "HEAD" };
      }
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.resolveReviewMergeBase", cwd, args }),
        detail: `Could not find a common commit between '${baseRef}' and HEAD.`,
        exitCode: result.exitCode,
      });
    }
    return { baseRef, mergeBase };
  });

  const readBranchChangeTotals = Effect.fn("readBranchChangeTotals")(function* (
    cwd: string,
    branch: string | null,
    options?: {
      readonly knownDefaultBranch: string | null;
      readonly untrackedRoots: ReadonlyArray<string>;
    },
  ) {
    const { baseRef, mergeBase } = yield* resolveReviewMergeBase(
      cwd,
      branch,
      undefined,
      options?.knownDefaultBranch ?? null,
    );
    const roots = options?.untrackedRoots ?? [];
    // Bound pathspec matching work and stay below Windows' command-line limit.
    const pathspecs =
      roots.length <= 128 && roots.reduce((length, root) => length + root.length + 16, 0) < 8_000
        ? roots.map((root) => `:(top,literal)${root}`)
        : [];
    // Empty status can mean untracked files are hidden; retain the full scan.
    const untracked = yield* prepareUntrackedReviewIndex(cwd, pathspecs);
    if (untracked === null) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: "Too many untracked files to count.",
      });
    }
    const readNumstat = (ref: string) =>
      executeGit(
        "GitVcsDriver.readBranchChangeTotals",
        cwd,
        [...REVIEW_DIFF_ARGS, "--numstat", "-z", ref, "--"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          env: untracked.env,
        },
      );
    let result = yield* readNumstat(mergeBase);
    if (result.exitCode !== 0 && mergeBase === "HEAD" && isUnbornHeadStderr(result.stderr)) {
      result = yield* readNumstat(yield* readEmptyTreeHash(cwd));
    }
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: "Could not read Changes totals.",
        exitCode: result.exitCode,
      });
    }
    let insertions = 0;
    let deletions = 0;
    const files = parseReviewNumstat(result.stdout);
    for (const file of files) {
      insertions += file.additions;
      deletions += file.deletions;
    }
    return { baseRef, insertions, deletions, breakdown: summarizeChangedFiles(files) };
  }, Effect.scoped);

  const reviewCommitError = (cwd: string, detail: string) =>
    new GitCommandError({
      operation: "GitVcsDriver.reviewCommit",
      command: "git cat-file",
      cwd,
      detail,
    });

  const resolveReviewCommit = Effect.fn("resolveReviewCommit")(function* (
    cwd: string,
    sha: string,
  ) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
      return yield* reviewCommitError(cwd, "Selected commit is invalid or no longer available.");
    }
    const present = yield* executeGit(
      "GitVcsDriver.reviewCommit.present",
      cwd,
      ["cat-file", "-e", `${sha}^{commit}`],
      { allowNonZeroExit: true, env: { GIT_NO_LAZY_FETCH: "1" } },
    );
    if (present.exitCode !== 0) {
      return yield* reviewCommitError(cwd, "Selected commit is invalid or no longer available.");
    }
    // The raw object keeps the parents a shallow clone grafts away, so a boundary is not a root.
    const object = yield* runGitStdout("GitVcsDriver.reviewCommit.parents", cwd, [
      "cat-file",
      "commit",
      sha,
    ]);
    const secondLine = object.split("\n", 2)[1];
    const firstParent = secondLine?.startsWith("parent ") ? secondLine.slice(7) : undefined;
    if (firstParent !== undefined) {
      const parent = yield* executeGit(
        "GitVcsDriver.reviewCommit.parent",
        cwd,
        ["cat-file", "-e", `${firstParent}^{commit}`],
        { allowNonZeroExit: true, env: { GIT_NO_LAZY_FETCH: "1" } },
      );
      if (parent.exitCode !== 0) {
        return yield* reviewCommitError(cwd, "Selected commit's parent is not available locally.");
      }
    }
    return { sha: sha.toLowerCase(), parent: firstParent ?? (yield* readEmptyTreeHash(cwd)) };
  });

  const readReviewCommitMessage = Effect.fn("GitVcsDriver.readReviewCommitMessage")(function* (
    cwd: string,
    sha: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.readReviewCommitMessage",
      cwd,
      ["show", "-s", "--no-notes", "--no-show-signature", "--format=%B", sha],
      { maxOutputBytes: 8_192, appendTruncationMarker: true },
    );
    const endOfSubject = result.stdout.indexOf("\n");
    return {
      subject: result.stdout.slice(0, endOfSubject < 0 ? undefined : endOfSubject).slice(0, 300),
    };
  });

  const getReviewBranchCommits = Effect.fn("getReviewBranchCommits")(function* (
    input: ReviewBranchCommitsInput,
  ) {
    const repository = yield* resolveRepositoryPathsUncached(input.cwd);
    if (!repository?.worktreeRoot) return { commits: [], truncated: false };
    const cwd = repository.worktreeRoot;
    const head = yield* executeGit(
      "GitVcsDriver.getReviewBranchCommits.head",
      cwd,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      { allowNonZeroExit: true },
    );
    if (head.exitCode !== 0) {
      if (head.exitCode === 1 && head.stderr.trim() === "") {
        return { commits: [], truncated: false };
      }
      return yield* reviewCommitError(cwd, "Could not resolve the current branch commit.");
    }
    const { mergeBase } = yield* resolveReviewMergeBase(
      cwd,
      repository.currentBranch,
      input.baseRef,
    );
    const result = yield* executeGit(
      "GitVcsDriver.getReviewBranchCommits",
      cwd,
      [
        "log",
        "-z",
        "--no-notes",
        "--no-show-signature",
        "--format=%H%x00%s%x00%cI",
        `--max-count=${REVIEW_BRANCH_COMMIT_LIMIT + 1}`,
        `${mergeBase}..HEAD`,
      ],
      {
        maxOutputBytes: REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    );
    if (!result.stdoutTruncated && result.stdout.length > 0 && !result.stdout.endsWith("\0")) {
      return yield* reviewCommitError(cwd, "Could not read branch commit metadata.");
    }
    const fields = result.stdout.split("\0");
    const completeFieldCount = fields.length - 1;
    const commits: Array<{ sha: string; subject: string; committedAt: string }> = [];
    for (
      let index = 0;
      index + 2 < completeFieldCount && commits.length <= REVIEW_BRANCH_COMMIT_LIMIT;
      index += 3
    ) {
      const sha = fields[index];
      const subject = fields[index + 1];
      const committedAt = fields[index + 2];
      if (
        !sha ||
        subject === undefined ||
        !committedAt ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)
      ) {
        return yield* reviewCommitError(cwd, "Could not read branch commit metadata.");
      }
      commits.push({ sha, subject: subject.slice(0, REVIEW_BRANCH_SUBJECT_LIMIT), committedAt });
    }
    if (result.stdoutTruncated && commits.length === 0) {
      return yield* reviewCommitError(cwd, "Branch commit metadata exceeds the response limit.");
    }
    return {
      commits: commits.slice(0, REVIEW_BRANCH_COMMIT_LIMIT),
      truncated: result.stdoutTruncated || commits.length > REVIEW_BRANCH_COMMIT_LIMIT,
    };
  });

  const getReviewDiffPreview = Effect.fn("getReviewDiffPreview")(function* (
    input: ReviewDiffPreviewInput,
  ) {
    const pathArgs = input.file
      ? [input.file.path, ...(input.file.previousPath ? [input.file.previousPath] : [])].map(
          (path) => `:(top,literal)${path}`,
        )
      : [];
    const patchLimit = input.file
      ? REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES
      : REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES;
    const repository = yield* resolveRepositoryPathsUncached(input.cwd).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (!repository?.worktreeRoot) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    const cwd = repository.worktreeRoot;
    const hashDiff = (diff: string, files: ReadonlyArray<ReviewDiffFileStat>) =>
      crypto.digest("SHA-256", new TextEncoder().encode(JSON.stringify([diff, files]))).pipe(
        Effect.map(Hex.encode),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.getReviewDiffPreview.hash",
              command: "crypto.digest SHA-256",
              cwd,
              detail: "Failed to hash review diff.",
              cause,
            }),
        ),
      );
    if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
      if (!input.commitSha || (input.file && input.file.sourceKind !== "commit")) {
        return yield* reviewCommitError(cwd, "Selected commit request is invalid.");
      }
      const commit = yield* resolveReviewCommit(cwd, input.commitSha);
      const { subject } = yield* readReviewCommitMessage(cwd, commit.sha);
      const diffArgs = [
        ...REVIEW_DIFF_ARGS,
        ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
      ];
      const stat = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.commitStat",
        cwd,
        [...diffArgs, "--numstat", "-z", commit.parent, commit.sha, "--", ...pathArgs],
        { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
      );
      const files = parseReviewNumstat(stat.stdout);
      const patch = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.commitPatch",
        cwd,
        [...diffArgs, "--patch", commit.parent, commit.sha, "--", ...pathArgs],
        { maxOutputBytes: patchLimit, appendTruncationMarker: true },
      );
      const diffHash = yield* hashDiff(patch.stdout, files);
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [
          {
            id: commit.sha,
            kind: "commit" as const,
            title: `Commit ${commit.sha.slice(0, 7)}`,
            ...(subject.trim() ? { commitSubject: subject.trim() } : {}),
            baseRef: commit.parent,
            headRef: commit.sha,
            diff: patch.stdout,
            files,
            diffHash,
            truncated: patch.stdoutTruncated,
          },
        ],
      };
    }

    const dirtyRef = input.file?.sourceKind === "branch-range" ? null : "HEAD";
    const review =
      input.file?.sourceKind === "working-tree"
        ? { baseRef: input.baseRef ?? null, mergeBase: null }
        : yield* resolveReviewMergeBase(cwd, repository.currentBranch, input.baseRef);

    const diffArgs = [
      ...REVIEW_DIFF_ARGS,
      "--minimal",
      ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
    ];
    const readStats = Effect.fn("GitVcsDriver.getReviewDiffPreview.stat")(function* (
      ref: string,
      env?: NodeJS.ProcessEnv,
    ) {
      const args = [...diffArgs, "--numstat", "-z"];
      const result = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.stat",
        cwd,
        [...args, ref, "--", ...pathArgs],
        { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, env },
      );
      if (result.exitCode === 0) return { ref, files: parseReviewNumstat(result.stdout) };
      if (ref === "HEAD" && isUnbornHeadStderr(result.stderr)) {
        const emptyTree = yield* readEmptyTreeHash(cwd);
        const stdout = yield* runGitStdoutWithOptions(
          "GitVcsDriver.getReviewDiffPreview.unbornStat",
          cwd,
          [...args, emptyTree, "--", ...pathArgs],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, env },
        );
        return { ref: emptyTree, files: parseReviewNumstat(stdout) };
      }
      return yield* new GitCommandError({
        operation: "GitVcsDriver.getReviewDiffPreview.stat",
        cwd,
        command: "git diff --numstat",
        detail: "Could not read complete diff statistics.",
        exitCode: result.exitCode,
      });
    });
    const readTrackedDiff = Effect.fn("GitVcsDriver.getReviewDiffPreview.tracked")(function* (
      ref: string | null,
      env?: NodeJS.ProcessEnv,
    ) {
      if (ref === null) return { stdout: "", stdoutTruncated: false, files: [] };
      const stat = yield* readStats(ref, env);
      if (stat.files.length === 0) return { stdout: "", stdoutTruncated: false, files: [] };
      const patch = yield* executeGit(
        "GitVcsDriver.getReviewDiffPreview.patch",
        cwd,
        [...diffArgs, "--patch", stat.ref, "--", ...pathArgs],
        { maxOutputBytes: patchLimit, appendTruncationMarker: true, env },
      );
      return { ...patch, files: stat.files };
    });
    const [dirtyTrackedResult, baseResult] = yield* Effect.gen(function* () {
      const untracked = yield* prepareUntrackedReviewIndex(cwd, pathArgs, input.file?.path);
      const [dirty, base] =
        review.mergeBase === dirtyRef
          ? yield* readTrackedDiff(dirtyRef, untracked?.env).pipe(
              Effect.map((result) => [result, result] as const),
            )
          : yield* Effect.all(
              [
                readTrackedDiff(dirtyRef, untracked?.env),
                readTrackedDiff(review.mergeBase, untracked?.env),
              ],
              { concurrency: 2 },
            );
      if (untracked !== null) return [dirty, base] as const;
      const incomplete = (ref: string | null, result: typeof dirty) =>
        ref === null ? result : { ...result, files: undefined, stdoutTruncated: true };
      return [incomplete(dirtyRef, dirty), incomplete(review.mergeBase, base)] as const;
    }).pipe(Effect.scoped);
    const dirtyFiles = dirtyTrackedResult.files;
    const baseFiles = baseResult.files;
    const dirtyDiff = dirtyTrackedResult.stdout;
    const baseDiff = baseResult.stdout;
    const [dirtyDiffHash, baseDiffHash] = yield* Effect.all([
      hashDiff(dirtyDiff, dirtyFiles ?? []),
      hashDiff(baseDiff, baseFiles ?? []),
    ]);

    const sources: ReviewDiffPreviewSource[] = [
      {
        id: "working-tree",
        kind: "working-tree",
        title: "Uncommitted",
        baseRef: "HEAD",
        headRef: null,
        diff: dirtyDiff,
        ...(dirtyFiles === undefined ? {} : { files: dirtyFiles }),
        diffHash: dirtyDiffHash,
        truncated: dirtyTrackedResult.stdoutTruncated,
      },
      {
        id: "branch-range",
        kind: "branch-range",
        title: review.baseRef ? `Changes vs ${review.baseRef}` : "Changes",
        baseRef: review.baseRef,
        headRef: repository.currentBranch ?? "HEAD",
        diff: baseDiff,
        ...(baseFiles === undefined ? {} : { files: baseFiles }),
        diffHash: baseDiffHash,
        truncated: baseResult.stdoutTruncated,
      },
    ];

    return {
      cwd: input.cwd,
      generatedAt: yield* DateTime.now,
      sources,
    };
  });

  const reviewDiffFileError = (
    input: ReviewDiffFileContentsInput,
    detail: string,
    cause?: unknown,
  ) =>
    new GitCommandError({
      operation: "GitVcsDriver.getReviewDiffFileContents",
      command: "git",
      cwd: input.cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const isPathWithinRoot = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const readReviewFileAtRevision = Effect.fn("readReviewFileAtRevision")(function* (
    input: ReviewDiffFileContentsInput,
    revision: string,
    relativePath: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.getReviewDiffFileContents.revision",
      input.cwd,
      ["show", "--end-of-options", `${revision}:${relativePath}`],
      { maxOutputBytes: REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES },
    );
    if (result.stdout.includes("\0")) {
      return yield* reviewDiffFileError(input, `Cannot expand binary file '${relativePath}'.`);
    }
    return result.stdout;
  });

  const readWorkingTreeReviewFile = Effect.fn("readWorkingTreeReviewFile")(function* (
    input: ReviewDiffFileContentsInput,
    repositoryRoot: string,
  ) {
    const fileError = (stage: string, detail: string, cause?: unknown) =>
      new GitCommandError({
        operation: `GitVcsDriver.getReviewDiffFileContents.workingTree.${stage}`,
        command: stage,
        cwd: input.cwd,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const requestedPath = path.resolve(repositoryRoot, input.newPath);
    if (!isPathWithinRoot(repositoryRoot, requestedPath)) {
      return yield* fileError(
        "path.resolve",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }

    const [realRepositoryRoot, realTarget] = yield* Effect.all([
      fileSystem.realPath(repositoryRoot),
      fileSystem.realPath(requestedPath),
    ]).pipe(
      Effect.mapError((cause) =>
        fileError("fs.realPath", `Could not resolve diff file '${input.newPath}'.`, cause),
      ),
    );
    if (!isPathWithinRoot(realRepositoryRoot, realTarget)) {
      return yield* fileError(
        "fs.realPath",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }
    if (yield* isServerInternalPath(realTarget)) {
      return yield* fileError("fs.realPath", `Diff file '${input.newPath}' is not available.`);
    }

    const info = yield* fileSystem
      .stat(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.stat", `Could not inspect diff file '${input.newPath}'.`, cause),
        ),
      );
    if (info.type !== "File") {
      return yield* fileError("fs.stat", `Diff path '${input.newPath}' is not a file.`);
    }
    if (info.size > BigInt(REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES)) {
      return yield* fileError(
        "fs.stat",
        `Diff file '${input.newPath}' exceeds the 1 MB expansion limit.`,
      );
    }

    const bytes = yield* fileSystem
      .readFile(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.readFile", `Could not read diff file '${input.newPath}'.`, cause),
        ),
      );
    if (bytes.includes(0)) {
      return yield* fileError("fs.readFile", `Cannot expand binary file '${input.newPath}'.`);
    }
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  });

  const getReviewDiffFileContents = Effect.fn("getReviewDiffFileContents")(function* (
    input: ReviewDiffFileContentsInput,
  ) {
    const repositoryRoot = yield* runGitStdout(
      "GitVcsDriver.getReviewDiffFileContents.repositoryRoot",
      input.cwd,
      ["rev-parse", "--show-toplevel"],
    ).pipe(Effect.map((value) => value.trim()));
    if (repositoryRoot.length === 0) {
      return yield* reviewDiffFileError(input, "Could not resolve the Git repository root.");
    }
    if (input.sourceKind === "commit") {
      if (!input.headRef) {
        return yield* reviewDiffFileError(input, "Selected commit is no longer available.");
      }
      const commit = yield* resolveReviewCommit(input.cwd, input.headRef);
      if (input.baseRef !== commit.parent) {
        return yield* reviewDiffFileError(
          input,
          "Selected commit changed. Refresh the comparison.",
        );
      }
      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new"
            ? Effect.succeed("")
            : readReviewFileAtRevision(input, commit.parent, input.oldPath),
          input.changeType === "deleted"
            ? Effect.succeed("")
            : readReviewFileAtRevision(input, commit.sha, input.newPath),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }
    const oldRevision =
      input.sourceKind === "working-tree"
        ? (input.baseRef ?? "HEAD")
        : (yield* resolveReviewMergeBase(input.cwd, null, input.baseRef ?? undefined)).mergeBase;
    const [oldContents, newContents] = yield* Effect.all(
      [
        input.changeType === "new"
          ? Effect.succeed("")
          : readReviewFileAtRevision(input, oldRevision, input.oldPath),
        input.changeType === "deleted"
          ? Effect.succeed("")
          : readWorkingTreeReviewFile(input, repositoryRoot),
      ],
      { concurrency: 2 },
    );
    return { oldContents, newContents };
  });

  const readConfigString = (cwd: string, key: string, parse: (value: string) => string) =>
    runGitStdout("GitVcsDriver.readConfigValue", cwd, ["config", "--get", key], true).pipe(
      Effect.map((stdout) => parse(stdout) || null),
    );

  const readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"] = (cwd, key) =>
    readConfigString(cwd, key, (value) => value.trim());

  // Git never waits for .git/config.lock, and git run outside T3, such as an agent's, can hold it.
  // Only writes that are safe to repeat retry.
  const retryWhileConfigLocked = <A>(effect: Effect.Effect<A, GitCommandError>) =>
    effect.pipe(
      Effect.retry({
        while: (error) => error.reason === "config_locked",
        times: 10,
        schedule: Schedule.spaced("50 millis"),
      }),
    );

  const writeConfigValue: GitVcsDriver.GitVcsDriver["Service"]["writeConfigValue"] = Effect.fn(
    "writeConfigValue",
  )(function* (input) {
    yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.writeConfigValue",
      input.cwd,
      ["config", input.key, input.value],
      { writesSharedConfig: true },
    ).pipe(retryWhileConfigLocked);
  });

  // `git branch` writes a remote start point's upstream itself and fails outright if the
  // config is locked, so tracking is recorded afterwards by a write that retries.
  const createBranchAt = Effect.fn("createBranchAt")(function* (
    operation: string,
    input: GitVcsDriver.GitCreateBranchInput,
    fallbackErrorDetail: string,
  ) {
    // `git branch` does not read a lone - as the previous checkout.
    const startPoint = input.startPoint === "-" ? "@{-1}" : input.startPoint;
    yield* executeGitWithStableDiagnostics(
      operation,
      input.cwd,
      ["branch", "--no-track", "--", input.branch, startPoint],
      { fallbackErrorDetail, quoteGitLines: true },
    );
    const startRef = yield* executeGit(
      `${operation}.resolveStartPoint`,
      input.cwd,
      ["rev-parse", "--symbolic-full-name", startPoint],
      { allowNonZeroExit: true },
    ).pipe(Effect.map((result) => (result.exitCode === 0 ? gitOutputLine(result.stdout) : "")));
    if (!startRef.startsWith("refs/remotes/")) return;
    yield* executeGitWithStableDiagnostics(
      `${operation}.track`,
      input.cwd,
      ["branch", `--set-upstream-to=${startRef}`, "--", input.branch],
      { writesSharedConfig: true },
    ).pipe(
      retryWhileConfigLocked,
      Effect.catch((cause) =>
        Effect.logWarning("created the branch without tracking its start point", { cause }),
      ),
    );
  });

  const createBranch: GitVcsDriver.GitVcsDriver["Service"]["createBranch"] = Effect.fn(
    "createBranch",
  )(function* (input) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createBranch", input.cwd, input.startPoint);
    yield* createBranchAt("GitVcsDriver.createBranch", input, "git branch create failed");
  });

  const readBranchBaseRef = (cwd: string, branch: string) =>
    readConfigString(cwd, `branch.${branch}.t3-merge-base-ref`, gitOutputLine);

  const readBranchBase: GitVcsDriver.GitVcsDriver["Service"]["readBranchBase"] = Effect.fn(
    "GitVcsDriver.readBranchBase",
  )(function* (cwd, branch) {
    const base = yield* readConfigString(cwd, branchBaseConfigKey(branch), gitOutputLine);
    return base ?? (yield* readConfigString(cwd, legacyBranchBaseConfigKey(branch), gitOutputLine));
  });

  const resolveBranchBase = Effect.fn("GitVcsDriver.resolveBranchBase")(function* (
    cwd: string,
    refName: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.resolveBranchName.resolveRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", refName],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      const remoteName = yield* resolvePrimaryRemoteName(cwd).pipe(
        Effect.orElseSucceed(() => null),
      );
      return remoteName && (yield* remoteBranchExists({ cwd, remoteName, refName }))
        ? { baseRef: `refs/remotes/${remoteName}/${refName}`, branchName: refName }
        : null;
    }
    const ref = gitOutputLine(result.stdout);
    if (ref.startsWith("refs/heads/")) {
      const branchName = ref.slice("refs/heads/".length);
      return { baseRef: ref, branchName };
    }
    if (!ref.startsWith("refs/remotes/")) return null;
    const remoteNames = yield* listRemoteNames(cwd);
    const remoteRef = parseRemoteRefWithRemoteNames(
      ref.slice("refs/remotes/".length),
      remoteNames.toSorted((left, right) => right.length - left.length),
    );
    return remoteRef ? { baseRef: ref, branchName: remoteRef.branchName } : null;
  });

  const resolveBranchName = Effect.fn("GitVcsDriver.resolveBranchName")(function* (
    cwd: string,
    refName: string,
  ) {
    const base = yield* resolveBranchBase(cwd, refName);
    return base?.branchName ?? null;
  });

  const readGitRefsSnapshot = Effect.fn("readGitRefsSnapshot")(function* (gitCommonDir: string) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    const [refsResult, defaultRefResult, worktreeListResult, remoteNamesResult] = yield* Effect.all(
      [
        executeGitWithStableDiagnostics(
          "GitVcsDriver.listRefs.snapshotRefs",
          fetchCwd,
          [
            ...gitDirArgs,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            fallbackErrorDetail: "Git ref snapshot enumeration failed.",
          },
        ),
        executeGit(
          "GitVcsDriver.listRefs.defaultRef",
          fetchCwd,
          [...gitDirArgs, "symbolic-ref", "refs/remotes/origin/HEAD"],
          {
            timeoutMs: 5_000,
            allowNonZeroExit: true,
          },
        ),
        executeWorktreeList("GitVcsDriver.listRefs.worktreeList", fetchCwd, gitDirArgs, {
          timeoutMs: 30_000,
          allowNonZeroExit: true,
          maxOutputBytes: 16 * 1024 * 1024,
        }),
        executeGit("GitVcsDriver.listRefs.remoteNames", fetchCwd, [...gitDirArgs, "remote"], {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        }),
      ],
      { concurrency: 2 },
    );

    const remoteNames =
      remoteNamesResult.exitCode === 0 ? parseRemoteNames(remoteNamesResult.stdout) : [];
    if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
      yield* Effect.logWarning(
        `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${gitErrorLines(remoteNamesResult.stderr) || "Git printed no error line"}. Falling back to an empty remote name list.`,
      );
    }
    const defaultBranch =
      defaultRefResult.exitCode === 0
        ? gitOutputLine(defaultRefResult.stdout).replace(/^refs\/remotes\/origin\//, "")
        : null;
    const parsedWorktreeEntries =
      worktreeListResult.exitCode === 0
        ? [...parseWorktreeBranchPaths(worktreeListResult.stdout)].map(
            ([branchName, worktreePath]) =>
              [branchName, path.normalize(path.resolve(worktreePath))] as const,
          )
        : [];
    // Without `core.worktree`, Git reports a separate git dir as the main checkout.
    const normalizedGitCommonDir = path.normalize(path.resolve(gitCommonDir));
    const existingWorktreeEntries = yield* Effect.filter(
      parsedWorktreeEntries,
      ([, worktreePath]) =>
        worktreePath === normalizedGitCommonDir
          ? Effect.succeed(false)
          : fileSystem.stat(worktreePath).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
      { concurrency: 16 },
    );
    const worktreeMap = new Map(existingWorktreeEntries);
    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const remoteBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];

    for (const line of refsResult.stdout.split("\n")) {
      if (line.length === 0) continue;
      const [fullRefName, lastCommitRaw, symbolicTarget, upstreamRef] = line.split("\t");
      if (!fullRefName || symbolicTarget) continue;
      const parsedLastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
      const lastCommit = Number.isFinite(parsedLastCommit) ? parsedLastCommit : 0;

      if (fullRefName.startsWith("refs/heads/")) {
        const name = fullRefName.slice("refs/heads/".length);
        localBranches.push({
          ref: {
            name,
            current: false,
            isRemote: false,
            isDefault: name === defaultBranch,
            worktreePath: worktreeMap.get(name) ?? null,
            ...(upstreamRef ? { upstreamRef } : {}),
          },
          lastCommit,
        });
        continue;
      }
      if (!fullRefName.startsWith("refs/remotes/")) continue;

      const name = fullRefName.slice("refs/remotes/".length);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(name, remoteNames);
      const remoteBranch: VcsRef = {
        name,
        current: false,
        isRemote: true,
        isDefault:
          defaultBranch !== null &&
          parsedRemoteRef?.remoteName === "origin" &&
          parsedRemoteRef.branchName === defaultBranch,
        worktreePath: null,
        ...(parsedRemoteRef ? { remoteName: parsedRemoteRef.remoteName } : {}),
      };
      remoteBranches.push({ ref: remoteBranch, lastCommit });
    }

    const byRecencyThenName = (
      left: { readonly ref: VcsRef; readonly lastCommit: number },
      right: { readonly ref: VcsRef; readonly lastCommit: number },
    ) =>
      left.lastCommit !== right.lastCommit
        ? right.lastCommit - left.lastCommit
        : left.ref.name.localeCompare(right.ref.name);

    return {
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: remoteBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      hasPrimaryRemote: remoteNames.length > 0,
    } satisfies GitRefsSnapshot;
  });

  const listRefsEpochByCommonDir = new Map<string, number>();
  let listRefsEpochSequence = 0;
  const bumpListRefsEpoch = (gitCommonDir: string): number => {
    const nextEpoch = ++listRefsEpochSequence;
    listRefsEpochByCommonDir.delete(gitCommonDir);
    listRefsEpochByCommonDir.set(gitCommonDir, nextEpoch);
    if (listRefsEpochByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsEpochByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsEpochByCommonDir.delete(oldestKey);
      }
    }
    return nextEpoch;
  };
  const listRefsGenerationByCommonDir = new Map<string, number>();
  let listRefsGenerationSequence = 0;
  const setListRefsGeneration = (gitCommonDir: string, generation: number): number => {
    listRefsGenerationByCommonDir.delete(gitCommonDir);
    listRefsGenerationByCommonDir.set(gitCommonDir, generation);
    if (listRefsGenerationByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsGenerationByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsGenerationByCommonDir.delete(oldestKey);
      }
    }
    return generation;
  };
  const currentListRefsGeneration = (gitCommonDir: string): number => {
    const current = listRefsGenerationByCommonDir.get(gitCommonDir);
    return current === undefined
      ? setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence)
      : setListRefsGeneration(gitCommonDir, current);
  };
  const bumpListRefsGeneration = (gitCommonDir: string): number =>
    setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence);
  const listRefsSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsSnapshotCacheKey) => readGitRefsSnapshot(cacheKey.gitCommonDir),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_SNAPSHOT_CACHE_TTL : Duration.zero),
    },
  );
  const listRefsRefreshSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsRefreshCacheKey) =>
      Effect.suspend(() => {
        const epoch = bumpListRefsEpoch(cacheKey.gitCommonDir);
        return Cache.get(
          listRefsSnapshotCache,
          new GitRefsSnapshotCacheKey({ gitCommonDir: cacheKey.gitCommonDir, epoch }),
        );
      }),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? LIST_REFS_REFRESH_COALESCE_TTL : LIST_REFS_REFRESH_FAILURE_COOLDOWN,
    },
  );
  const resolveListRefsSnapshot = Effect.fn("resolveListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
  ) {
    while (true) {
      const generation = currentListRefsGeneration(gitCommonDir);
      const currentEpoch = listRefsEpochByCommonDir.get(gitCommonDir);
      const snapshot =
        refresh || currentEpoch === undefined
          ? // Cache the entire snapshot read so slow scans stay single-flight beyond the coalescing TTL.
            yield* Cache.get(
              listRefsRefreshSnapshotCache,
              new GitRefsRefreshCacheKey({ gitCommonDir, generation }),
            )
          : yield* Cache.get(
              listRefsSnapshotCache,
              new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: currentEpoch }),
            );
      if (currentListRefsGeneration(gitCommonDir) === generation) {
        return snapshot;
      }
    }
  });
  const invalidateListRefsSnapshot = Effect.fn("invalidateListRefsSnapshot")(function* (
    cwd: string,
    gitCommonDir?: string | null,
  ) {
    const repositoryPathsCacheKey = normalizeRepositoryPathsCacheKey(cwd);
    const commonDir =
      gitCommonDir === undefined
        ? (yield* Cache.get(repositoryPathsCache, repositoryPathsCacheKey))?.gitCommonDir
        : gitCommonDir;
    if (commonDir == null) return;
    const previousGeneration = currentListRefsGeneration(commonDir);
    bumpListRefsGeneration(commonDir);
    bumpListRefsEpoch(commonDir);
    yield* Cache.invalidate(
      listRefsRefreshSnapshotCache,
      new GitRefsRefreshCacheKey({
        gitCommonDir: commonDir,
        generation: previousGeneration,
      }),
    );
    yield* Cache.invalidate(repositoryPathsRefreshCache, repositoryPathsCacheKey);
    yield* Cache.invalidate(repositoryPathsCache, repositoryPathsCacheKey);
  });

  const listRefs: GitVcsDriver.GitVcsDriver["Service"]["listRefs"] = Effect.fn("listRefs")(
    function* (input) {
      const repositoryPaths = yield* resolveRepositoryPaths(input.cwd, input.refresh === true).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
      if (repositoryPaths === null) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }

      const snapshot = yield* resolveListRefsSnapshot(
        repositoryPaths.gitCommonDir,
        input.refresh === true,
      );
      const hasCurrentWorktreeBranch =
        repositoryPaths.worktreeRoot !== null &&
        snapshot.localBranches.some((ref) => ref.worktreePath === repositoryPaths.worktreeRoot);
      const localBranches = snapshot.localBranches.map((ref) => ({
        ...ref,
        worktreePath:
          ref.worktreePath ??
          (ref.name === repositoryPaths.currentBranch ? repositoryPaths.worktreeRoot : null),
        current: hasCurrentWorktreeBranch
          ? ref.worktreePath === repositoryPaths.worktreeRoot
          : ref.name === repositoryPaths.currentBranch,
      }));
      const combinedBranches = input.includeMatchingRemoteRefs
        ? [...localBranches, ...snapshot.remoteBranches]
        : dedupeRemoteBranchesWithLocalMatches([...localBranches, ...snapshot.remoteBranches]);
      const allBranches = combinedBranches.toSorted((left, right) => {
        const leftPriority = left.current ? 0 : left.isDefault ? 1 : 2;
        const rightPriority = right.current ? 0 : right.isDefault ? 1 : 2;
        return leftPriority - rightPriority;
      });
      const branchesForKind =
        input.refKind === "local"
          ? allBranches.filter((ref) => !ref.isRemote)
          : input.refKind === "remote"
            ? allBranches.filter((ref) => ref.isRemote)
            : allBranches;
      const refs = paginateBranches({
        refs: filterBranchesForListQuery(branchesForKind, input.query),
        cursor: input.cursor,
        limit: input.limit,
      });

      return {
        ...(repositoryPaths.isAtRepositoryRoot === undefined
          ? {}
          : { isAtRepositoryRoot: repositoryPaths.isAtRepositoryRoot }),
        refs: [...refs.refs],
        isRepo: true,
        hasPrimaryRemote: snapshot.hasPrimaryRemote,
        nextCursor: refs.nextCursor,
        totalCount: refs.totalCount,
      };
    },
  );

  // `git worktree add <path> <branch>` finds a branch that exists only on the remote, but
  // `git branch <new> <start>` does not, so a remote-only start point is named in full.
  const resolveWorktreeStartPoint = Effect.fn("resolveWorktreeStartPoint")(function* (
    cwd: string,
    refName: string,
  ) {
    const local = yield* executeGit(
      "GitVcsDriver.resolveWorktreeStartPoint",
      cwd,
      ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`],
      { allowNonZeroExit: true },
    );
    if (local.exitCode === 0) return refName;
    const remoteName = yield* findPrimaryRemoteName(cwd);
    return remoteName !== null && (yield* remoteBranchExists({ cwd, remoteName, refName }))
      ? `${remoteName}/${refName}`
      : refName;
  });

  const addWorktree = Effect.fn("GitVcsDriver.addWorktree")(function* (
    input: VcsCreateWorktreeInput,
    worktreePath: string,
    options?: GitVcsDriver.CreateWorktreeOptions,
  ) {
    const targetBranch = input.newRefName ?? input.refName;
    if (input.newRefName) {
      // Kept apart from the checkout so the shared-config lock only covers the tracking write.
      yield* createBranchAt(
        "GitVcsDriver.createWorktree.createBranch",
        {
          cwd: input.cwd,
          branch: input.newRefName,
          startPoint: yield* resolveWorktreeStartPoint(input.cwd, input.refName),
        },
        "git branch create failed",
      );
    }
    const args = [
      "worktree",
      "add",
      ...(options?.releasedFamily ? ["--no-checkout"] : []),
      "--",
      worktreePath,
      input.newRefName ?? input.refName,
    ];
    const progress = options?.progress;
    const onCheckoutProgress = progress?.onCheckoutProgress;

    // Both reads leave the repository alone, so they share one round trip before the checkout.
    const [configuredCheckoutWorkers, base] = yield* Effect.all(
      [
        readConfigValue(input.cwd, "checkout.workers"),
        input.newRefName && input.baseRefName
          ? resolveBranchBase(input.cwd, input.baseRefName)
          : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );
    const checkoutWorkers = configuredCheckoutWorkers ?? "0";
    const addCheckout = executeGitWithStableDiagnostics(
      "GitVcsDriver.createWorktree",
      input.cwd,
      ["-c", `checkout.workers=${checkoutWorkers}`, ...args],
      {
        fallbackErrorDetail: "git worktree add failed",
        quoteGitLines: true,
        // Large checkouts and post-checkout hooks can legitimately run for many
        // minutes; a fixed deadline kills them and leaves an orphaned worktree.
        timeoutMs: null,
        ...(onCheckoutProgress
          ? {
              // Git only prints checkout progress when stderr is a tty or the
              // delay elapsed. GIT_PROGRESS_DELAY=0 forces it through the pipe.
              env: { GIT_PROGRESS_DELAY: "0" },
              progress: {
                onStderrLine: (line) => {
                  const parsed = parseGitCheckoutProgressLine(line);
                  return parsed ? onCheckoutProgress(parsed) : Effect.void;
                },
              },
            }
          : {}),
      },
    );
    // Git can die listing a sibling worktree another `worktree add` is still registering. That
    // add created nothing, so it is repeated; a checkout already on disk means Git got further
    // (a post-checkout hook can hit the same race) and its failure stands.
    const addCheckoutRetryingSiblingRegistration = (
      attemptsLeft: number,
    ): Effect.Effect<unknown, GitCommandError> =>
      addCheckout.pipe(
        Effect.catchIf(
          (error) => attemptsLeft > 0 && error.reason === "worktree_registration_incomplete",
          (error) =>
            fileSystem.exists(worktreePath).pipe(
              Effect.orElseSucceed(() => true),
              Effect.flatMap((checkoutExists) =>
                checkoutExists
                  ? Effect.fail(error)
                  : Effect.sleep(TRANSIENT_FAILURE_RETRY_DELAY).pipe(
                      Effect.andThen(
                        Effect.suspend(() =>
                          addCheckoutRetryingSiblingRegistration(attemptsLeft - 1),
                        ),
                      ),
                    ),
              ),
            ),
        ),
      );
    yield* addCheckoutRetryingSiblingRegistration(TRANSIENT_FAILURE_RETRIES);

    if (options?.releasedFamily) {
      const cwd = worktreePath;
      const operation = "GitVcsDriver.createWorktree";
      yield* Effect.gen(function* () {
        const admin = yield* existingWorkspacePath(
          (yield* runGitStdout(operation, cwd, ["rev-parse", "--absolute-git-dir"])).trim(),
        );
        const head = (yield* runGitStdout(operation, cwd, [
          "rev-parse",
          "--verify",
          "HEAD",
        ])).trim();
        const runCheckoutGit = (args: string[]) =>
          executeGit(operation, cwd, ["-c", `checkout.workers=${checkoutWorkers}`, ...args], {
            timeoutMs: null,
          }).pipe(Effect.map((result) => result.stdout));
        if ((yield* fileSystem.readDirectory(cwd)).some((entry) => entry !== ".git"))
          return yield* new GitCommandError({
            operation,
            command: "git read-tree",
            cwd,
            detail: "The new checkout contains local files.",
          });
        yield* familyCheckoutHook(cwd, admin, head, "prepare", runCheckoutGit, options.followUpAt);
        // Unlike an ordinary add, Git's transient "initializing" lock is gone before any
        // filters run. read-tree protects the materialization with Git's own index.lock.
        yield* runCheckoutGit(["read-tree", "-m", "-u", head]);
        yield* familyCheckoutHook(cwd, admin, head, "finish", runCheckoutGit, options.followUpAt);
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) =>
          cause._tag === "GitCommandError"
            ? cause
            : new GitCommandError({
                operation,
                command: "git worktree add",
                cwd,
                detail: "Could not verify the family checkout or its post-checkout hook.",
                cause,
              }),
        ),
      );
    }
    if (progress?.onWorktreeClaimed) {
      yield* progress.onWorktreeClaimed(worktreePath);
    }

    // worktree add leaves submodules empty, potentially omitting project skills, tools or source.
    const hasSubmodules = yield* fileSystem
      .exists(path.join(worktreePath, ".gitmodules"))
      .pipe(Effect.orElseSucceed(() => false));
    const submoduleMode = !hasSubmodules
      ? { value: "none" as const, source: "environment" as const }
      : resolveProjectFileBackedSetting(
          "worktreeSubmodules",
          options?.submodules ?? null,
          options?.submodules != null
            ? null
            : yield* fileSystem.readFileString(path.join(worktreePath, T3_PROJECT_FILE_NAME)).pipe(
                Effect.flatMap((contents) => {
                  const file = parseT3ProjectFile(contents);
                  return file === null
                    ? Effect.logWarning("t3.json is invalid; initializing submodules recursively", {
                        worktreePath,
                      }).pipe(Effect.as(null))
                    : Effect.succeed(file);
                }),
                Effect.orElseSucceed(() => null),
              ),
        );
    if (hasSubmodules && submoduleMode.value === "none" && progress?.onSubmodulesDisabled) {
      yield* progress.onSubmodulesDisabled({
        source: submoduleMode.source === "t3.json" ? "t3.json" : "settings",
      });
    }
    if (submoduleMode.value !== "none") {
      if (progress?.onSubmodulesStarted) {
        yield* progress.onSubmodulesStarted();
      }
      const onSubmoduleLine = progress?.onSubmoduleLine;
      // Registering submodule URLs writes the shared config; the clones that follow do not.
      yield* runGit(
        "GitVcsDriver.createWorktree.initSubmodules",
        worktreePath,
        ["submodule", "init"],
        { writesSharedConfig: true },
      ).pipe(
        Effect.andThen(
          runGit(
            "GitVcsDriver.createWorktree.updateSubmodules",
            worktreePath,
            submoduleMode.value === "recursive"
              ? ["submodule", "update", "--init", "--recursive"]
              : ["submodule", "update", "--init"],
            {
              // Cloning scales with remote size; let it finish or be cancelled, like worktree add.
              timeoutMs: null,
              ...(onSubmoduleLine
                ? {
                    env: { LC_ALL: "C" },
                    progress: { onStdoutLine: onSubmoduleLine, onStderrLine: onSubmoduleLine },
                  }
                : {}),
            },
          ),
        ),
        Effect.matchEffect({
          onFailure: (cause) =>
            Effect.logWarning("worktree submodule checkout failed; submodules may be incomplete", {
              worktreePath,
              cause,
            }).pipe(
              Effect.andThen(
                progress?.onSubmodulesFinished
                  ? progress.onSubmodulesFinished({ ok: false, detail: cause.message })
                  : Effect.void,
              ),
            ),
          onSuccess: () =>
            progress?.onSubmodulesFinished
              ? progress.onSubmodulesFinished({ ok: true, detail: null })
              : Effect.void,
        }),
      );
    }

    const newRefName = input.newRefName;
    if (newRefName && base) {
      yield* Effect.gen(function* () {
        yield* writeConfigValue({
          cwd: input.cwd,
          key: branchBaseConfigKey(newRefName),
          value: base.branchName,
        });
        if (base.baseRef.startsWith("refs/remotes/")) {
          // The base key names a branch on the host; this one keeps the remote it came from.
          yield* writeConfigValue({
            cwd: input.cwd,
            key: `branch.${newRefName}.t3-merge-base-ref`,
            value: base.baseRef,
          });
        }
      }).pipe(
        Effect.catchTags({
          GitCommandError: () =>
            Effect.logWarning("worktree base-ref configuration failed; using base-branch fallback"),
        }),
      );
    }

    return {
      worktree: {
        path: worktreePath,
        refName: targetBranch,
      },
    };
  });

  const createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"] = Effect.fn(
    "createWorktree",
  )(function* (input, options) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.refName);
    yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.newRefName);
    if (input.path != null) return yield* addWorktree(input, input.path, options);
    const targetBranch = input.newRefName ?? input.refName;
    const repoName = path.basename(path.resolve(input.cwd));
    const parentDir = resolveWorktreesDirectory(
      options?.worktreesDirectory ?? "",
      worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
    if (parentDir === null) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.`,
      });
    }
    let directoryName = targetBranch.replace(/\//g, "-");
    // Leave room for files beneath the worktree on Windows, regardless of branch length.
    if (directoryName.length > 40) {
      const digest = yield* crypto
        .digest("SHA-256", new TextEncoder().encode(targetBranch))
        .pipe(Effect.orDie);
      // Avoid splitting a surrogate pair, which Git would list back as a different path.
      const prefix = directoryName.slice(0, 23).replace(/[\uD800-\uDBFF]$/, "");
      directoryName = `${prefix}-${Hex.encode(digest).slice(0, 16)}`;
    }
    const receipts = path.join(stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
    for (let number = 1; ; number++) {
      const suffix = number === 1 ? "" : `-${number}`;
      const leaf =
        directoryName.slice(0, 40 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
      const candidate = path.join(parentDir, repoName, leaf);
      const reserved = releaseReservesWorktree(fileSystem, receipts, candidate);
      const created = yield* Effect.gen(function* () {
        if ((yield* directoryEntryExists(candidate)) && (number > 1 || (yield* reserved)))
          return null;
        return yield* withWorkspaceLease(
          candidate,
          Effect.gen(function* () {
            if ((number > 1 && (yield* directoryEntryExists(candidate))) || (yield* reserved))
              return null;
            return yield* addWorktree(input, candidate, options);
          }),
        );
      }).pipe(
        Effect.mapError((cause) =>
          cause._tag === "GitCommandError"
            ? cause
            : new GitCommandError({
                operation: "GitVcsDriver.createWorktree",
                command: "git worktree add",
                cwd: candidate,
                detail: "Could not verify whether the managed worktree directory is available.",
                cause,
              }),
        ),
      );
      if (created !== null) return created;
    }
  });

  const fetchRefIntoBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRefIntoBranch"] = Effect.fn(
    "GitVcsDriver.fetchRefIntoBranch",
  )(function* (input) {
    const remoteName = yield* resolvePrimaryRemoteName(input.cwd);
    yield* executeGit(
      "GitVcsDriver.fetchRefIntoBranch",
      input.cwd,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        remoteName,
        `+${input.ref}:refs/heads/${input.branch}`,
      ],
      {
        fallbackErrorDetail: "git fetch ref into branch failed",
      },
    );
  });

  const resolveCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveCommit"] = Effect.fn(
    "resolveCommit",
  )(function* (input) {
    const commitSha = yield* runGitStdout("GitVcsDriver.resolveCommit", input.cwd, [
      "rev-parse",
      "--verify",
      `${input.revision}^{commit}`,
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });

  const countUnmergedCommits: GitVcsDriver.GitVcsDriver["Service"]["countUnmergedCommits"] =
    Effect.fn("GitVcsDriver.countUnmergedCommits")(function* (input) {
      const { cwd } = input;
      let base = input.baseRef ?? null;
      if (base === null) {
        // Exit 1 is a detached HEAD, which is compared with the default branch. Any other failure
        // fails: a count read as zero would let unmerged work settle.
        const headArgs = ["symbolic-ref", "--quiet", "HEAD"];
        const head = yield* executeGit("GitVcsDriver.countUnmergedCommits.branch", cwd, headArgs, {
          allowNonZeroExit: true,
        });
        if (head.exitCode !== 0 && head.exitCode !== 1) {
          return yield* unexpectedExit(
            "GitVcsDriver.countUnmergedCommits.branch",
            cwd,
            headArgs,
            head,
          );
        }
        const refName =
          head.exitCode === 0 ? gitOutputLine(head.stdout).replace(/^refs\/heads\//, "") : "";
        const branch = refName === "" ? null : refName;
        base = (yield* resolveBaseBranchForNoUpstream(cwd, branch))?.comparisonRef ?? null;
        // A branch keeps its commits; a detached HEAD's are reachable only from this checkout.
        if (base === null && branch !== null) return 0;
        if (base === null) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.countUnmergedCommits.base",
            command: "git",
            cwd,
            detail: "No default branch to compare the detached HEAD's commits with.",
          });
        }
      }
      const bySha = Number.parseInt(
        (yield* runGitStdout("GitVcsDriver.countUnmergedCommits.rangeCount", cwd, [
          "rev-list",
          "--count",
          "--end-of-options",
          `${base}..HEAD`,
        ])).trim(),
        10,
      );
      if (!Number.isFinite(bySha) || bySha <= 0) return 0;
      // A rebase or squash that shipped the same changes leaves the base's tree unchanged by HEAD.
      const merged = yield* executeGit(
        "GitVcsDriver.countUnmergedCommits.mergeTree",
        cwd,
        ["merge-tree", "--write-tree", "--end-of-options", base, "HEAD"],
        { allowNonZeroExit: true },
      );
      if (merged.exitCode === 0) {
        const baseTree = (yield* runGitStdout("GitVcsDriver.countUnmergedCommits.baseTree", cwd, [
          "rev-parse",
          "--verify",
          `${base}^{tree}`,
        ])).trim();
        if (merged.stdout.trim().split("\n")[0] === baseTree) return 0;
      }
      // Patch-ids ignore whitespace, so they also match a commit the base holds only reformatted.
      // When the merge conflicts, cannot run or leaves part of HEAD out, they narrow the count
      // but never clear it.
      const byPatch = Number.parseInt(
        (yield* runGitStdout("GitVcsDriver.countUnmergedCommits.patchCount", cwd, [
          "rev-list",
          "--count",
          "--cherry-pick",
          "--right-only",
          "--end-of-options",
          `${base}...HEAD`,
        ])).trim(),
        10,
      );
      return Number.isFinite(byPatch) ? Math.min(bySha, Math.max(1, byPatch)) : bySha;
    });

  /**
   * The scratch refs under `under`. A listing past the output cap keeps its whole lines; the refs
   * it leaves out wait for a later fetch.
   */
  const listScratchRefs = (operation: string, cwd: string, under: string) =>
    executeGit(operation, cwd, ["for-each-ref", "--format=%(refname)", under], {
      appendTruncationMarker: true,
    }).pipe(
      Effect.map((result) => {
        const lines = result.stdout.split("\n");
        if (result.stdoutTruncated) lines.pop();
        return lines.filter((ref) => ref.length > 0);
      }),
    );

  const deleteScratchRefs = (
    operation: string,
    cwd: string,
    refs: ReadonlyArray<string>,
  ): Effect.Effect<void, GitCommandError> =>
    refs.length === 0
      ? Effect.void
      : runGit(`${operation}.deleteScratchRefs`, cwd, ["update-ref", "--stdin"], {
          stdin: refs.map((ref) => `delete ${ref}\n`).join(""),
          fallbackErrorDetail: "git failed to delete the fetch's scratch refs",
        });

  /**
   * Deletes the prefixes earlier fetches left behind, which a restart cut or whose delete failed:
   * nothing else ever would. Each prefix is a transaction of its own, so one that Git cannot
   * delete, such as one a stale lock holds, keeps only itself.
   */
  const deleteLeftoverScratchRefs = Effect.fn("GitVcsDriver.deleteLeftoverScratchRefs")(
    function* (operation: string, cwd: string) {
      const refs = yield* listScratchRefs(
        `${operation}.listLeftoverScratchRefs`,
        cwd,
        `${SCRATCH_FETCH_REF_ROOT}/`,
      );
      const now = yield* Clock.currentTimeMillis;
      const leftovers = Arr.groupBy(
        refs.filter((ref) => isLeftoverScratchPrefix(scratchRefPrefix(ref), now)),
        scratchRefPrefix,
      );
      let deleted = 0;
      for (const [prefix, prefixRefs] of Object.entries(leftovers)) {
        const ok = yield* deleteScratchRefs(`${operation}.leftover`, cwd, prefixRefs).pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            Effect.logWarning("could not delete the scratch refs an earlier fetch left", {
              prefix,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (ok) deleted += prefixRefs.length;
      }
      if (deleted > 0)
        yield* Effect.logInfo("deleted the scratch refs earlier fetches left", { refs: deleted });
    },
    Effect.catch((cause) =>
      Effect.logWarning("could not list the scratch refs earlier fetches left", { cause }),
    ),
  );

  /**
   * Runs `use` with a ref prefix of its own and deletes every ref under it afterwards, then any an
   * earlier fetch left behind. A fetch reads what it fetched from there: FETCH_HEAD is the whole
   * checkout's, and another fetch, such as the status poll, can rewrite it between the fetch and
   * the read.
   */
  const withScratchRefs = <A, E, R>(
    cwd: string,
    operation: string,
    use: (prefix: string) => Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      crypto.randomUUIDv4().pipe(
        Effect.zipWith(
          Clock.currentTimeMillis,
          (id, now) => `${SCRATCH_FETCH_REF_ROOT}/${now}-${id}`,
        ),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation,
              command: "crypto.randomUUIDv4",
              cwd,
              detail: "Failed to name a scratch ref for the fetch.",
              cause,
            }),
        ),
      ),
      use,
      (prefix) =>
        listScratchRefs(`${operation}.listScratchRefs`, cwd, `${prefix}/`).pipe(
          Effect.flatMap((refs) => deleteScratchRefs(operation, cwd, refs)),
          // The fetch's answer stands; a ref left under the scratch root only keeps objects alive
          // until a later fetch deletes it.
          Effect.catch((cause) =>
            Effect.logWarning("could not delete a fetch's scratch refs", { prefix, cause }),
          ),
          Effect.andThen(deleteLeftoverScratchRefs(operation, cwd)),
        ),
    );

  const fetchRefCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchRefCommit"] = Effect.fn(
    "GitVcsDriver.fetchRefCommit",
  )(function* (input) {
    const remoteName = yield* resolvePrimaryRemoteName(input.cwd);
    // Not into a branch: Git refuses to update one that is checked out somewhere.
    return yield* withScratchRefs(input.cwd, "GitVcsDriver.fetchRefCommit", (prefix) =>
      executeGit(
        "GitVcsDriver.fetchRefCommit",
        input.cwd,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remoteName,
          `+${input.ref}:${prefix}/ref`,
        ],
        { fallbackErrorDetail: "git fetch ref failed" },
      ).pipe(Effect.andThen(resolveCommit({ cwd: input.cwd, revision: `${prefix}/ref` }))),
    );
  });

  // A search of several remotes says which one failed; its detail stays the fixed diagnosis.
  const namingRemote = <T extends { readonly diagnostics: string }>(
    remoteName: string,
    result: T,
  ) => ({
    ...result,
    diagnostics: `Remote ${remoteName}: ${result.diagnostics}`,
  });

  const hasObject = (cwd: string, sha: string) =>
    executeGit("GitVcsDriver.fetchCommit.hasObject", cwd, ["cat-file", "-e", sha], {
      allowNonZeroExit: true,
      // A partial clone would ask its promisor remote for the object, which is the fetch being judged.
      env: { GIT_NO_LAZY_FETCH: "1" },
    }).pipe(Effect.map((result) => result.exitCode === 0));

  /**
   * Fetches every branch and tag `remoteName` advertises into refs of the fetch's own, and says
   * whether the object came with them: the one way to get a commit from a server that refuses
   * to be asked for it by SHA.
   */
  const fetchObjectThroughAdvertisedRefs = (cwd: string, remoteName: string, sha: string) =>
    withScratchRefs(cwd, "GitVcsDriver.fetchCommit.advertised", (prefix) =>
      Effect.gen(function* () {
        const fetchInput = {
          operation: "GitVcsDriver.fetchCommit.advertised",
          cwd,
          args: [
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--",
            remoteName,
            `+refs/heads/*:${prefix}/heads/*`,
            `+refs/tags/*:${prefix}/tags/*`,
          ],
          fallbackErrorDetail: `git fetch ${remoteName} branches and tags failed`,
        };
        const result = yield* runRemote(fetchInput);
        if (result.exitCode !== 0)
          return yield* remoteFailure(fetchInput, namingRemote(remoteName, result));
        return yield* hasObject(cwd, sha);
      }),
    );

  const fetchCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchCommit"] = Effect.fn(
    "GitVcsDriver.fetchCommit",
  )(function* (input) {
    const remoteNames = yield* listRemoteNames(input.cwd);
    const primary =
      input.preferredRemote !== undefined && remoteNames.includes(input.preferredRemote)
        ? input.preferredRemote
        : pickPrimaryRemoteName(remoteNames);
    const ordered =
      primary === null ? [] : [primary, ...remoteNames.filter((name) => name !== primary)];
    // One broken remote says nothing about the others; its error stands only if none has it.
    let firstFailure: GitCommandError | undefined;
    for (const remoteName of ordered) {
      const fetchInput = {
        operation: "GitVcsDriver.fetchCommit",
        cwd: input.cwd,
        args: [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remoteName,
          input.commitSha,
        ],
        fallbackErrorDetail: `git fetch ${remoteName} ${input.commitSha} failed`,
      };
      const result = yield* runRemote(fetchInput);
      if (result.exitCode === 0) return { fetchedFrom: remoteName, remoteNames: ordered };
      if (remoteLacksObject(result.stderr, input.commitSha)) continue;
      const fetched = REMOTE_REFUSES_UNADVERTISED_OBJECT.test(result.stderr)
        ? yield* Effect.result(
            fetchObjectThroughAdvertisedRefs(input.cwd, remoteName, input.commitSha),
          )
        : Result.fail(remoteFailure(fetchInput, namingRemote(remoteName, result)));
      if (Result.isFailure(fetched)) firstFailure ??= fetched.failure;
      else if (fetched.success) return { fetchedFrom: remoteName, remoteNames: ordered };
    }
    if (firstFailure !== undefined) return yield* firstFailure;
    return { fetchedFrom: null, remoteNames: ordered };
  });

  const refreshCheckedOutBranch: GitVcsDriver.GitVcsDriver["Service"]["refreshCheckedOutBranch"] =
    Effect.fn("refreshCheckedOutBranch")(function* (input) {
      const { commitSha: headCommit } = yield* resolveCommit({ cwd: input.cwd, revision: "HEAD" });
      if (headCommit === input.targetCommit) {
        return { headCommit, moved: false, onTarget: true };
      }

      const worktreeChanges = yield* runGitStdout(
        "GitVcsDriver.refreshCheckedOutBranch.status",
        input.cwd,
        ["status", "--porcelain"],
      );
      if (worktreeChanges.trim().length > 0) {
        return { headCommit, moved: false, onTarget: false };
      }

      const isAncestor = yield* executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.isAncestor",
        input.cwd,
        ["merge-base", "--is-ancestor", headCommit, input.targetCommit],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      // Rewritten heads require reset; allow only clean checkouts still at the pre-fetch upstream commit.
      if (!isAncestor && headCommit !== input.resetWhenHeadCommit) {
        return { headCommit, moved: false, onTarget: false };
      }

      if (!isAncestor) {
        // Retain the reset-away commit; rewritten remote heads no longer provide a path back.
        yield* executeGit(
          "GitVcsDriver.refreshCheckedOutBranch.keepPrevious",
          input.cwd,
          ["update-ref", "refs/t3code/pre-refresh", headCommit],
          { fallbackErrorDetail: "git failed to record the previous checkout commit" },
        );
      }

      yield* executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.move",
        input.cwd,
        // reset --merge refuses tracked edits racing our cleanliness check, preserving work like --ff-only does.
        isAncestor
          ? ["merge", "--ff-only", input.targetCommit]
          : ["reset", "--merge", input.targetCommit],
        {
          timeoutMs: 30_000,
          fallbackErrorDetail: "git failed to move the checkout onto the pull request head",
        },
      );

      return { headCommit: input.targetCommit, moved: true, onTarget: true };
    });

  const fetchRemote = Effect.fn("fetchRemote")(function* (input: GitVcsDriver.GitFetchRemoteInput) {
    const args = ["fetch", "--quiet", "--", input.remoteName];
    const fetchInput = (fetchArgs: readonly string[]) => ({
      operation: "GitVcsDriver.fetchRemote",
      cwd: input.cwd,
      args: fetchArgs,
      fallbackErrorDetail: `git fetch ${input.remoteName} failed`,
    });
    const runFetchOnce = Effect.fn("GitVcsDriver.fetchRemote.attempt")(function* (
      fetchArgs: readonly string[],
    ) {
      return yield* runRemote(fetchInput(fetchArgs));
    });
    // Another fetch in the same repository, such as the background status
    // poll, can win the race for a remote-tracking ref. The loser fails, but
    // the ref is free again by the time a rerun needs it, so retry once.
    const runFetch = (fetchArgs: readonly string[]) =>
      runFetchOnce(fetchArgs).pipe(
        Effect.filterOrElse(
          (result) => !(result.exitCode !== 0 && isRefLockFailure(result.stderr)),
          (_result) => runFetchOnce(fetchArgs),
        ),
      );
    const fetchAll = runFetch(args).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0 ? Effect.void : Effect.fail(remoteFailure(fetchInput(args), result)),
      ),
    );
    if (input.refName === undefined) {
      return yield* fetchAll.pipe(Effect.as(true));
    }
    const branch =
      parseRemoteRefWithRemoteNames(input.refName, [input.remoteName])?.branchName ?? input.refName;
    const scopedArgs = [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${branch}:refs/remotes/${input.remoteName}/${branch}`,
    ];
    const result = yield* runFetch(scopedArgs);
    if (result.exitCode === 0) return true;
    if (
      result.stderr.split(/\r?\n/).includes(`fatal: couldn't find remote ref refs/heads/${branch}`)
    ) {
      return false;
    }
    return yield* remoteFailure(fetchInput(scopedArgs), result);
  });

  const resolveRemoteTrackingCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteTrackingCommit"] =
    Effect.fn("resolveRemoteTrackingCommit")(function* (input) {
      const remoteNames = yield* listRemoteNames(input.cwd);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(
        input.refName,
        remoteNames.toSorted((left, right) => right.length - left.length),
      );
      const remoteRefName =
        parsedRemoteRef?.remoteRef ?? `${input.fallbackRemoteName}/${input.refName}`;
      const commitSha = yield* runGitStdout("GitVcsDriver.resolveRemoteTrackingCommit", input.cwd, [
        "rev-parse",
        "--verify",
        `refs/remotes/${remoteRefName}^{commit}`,
      ]).pipe(Effect.map((stdout) => stdout.trim()));

      return { commitSha, remoteRefName };
    });

  const resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"] =
    Effect.fn("resolveWorktreeBaseRemote")(function* (input) {
      if (input.refName === "HEAD") return null;
      const remoteNamesInGitOrder = yield* listRemoteNames(input.cwd);
      const remoteNames = remoteNamesInGitOrder.toSorted(
        (left, right) => right.length - left.length,
      );
      const trackingPrefix = "refs/remotes/";
      if (input.refName.startsWith(trackingPrefix))
        return parseRemoteRefWithRemoteNames(
          input.refName.slice(trackingPrefix.length),
          remoteNames,
        );
      // Upstream atoms read config even before the tracking ref has been fetched.
      // Match the exact local ref: for-each-ref also returns its descendants.
      const localBranch = yield* runGitStdout("GitVcsDriver.resolveWorktreeBaseRemote", input.cwd, [
        "for-each-ref",
        "--format=%(refname)\t%(upstream:remotename)\t%(upstream:remoteref)",
        `refs/heads/${input.refName}`,
      ]).pipe(
        Effect.map((stdout) =>
          stdout
            .split("\n")
            .map((line) => line.split("\t"))
            .find(([refName]) => refName === `refs/heads/${input.refName}`),
        ),
      );
      let target: { remoteName: string; branchName: string } | null;
      if (localBranch) {
        // A remote of "." tracks another local branch; it is not a remote name.
        const [, remoteName = "", merge = ""] = localBranch;
        target =
          remoteNames.includes(remoteName) && merge.startsWith("refs/heads/")
            ? { remoteName, branchName: merge.slice("refs/heads/".length) }
            : null;
      } else {
        target = parseRemoteRefWithRemoteNames(input.refName, remoteNames);
      }
      if (target !== null) return target;
      // An unqualified name is the primary remote's branch, as in every other remote lookup.
      const primary = pickPrimaryRemoteName(remoteNamesInGitOrder);
      return primary === null ? null : { remoteName: primary, branchName: input.refName };
    });

  const readRemoteDefaultBranch = Effect.fn("GitVcsDriver.readRemoteDefaultBranch")(function* (
    cwd: string,
    remoteName: string,
  ) {
    const command = {
      operation: "GitVcsDriver.readRemoteDefaultBranch",
      cwd,
      args: [
        "ls-remote",
        "--symref",
        "--",
        remoteName,
        "HEAD",
        ...DEFAULT_BASE_BRANCH_CANDIDATES.map((branch) => `refs/heads/${branch}`),
      ],
      fallbackErrorDetail: "Git could not read the remote's default branch.",
    };
    const { stdout } = yield* executeRemote(command);
    const head = /^ref: (\S+)\tHEAD\r?$/mu.exec(stdout)?.[1];
    const branch = head === undefined ? null : branchNameFromHeadRef(head);
    if (branch !== null) return branch;
    const advertisedRefs = stdout
      .trimEnd()
      .split(/\r?\n/u)
      .map((line) => line.split("\t")[1]);
    const conventional = DEFAULT_BASE_BRANCH_CANDIDATES.find((name) =>
      advertisedRefs.includes(`refs/heads/${name}`),
    );
    if (conventional !== undefined) return conventional;
    return yield* new GitCommandError({
      ...gitCommandContext(command),
      detail: "The remote advertises neither a default branch nor a main or master branch.",
    });
  });

  const fetchWorktreeBaseCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchWorktreeBaseCommit"] =
    Effect.fn("fetchWorktreeBaseCommit")(function* (input) {
      const target = input.remote ?? (yield* resolveWorktreeBaseRemote(input));
      if (target === null) return null;
      const { remoteName } = target;
      const remoteHead = `${remoteName}/HEAD`;
      const isRemoteHead =
        target.branchName === "HEAD" &&
        (input.refName === remoteHead || input.refName === `refs/remotes/${remoteHead}`);
      const branchName = isRemoteHead
        ? yield* readRemoteDefaultBranch(input.cwd, remoteName)
        : target.branchName;
      const remoteRefName = `${remoteName}/${branchName}`;
      // A missing remote branch can leave a stale tracking ref; never resolve it.
      const resolveTrackingRef = executeGit(
        "GitVcsDriver.fetchWorktreeBaseCommit",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteRefName}^{commit}`],
        { allowNonZeroExit: true },
      );
      const fetched = yield* fetchRemote({
        cwd: input.cwd,
        remoteName,
        refName: remoteRefName,
      }).pipe(
        // A fetch with no answer says nothing about the remote branch, so a
        // tracking ref from an earlier fetch is a usable, possibly stale, base.
        // Without one the timeout still fails, and preparation retries it.
        Effect.catchIf(
          (error) => error.detail === GIT_REMOTE_TIMED_OUT_DETAIL,
          (error) =>
            resolveTrackingRef.pipe(
              Effect.flatMap((local) =>
                local.exitCode === 0
                  ? Effect.logWarning(
                      "worktree base fetch timed out; starting from the local tracking ref, which may be stale",
                      { remoteRefName, diagnostics: error.diagnostics },
                    ).pipe(Effect.as(true))
                  : Effect.fail(error),
              ),
            ),
        ),
      );
      if (!fetched) {
        return null;
      }
      const resolved = yield* resolveTrackingRef;
      return resolved.exitCode === 0 ? { commitSha: resolved.stdout.trim(), remoteRefName } : null;
    });

  const fetchRemoteBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteBranch"] = Effect.fn(
    "fetchRemoteBranch",
  )(function* (input) {
    yield* runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
    ]);

    const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
    const targetRef = `${input.remoteName}/${input.remoteBranch}`;
    if (!localBranchAlreadyExists) {
      return yield* createBranchAt(
        "GitVcsDriver.fetchRemoteBranch.materialize",
        { cwd: input.cwd, branch: input.localBranch, startPoint: targetRef },
        "git branch create failed",
      );
    }
    yield* runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      ["branch", "--force", "--", input.localBranch, targetRef],
      { writesSharedConfig: true },
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      yield* runGit("GitVcsDriver.fetchRemoteTrackingBranch", input.cwd, [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        input.remoteName,
        `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ]);
    });

  const setBranchUpstream: GitVcsDriver.GitVcsDriver["Service"]["setBranchUpstream"] = (input) =>
    executeGitWithStableDiagnostics(
      "GitVcsDriver.setBranchUpstream",
      input.cwd,
      [
        "branch",
        "--set-upstream-to",
        `${input.remoteName}/${input.remoteBranch}`,
        "--",
        input.branch,
      ],
      { writesSharedConfig: true },
    ).pipe(retryWhileConfigLocked, Effect.asVoid);

  /**
   * Unlinks links under `target` without following them and removes the
   * directories that leaves empty. Returns false when anything else remains.
   */
  // Recursive filesystem traversal can visit many entries; removeWorktree owns the operation span.
  const removeLeftoverLinks = Effect.fnUntraced(function* (
    target: string,
  ): Effect.fn.Return<boolean, PlatformError.PlatformError | Cause.UnknownError> {
    if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
      yield* fileSystem.remove(target);
      return true;
    }
    if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
    let empty = true;
    for (const name of yield* fileSystem.readDirectory(target)) {
      if (!(yield* removeLeftoverLinks(path.join(target, name)))) empty = false;
    }
    // Only an empty directory goes, so files written since the listing stay.
    return empty && (yield* removeEmptyDirectory(target));
  });

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    // Git also matches a worktree by its short name, which can name a different
    // folder than this path. Resolving it once keeps Git, the Windows deletion
    // in prepareLinkedWorktreeRemoval, and the leftover cleanup below on one directory.
    const target = path.resolve(input.cwd, input.path);
    const result = yield* prepareLinkedWorktreeRemoval({
      operation: "GitVcsDriver.removeWorktree",
      cwd: input.cwd,
      worktreePath: target,
      force: input.force === true,
      execute,
      run: (args) =>
        executeGitWithStableDiagnostics("GitVcsDriver.removeWorktree", input.cwd, args, {
          timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
          allowNonZeroExit: true,
        }).pipe(Effect.map((result) => ({ ...result, args }))),
    }).pipe(
      Effect.flatten,
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (result.exitCode === 0) {
      // Git for Windows reports success without removing NTFS junctions or their parent directories.
      // Log leftover cleanup failures: Git already unregistered the worktree, so removal cannot be retried.
      if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
        const removed = yield* removeLeftoverLinks(target).pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitVcsDriver.removeWorktree: failed to delete leftover links", {
              path: target,
              error,
            }).pipe(Effect.as(true)),
          ),
        );
        if (!removed) {
          yield* Effect.logWarning(
            "GitVcsDriver.removeWorktree: kept files written after git removed the worktree",
            { path: target },
          );
        }
      }
      return;
    }
    // Threads share paths and outside Git can remove worktrees; already-gone removals are no-ops.
    const alreadyGone =
      isMissingWorktreeStderr(result.stderr) &&
      !(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)));
    if (alreadyGone) {
      yield* pruneWorktrees({ cwd: input.cwd });
      return;
    }
    yield* Effect.logWarning(
      `GitVcsDriver.removeWorktree: git worktree remove exited with code ${result.exitCode} for ${input.path} (stderr length ${result.stderr.length}).`,
    );
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.removeWorktree",
        cwd: input.cwd,
        args: result.args,
      }),
      ...gitFailureFacts(result, { quoteGitLines: true }),
      detail: "git worktree remove failed",
    });
  });

  const pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"] = Effect.fn(
    "pruneWorktrees",
  )(function* (input) {
    if (yield* HostProcess.isWindows) {
      // An interrupted release from before staging acquired Git locks may still need its registration.
      // Pin each surviving staged sibling with our own Git lock so unrelated stale worktrees still prune.
      const listing = yield* executeWorktreeList("GitVcsDriver.pruneWorktrees", input.cwd, []);
      if (listing.stdoutTruncated) return;
      let commonWorktreesDir: string | undefined;
      for (const record of listing.stdout.split("\0\0")) {
        const [name, ...fields] = record.split("\0");
        if (
          !name?.startsWith("worktree ") ||
          !fields.some((field) => field === "prunable" || field.startsWith("prunable ")) ||
          fields.some((field) => field === "locked" || field.startsWith("locked "))
        )
          continue;
        const worktreePath = name.slice("worktree ".length);
        const stages = yield* listWindowsRemovalStages(worktreePath);
        if (stages === null) return;
        for (const stage of stages) {
          const pointer = path.join(stage, ".git");
          const hasPointer = yield* fileSystem
            .exists(pointer)
            .pipe(Effect.orElseSucceed(() => null));
          if (hasPointer === null) return;
          if (!hasPointer) continue;
          const pinned = yield* Effect.gen(function* () {
            const line = gitOutputLine(yield* fileSystem.readFileString(pointer));
            if (!line.startsWith("gitdir: ")) return false;
            const registered = path.resolve(worktreePath, line.slice(8));
            const admin = yield* existingWorkspacePath(registered);
            if (commonWorktreesDir === undefined) {
              const commonStdout = yield* runGitStdout(
                "GitVcsDriver.pruneWorktrees.commonDir",
                input.cwd,
                ["rev-parse", "--path-format=absolute", "--git-common-dir"],
              );
              const common = yield* existingWorkspacePath(gitOutputLine(commonStdout));
              commonWorktreesDir = path.join(common, "worktrees");
            }
            if (path.relative(path.dirname(admin), commonWorktreesDir) !== "") return false;
            const backlinkFile = path.join(admin, "gitdir");
            const back = gitOutputLine(yield* fileSystem.readFileString(backlinkFile));
            const [resolvedBack, resolvedPointer] = yield* Effect.all([
              resolveWorkspacePath(path.resolve(admin, back)),
              resolveWorkspacePath(path.join(worktreePath, ".git")),
            ]);
            if (
              foldedWorkspacePath(resolvedBack.toLowerCase()) !==
              foldedWorkspacePath(resolvedPointer.toLowerCase())
            )
              return false;
            const lockFile = path.join(admin, "locked");
            if (!(yield* fileSystem.exists(lockFile))) {
              yield* fileSystem.link(backlinkFile, lockFile).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
            }
            return yield* fileSystem.exists(lockFile);
          }).pipe(Effect.orElseSucceed(() => false));
          if (!pinned) return;
        }
      }
    }
    yield* executeGit("GitVcsDriver.pruneWorktrees", input.cwd, ["worktree", "prune"], {
      timeoutMs: 15_000,
      fallbackErrorDetail: "git worktree prune failed",
    });
  });

  const deleteLocalBranch: GitVcsDriver.GitVcsDriver["Service"]["deleteLocalBranch"] = Effect.fn(
    "deleteLocalBranch",
  )(function* (input) {
    yield* executeGit(
      "GitVcsDriver.deleteLocalBranch",
      input.cwd,
      ["branch", input.force === true ? "-D" : "-d", "--", input.refName],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch delete failed",
        // Under contention Git deletes the ref but keeps its config section.
        writesSharedConfig: true,
      },
    );
  });

  const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
    "renameBranch",
  )(function* (input) {
    if (input.oldBranch === input.newBranch) {
      return { branch: input.newBranch };
    }
    const targetBranch = input.exactName
      ? input.newBranch
      : yield* resolveAvailableBranchName(input.cwd, input.newBranch);

    yield* executeGit(
      "GitVcsDriver.renameBranch",
      input.cwd,
      ["branch", "-m", "--", input.oldBranch, targetBranch],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch rename failed",
        writesSharedConfig: true,
      },
    );

    return { branch: targetBranch };
  });

  const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          probeGit(
            "GitVcsDriver.switchRef.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
            1,
            { timeoutMs: 5_000 },
          ),
          probeGit(
            "GitVcsDriver.switchRef.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
            1,
            { timeoutMs: 5_000 },
          ),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackingBranch =
        remoteExists && !localInputExists
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackingBranch",
              input.cwd,
              ["for-each-ref", "--format=%(refname:short)\t%(upstream:short)", "refs/heads"],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(
              Effect.map((result) =>
                result.exitCode === 0
                  ? parseTrackingBranchByUpstreamRef(result.stdout, input.refName)
                  : null,
              ),
            )
          : null;

      const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(input.refName);
      const localTrackedBranchTargetExists =
        remoteExists && !localInputExists && !localTrackingBranch && localTrackedBranchCandidate
          ? yield* probeGit(
              "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
              1,
              { timeoutMs: 5_000 },
            )
          : false;

      const checkoutArgs = localInputExists
        ? ["checkout", input.refName]
        : remoteExists && !localTrackingBranch && localTrackedBranchTargetExists
          ? ["checkout", input.refName]
          : remoteExists && !localTrackingBranch
            ? ["checkout", "--track", input.refName]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.refName];

      yield* refuseOptionLikeRefName("GitVcsDriver.switchRef", input.cwd, checkoutArgs.at(-1));

      // A stale ref must not turn into a path checkout that discards local edits.
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.switchRef.checkout",
        input.cwd,
        [...checkoutArgs, "--"],
        {
          timeoutMs: 10_000,
          fallbackErrorDetail: "git checkout failed",
          // Checking out a remote branch creates a local one that tracks it.
          writesSharedConfig: !localInputExists,
        },
      );

      const refName = yield* runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
        "branch",
        "--show-current",
      ]).pipe(Effect.map((stdout) => gitOutputLine(stdout) || null));

      return { refName };
    },
  );

  const createRef: GitVcsDriver.GitVcsDriver["Service"]["createRef"] = Effect.fn("createRef")(
    function* (input) {
      yield* executeGit("GitVcsDriver.createRef", input.cwd, ["branch", "--", input.refName], {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch create failed",
        // `branch.autoSetupMerge=always` records HEAD's branch as the upstream.
        writesSharedConfig: true,
      });
      if (input.switchRef) {
        yield* switchRef({ cwd: input.cwd, refName: input.refName });
      }

      return { refName: input.refName };
    },
  );

  const initRepo: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (input) =>
    executeGit("GitVcsDriver.initRepo", input.cwd, ["init"], {
      timeoutMs: 10_000,
      fallbackErrorDetail: "git init failed",
    }).pipe(Effect.asVoid);

  const listLocalBranchNames: GitVcsDriver.GitVcsDriver["Service"]["listLocalBranchNames"] = (
    cwd,
  ) =>
    runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--no-column",
      "--format=%(refname:lstrip=2)",
    ]).pipe(Effect.map((stdout) => stdout.split(/\r?\n/).filter((name) => name.length > 0)));

  const listWorktreePaths: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"] = (cwd) =>
    executeWorktreeList("GitVcsDriver.listWorktreePaths", cwd, []).pipe(
      // A `prunable` record's directory is gone; another checkout may now sit there.
      Effect.map(({ stdout }) =>
        stdout.split("\0\0").flatMap((record) => {
          const fields = record.split("\0");
          const worktree = fields.find((field) => field.startsWith("worktree "));
          return worktree === undefined || fields.some((field) => field.startsWith("prunable"))
            ? []
            : [path.resolve(cwd, worktree.slice("worktree ".length))];
        }),
      ),
    );

  const withListRefsInvalidation = <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.ensuring(
        Effect.all([
          invalidateListRefsSnapshot(cwd).pipe(Effect.ignore),
          invalidateStatusStaticCaches(cwd).pipe(Effect.ignore),
        ]),
      ),
    );
  const invalidateWorktreeCreationCaches = Effect.fn(
    "GitVcsDriverCore.invalidateWorktreeCreationCaches",
  )(function* (cwd: string) {
    let gitCommonDir = yield* readGitCommonDir(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    if (gitCommonDir === null) {
      gitCommonDir = yield* Cache.getOption(
        repositoryPathsCache,
        normalizeRepositoryPathsCacheKey(cwd),
      ).pipe(
        Effect.map((cached) => Option.getOrNull(cached)?.gitCommonDir ?? null),
        Effect.orElseSucceed(() => null),
      );
    }
    yield* Effect.all([
      invalidateListRefsSnapshot(cwd, gitCommonDir).pipe(Effect.ignore),
      invalidateStatusStaticCaches(cwd, gitCommonDir).pipe(Effect.ignore),
    ]);
  });
  const initRepoWithListRefsInvalidation: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (
    input,
  ) =>
    initRepo(input).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const cacheKey = normalizeRepositoryPathsCacheKey(input.cwd);
          yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
          yield* Cache.invalidate(repositoryPathsCache, cacheKey);
          yield* invalidateListRefsSnapshot(input.cwd).pipe(Effect.ignore);
        }),
      ),
    );

  // Forwarders retain the underlying Git operation spans.
  return GitVcsDriver.GitVcsDriver.of({
    execute,
    executeRemote,
    status,
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    prepareCommitContext,
    commit: Effect.fnUntraced(function* (cwd, subject, body, options) {
      return yield* withListRefsInvalidation(cwd, commit(cwd, subject, body, options));
    }),
    pushCurrentBranch: Effect.fnUntraced(function* (cwd, fallbackBranch, options) {
      return yield* withListRefsInvalidation(cwd, pushCurrentBranch(cwd, fallbackBranch, options));
    }),
    pullCurrentBranch: Effect.fnUntraced(function* (cwd) {
      return yield* withListRefsInvalidation(cwd, pullCurrentBranch(cwd));
    }),
    readRangeContext,
    getReviewBranchCommits,
    getReviewDiffPreview,
    getReviewDiffFileContents,
    readConfigValue,
    readBranchBase,
    readBranchBaseRef,
    resolveBranchName,
    listRefs,
    createWorktree: Effect.fnUntraced(function* (input, options) {
      return yield* createWorktree(input, options).pipe(
        Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd)),
      );
    }),
    fetchRefIntoBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRefIntoBranch(input));
    }),
    fetchRefCommit,
    fetchCommit,
    resolveCommit,
    countUnmergedCommits,
    refreshCheckedOutBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, refreshCheckedOutBranch(input));
    }),
    ensureRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, ensureRemote(input));
    }),
    resolvePrimaryRemoteName,
    resolveDefaultBranchName,
    fetchRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        fetchRemote(input).pipe(
          Effect.flatMap((fetched) =>
            fetched
              ? Effect.void
              : fetchRemote({ cwd: input.cwd, remoteName: input.remoteName }).pipe(Effect.asVoid),
          ),
        ),
      );
    }),
    remoteExists,
    remoteBranchExists,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchWorktreeBaseCommit(input));
    }),
    fetchRemoteBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteBranch(input));
    }),
    fetchRemoteTrackingBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, fetchRemoteTrackingBranch(input));
    }),
    setBranchUpstream: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, setBranchUpstream(input));
    }),
    createBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, createBranch(input));
    }),
    writeConfigValue,
    removeWorktree: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, removeWorktree(input));
    }),
    pruneWorktrees: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, pruneWorktrees(input));
    }),
    deleteLocalBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, deleteLocalBranch(input));
    }),
    renameBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, renameBranch(input));
    }),
    createRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, createRef(input));
    }),
    switchRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, switchRef(input));
    }),
    initRepo: initRepoWithListRefsInvalidation,
    listLocalBranchNames,
    listWorktreePaths,
  });
});
