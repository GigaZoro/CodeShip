/**
 * Measures an upstream merge before anyone starts it: `git merge-tree` in memory, with no worktree. Git runs in a
 * repository of its own that only borrows this one's objects, so nothing it does can reach the refs, index, files,
 * settings or objects here.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { REAL_HISTORY_ENV } from "../../.github/scripts/git-history.cjs";
import { GIT_CALL_TIMEOUT_MS } from "../../.github/scripts/git-limits.cjs";
import { gitPaths } from "./cached-tests.ts";

/** A partial clone fails instead of fetching what it lacks into the repository. Git before 2.45 knows only the second. */
const NO_FETCH_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
/** The user's or the system's settings can have every Git command write a trace to any file. */
const NO_TRACE_ENV = { GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" };

export class UpstreamProbeError extends Schema.TaggedError<UpstreamProbeError>()(
  "UpstreamProbeError",
  { step: Schema.String, exitCode: Schema.NullOr(Schema.Int), cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.step} failed${this.exitCode === null ? "" : ` with exit code ${this.exitCode}`}`;
  }
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

interface MergeProbe {
  readonly tree: string;
  /** The files that conflict. */
  readonly conflicts: ReadonlyArray<string>;
}

/** Makes a merge for each `<ours> <theirs>` line of its input, and prints what `parseMergeTrees` reads. */
const MERGE_TREES = ["merge-tree", "--stdin", "--messages", "--name-only"];

/**
 * The output of `MERGE_TREES` for `count` merges. Its exit status is 0 whatever they do. Every field ends with a NUL:
 * each merge's own status (1 is clean, 0 has conflicts), its tree, its conflicted files and an empty field, then its
 * messages (how many paths, those, a type, a text) and another.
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
    for (let file = next(); file !== ""; file = next()) conflicts.add(file);
    for (let size = next(); size !== ""; size = next()) {
      if (!/^[1-9]\d{0,5}$/.test(size)) refuse("has a message without a number of paths");
      const paths = Array.from({ length: Number(size) }, filled);
      const type = filled();
      filled();
      // Git lists a conflicted file above. A conflict without one, such as a renamed folder whose files went to several
      // places, shows only in its message.
      if (type.startsWith("CONFLICT") && !paths.some((path) => conflicts.has(path))) {
        paths.forEach((path) => conflicts.add(path));
      }
    }
    if (conflicts.size > 0 !== (status === "0")) {
      refuse(`has status ${status} with ${conflicts.size} conflicts`);
    }
    merges.push({ tree, conflicts: [...conflicts] });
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
 * run changes nothing. `merges` keeps each merge by its line of input, so none is made twice.
 */
export interface UpstreamProbe extends GitFolder {
  readonly merges: Map<string, MergeProbe>;
}

const collectBytes = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

const probeGit = Effect.fn("upstreamProbe.git")(function* (
  { cwd, env }: GitFolder,
  args: ReadonlyArray<string>,
  stdin = "",
) {
  const step = `git ${args[0]}`;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Those of a Git hook, for one, lead to the repository it runs for, and others write a trace.
  const inherited = Object.keys(yield* HostProcess.Environment).filter((name) =>
    /^GIT_/i.test(name),
  );
  const { stdout, stderr, exitCode } = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", args, {
          cwd,
          env: {
            ...Object.fromEntries(inherited.map((name) => [name, undefined])),
            ...env,
            ...REAL_HISTORY_ENV,
            ...NO_FETCH_ENV,
            ...NO_TRACE_ENV,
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

export const probeGitLines = (probe: GitFolder, args: ReadonlyArray<string>) =>
  probeGit(probe, args).pipe(Effect.map((output) => output.toString().split("\n").filter(Boolean)));

/**
 * What each of `refs`, full names such as `refs/remotes/origin/main`, points to in `repository`. `rev-parse` would go on
 * to a local branch of that whole name when the ref is missing.
 */
export const resolveRefs = (repository: string, refs: ReadonlyArray<string>) =>
  probeGitLines({ cwd: repository, env: {} }, ["show-ref", "--verify", "--hash", ...refs]);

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
    // Settings such as `merge.renames` and attributes such as `-merge` would change what is measured, and a merge driver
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
  return { cwd, env, merges: new Map() } satisfies UpstreamProbe;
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
