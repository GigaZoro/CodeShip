/**
 * Measures an upstream merge before anyone starts it: `git merge-tree` in memory, with no worktree. Git runs in a
 * repository of its own that only borrows this one's objects, so nothing it does can reach the refs, index, files,
 * settings or objects here.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { GIT_CALL_TIMEOUT_MS, REAL_HISTORY_ENV } from "../../.github/scripts/git-history.cjs";
import { gitPaths } from "./cached-tests.ts";

export const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
const [, UPSTREAM_OWNER = "", UPSTREAM_NAME = ""] =
  /github\.com\/([^/]+)\/([^/]+)\.git$/.exec(UPSTREAM_URL) ?? [];
const UPSTREAM_REPOSITORY = `${UPSTREAM_OWNER}/${UPSTREAM_NAME}`;

/** Upstream reverts a bad change within hours, so a commit this old that nobody reverted has settled. */
const SETTLE_MS = 6 * 60 * 60 * 1000;
/** A commit that moves this many files breaks the rename detection of a merge that spans it. */
const MASS_MOVE_FILES = 10;
const SPLIT_PARTS = 3;
const CODE_FILE = /\.[cm]?[jt]sx?$/;
/** GitHub refuses a larger GraphQL query over commits with checks. */
const CHECKS_PER_QUERY = 50;
/** How many commits the search for an anchor asks GitHub about at a time: about a day of upstream's. */
const ANCHOR_PAGE = 300;
/** A partial clone fails instead of fetching what it lacks into the repository. Git before 2.45 knows only the second. */
const NO_FETCH_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };

export class UpstreamProbeError extends Schema.TaggedError<UpstreamProbeError>()(
  "UpstreamProbeError",
  { step: Schema.String, exitCode: Schema.NullOr(Schema.Int), cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.step} failed${this.exitCode === null ? "" : ` with exit code ${this.exitCode}`}`;
  }
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface MergeProbe {
  readonly tree: string;
  readonly conflicts: ReadonlyArray<string>;
  /** The paths each conflict names: a file above and what took part, such as its old name. */
  readonly conflictPaths: ReadonlyArray<ReadonlyArray<string>>;
}

/**
 * The output of `git merge-tree --stdin --messages --name-only` for `count` merges. Its exit status is 0 whatever they
 * do. Every field ends with a NUL: each merge's own status, where 1 is clean and 0 has conflicts (the reverse of an exit
 * status), its tree, its conflicted files and an empty field, then its messages and an empty field. A message is the
 * number of paths it names, those paths, its type and its text.
 */
export function parseMergeTrees(output: Uint8Array, count: number): ReadonlyArray<MergeProbe> {
  const fields = gitPaths(output);
  const merges: Array<MergeProbe> = [];
  let index = 0;
  const refuse = (problem: string): never => {
    throw new Error(`merge ${merges.length + 1} of ${count} ${problem}`);
  };
  // The last field is what follows the last NUL, so it is never a whole one.
  const next = () => (index < fields.length - 1 ? fields[index++]! : refuse("is cut off"));
  const filled = () => next() || refuse("has a message with an empty field");
  while (merges.length < count) {
    const status = next();
    if (status !== "0" && status !== "1") refuse(`has status "${status}", not 0 or 1`);
    const tree = next();
    if (!OBJECT_ID.test(tree)) refuse("has no tree");
    const conflicts = new Set<string>();
    const conflictPaths: Array<ReadonlyArray<string>> = [];
    for (let file = next(); file !== ""; file = next()) conflicts.add(file);
    for (let size = next(); size !== ""; size = next()) {
      if (!/^[1-9]\d{0,5}$/.test(size)) refuse("has a message without a number of paths");
      const paths = Array.from({ length: Number(size) }, filled);
      const type = filled();
      filled();
      if (!type.startsWith("CONFLICT")) continue;
      conflictPaths.push(paths);
      // Git lists a conflicted file above. A conflict without one, such as a renamed folder whose files went to several
      // places, shows only in its message.
      if (!paths.some((path) => conflicts.has(path))) paths.forEach((path) => conflicts.add(path));
    }
    if (conflicts.size > 0 !== (status === "0")) {
      refuse(`has status ${status} with ${conflicts.size} conflicts`);
    }
    merges.push({ tree, conflicts: [...conflicts], conflictPaths });
  }
  if (index !== fields.length - 1 || fields[index] !== "") {
    throw new Error(`more output follows the ${count} merges`);
  }
  return merges;
}

interface GitFolder {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * A repository's objects opened for probing. The probe knows commits by their hash alone, so a ref that moves during a
 * run changes nothing. `checks` keeps GitHub's answer on each commit, so one run never holds two.
 */
export interface UpstreamProbe extends GitFolder {
  readonly checks: Map<string, UpstreamCommit["checks"]>;
}

const collectBytes = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

const run = Effect.fn("upstreamProbe.run")(function* (
  { cwd, env }: GitFolder,
  command: "git" | "gh",
  args: ReadonlyArray<string>,
  stdin = "",
) {
  // The first argument that is neither an option nor an option's `key=value`.
  const step = `${command} ${args.find((arg) => !/^-|=/.test(arg)) ?? ""}`;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Those of a Git hook, for one, lead to the repository it runs for, and others write a trace.
  const inherited = Object.keys(yield* HostProcess.Environment).filter((name) =>
    /^GIT_/i.test(name),
  );
  const { stdout, stderr, exitCode } = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd,
          env: {
            ...Object.fromEntries(inherited.map((name) => [name, undefined])),
            ...env,
            ...REAL_HISTORY_ENV,
            ...NO_FETCH_ENV,
          },
          extendEnv: true,
          stdin: Stream.succeed(Buffer.from(stdin)),
          forceKillAfter: "5 seconds",
        }),
      );
      return yield* Effect.all(
        {
          stdout: collectBytes(handle.stdout),
          stderr: collectBytes(handle.stderr),
          exitCode: handle.exitCode,
        },
        { concurrency: "unbounded" },
      );
    }),
  ).pipe(
    Effect.timeout(GIT_CALL_TIMEOUT_MS),
    Effect.mapError((cause) => new UpstreamProbeError({ step, exitCode: null, cause })),
  );
  if (exitCode !== 0) {
    const cause = new Error(stderr.toString().trim());
    return yield* new UpstreamProbeError({ step, exitCode, cause });
  }
  return stdout;
});

export const probeGit = (probe: GitFolder, args: ReadonlyArray<string>, stdin?: string) =>
  run(probe, "git", args, stdin);

export const probeGitLines = (probe: GitFolder, args: ReadonlyArray<string>) =>
  probeGit(probe, args).pipe(Effect.map((output) => output.toString().split("\n").filter(Boolean)));

/** The commits that `names`, such as `refs/remotes/origin/main`, stand for in `repository`. */
export const resolveCommits = (repository: string, names: ReadonlyArray<string>) =>
  probeGitLines({ cwd: repository, env: {} }, [
    "rev-parse",
    ...names.map((name) => `${name}^{commit}`),
  ]);

export const openUpstreamProbe = Effect.fn("upstreamProbe.open")(function* (repository: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [objects = "", objectFormat = ""] = yield* probeGitLines({ cwd: repository, env: {} }, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
    "--show-object-format",
  ]);
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-upstream-probe-" });
  const gitDirectory = path.join(cwd, "probe.git");
  const env = {
    // Settings such as `merge.renames` and attributes such as `-diff` would change what is measured, and a merge driver
    // could run anything.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.attributesFile",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_DIR: gitDirectory,
  };
  yield* probeGit({ cwd, env }, [
    "init",
    "--quiet",
    "--bare",
    "--template=",
    `--object-format=${objectFormat}`,
    gitDirectory,
  ]);
  const alternates = path.join(gitDirectory, "objects/info/alternates");
  yield* fs.makeDirectory(path.dirname(alternates), { recursive: true });
  yield* fs.writeFileString(alternates, `${objects}\n`);
  return { cwd, env, checks: new Map() } satisfies UpstreamProbe;
});

/** What merging each `theirs` into its `ours` would make. */
export const probeMerges = Effect.fn("upstreamProbe.probeMerges")(function* (
  probe: UpstreamProbe,
  pairs: ReadonlyArray<{ readonly ours: string; readonly theirs: string }>,
) {
  const output = yield* probeGit(
    probe,
    ["merge-tree", "--stdin", "--messages", "--name-only"],
    pairs.map(({ ours, theirs }) => `${ours} ${theirs}\n`).join(""),
  );
  return yield* Effect.try({
    try: () => parseMergeTrees(output, pairs.length),
    catch: (cause) => new UpstreamProbeError({ step: "git merge-tree", exitCode: null, cause }),
  });
});

/** The files that conflict when `upstreamCommit` is merged into `base`. */
export const conflictFilesAt = (probe: UpstreamProbe, upstreamCommit: string, base: string) =>
  probeMerges(probe, [{ ours: base, theirs: upstreamCommit }]).pipe(
    Effect.map(([merge]) => merge?.conflicts ?? []),
  );

/** Upstream's first-parent commits that `base` lacks, oldest first: the order tranches take them in. */
export const pendingUpstreamCommits = (probe: UpstreamProbe, base: string, upstream: string) =>
  probeGitLines(probe, ["rev-list", "--first-parent", "--reverse", `${base}..${upstream}`]);

/**
 * How many of `count` commits to take for at most `budget` conflicts, or 0 when the first one alone passes it. A later
 * commit can undo a conflict, so counts are not monotonic: the answer is under budget, not always the furthest that is.
 */
export const bisectUnderBudget = Effect.fn("upstreamProbe.bisectUnderBudget")(function* <E, R>(
  count: number,
  budget: number,
  conflictsAfter: (commits: number) => Effect.Effect<number, E, R>,
) {
  if (count === 0 || (yield* conflictsAfter(count)) <= budget) return count;
  let under = 0;
  let over = count;
  while (over - under > 1) {
    const middle = Math.floor((under + over) / 2);
    if ((yield* conflictsAfter(middle)) <= budget) under = middle;
    else over = middle;
  }
  return under;
});

/**
 * The files that conflict when all of `pending` is merged into `base`, and a `point`: one of those commits that merges
 * with at most `budgetFiles` conflicted files, or null when none was found.
 */
export const furthestPointUnderBudget = Effect.fn("upstreamProbe.furthestPointUnderBudget")(
  function* (
    probe: UpstreamProbe,
    base: string,
    pending: ReadonlyArray<string>,
    budgetFiles: number,
  ) {
    const conflicts = new Map<number, ReadonlyArray<string>>();
    const commits = yield* bisectUnderBudget(pending.length, budgetFiles, (index) =>
      conflictFilesAt(probe, pending[index - 1]!, base).pipe(
        Effect.tap((files) => Effect.sync(() => conflicts.set(index, files))),
        Effect.map((files) => files.length),
      ),
    );
    const point =
      commits === 0
        ? null
        : { commit: pending[commits - 1]!, commits, conflicts: conflicts.get(commits)! };
    // The bisection measures the whole first.
    return { allConflicts: conflicts.get(pending.length) ?? [], point };
  },
);

export interface StructuralCommit {
  readonly sha: string;
  readonly subject: string;
  readonly renamed: number;
  readonly added: number;
  readonly deleted: number;
  /** Files whose code moved to at least SPLIT_PARTS new files named after them. */
  readonly split: ReadonlyArray<string>;
}

/** `ChatView.tsx` split into `ChatView/Header.tsx`, `ChatView.logic.ts` or `ChatViewHeader.tsx`. */
function splitFiles(changed: ReadonlyArray<string>, added: ReadonlyArray<string>) {
  const parts = new Map<string, number>();
  const code = (files: ReadonlyArray<string>) => files.filter((file) => CODE_FILE.test(file));
  const stemOf = (file: string) => file.replace(CODE_FILE, "");
  const stems = new Set(code(changed).map(stemOf));
  for (const file of code(added)) {
    for (let end = file.length - 1; end > 0; end -= 1) {
      if (!/[/.\-_A-Z]/.test(file[end]!)) continue;
      const stem = file.slice(0, end);
      if (!stems.has(stem)) continue;
      parts.set(stem, (parts.get(stem) ?? 0) + 1);
      break;
    }
  }
  return code(changed).filter((file) => (parts.get(stemOf(file)) ?? 0) >= SPLIT_PARTS);
}

const COMMIT_HEADER = /^((?:[0-9a-f]{40}|[0-9a-f]{64}))\x1f(.*)$/s;

/**
 * `git log -z -M --name-status --format=%H%x1f%s`, kept to the commits that move or split files in bulk. Every field
 * ends with a NUL. A name can hold any other character, so only its place after a status tells it from a header.
 */
export function parseStructuralCommits(output: Uint8Array): ReadonlyArray<StructuralCommit> {
  const found: Array<StructuralCommit> = [];
  const fields = gitPaths(output).slice(0, -1);
  for (let index = 0; index < fields.length;) {
    const [, sha = "", subject = ""] = COMMIT_HEADER.exec(fields[index++]!) ?? [];
    const paths: Record<string, Array<string>> = { A: [], D: [], M: [], from: [], to: [] };
    while (index < fields.length && !COMMIT_HEADER.test(fields[index]!)) {
      const status = fields[index]!.trim().charAt(0);
      if (status === "R") {
        paths.from!.push(fields[index + 1]!);
        paths.to!.push(fields[index + 2]!);
        index += 3;
      } else {
        paths[status]?.push(fields[index + 1]!);
        index += 2;
      }
    }
    const { A: added = [], D: deleted = [], M: modified = [], from = [], to = [] } = paths;
    // Git can show one part of a split file as that file renamed.
    const split = splitFiles([...deleted, ...modified, ...from], [...added, ...to]);
    // A file rewritten as it moves shows as deleted and added, not as renamed.
    const moved = to.length + Math.min(added.length, deleted.length);
    if (moved < MASS_MOVE_FILES && split.length === 0) continue;
    found.push({
      sha,
      subject,
      renamed: to.length,
      added: added.length,
      deleted: deleted.length,
      split,
    });
  }
  return found;
}

/** The commits in `range` that rename, move or split files in bulk: each needs a tranche of its own. */
export const structuralCommits = (probe: UpstreamProbe, range: string) =>
  probeGit(probe, [
    "log",
    "--first-parent",
    "--diff-merges=first-parent",
    "-z",
    "-M",
    "--diff-filter=ADMR",
    "--name-status",
    "--format=%H%x1f%s",
    range,
  ]).pipe(Effect.map(parseStructuralCommits));

export interface UpstreamCommit {
  readonly sha: string;
  readonly committedAt: number;
  readonly message: string;
  readonly checks: "green" | "failed" | "pending" | "none";
}

const CHECKS_BY_STATE = {
  SUCCESS: "green",
  FAILURE: "failed",
  ERROR: "failed",
  PENDING: "pending",
  EXPECTED: "pending",
} as const;

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Struct({
        repository: Schema.Record(
          Schema.String,
          Schema.Struct({
            oid: Schema.String,
            statusCheckRollup: Schema.NullOr(
              Schema.Struct({
                state: Schema.Literals(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"]),
              }),
            ),
          }),
        ),
      }),
    }),
  ),
);

const checksOf = Effect.fn("upstreamProbe.checksOf")(function* (
  probe: UpstreamProbe,
  shas: ReadonlyArray<string>,
) {
  const commits = shas
    .map(
      (sha, i) =>
        `c${i}: object(oid: "${sha}") { ... on Commit { oid statusCheckRollup { state } } }`,
    )
    .join("\n");
  const output = yield* run(probe, "gh", [
    "api",
    "graphql",
    "--hostname",
    "github.com",
    "-f",
    `query={ repository(owner: "${UPSTREAM_OWNER}", name: "${UPSTREAM_NAME}") {\n${commits}\n} }`,
  ]);
  const unreadable = (cause: unknown) =>
    new UpstreamProbeError({ step: "gh api", exitCode: null, cause });
  const { data } = yield* decodeChecks(output.toString()).pipe(Effect.mapError(unreadable));
  const answers = Object.values(data.repository);
  // Only GitHub's own null says that a commit has no checks.
  if (answers.length !== shas.length || answers.some(({ oid }, i) => oid !== shas[i])) {
    return yield* unreadable(new Error(`no answer for each of the ${shas.length} commits`));
  }
  return answers.map(({ oid, statusCheckRollup }) => {
    const checks: UpstreamCommit["checks"] =
      statusCheckRollup === null ? "none" : CHECKS_BY_STATE[statusCheckRollup.state];
    return [oid, checks] as const;
  });
});

/** The newest first-parent commits in `range`, newest first, with GitHub's verdict on each. */
export const upstreamCommits = Effect.fn("upstreamProbe.upstreamCommits")(function* (
  probe: UpstreamProbe,
  range: string,
  { limit, skip = 0 }: { readonly limit: number; readonly skip?: number },
) {
  const log = yield* probeGit(probe, [
    "log",
    "--first-parent",
    "-z",
    `--skip=${skip}`,
    `--max-count=${limit}`,
    "--format=%H%x1f%ct%x1f%B",
    range,
  ]);
  const commits = log
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const [sha = "", seconds = "", ...message] = record.split("\x1f");
      return { sha, committedAt: Number(seconds) * 1000, message: message.join("\x1f") };
    });
  const unknown = commits.flatMap(({ sha }) => (probe.checks.has(sha) ? [] : [sha]));
  const queries: Array<ReadonlyArray<string>> = [];
  for (let start = 0; start < unknown.length; start += CHECKS_PER_QUERY) {
    queries.push(unknown.slice(start, start + CHECKS_PER_QUERY));
  }
  const answers = yield* Effect.forEach(queries, (shas) => checksOf(probe, shas), {
    concurrency: 3,
  });
  for (const [sha, checks] of answers.flat()) probe.checks.set(sha, checks);
  return commits.map((commit): UpstreamCommit => ({
    ...commit,
    checks: probe.checks.get(commit.sha)!,
  }));
});

const subjectOf = ({ message }: UpstreamCommit) => message.split("\n", 1)[0]!.trim();
/** A subject without the pull request number that GitHub adds to it. */
const titleOf = (subject: string) => subject.replace(/\s*\(#\d+\)$/, "");
/** A title without a prefix such as `feat(web): `, which a revert can leave out. */
const withoutPrefix = (title: string) => title.replace(/^[a-z]+(?:\([^)]*\))?!?: /i, "");
/** `Revert "<title>"`, `revert: <title>` or `revert(web): <title>`. */
const REVERT_TITLE = /^revert\b(?:\([^)]*\))?!?:? "?(.+?)"?$/i;

/** How the subject of each upstream pull request that `text` names ends. */
const pullRequestSuffixes = (text: string) =>
  Array.from(text.matchAll(/([\w.-]+\/[\w.-]+)?#(\d+)/g)).flatMap(
    ([, repository = UPSTREAM_REPOSITORY, number]) =>
      repository.toLowerCase() === UPSTREAM_REPOSITORY ? [`(#${number})`] : [],
  );

/**
 * The commits a later commit in `commits` (newest first) says it reverts. One that came back stays among them: which one
 * a revert of a revert brings back is not always clear, and the search has other commits to pick. Some of upstream's
 * reverts only describe what they undo, so the commits those revert are missing here.
 */
function revertedCommits(commits: ReadonlyArray<UpstreamCommit>): ReadonlySet<string> {
  const reverted = commits.flatMap((commit, position) => {
    const { message } = commit;
    const subject = subjectOf(commit);
    const shas = Array.from(
      message.matchAll(/This reverts commit ([0-9a-f]{7,40})/g),
      ([, sha = ""]) => sha,
    );
    const references = message.match(/^Reverts (?:[\w.-]+\/[\w.-]+)?#\d.*$/gm) ?? [];
    // Titles repeat, and one without a number does not say which commit it means: then none of them has settled. A
    // revert whose text names its commit means that one alone, also when it is older than `commits`.
    const isNamed = shas.length > 0 || references.length > 0;
    const title = isNamed ? undefined : REVERT_TITLE.exec(titleOf(subject))?.[1];
    // Its own number is among these, and no older commit has that one.
    const suffixes = pullRequestSuffixes(
      [/^revert\b/i.test(subject) ? subject : "", ...references].join("\n"),
    );
    if (shas.length === 0 && suffixes.length === 0 && title === undefined) return [];
    return commits.slice(position + 1).filter((candidate) => {
      const candidateSubject = subjectOf(candidate);
      return (
        shas.some((sha) => candidate.sha.startsWith(sha)) ||
        suffixes.some((suffix) => candidateSubject.endsWith(suffix)) ||
        (title !== undefined && withoutPrefix(titleOf(candidateSubject)) === withoutPrefix(title))
      );
    });
  });
  return new Set(reverted.map(({ sha }) => sha));
}

/**
 * The newest of `commits` (newest first) that is at least 6 hours old, not reverted since, and green. When `isUnchecked`
 * says that upstream has no checks at all, age and no revert decide.
 */
export function anchorAmong(
  commits: ReadonlyArray<UpstreamCommit>,
  now: number,
  isUnchecked: boolean,
): UpstreamCommit | null {
  const reverted = revertedCommits(commits);
  const settled = commits.filter(
    ({ sha, committedAt }) => now - committedAt >= SETTLE_MS && !reverted.has(sha),
  );
  return settled.find(({ checks }) => isUnchecked || checks === "green") ?? null;
}

/**
 * The upstream commit a sync of `base` may merge up to, as `anchorAmong` picks it. `searched` is every candidate it
 * read, newest first: without an anchor, that is all `base` lacks.
 */
export const settledGreenAnchor = Effect.fn("upstreamProbe.settledGreenAnchor")(function* (
  probe: UpstreamProbe,
  base: string,
  upstream: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const searched: Array<UpstreamCommit> = [];
  for (;;) {
    const page = yield* upstreamCommits(probe, `${base}..${upstream}`, {
      limit: ANCHOR_PAGE,
      skip: searched.length,
    });
    searched.push(...page);
    const isAll = page.length < ANCHOR_PAGE;
    const lacksChecks = (commits: ReadonlyArray<UpstreamCommit>) =>
      commits.every(({ checks }) => checks === "none");
    // A few pending commits without checks can be a gap, so the ones before them have a say too.
    const isUnchecked =
      isAll &&
      lacksChecks(searched) &&
      lacksChecks(yield* upstreamCommits(probe, upstream, { limit: ANCHOR_PAGE }));
    const anchor = anchorAmong(searched, now, isUnchecked);
    if (anchor !== null || isAll) return { anchor, searched };
  }
});
