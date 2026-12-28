// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - A maintainer script over git.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  checkedTests,
  requirePass,
  type CheckedTests,
} from "../../.github/scripts/check-changed-receipt.cjs";
import { markedFiles } from "../../.github/scripts/git-history.cjs";
import { FRAGMENTS_DIR, foldReleaseNotes } from "../../.github/scripts/release-notes.cjs";
// Loaded with this script, so a checkout that moves while `land` runs cannot swap the push it runs.
import {
  claimSyncLease,
  pushChecked,
  releaseSyncLease,
  ReviewRefused,
} from "../../.github/scripts/landing-turn.cjs";
import { gitPaths, isReferenceRepoPath } from "./cached-tests.ts";
import { PACKAGE_IMPORT, RELATIVE_REFERENCE, importResolver } from "./import-targets.ts";
import { accountLockfile, type RollbackAllowance } from "./lockfile-accounting.ts";
import {
  checkUpstreamScenarioDrift,
  runGit,
  type UpstreamScenarioDrift,
} from "./scenario-labels.ts";
import {
  DEFAULT_SUITE_TIMEOUT_SECONDS,
  SERVER_SUITE_TIMEOUT_SECONDS,
  classifyPackageSuiteCoverage,
  discoverPackageSuites,
  normalizePackageDirectory,
  type PackageSuiteCoverage,
} from "./upstream-sync-suites.ts";

// A busy main moves every few minutes while a sync's checks take an hour, so a sync that chased
// it by re-merging never ended. These limits make a run land or hold within a working morning.
const MAX_MERGES = 3;
export const RUN_LIMIT_MS = 3 * 60 * 60 * 1000;
// A sync's check:changed covers the whole upstream merge, far past the 900 s default per step.
const CHECK_TIMEOUT_SECONDS = "3600";
// Well inside the lease's TTL, so a renewal that origin misses is tried again before it lapses.
const LEASE_HEARTBEAT_MS = 10 * 60 * 1000;

const STATE_FILE = "upstream-sync.json";
const LOCKFILE = "pnpm-lock.yaml";
const MAIN_MERGE_MESSAGE = "chore: merge main into upstream sync";
const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";

interface MergeAttempt {
  /** `upstream`: the sync's own merge. `main`: origin/main merged in to land. */
  readonly kind: "upstream" | "main";
  readonly commit: string;
  readonly at: string;
  readonly conflicts: ReadonlyArray<string>;
  /** A main merged without a conflict left open: the merge, which no branch holds until the sync fast-forwards to it. */
  readonly merge?: string;
}

/** What a pass of step 7a covered. */
interface CheckedCommit {
  readonly commit: string;
  readonly base: string;
}

/**
 * With the test files the pass ran, absent when it recorded none. Kept here because every worktree shares the pass's
 * receipt: a check of another commit with the same tree and base replaces it.
 */
interface CheckedPass extends CheckedCommit {
  readonly tests?: CheckedTests | undefined;
}

export interface SuitePlan {
  readonly commit: string;
  readonly base: string;
  readonly recordValid: boolean;
  readonly invalidReason?: string;
  readonly packages: ReadonlyArray<PackageSuiteCoverage>;
  readonly toRun: ReadonlyArray<string>;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}

interface SyncState {
  readonly startedAt: string;
  /**
   * The origin/main commit the run checks against: frozen at begin, or the main begin merges into a
   * resumed branch that lacks it, then each main `land` merged.
   */
  readonly base: string;
  readonly upstream: string;
  readonly attempts: ReadonlyArray<MergeAttempt>;
  /** Step 7a's last pass. `land` pushes that commit alone, and only while its base is still the run's. */
  readonly checked?: CheckedPass;
  /** What the run's sync lease keeps other pushes to main off: absent without one, and once released. */
  readonly leased?: ReadonlyArray<string>;
  /** Conflicted files with more importers than SYNC_LEASE_IMPORTER_CAP, whose importers the lease leaves out. */
  readonly wide?: ReadonlyArray<string>;
  /** Set by hand in the state file: the lease then holds main against every other push. */
  readonly blockAll?: boolean;
}

type SyncLeaseReport =
  | {
      readonly held: true;
      readonly expiresAt: string;
      readonly paths: number;
      readonly wide?: ReadonlyArray<string>;
    }
  | { readonly held: false; readonly reason: string };

type SyncResult =
  | { readonly status: "up-to-date"; readonly upstream: string }
  | {
      /** `resumed`: the branch has upstream merged already, as a follow-up of a held run finds it. */
      readonly status: "merged" | "conflicts" | "resumed";
      readonly base: string;
      readonly upstream: string;
      readonly conflicts: ReadonlyArray<string>;
      readonly lease?: SyncLeaseReport;
    }
  | {
      readonly status: "landed";
      readonly commit: string;
      readonly releaseConfirmed?: false;
      /** Why origin still holds the run's sync lease: `release` tries again. */
      readonly leaseError?: string;
    }
  | {
      /** HEAD is not the commit step 7a last passed for against the run's base (`checked`, null when none did). */
      readonly status: "unchecked";
      readonly head: string;
      readonly checked: string | null;
    }
  | {
      /** Main merged into the checked commit as `commit`, which the sync fast-forwards to and checks against `base`. */
      readonly status: "verify";
      readonly base: string;
      readonly commit: string;
    }
  | {
      readonly status: "hold";
      readonly reason: "conflicts" | "merge-limit" | "time-limit";
      readonly conflicts: ReadonlyArray<string>;
      readonly leaseError?: string;
    }
  | (ReviewRefused["result"] & { readonly detail: string })
  | { readonly status: "push-failed"; readonly detail: string };

interface SyncStatus {
  readonly base: string;
  readonly checked: string | null;
  readonly mergesLeft: number;
  readonly minutesLeft: number;
  readonly attempts: ReadonlyArray<MergeAttempt>;
  readonly lease?: SyncLeaseReport;
}

function git(cwd: string, ...args: ReadonlyArray<string>) {
  const result = runGit(cwd, args);
  return { ...result, stdout: result.stdout.toString().trim() };
}

function gitBytesOrThrow(cwd: string, ...args: ReadonlyArray<string>): Buffer {
  const result = runGit(cwd, args);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function gitOrThrow(cwd: string, ...args: ReadonlyArray<string>): string {
  return String(gitBytesOrThrow(cwd, ...args)).trim();
}

// A command reads and writes the state many times; a worktree's Git folder stays put meanwhile.
const statePaths = new Map<string, string>();

function statePath(worktree: string): string {
  const known = statePaths.get(worktree);
  if (known !== undefined) return known;
  const path = gitOrThrow(
    worktree,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    STATE_FILE,
  );
  statePaths.set(worktree, path);
  return path;
}

function readState(worktree: string): SyncState {
  const path = statePath(worktree);
  if (!NodeFS.existsSync(path)) throw new Error(`No sync started in ${worktree}; run begin first.`);
  return JSON.parse(NodeFS.readFileSync(path, "utf8")) as SyncState;
}

function writeState(worktree: string, state: SyncState): void {
  NodeFS.writeFileSync(statePath(worktree), `${JSON.stringify(state, null, 2)}\n`);
}

function conflictedFiles(worktree: string): ReadonlyArray<string> {
  // Without -z, Git quotes a path that holds a quote, backslash, control or non-ASCII character,
  // and trimming would drop a leading space.
  const listed = gitBytesOrThrow(worktree, "diff", "--name-only", "-z", "--diff-filter=U");
  return gitPaths(listed).filter(Boolean);
}

function allConflicts(state: SyncState): ReadonlyArray<string> {
  return [...new Set(state.attempts.flatMap((attempt) => attempt.conflicts))];
}

/** The commit `land` may push: a pass against an older base does not cover main's merged commits. */
function checkedCommit(state: SyncState): string | null {
  return state.checked?.base === state.base ? state.checked.commit : null;
}

/** HEAD, when the worktree holds nothing else: check:changed reads uncommitted, untracked and marked files too. */
function cleanHead(worktree: string): string {
  // Explicit, since `status.showUntrackedFiles=no` hides the untracked files check:changed reads.
  const changes = gitOrThrow(worktree, "status", "--porcelain", "--untracked-files=normal");
  if (changes !== "" || markedFiles(worktree).length > 0) {
    throw new Error(
      "Commit or resolve every change, untracked files included, so check:changed covers HEAD alone.",
    );
  }
  return gitOrThrow(worktree, "rev-parse", "HEAD");
}

function outOfTime(state: SyncState, now: Date): boolean {
  return now.getTime() >= Date.parse(state.startedAt) + RUN_LIMIT_MS;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Forgets the run's leased paths, so no later command takes them again, and deletes its lease on origin. */
function releaseLease(worktree: string): boolean {
  const { leased: _leased, wide: _wide, ...state } = readState(worktree);
  writeState(worktree, state);
  return releaseSyncLease({
    cwd: worktree,
    remote: "origin",
    upstream: state.upstream,
    run: state.startedAt,
  });
}

/**
 * Takes or renews the run's sync lease, and releases it once the run is out of time. Null for a run
 * that holds no paths. A failure is reported, not thrown: the run goes on and renews it later.
 */
function keepLease(worktree: string, now: Date): SyncLeaseReport | null {
  const state = readState(worktree);
  if (state.leased === undefined) return null;
  try {
    if (outOfTime(state, now)) {
      releaseLease(worktree);
      return { held: false, reason: "The run is out of time, so it released the lease." };
    }
    const claim = claimSyncLease({
      cwd: worktree,
      remote: "origin",
      upstream: state.upstream,
      run: state.startedAt,
      paths: state.leased,
      blockAll: state.blockAll === true,
      now: () => now.getTime(),
    });
    if (claim.held) {
      const { wide } = state;
      return {
        held: true,
        expiresAt: claim.expiresAt,
        paths: state.leased.length,
        ...(wide?.length ? { wide } : {}),
      };
    }
    return {
      held: false,
      reason:
        claim.expiresAt === null
          ? "Origin's sync lease moved while this run took it."
          : `Another sync holds main until ${claim.expiresAt}.`,
    };
  } catch (error) {
    return { held: false, reason: errorText(error) };
  }
}

/** `result` after releasing the lease of a run that landed or holds, which no failed release changes. */
function releasing(
  worktree: string,
  result: Extract<SyncResult, { status: "landed" | "hold" }>,
): SyncResult {
  if (readState(worktree).leased === undefined) return result;
  try {
    releaseLease(worktree);
    return result;
  } catch (error) {
    return { ...result, leaseError: errorText(error) };
  }
}

/** Gives the run's sync lease back, as a run that gives up does; safe to repeat. */
export function release(worktree: string) {
  return { status: "released" as const, released: releaseLease(worktree) };
}

/** Runs `task` while renewing the run's lease, which a whole check:changed can outlast. */
export async function keepingLease<T>(
  worktree: string,
  task: () => Promise<T>,
  report: (text: string) => void,
): Promise<T> {
  const renew = () => {
    const lease = keepLease(worktree, new Date());
    if (lease?.held === false) {
      report(`upstream-sync: the sync lease was not renewed: ${lease.reason}`);
    }
  };
  renew();
  const heartbeat = setInterval(renew, LEASE_HEARTBEAT_MS);
  try {
    return await task();
  } finally {
    clearInterval(heartbeat);
  }
}

const IMPORTING_CODE = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map(
  (extension) => `*.${extension}`,
);

// A barrel such as packages/contracts/src/index.ts has thousands of importers: leasing them would
// keep most feature pushes off main for a whole sync, to guard files no merge conflict touches.
const SYNC_LEASE_IMPORTER_CAP = 50;

/**
 * The files of `commit` whose own text imports each of `targets`, by target: direct importers only,
 * a barrel that re-exports one included, found line by line so the scan reads no file whole.
 */
function importingFiles(
  worktree: string,
  commit: string,
  targets: ReadonlySet<string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const files = new Set(
    gitPaths(
      gitBytesOrThrow(worktree, "ls-tree", "-r", "-z", "--name-only", "--full-tree", commit),
    ).filter((file) => file !== "" && !isReferenceRepoPath(file)),
  );
  const packages = [...files]
    .filter((file) => /^(?:[^/]+\/){1,2}package\.json$/.test(file))
    .flatMap((file) => {
      const manifest = JSON.parse(gitOrThrow(worktree, "show", `${commit}:${file}`));
      return typeof manifest.name === "string"
        ? [
            {
              name: manifest.name,
              dir: NodePath.posix.dirname(file),
              exports: manifest.exports as unknown,
            },
          ]
        : [];
    });
  const { resolvePath, resolvePackage } = importResolver({ files, packages });
  // Each match is `<commit>:<path>\0<line>\n`. Git exits 1 when nothing matches.
  const grep = runGit(worktree, [
    "grep",
    "-z",
    "-I",
    "--no-color",
    "--no-line-number",
    "--no-column",
    "-E",
    "[\"'`](\\.\\.?/|~/|@t3tools/)|dirname, *[\"'`]",
    commit,
    "--",
    ...IMPORTING_CODE,
    ":(exclude).repos",
  ]);
  if (!grep.ok && grep.status !== 1) throw new Error(`git grep failed: ${grep.stderr}`);
  const importers = new Map<string, Set<string>>();
  for (const [, file = "", line = ""] of grep.stdout.toString().matchAll(/([^\0]*)\0([^\n]*)\n/g)) {
    const importer = file.slice(commit.length + 1);
    const imported = [
      ...Array.from(line.matchAll(RELATIVE_REFERENCE), ([, path = ""]) =>
        resolvePath(NodePath.posix.join(NodePath.posix.dirname(importer), path)),
      ),
      ...Array.from(line.matchAll(PACKAGE_IMPORT), ([, specifier = ""]) =>
        // apps/web's tsconfig alias for its own sources.
        specifier.startsWith("~/") && importer.startsWith("apps/web/")
          ? resolvePath(`apps/web/src/${specifier.slice(2)}`)
          : resolvePackage(specifier),
      ),
    ].flat();
    for (const target of imported) {
      if (!targets.has(target)) continue;
      const found = importers.get(target) ?? new Set();
      importers.set(target, found.add(importer));
    }
  }
  return importers;
}

/**
 * Takes the run's sync lease over the files it has to resolve and those importing them, as main had
 * them at the run's base. Null when there is nothing to resolve.
 */
function takeLease(
  worktree: string,
  conflicts: ReadonlyArray<string>,
  now: Date,
): SyncLeaseReport | null {
  if (conflicts.length === 0) return null;
  const { wide: _wide, ...state } = readState(worktree);
  // Recorded first: should the scan fail, `status` still leases the conflicts.
  writeState(worktree, { ...state, leased: conflicts.toSorted() });
  const paths = new Set(conflicts);
  const wide: string[] = [];
  for (const [target, importers] of importingFiles(worktree, state.base, new Set(conflicts))) {
    if (importers.size > SYNC_LEASE_IMPORTER_CAP) wide.push(target);
    else for (const importer of importers) paths.add(importer);
  }
  writeState(worktree, {
    ...state,
    leased: [...paths].toSorted(),
    ...(wide.length > 0 ? { wide: wide.toSorted() } : {}),
  });
  return keepLease(worktree, now);
}

/**
 * What a held branch's runs had to resolve, in each merge it made, and what main conflicts with now:
 * the files a follow-up must keep main from changing.
 */
function resumedConflicts(worktree: string, base: string): ReadonlyArray<string> {
  const merges = gitOrThrow(
    worktree,
    "rev-list",
    "--merges",
    "--first-parent",
    "--parents",
    `${base}..HEAD`,
  );
  const pairs = merges
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ").slice(1, 3));
  return [
    ...new Set(
      [...pairs, ["HEAD", "origin/main"]].flatMap(
        ([ours = "", theirs = ""]) => mergeTree(worktree, ours, theirs).conflicts,
      ),
    ),
  ];
}

/**
 * Merges upstream into the sync branch made from origin/main, freezing that commit as the base, or
 * starts a new run's bounds on a branch that has it merged already, merging the main it lacks.
 */
export function begin(worktree: string, now: Date): SyncResult {
  if (!git(worktree, "remote", "get-url", "upstream").ok) {
    gitOrThrow(worktree, "remote", "add", "upstream", UPSTREAM_URL);
    gitOrThrow(worktree, "remote", "set-url", "--push", "upstream", "no-push");
  }
  if (NodeFS.existsSync(statePath(worktree))) throw new Error("This sync has begun already.");
  gitOrThrow(worktree, "fetch", "-q", "origin");
  gitOrThrow(worktree, "fetch", "-q", "upstream");
  // HEAD itself on a new branch; on a held one, the last main merged into it.
  const base = gitOrThrow(worktree, "merge-base", "HEAD", "origin/main");
  const upstream = gitOrThrow(worktree, "rev-parse", "upstream/main");
  if (git(worktree, "merge-base", "--is-ancestor", upstream, base).ok) {
    return { status: "up-to-date", upstream };
  }
  // A held branch carries upstream that main lacks; it lands what it merged, even if upstream moved on.
  const synced = gitOrThrow(worktree, "merge-base", "HEAD", upstream);
  if (!git(worktree, "merge-base", "--is-ancestor", synced, base).ok) {
    const main = gitOrThrow(worktree, "rev-parse", "origin/main");
    const resumed: SyncState = {
      startedAt: now.toISOString(),
      base,
      upstream: synced,
      attempts: [],
    };
    if (main === base) {
      writeState(worktree, resumed);
      const lease = takeLease(worktree, resumedConflicts(worktree, base), now);
      return { status: "resumed", base, upstream: synced, conflicts: [], ...(lease && { lease }) };
    }
    // Land held on this main or main moved on; merging it here keeps chats from merging it by hand.
    // The merge stays in the checkout with its conflicts, for the chat to resolve and commit.
    // Read before the merge: a clean one moves HEAD past the commit the earlier merges end at.
    const earlier = resumedConflicts(worktree, base);
    const merged = runGit(worktree, ["merge", "--no-ff", main, "-m", MAIN_MERGE_MESSAGE]);
    const conflicts = merged.ok ? [] : conflictedFiles(worktree);
    if (!merged.ok && conflicts.length === 0) throw new Error(`git merge failed: ${merged.stderr}`);
    writeState(worktree, {
      ...resumed,
      base: main,
      attempts: [{ kind: "main", commit: main, at: now.toISOString(), conflicts }],
    });
    // Git's own conflicts join merge-tree's: a merge driver can make the two disagree.
    const lease = takeLease(worktree, [...new Set([...earlier, ...conflicts])], now);
    return { status: "resumed", base: main, upstream: synced, conflicts, ...(lease && { lease }) };
  }
  const short = gitOrThrow(worktree, "rev-parse", "--short", upstream);
  const merged = git(
    worktree,
    "merge",
    "--no-ff",
    upstream,
    "-m",
    `chore: sync with upstream t3code (${short})`,
  );
  const conflicts = merged.ok ? [] : conflictedFiles(worktree);
  if (!merged.ok && conflicts.length === 0) throw new Error(`git merge failed: ${merged.stderr}`);
  writeState(worktree, {
    startedAt: now.toISOString(),
    base,
    upstream,
    attempts: [{ kind: "upstream", commit: upstream, at: now.toISOString(), conflicts }],
  });
  const lease = takeLease(worktree, conflicts, now);
  return {
    status: conflicts.length === 0 ? "merged" : "conflicts",
    base,
    upstream,
    conflicts,
    ...(lease && { lease }),
  };
}

// Past this a note is a changelog nobody reads; the sync's commits hold the rest.
const MAX_NOTE_BULLETS = 40;

/** Upstream's pull request titles as release note bullets: features first, maintenance left out. */
function noteBullets(titles: ReadonlyArray<string>): ReadonlyArray<string> {
  const features: Array<string> = [];
  const others: Array<string> = [];
  for (const title of titles) {
    const [, type, summary = title] = /^([a-z]+)(?:\([^)]*\))?!?:\s+(.*)$/.exec(title) ?? [];
    if (type !== undefined && !["feat", "fix", "perf"].includes(type)) continue;
    const text = summary
      .replace(/(?:\s*\(#\d+\))+$/, "")
      .replace(/\bT3 Code\b/g, "T3.CodeShip")
      // GitHub notifies whoever a commit message or pull request body names.
      .replace(/(?<![`\w])@[\w-]+(?:\/[\w-]+)?/g, "`$&`")
      .trim();
    if (!text) continue;
    const sentence = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
    (type === "feat" ? features : others).push(
      /[.!?]$/.test(sentence) ? `- ${sentence}` : `- ${sentence}.`,
    );
  }
  const bullets = [...new Set([...features, ...others])];
  if (bullets.length === 0) return ["- Maintenance updates from T3 Code."];
  const left = bullets.length - MAX_NOTE_BULLETS;
  return left > 0
    ? [...bullets.slice(0, MAX_NOTE_BULLETS), `- And ${left} more fixes and improvements.`]
    : bullets;
}

/**
 * Writes the sync's release note fragment from the titles upstream gained, once, and moves the
 * fragments the run's base holds into docs/release-notes.md: the sync alone compiles them.
 */
export function writeReleaseNote(worktree: string, now: Date) {
  const state = readState(worktree);
  const compiled = foldReleaseNotes(worktree, state.base).length;
  const short = gitOrThrow(worktree, "rev-parse", "--short", state.upstream);
  const directory = NodePath.join(worktree, FRAGMENTS_DIR);
  NodeFS.mkdirSync(directory, { recursive: true });
  const suffix = `-upstream-sync-${short}.md`;
  const written = NodeFS.readdirSync(directory).find((name) => name.endsWith(suffix));
  if (written !== undefined) return { fragment: `${FRAGMENTS_DIR}/${written}`, compiled };
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  const titles = gitOrThrow(
    worktree,
    "log",
    "--no-merges",
    "--format=%s",
    `${state.base}..${state.upstream}`,
  );
  const fragment = `${FRAGMENTS_DIR}/${date}${suffix}`;
  NodeFS.writeFileSync(
    NodePath.join(worktree, fragment),
    `## ${date} — Updates from T3 Code (${short})\n\n${noteBullets(titles.split("\n")).join("\n")}\n`,
  );
  return { fragment, compiled };
}

/** The run's bounds, renewing its sync lease: the automation asks before each long step. */
export function status(worktree: string, now: Date): SyncStatus {
  const lease = keepLease(worktree, now);
  const state = readState(worktree);
  const left = Date.parse(state.startedAt) + RUN_LIMIT_MS - now.getTime();
  return {
    base: state.base,
    checked: checkedCommit(state),
    mergesLeft: Math.max(0, MAX_MERGES - state.attempts.length),
    minutesLeft: Math.max(0, Math.floor(left / 60_000)),
    attempts: state.attempts,
    ...(lease && { lease }),
  };
}

function checkStepEnv(
  state: SyncState,
  env: NodeJS.ProcessEnv,
  defaultTimeoutSeconds: string,
): NodeJS.ProcessEnv {
  // A pass of one Windows job's part must not count for the whole sync.
  const inherited = Object.entries(env).filter(([name]) => !/^T3_WINDOWS_CHECK_/iu.test(name));
  return {
    ...Object.fromEntries(inherited),
    CHECK_CHANGED_TIMEOUT: env.CHECK_CHANGED_TIMEOUT ?? defaultTimeoutSeconds,
    ...(state.leased !== undefined
      ? { CHECK_CHANGED_SLOT_PRIORITY: env.CHECK_CHANGED_SLOT_PRIORITY ?? "1" }
      : {}),
  };
}

/**
 * The check:changed command for step 7a, and what its pass covers. The base comes from the run's
 * state file, so no chat types a narrower range that skips files only the upstream merge changed.
 */
export function checkCommand(worktree: string, env: NodeJS.ProcessEnv) {
  const state = readState(worktree);
  const commit = cleanHead(worktree);
  // A checkout reset to main, or a commit with the merge's tree on main, would land without upstream's history.
  if (!git(worktree, "merge-base", "--is-ancestor", state.upstream, commit).ok) {
    throw new Error(
      `HEAD ${commit} does not hold upstream ${state.upstream}: check the sync's merge.`,
    );
  }
  // check:changed compares with the merge base, so a commit without the base would pass against an older main.
  if (!git(worktree, "merge-base", "--is-ancestor", state.base, commit).ok) {
    throw new Error(
      `HEAD ${commit} does not hold the run's base ${state.base}: after \`land\` answered verify, fast-forward to its merge (the last attempt's \`merge\` in \`status\`); after aborting the merge \`begin\` left to resolve, merge the base again.`,
    );
  }
  const covers: CheckedCommit = { commit, base: state.base };
  return {
    args: ["run", "check:changed", state.base],
    env: checkStepEnv(state, env, CHECK_TIMEOUT_SECONDS),
    covers,
  };
}

/** Normalizes a repository-relative scenario path (`scripts/scenarios/...`) for `vp run scenarios` (cwd `scripts/`). */
export function toScenarioRunnerPath(repoPath: string): string {
  const normalized = repoPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized.startsWith("scripts/") ? normalized.slice("scripts/".length) : normalized;
}

/** Scenarios added or modified since the sync's base, normalized for `vp run scenarios`. */
export function changedScenarioFiles(worktree: string): {
  readonly base: string;
  readonly files: ReadonlyArray<string>;
} {
  const state = readState(worktree);
  const diff = gitBytesOrThrow(
    worktree,
    "diff",
    "--no-renames",
    "--name-only",
    "--diff-filter=AM",
    "-z",
    state.base,
    "HEAD",
    "--",
    "scripts/scenarios",
  );
  const files = gitPaths(diff)
    .filter((file) => file.endsWith(".e2e.ts"))
    .map(toScenarioRunnerPath);
  return { base: state.base, files };
}

/** Scans every scenario for upstream-only UI labels or missing settings routes before step 7a runs. */
export function scenarioDriftCheck(worktree: string): {
  readonly ok: boolean;
  readonly findings: ReadonlyArray<UpstreamScenarioDrift>;
  readonly output: string;
} {
  const state = readState(worktree);
  return checkUpstreamScenarioDrift(worktree, state.upstream);
}

const VERSION_CONSTANT = /^(.*):(?:export )?const ([A-Z0-9_]*VERSION) = (\d[\d_]*)/;

/** Each `const …VERSION = <number>` in the TypeScript of `commit`, or of the checkout, by `<file> <name>`. */
function formatVersions(worktree: string, commit?: string): ReadonlyMap<string, number> {
  const found = git(
    worktree,
    "grep",
    "-E",
    "^(export )?const [A-Z0-9_]*VERSION = [0-9]",
    ...(commit === undefined ? [] : [commit]),
    "--",
    "*.ts",
    "*.tsx",
    ":!.repos",
  );
  // git grep fails without output when nothing matches.
  if (!found.ok && found.stderr !== "") throw new Error(`git grep failed: ${found.stderr}`);
  const versions = new Map<string, number>();
  for (const line of found.stdout.split("\n")) {
    const match = VERSION_CONSTANT.exec(line);
    if (match === null) continue;
    const file = commit === undefined ? match[1]! : match[1]!.slice(commit.length + 1);
    versions.set(`${file} ${match[2]}`, Number(match[3]!.replaceAll("_", "")));
  }
  return versions;
}

/**
 * Finds format versions both sides raised since they last shared a commit that the merge did not raise above both.
 * Two sides that raise 17 to 18 make the same edit, so Git merges it silently, and data either side saved as 18 then
 * passes for the merged format.
 */
export function versionCollisionCheck(worktree: string): {
  readonly ok: boolean;
  readonly output: string;
} {
  const { base, upstream } = readState(worktree);
  const shared = formatVersions(worktree, gitOrThrow(worktree, "merge-base", base, upstream));
  const ours = formatVersions(worktree, base);
  const theirs = formatVersions(worktree, upstream);
  const collisions: Array<string> = [];
  for (const [key, value] of formatVersions(worktree)) {
    const before = shared.get(key);
    const main = ours.get(key);
    const incoming = theirs.get(key);
    if (before === undefined || main === undefined || incoming === undefined) continue;
    if (main > before && incoming > before && value <= Math.max(main, incoming)) {
      collisions.push(`${key} is ${value}; main has ${main} and upstream ${incoming}`);
    }
  }
  if (collisions.length === 0) return { ok: true, output: "" };
  return {
    ok: false,
    output: [
      "Main and upstream both raised these versions, for different formats. Raise each above both, and read or migrate what either side saved:",
      ...collisions.map((collision) => `- ${collision}`),
    ].join("\n"),
  };
}

/** Records a pass of `checkCommand`'s command, which covers its commit only if the checkout is still on it. */
export function recordCheck(worktree: string, covers: CheckedCommit): void {
  const head = cleanHead(worktree);
  if (head !== covers.commit) {
    throw new Error(
      `The checkout moved from ${covers.commit} to ${head} during the check: check again.`,
    );
  }
  // The receipt the push gate will ask for when main is still at the base.
  try {
    requirePass(worktree, covers.commit, covers.base);
  } catch (error) {
    throw new Error(
      `check:changed left no pass the push gate takes for this commit: ${errorText(error)}`,
      { cause: error },
    );
  }
  const tests = checkedTests(worktree, covers.commit, covers.base);
  writeState(worktree, { ...readState(worktree), checked: { ...covers, tests } });
}

function checkedCoverageInvalidReason(state: SyncState, commit: string): string | undefined {
  if (state.checked === undefined) {
    return "No recorded step 7a check pass.";
  }
  if (state.checked.base !== state.base) {
    return `Recorded step 7a pass covered base ${state.checked.base.slice(0, 12)}, not current base ${state.base.slice(0, 12)}.`;
  }
  if (state.checked.commit !== commit) {
    return `HEAD ${commit.slice(0, 12)} moved past recorded step 7a commit ${state.checked.commit.slice(0, 12)}.`;
  }
  if (state.checked.tests === undefined) {
    return "The recorded step 7a pass lists no test files.";
  }
  return undefined;
}

/**
 * Compares the test files of step 7a's recorded pass against each requested package's tracked
 * and configured test files. Skips packages covered in full at the same commit and base, separates
 * host-skipped and config-excluded files, and builds the `check:changed --suites` invocation for
 * any package with uncovered tests (or when the 7a record is missing or stale).
 */
export async function planSuites(
  worktree: string,
  directories: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly discoverConfiguredTests?: (
      worktree: string,
      directory: string,
    ) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>;
  },
): Promise<SuitePlan> {
  if (directories.length === 0) {
    throw new Error("suites requires at least one package directory.");
  }
  const uniqueDirs = [
    ...new Set(directories.map((dir) => normalizePackageDirectory(dir, worktree))),
  ];
  const stateBefore = readState(worktree);
  const commitBefore = cleanHead(worktree);

  const discovered = await discoverPackageSuites({
    worktree,
    directories: uniqueDirs,
    ...(options?.discoverConfiguredTests
      ? { discoverConfiguredTests: options.discoverConfiguredTests }
      : {}),
  });

  // Revalidate clean HEAD, sync base, and recorded step 7a coverage after async Vitest discovery
  // and classify all coverage fields against this single final validated snapshot.
  const stateAfter = readState(worktree);
  const commitAfter = cleanHead(worktree);
  let invalidReason = checkedCoverageInvalidReason(stateAfter, commitAfter);
  if (
    invalidReason === undefined &&
    (commitAfter !== commitBefore || stateAfter.base !== stateBefore.base)
  ) {
    invalidReason = `Checkout or sync base changed during suite discovery (${commitBefore.slice(0, 12)} -> ${commitAfter.slice(0, 12)}).`;
  }
  const recordValid = invalidReason === undefined;
  const packages = classifyPackageSuiteCoverage(discovered, {
    checkedTests: stateAfter.checked?.tests,
    recordValid,
  });

  const toRun = packages.filter((entry) => !entry.covered).map((entry) => entry.directory);
  const defaultTimeout = toRun.includes("apps/server")
    ? SERVER_SUITE_TIMEOUT_SECONDS
    : DEFAULT_SUITE_TIMEOUT_SECONDS;
  return {
    commit: commitAfter,
    base: stateAfter.base,
    recordValid,
    ...(invalidReason === undefined ? {} : { invalidReason }),
    packages,
    toRun,
    args:
      toRun.length > 0
        ? ["run", "check:changed", ...toRun.flatMap((directory) => ["--suites", directory])]
        : [],
    env: checkStepEnv(stateAfter, env, defaultTimeout),
  };
}

/** A commit's lockfile, or empty text when that commit has none. */
function lockfileAt(worktree: string, commit: string): string {
  if (gitOrThrow(worktree, "ls-tree", commit, "--", LOCKFILE) === "") return "";
  return gitBytesOrThrow(worktree, "cat-file", "blob", `${commit}:${LOCKFILE}`).toString("utf8");
}

function importerRenames(worktree: string, parent: string) {
  const renamed = gitPaths(
    gitBytesOrThrow(
      worktree,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      "--diff-filter=R",
      "--name-status",
      "-z",
      parent,
      "--",
      ":(glob)**/package.json",
    ),
  );
  const paths = new Map<string, string>();
  for (let i = 0; i + 2 < renamed.length; i += 3) {
    paths.set(NodePath.posix.dirname(renamed[i + 1]!), NodePath.posix.dirname(renamed[i + 2]!));
  }
  return paths;
}

/**
 * The working tree's lockfile against both parents of a merge: the one in progress, HEAD when HEAD
 * is the merge, or `merge` (a resumed branch's upstream merge, with commits on top). Step 4 of the
 * sync keeps git's merged lockfile and accounts for every entry.
 */
export function lockfileCheck(
  worktree: string,
  merge?: string,
  allowances?: ReadonlyArray<RollbackAllowance>,
): ReturnType<typeof accountLockfile> & {
  readonly ours: string;
  readonly theirs: string;
  readonly mergeBase: string;
} {
  const merging =
    merge === undefined ? git(worktree, "rev-parse", "-q", "--verify", "MERGE_HEAD") : undefined;
  const commit = merge ?? "HEAD";
  if (
    !merging?.ok &&
    !git(worktree, "rev-parse", "-q", "--verify", "--end-of-options", `${commit}^2`).ok
  ) {
    throw new Error(
      merge === undefined
        ? "Run lockfile while a merge is in progress or while HEAD is its merge commit."
        : `${merge} is not a merge commit.`,
    );
  }
  const ours = gitOrThrow(
    worktree,
    "rev-parse",
    "--verify",
    "--end-of-options",
    merging?.ok ? "HEAD" : `${commit}^1`,
  );
  const theirs = merging?.ok
    ? merging.stdout
    : gitOrThrow(worktree, "rev-parse", "--verify", "--end-of-options", `${commit}^2`);
  const mergeBase = gitOrThrow(worktree, "merge-base", ours, theirs);
  const resultPath = NodePath.join(worktree, LOCKFILE);
  if (!NodeFS.lstatSync(resultPath).isFile())
    throw new Error(`${LOCKFILE} must be a regular file.`);
  const result = NodeFS.readFileSync(resultPath, "utf8");
  if (result.trim() === "") throw new Error(`${LOCKFILE} is empty.`);
  return {
    ours,
    theirs,
    mergeBase,
    ...accountLockfile(
      {
        mergeBase: lockfileAt(worktree, mergeBase),
        ours: lockfileAt(worktree, ours),
        theirs: lockfileAt(worktree, theirs),
        result,
      },
      allowances,
      { ours: importerRenames(worktree, ours), theirs: importerRenames(worktree, theirs) },
    ),
  };
}

/**
 * `git merge-tree --write-tree --name-only -z` output: the tree, each conflicted path, an empty
 * field, then each message as `<count>`, that many paths, its type and its text. Conflicts are the
 * listed paths and every path a CONFLICT message names.
 */
function parseMergeTree(output: Buffer) {
  const fields = gitPaths(output);
  const field = (index: number) => fields[index] ?? "";
  const conflicts = new Set<string>();
  let index = 1;
  for (; field(index) !== ""; index += 1) conflicts.add(field(index));
  for (index += 1; field(index) !== "";) {
    const count = Number(field(index));
    // A conflict without stages, such as a directory rename split, shows only in its CONFLICT message.
    if (field(index + 1 + count).startsWith("CONFLICT")) {
      for (const path of fields.slice(index + 1, index + 1 + count)) conflicts.add(path);
    }
    index += count + 3;
  }
  return { tree: field(0), conflicts: [...conflicts] };
}

/** What merging `theirs` into `ours` would make, away from the checkout: the tree and the conflicts. */
function mergeTree(worktree: string, ours: string, theirs: string) {
  const merged = runGit(worktree, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "-z",
    ours,
    theirs,
  ]);
  if (merged.status !== 0 && merged.status !== 1) {
    throw new Error(`git merge-tree failed: ${merged.stderr}`);
  }
  const parsed = parseMergeTree(merged.stdout);
  if (parsed.conflicts.length > 0 !== (merged.status === 1)) {
    throw new Error(
      `git merge-tree exited ${merged.status} with ${parsed.conflicts.length} conflicts.`,
    );
  }
  return parsed;
}

/**
 * Main merged into the checked commit away from the checkout: the merge commit, the checked commit
 * when it holds main already, or null when Git leaves anything to decide.
 */
function mergeMain(
  worktree: string,
  checked: string,
  main: string,
): { readonly commit: string | null; readonly conflicts: ReadonlyArray<string> } {
  if (git(worktree, "merge-base", "--is-ancestor", main, checked).ok) {
    return { commit: checked, conflicts: [] };
  }
  const { tree, conflicts } = mergeTree(worktree, checked, main);
  if (conflicts.length > 0) return { commit: null, conflicts };
  const commit = gitOrThrow(
    worktree,
    "commit-tree",
    tree,
    "-p",
    checked,
    "-p",
    main,
    "-m",
    MAIN_MERGE_MESSAGE,
  );
  return { commit, conflicts };
}

/** True when the fetched main already holds `candidate`, the commit this run would push. */
function holdsCandidate(worktree: string, candidate: string): boolean {
  return git(worktree, "merge-base", "--is-ancestor", candidate, "origin/main").ok;
}

/**
 * Pushes the commit step 7a passed for to main when that is a fast-forward of the base it was checked
 * against. When main moved, merges it into that commit once and returns the merge, for the sync to
 * fast-forward to and check again, holding instead when the merge conflicts or the run is out of
 * merges or time. It moves no branch or checkout; landing or holding releases the sync lease.
 */
export async function land(
  worktree: string,
  now: Date,
  push: (options: Parameters<typeof pushChecked>[0]) => boolean | Promise<boolean> = pushChecked,
  report: (text: string) => void = (text) => process.stderr.write(`${text}\n`),
): Promise<SyncResult> {
  const state = readState(worktree);
  const hold = (reason: "conflicts" | "merge-limit" | "time-limit", from = state): SyncResult =>
    releasing(worktree, { status: "hold", reason, conflicts: allConflicts(from) });
  const checked = checkedCommit(state);
  gitOrThrow(worktree, "fetch", "-q", "origin");
  // A push whose reply was lost, or one cut by the time limit, may have landed.
  if (checked !== null && holdsCandidate(worktree, checked)) {
    return releasing(worktree, { status: "landed", commit: checked });
  }
  if (outOfTime(state, now)) return hold("time-limit");
  // The push below waits for main's turn, so the lease starts its whole TTL again first.
  const renewal = keepLease(worktree, now);
  if (renewal?.held === false) {
    report(`upstream-sync: the sync lease was not renewed: ${renewal.reason}`);
  }
  // As `check` required: a change beside the commit would not land with it.
  let head = cleanHead(worktree);
  if (checked === null || head !== checked) return { status: "unchecked", head, checked };
  const landed = { status: "landed", commit: checked } as const;
  let main = gitOrThrow(worktree, "rev-parse", "origin/main");
  let failure: Extract<SyncResult, { status: "push-failed" | "review-failed" }> | null = null;
  if (main === state.base) {
    try {
      // Main refuses a push from anyone who does not hold its landing turn (.github/scripts/landing-turn.cjs).
      const releaseConfirmed = await push({ cwd: worktree, remote: "origin", head: checked });
      return releasing(
        worktree,
        releaseConfirmed ? landed : { ...landed, releaseConfirmed: false },
      );
    } catch (error) {
      // Origin decides: a push whose reply was lost may have landed, and one git refused may mean main moved.
      failure =
        error instanceof ReviewRefused
          ? { ...error.result, detail: error.message }
          : { status: "push-failed", detail: errorText(error) };
    }
    gitOrThrow(worktree, "fetch", "-q", "origin");
    if (holdsCandidate(worktree, checked)) return releasing(worktree, landed);
    main = gitOrThrow(worktree, "rev-parse", "origin/main");
  }
  if (failure !== null) {
    // The push stops when its checkout leaves the commit, which says nothing about main.
    head = gitOrThrow(worktree, "rev-parse", "HEAD");
    if (head !== checked) return { status: "unchecked", head, checked };
    if (main === state.base) return failure;
  }
  if (state.attempts.length >= MAX_MERGES) return hold("merge-limit");
  const merged = mergeMain(worktree, checked, main);
  const attempt: MergeAttempt = {
    kind: "main",
    commit: main,
    at: now.toISOString(),
    conflicts: merged.conflicts,
  };
  if (merged.commit === null) {
    const next = { ...state, attempts: [...state.attempts, attempt] };
    writeState(worktree, next);
    return hold("conflicts", next);
  }
  const merge = merged.commit;
  writeState(worktree, {
    ...state,
    base: main,
    attempts: [...state.attempts, { ...attempt, merge }],
  });
  return { status: "verify", base: main, commit: merge };
}
