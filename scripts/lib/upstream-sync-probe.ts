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
  /** Those that theirs changed and ours has no version of, under any name: there is nothing of ours to merge. */
  readonly deletedByOurs: ReadonlyArray<string>;
}

/** Makes a merge for each `<ours> <theirs>` line of its input, and prints what `parseMergeTrees` reads. */
export const MERGE_TREES = ["merge-tree", "--stdin", "--messages"];

const CONFLICTED_FILE = /^\d{6} [0-9a-f]+ ([123])\t([^]+)$/;

/**
 * The output of `MERGE_TREES` for `count` merges. Its exit status is 0 whatever they do. Every field ends with a NUL:
 * each merge's own status (1 is clean, 0 has conflicts), its tree, the versions of its conflicted files (stage 1 is the
 * base's, 2 ours, 3 theirs) and an empty field, then its messages (how many paths, those, a type, a text) and another.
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
    const stages = new Map<string, string>();
    for (let entry = next(); entry !== ""; entry = next()) {
      const [, stage = "", file = ""] =
        CONFLICTED_FILE.exec(entry) ?? refuse("lists a file without its stage");
      stages.set(file, (stages.get(file) ?? "") + stage);
    }
    const conflicts = new Set(stages.keys());
    const retyped = new Set<string>();
    for (let size = next(); size !== ""; size = next()) {
      if (!/^[1-9]\d{0,5}$/.test(size)) refuse("has a message without a number of paths");
      const paths = Array.from({ length: Number(size) }, filled);
      const type = filled();
      filled();
      if (!type.startsWith("CONFLICT")) continue;
      // Ours made the file a link, for one: Git lists the link, and the file of the other two under a name it makes up.
      if (type === "CONFLICT (distinct modes)") paths.forEach((path) => retyped.add(path));
      // Git lists a conflicted file above. A conflict without one, such as a renamed folder whose files went to several
      // places, shows only in its message.
      if (!paths.some((path) => conflicts.has(path))) paths.forEach((path) => conflicts.add(path));
    }
    if (conflicts.size > 0 !== (status === "0")) {
      refuse(`has status ${status} with ${conflicts.size} conflicts`);
    }
    const deletedByOurs = [...stages].flatMap(([file, found]) =>
      found === "13" && !retyped.has(file) ? [file] : [],
    );
    merges.push({ tree, conflicts: [...conflicts], deletedByOurs });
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
 * run changes nothing. `checks` keeps GitHub's answer on each commit, so one run never holds two, and `merges` keeps
 * each merge by its line of input, so none is made twice.
 */
export interface UpstreamProbe extends GitFolder {
  readonly checks: Map<string, UpstreamCommit["checks"]>;
  readonly merges: Map<string, MergeProbe>;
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

/**
 * The fields of a `-z` report on commits. What a commit says or names can be in any encoding, and nobody can change it
 * any more, so what is not UTF-8 is replaced. That is fine to count and to show, not to open a file by.
 */
export const probeGitFields = (probe: GitFolder, args: ReadonlyArray<string>) =>
  probeGit(probe, args).pipe(Effect.map((output) => output.toString().split("\0").slice(0, -1)));

/** The commits that `names`, such as `refs/remotes/origin/main`, stand for in `repository`. */
export const resolveCommits = (repository: string, names: ReadonlyArray<string>) =>
  probeGitLines({ cwd: repository, env: {} }, [
    "rev-parse",
    ...names.map((name) => `${name}^{commit}`),
  ]);

/** `path` as a line of `objects/info/alternates`, where Git reads a C string in quotes. */
const alternatesLine = (path: string) =>
  `"${path.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"\n`;

export const openUpstreamProbe = Effect.fn("upstreamProbe.open")(function* (repository: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = yield* probeGit({ cwd: repository, env: {} }, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
    "--show-object-format",
  ]);
  // The path can hold a line break, and the format cannot.
  const [, objects = "", objectFormat = ""] = /^([^]*)\n(.+)\n$/.exec(found.toString()) ?? [];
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
  yield* fs.writeFileString(alternates, alternatesLine(objects));
  return { cwd, env, checks: new Map(), merges: new Map() } satisfies UpstreamProbe;
});

/** What merging each `theirs` into its `ours` would make. */
export const probeMerges = Effect.fn("upstreamProbe.probeMerges")(function* (
  probe: UpstreamProbe,
  pairs: ReadonlyArray<{ readonly ours: string; readonly theirs: string }>,
) {
  const wanted = pairs.map(({ ours, theirs }) => `${ours} ${theirs}\n`);
  const unknown = [...new Set(wanted)].filter((merge) => !probe.merges.has(merge));
  if (unknown.length > 0) {
    const output = yield* probeGit(probe, MERGE_TREES, unknown.join(""));
    const made = yield* Effect.try({
      try: () => parseMergeTrees(output, unknown.length),
      catch: (cause) => new UpstreamProbeError({ step: "git merge-tree", exitCode: null, cause }),
    });
    unknown.forEach((merge, index) => probe.merges.set(merge, made[index]!));
  }
  return wanted.map((merge) => probe.merges.get(merge)!);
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
 * The fields of `git log -z -M --name-status --format=%H%x1f%s`, kept to the commits that move or split files in bulk.
 * A name can hold any character but a NUL, so only its place after a status tells it from a header.
 */
export function parseStructuralCommits(
  fields: ReadonlyArray<string>,
): ReadonlyArray<StructuralCommit> {
  const found: Array<StructuralCommit> = [];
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
  probeGitFields(probe, [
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
  const log = yield* probeGitFields(probe, [
    "log",
    "--first-parent",
    "-z",
    `--skip=${skip}`,
    `--max-count=${limit}`,
    "--format=%H%x1f%ct%x1f%B",
    range,
  ]);
  const commits = log.map((record) => {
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
const REVERT_SUBJECT = /^revert\b(?:\([^)]*\))?!?:? (.+)$/i;

/** How the subject of each upstream pull request that `text` names ends. */
const pullRequestSuffixes = (text: string) =>
  Array.from(text.matchAll(/([\w.-]+\/[\w.-]+)?#(\d+)/g)).flatMap(
    ([, repository = UPSTREAM_REPOSITORY, number]) =>
      repository.toLowerCase() === UPSTREAM_REPOSITORY ? [`(#${number})`] : [],
  );

/** Whether `text`, with or without the quotes around it, is the subject or title of `commit`, maybe less its prefix. */
const isQuotedBy = (text: string, commit: UpstreamCommit) => {
  const subject = subjectOf(commit);
  const spellings = [subject, titleOf(subject)].flatMap((title) => [title, withoutPrefix(title)]);
  return spellings.includes(text) || spellings.includes(text.replace(/^"(.+)"$/, "$1"));
};

const withNumberIn = (text: string, commits: ReadonlyArray<UpstreamCommit>) => {
  const suffixes = pullRequestSuffixes(text);
  if (suffixes.length === 0) return [];
  return commits.filter((commit) => suffixes.some((suffix) => subjectOf(commit).endsWith(suffix)));
};

/**
 * Which of the `older` commits `commit` says it reverts. A text with two readings means the commits of both: one too
 * many only costs the search a candidate, and one too few lets a sync stop at a reverted commit.
 */
function revertedBy(commit: UpstreamCommit, older: ReadonlyArray<UpstreamCommit>) {
  const { message } = commit;
  const shas = Array.from(
    message.matchAll(/This reverts commit ([0-9a-f]{7,40})/g),
    ([, sha = ""]) => sha,
  );
  const references = message.match(/^Reverts (?:[\w.-]+\/[\w.-]+)?#\d.*$/gm) ?? [];
  const [, text = ""] = REVERT_SUBJECT.exec(subjectOf(commit)) ?? [];
  // A number at the end belongs to the reverted commit when an older subject ends the same, and else to the revert.
  const quoted = [text, titleOf(text)]
    .filter(Boolean)
    .map((quote) => older.filter((candidate) => isQuotedBy(quote, candidate)))
    .find((candidates) => candidates.length > 0);
  // Any other number in a title that is known is a part of it, not one more commit to revert.
  const numbered = withNumberIn(text, quoted ?? older);
  if (shas.length === 0 && references.length === 0) return quoted ?? numbered;
  // Titles repeat, so a title alone adds nothing to a text that names its commit, also when `older` lacks that one.
  return [
    ...older.filter(({ sha }) => shas.some((start) => sha.startsWith(start))),
    ...withNumberIn(references.join("\n"), older),
    ...numbered,
  ];
}

/**
 * The commits a later commit in `commits` (newest first) says it reverts. One that came back stays among them: which one
 * a revert of a revert brings back is not always clear, and the search has other commits to pick. Some of upstream's
 * reverts only describe what they undo, so the commits those revert are missing here.
 */
const revertedCommits = (commits: ReadonlyArray<UpstreamCommit>): ReadonlySet<string> =>
  new Set(
    commits.flatMap((commit, position) =>
      revertedBy(commit, commits.slice(position + 1)).map(({ sha }) => sha),
    ),
  );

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
 * read, newest first: without an anchor, that is all `base` lacks. `newest` is a sample of `upstream`'s newest commits,
 * whether `base` has them or not: it tells an upstream that has no checks from a few commits that lack them.
 */
export const settledGreenAnchor = Effect.fn("upstreamProbe.settledGreenAnchor")(function* (
  probe: UpstreamProbe,
  base: string,
  upstream: string,
  newest: ReadonlyArray<UpstreamCommit>,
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
    const isUnchecked = isAll && lacksChecks(searched) && lacksChecks(newest);
    const anchor = anchorAmong(searched, now, isUnchecked);
    if (anchor !== null || isAll) return { anchor, searched };
  }
});
