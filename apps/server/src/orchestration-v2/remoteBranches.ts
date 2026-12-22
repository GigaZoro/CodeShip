import { GitCommandError } from "@t3tools/contracts/git";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { parseRemoteNamesInGitOrder } from "../git/remoteRefs.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isLostConnection } from "../vcs/GitVcsDriverCore.ts";

type Driver = GitVcsDriver.GitVcsDriver["Service"];

// Both caps can only hide a copy, which keeps the work in view.
const REMOTES_ASKED = 4;
const TRACKED_BRANCHES_ASKED = 16;
// Once a look has taken this long it starts no further fetch, and its answer stays open.
const LOOK_FETCHES_FOR_MS = 2 * 60_000;
// A remote that gave no answer is left alone this long, so idle chats do not each wait for it.
const SILENT_REMOTE_REST_MS = 10 * 60_000;
// Git has many words for a remote that never answers, so any failure this slow counts as silence.
const SILENT_AFTER_MS = 10_000;

// A changed wall clock must neither stretch nor cut these waits.
const monotonicMillis = Clock.monotonicTimeNanos.pipe(Effect.map((ns) => Number(ns / 1_000_000n)));

/** When each silent remote is asked again, by repository and remote name. */
const silentUntilMs = new Map<string, number>();

// git check-ref-format's rules for a branch, so a recorded name cannot act as revision syntax, a
// ref pattern or an option, any of which could resolve to a commit that did land.
export const isBranchName = (name: string) =>
  name.length > 0 &&
  name !== "@" &&
  !name.startsWith("-") &&
  !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock$|\.lock\/|^\.|\/\./.test(name);

export const isCommit = (tip: string) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tip);

interface RemoteOfRepository {
  readonly cwd: string;
  readonly remoteName: string;
}

/** Runs a command against a remote, unless the remote gave no answer a moment ago. */
const askRemote = Effect.fnUntraced(function* <A>(
  driver: Driver,
  { cwd, remoteName }: RemoteOfRepository,
  ask: Effect.Effect<A, GitCommandError>,
) {
  // Every checkout of a repository has the same remotes.
  const remoteKey = driver
    .execute({
      operation: "askRemote.repository",
      cwd,
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    })
    .pipe(Effect.map(({ stdout }) => `${stdout.trim()}\0${remoteName}`));
  const nowMs = yield* monotonicMillis;
  for (const [key, untilMs] of silentUntilMs) if (untilMs <= nowMs) silentUntilMs.delete(key);
  if (silentUntilMs.size > 0 && silentUntilMs.has(yield* remoteKey)) {
    return yield* new GitCommandError({
      operation: "askRemote",
      command: "git",
      cwd,
      reason: "remote_unreachable",
      detail: "The remote gave no answer a moment ago.",
    });
  }
  const askedAtMs = yield* monotonicMillis;
  return yield* ask.pipe(
    Effect.tapError((error) =>
      Effect.gen(function* () {
        const failedAtMs = yield* monotonicMillis;
        if (!isLostConnection(error) && failedAtMs - askedAtMs < SILENT_AFTER_MS) return;
        silentUntilMs.set(yield* remoteKey, failedAtMs + SILENT_REMOTE_REST_MS);
        // Without a key the remote is only asked again; the first failure is the one to report.
      }).pipe(Effect.ignore),
    ),
  );
});

/** Fetches one branch of a remote into its remote-tracking ref. */
export const refreshRemoteBranch = (
  driver: Driver,
  input: RemoteOfRepository & { readonly remoteBranch: string },
): Effect.Effect<void, GitCommandError> =>
  askRemote(driver, input, driver.fetchRemoteTrackingBranch(input));

/** What a remote answers right now, whatever this repository last fetched from it. */
export interface RemoteBranches {
  readonly defaultBranch: string | undefined;
  readonly defaultTip: string | undefined;
  /** The tip of each asked branch the remote has, by branch name. */
  readonly tips: ReadonlyMap<string, string>;
}

/** Reads a remote's default branch and the named branches. */
export const readRemoteBranches = Effect.fn("readRemoteBranches")(function* (
  driver: Driver,
  input: RemoteOfRepository & { readonly branches: Iterable<string> },
): Effect.fn.Return<RemoteBranches, GitCommandError> {
  const refs = new Map([...input.branches].map((branch) => [`refs/heads/${branch}`, branch]));
  const { stdout, stdoutTruncated } = yield* askRemote(
    driver,
    input,
    driver.executeRemote({
      operation: "readRemoteBranches",
      cwd: input.cwd,
      args: ["ls-remote", "--symref", "--", input.remoteName, "HEAD", ...refs.keys()],
      fallbackErrorDetail: "Listing the remote branches failed.",
    }),
  );
  if (stdoutTruncated) {
    return yield* new GitCommandError({
      operation: "readRemoteBranches",
      command: "git ls-remote",
      cwd: input.cwd,
      detail: "The remote's branch list was cut off.",
    });
  }
  const tips = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const [tip, ref] = line.split("\t");
    // A pattern also matches a longer ref that ends in it, so only the exact name counts.
    const branch = ref === undefined ? undefined : refs.get(ref);
    if (tip && branch !== undefined) tips.set(branch, tip);
  }
  return {
    defaultBranch: /^ref: refs\/heads\/(\S+)\tHEAD\r?$/mu.exec(stdout)?.[1],
    defaultTip: /^([0-9a-f]+)\tHEAD\r?$/mu.exec(stdout)?.[1],
    tips,
  };
});

// A verdict about a commit comes from the objects themselves: no replacement stands in for one, and
// a partial clone fetches none on demand.
const COMMIT_EVIDENCE_ENV = {
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
};

/** Whether `tip` contains `commit`. Fails when Git cannot tell, as for a tip it does not have. */
export const isAncestor = (
  driver: Driver,
  input: { readonly cwd: string; readonly commit: string; readonly tip: string },
): Effect.Effect<boolean, GitCommandError> =>
  driver
    .execute({
      operation: "isAncestor",
      cwd: input.cwd,
      args: ["merge-base", "--is-ancestor", input.commit, input.tip],
      env: COMMIT_EVIDENCE_ENV,
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.flatMap(({ exitCode }) =>
        exitCode === 0 || exitCode === 1
          ? Effect.succeed(exitCode === 0)
          : Effect.fail(
              new GitCommandError({
                operation: "isAncestor",
                command: "git merge-base",
                cwd: input.cwd,
                detail: "Git could not compare the commits.",
                ...(exitCode === null ? {} : { exitCode }),
              }),
            ),
      ),
    );

/**
 * Whether a branch of a remote holds a commit now. "unknown" when none is known to and one could
 * not be asked, so a caller never reads a failed check as an answer.
 */
export type RemoteCopy =
  | { readonly status: "found" }
  | { readonly status: "none" }
  | { readonly status: "unknown"; readonly detail: string };

export interface RemoteCopyInput {
  readonly cwd: string;
  readonly commit: string;
  /** The branch the commit belongs to, asked for by name also when nothing here tracks it. */
  readonly branch: string | null;
}

/** The branches this repository last saw holding the commit on a remote. */
const trackedBranches = Effect.fnUntraced(function* (
  driver: Driver,
  { cwd, commit }: RemoteCopyInput,
  remoteName: string,
) {
  const prefix = `refs/remotes/${remoteName}/`;
  const { stdout } = yield* driver.execute({
    operation: "findRemoteCopy.tracked",
    cwd,
    args: [
      "for-each-ref",
      `--count=${TRACKED_BRANCHES_ASKED}`,
      `--contains=${commit}`,
      "--format=%(refname)",
      prefix,
    ],
    env: COMMIT_EVIDENCE_ENV,
  });
  return stdout
    .split(/\r?\n/)
    .filter((ref) => ref.startsWith(prefix))
    .map((ref) => ref.slice(prefix.length))
    .filter((branch) => branch !== "HEAD" && isBranchName(branch));
});

const remoteHolds = Effect.fnUntraced(function* (
  driver: Driver,
  input: RemoteCopyInput,
  remoteName: string,
  tracked: ReadonlyArray<string>,
  fetchesUntilMs: number,
) {
  const { cwd, commit, branch } = input;
  const named = branch !== null && isBranchName(branch) ? [branch] : [];
  const asked = new Set([...tracked, ...named]);
  const remote = yield* readRemoteBranches(driver, { cwd, remoteName, branches: asked });
  const candidates = new Map(
    [...asked].flatMap((name) => {
      const tip = remote.tips.get(name);
      return tip === undefined ? [] : [[name, tip] as const];
    }),
  );
  // Delivered work is on the default branch, under whatever name it was written.
  if (remote.defaultBranch !== undefined && remote.defaultTip !== undefined) {
    candidates.set(remote.defaultBranch, remote.defaultTip);
  }
  // Every answer this repository can give comes before a fetch, so one that fails hides no copy.
  if ([...candidates.values()].includes(commit)) return true;
  const moved: Array<{ remoteBranch: string; contains: Effect.Effect<boolean, GitCommandError> }> =
    [];
  for (const [remoteBranch, tip] of candidates) {
    if (!isBranchName(remoteBranch) || !isCommit(tip)) continue;
    const contains = isAncestor(driver, { cwd, commit, tip });
    const holds = yield* Effect.result(contains);
    // The branch moved to a commit that was not fetched yet.
    if (holds._tag === "Failure") moved.push({ remoteBranch, contains });
    else if (holds.success) return true;
  }
  let failure: GitCommandError | null = null;
  for (const { remoteBranch, contains } of moved) {
    if ((yield* monotonicMillis) >= fetchesUntilMs) {
      failure ??= new GitCommandError({
        operation: "findRemoteCopy",
        command: "git fetch",
        cwd,
        reason: "timed_out",
        detail: "Looking for a copy took too long.",
      });
      break;
    }
    const holds = yield* refreshRemoteBranch(driver, { cwd, remoteName, remoteBranch }).pipe(
      Effect.andThen(contains),
      Effect.result,
    );
    if (holds._tag === "Failure") failure ??= holds.failure;
    else if (holds.success) return true;
  }
  if (failure !== null) return yield* failure;
  return false;
});

/**
 * Looks for a copy of a commit outside this machine. Remote-tracking refs only say where to look:
 * the branch may have been deleted since, so the remote itself is asked. It writes nothing there.
 */
export const findRemoteCopy = Effect.fn("findRemoteCopy")(
  function* (driver: Driver, input: RemoteCopyInput) {
    const { cwd } = input;
    const listed = yield* driver
      .execute({ operation: "findRemoteCopy.remotes", cwd, args: ["remote"] })
      .pipe(Effect.result);
    if (listed._tag === "Failure") {
      return { status: "unknown", detail: "listing the remotes failed" } satisfies RemoteCopy;
    }
    const names = parseRemoteNamesInGitOrder(listed.success.stdout).toSorted(
      (a, b) => Number(b === "origin") - Number(a === "origin"),
    );
    const fetchesUntilMs = (yield* monotonicMillis) + LOOK_FETCHES_FOR_MS;
    let failure: GitCommandError | null = null;
    for (const [index, remoteName] of names.slice(0, REMOTES_ASKED).entries()) {
      const holds = yield* trackedBranches(driver, input, remoteName).pipe(
        Effect.flatMap((tracked) =>
          // Another remote is asked only about a copy seen there, so none is fetched from in vain.
          index > 0 && tracked.length === 0
            ? Effect.succeed(false)
            : remoteHolds(driver, input, remoteName, tracked, fetchesUntilMs),
        ),
        Effect.result,
      );
      if (holds._tag === "Failure") failure ??= holds.failure;
      else if (holds.success) return { status: "found" } satisfies RemoteCopy;
    }
    if (failure === null) return { status: "none" } satisfies RemoteCopy;
    // The reason is one of a fixed set; what Git printed may hold credentials.
    const reason = failure.reason === undefined ? "" : ` (${failure.reason})`;
    return { status: "unknown", detail: `reading a remote failed${reason}` } satisfies RemoteCopy;
  },
  Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
);
