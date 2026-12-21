// @effect-diagnostics nodeBuiltinImport:off -- Real git repositories in temp folders are the fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { SupersededHeadGit } from "../git/supersededHead.ts";
import { makeFixtureDirectory } from "../testUtils/fixtureDirectory.ts";
import { rebaseReviewProblem } from "./reviewRebaseCheck.ts";

const STRIPPED_GIT_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_DEFAULT_HASH",
]);

const cleanGitEnv = (overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!STRIPPED_GIT_ENV.has(key.toUpperCase())) env[key] = value;
  }
  return {
    ...env,
    // Git for Windows opens /dev/null, not os.devNull (\\.\nul).
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_EDITOR: "true",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    ...overrides,
  };
};

const SOURCE = ['import { a } from "a";', 'import { b } from "b";', "", "export const x = 1;", ""];

/**
 * Round 3 approved `approved` (one commit on `base`), then main moved and the branch was rebased.
 * Main's change sits within git's context lines of the approved hunk, so the rebased patch differs
 * from the approved one while replaying it changes nothing else: AB#11551's refused rebase.
 */
const approvedThenMainMoved = Effect.fn("reviewRebaseCheck.test.approvedThenMainMoved")(function* (
  envOverrides?: NodeJS.ProcessEnv,
) {
  const dir = yield* makeFixtureDirectory({ prefix: "review-rebase-" });
  const env = cleanGitEnv(envOverrides);
  const run = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env,
      stdio: "pipe",
    }).trim();
  const write = (file: string, lines: ReadonlyArray<string>) => {
    const target = NodePath.join(dir, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, lines.join("\n"));
  };
  const commit = (message: string) => {
    run("add", "-A");
    run("commit", "-qm", message);
    return run("rev-parse", "HEAD");
  };
  const gitIn =
    (cwd: string): SupersededHeadGit =>
    (args) =>
      Effect.sync(() => {
        const result = NodeChildProcess.spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env,
        });
        return result.status === null ? null : { exitCode: result.status, stdout: result.stdout };
      });
  const git = gitIn(dir);
  run("init", "-q", "-b", "main");
  write("src.ts", SOURCE);
  write("notes.txt", ["one", ""]);
  commit("first");
  write("notes.txt", ["one", "two", ""]);
  const base = commit("base");
  run("checkout", "-q", "-b", "feature");
  write("src.ts", SOURCE.with(3, "export const x = 2;"));
  const approved = commit("change x");
  run("checkout", "-q", "main");
  write("src.ts", SOURCE.toSpliced(1, 0, 'import { m } from "m";'));
  const moved = commit("main adds an import");
  run("checkout", "-q", "feature");
  return { dir, run, write, commit, git, gitIn, base, approved, moved };
});

type Repo = Effect.Success<ReturnType<typeof approvedThenMainMoved>>;

const withRepo = <E>(
  body: (repo: Repo) => Effect.Effect<void, E>,
  envOverrides?: NodeJS.ProcessEnv,
) => Effect.scoped(Effect.flatMap(approvedThenMainMoved(envOverrides), body));

const rebased = (repo: Repo) => {
  repo.run("rebase", "-q", "main");
  return repo.run("rev-parse", "HEAD");
};

it.layer(NodeServices.layer)("rebaseReviewProblem", (it) => {
  it.effect("passes the approved change rebased onto a later main", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const head = rebased(repo);
        // The rebased patch is not the approved one, so a clean-rebase carry would not cover it.
        assert.notMatch(
          repo.run("range-diff", `${repo.base}..${repo.approved}`, `${repo.moved}..${head}`),
          /^\s*1:\s+\w+ = /m,
        );
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head, base: repo.moved },
        );
        assert.equal(problem, undefined);
      }),
    ),
  );

  it.effect("passes a rebase that resolved a conflict in the conflicting file", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        repo.run("checkout", "-q", "main");
        repo.write(
          "src.ts",
          SOURCE.toSpliced(1, 0, 'import { m } from "m";').with(4, "export const x = 3;"),
        );
        const conflicting = repo.commit("main changes x");
        repo.run("checkout", "-q", "feature");
        assert.throws(() => repo.run("rebase", "-q", "main"));
        repo.write(
          "src.ts",
          SOURCE.toSpliced(1, 0, 'import { m } from "m";').with(4, "export const x = 5;"),
        );
        repo.run("add", "-A");
        repo.run("rebase", "--continue");
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head: repo.run("rev-parse", "HEAD"), base: conflicting },
        );
        assert.equal(problem, undefined);
      }),
    ),
  );

  it.effect("refuses a rebase that also changes a file the replay leaves alone", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        rebased(repo);
        repo.write("notes.txt", ["one", "two", "three", ""]);
        repo.run("add", "-A");
        repo.run("commit", "-q", "--amend", "--no-edit");
        const head = repo.run("rev-parse", "HEAD");
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head, base: repo.moved },
        );
        assert.equal(
          problem,
          `${head} changes notes.txt beyond ${repo.approved} replayed onto ${repo.moved}.`,
        );
      }),
    ),
  );

  it.effect.each([
    { label: "sha1", oidLength: 40, env: undefined },
    { label: "sha256", oidLength: 64, env: { GIT_DEFAULT_HASH: "sha256" } },
  ])(
    "refuses an unapproved submodule change even when diff.ignoreSubmodules=all ($label)",
    ({ oidLength, env }) =>
      withRepo(
        (repo) =>
          Effect.gen(function* () {
            assert.equal(repo.base.length, oidLength);
            const subSha1 = "1".repeat(repo.base.length);
            const subSha2 = "2".repeat(repo.base.length);
            repo.run("config", "diff.ignoreSubmodules", "all");
            repo.run("checkout", "-q", "main");
            NodeFS.mkdirSync(NodePath.join(repo.dir, "sub"), { recursive: true });
            repo.run("update-index", "--add", "--cacheinfo", `160000,${subSha1},sub`);
            repo.run("commit", "-qm", "add submodule gitlink");
            const baseWithSub = repo.run("rev-parse", "HEAD");
            repo.run("checkout", "-q", "-B", "feature", baseWithSub);
            repo.write("src.ts", SOURCE.with(3, "export const x = 2;"));
            repo.run("add", "src.ts");
            repo.run("commit", "-qm", "change x");
            const approved = repo.run("rev-parse", "HEAD");
            repo.run("checkout", "-q", "main");
            repo.write("notes.txt", ["one", "two", "main", ""]);
            repo.run("add", "notes.txt");
            repo.run("commit", "-qm", "main moves");
            const moved = repo.run("rev-parse", "HEAD");
            repo.run("checkout", "-q", "feature");
            repo.run("rebase", "-q", "main");
            repo.run("update-index", "--cacheinfo", `160000,${subSha2},sub`);
            repo.run("commit", "-q", "--amend", "--no-edit");
            const head = repo.run("rev-parse", "HEAD");
            assert.include(repo.run("ls-tree", head, "sub"), `160000 commit ${subSha2}`);
            const problem = yield* rebaseReviewProblem(
              repo.git,
              { head: approved, base: baseWithSub },
              { head, base: moved },
            );
            assert.equal(problem, `${head} changes sub beyond ${approved} replayed onto ${moved}.`);
          }),
        env,
      ),
  );

  it.effect("uses repo-root paths from a subdirectory even when diff.relative=true", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        repo.run("config", "diff.relative", "true");
        repo.run("checkout", "-q", "main");
        repo.write("sub/inner.txt", ["v1", ""]);
        const base = repo.commit("add sub/inner.txt");
        repo.run("checkout", "-q", "-B", "feature", base);
        repo.write("sub/inner.txt", ["v2", ""]);
        const approved = repo.commit("feature edits inner");
        repo.run("checkout", "-q", "main");
        repo.write("sub/inner.txt", ["v3", ""]);
        const conflicting = repo.commit("main edits inner");
        repo.run("checkout", "-q", "feature");
        assert.throws(() => repo.run("rebase", "-q", "main"));
        repo.write("sub/inner.txt", ["v2+v3", ""]);
        repo.run("add", "-A");
        repo.run("rebase", "--continue");
        const resolvedHead = repo.run("rev-parse", "HEAD");
        const subGit = repo.gitIn(NodePath.join(repo.dir, "sub"));

        assert.equal(
          yield* rebaseReviewProblem(
            subGit,
            { head: approved, base },
            { head: resolvedHead, base: conflicting },
          ),
          undefined,
        );

        repo.write("notes.txt", ["one", "two", "outside-sub", ""]);
        repo.run("add", "-A");
        repo.run("commit", "-q", "--amend", "--no-edit");
        const expandedHead = repo.run("rev-parse", "HEAD");
        assert.equal(
          yield* rebaseReviewProblem(
            subGit,
            { head: approved, base },
            { head: expandedHead, base: conflicting },
          ),
          `${expandedHead} changes notes.txt beyond ${approved} replayed onto ${conflicting} outside the paths that replay conflicts in.`,
        );
      }),
    ),
  );

  it.effect("refuses a change on the base it was approved on", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        repo.write("notes.txt", ["one", "two", "fix", ""]);
        repo.run("add", "-A");
        repo.run("commit", "-q", "--amend", "--no-edit");
        const head = repo.run("rev-parse", "HEAD");
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head, base: repo.base },
        );
        assert.equal(
          problem,
          `${head} is on ${repo.base}, the base ${repo.approved} was approved on, so it is not a rebase onto a later one.`,
        );
      }),
    ),
  );

  it.effect("refuses a base that does not descend from the approved base", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        repo.run("rebase", "-q", "--onto", "main~2", "main~1");
        const older = repo.run("rev-parse", "main~2");
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head: repo.run("rev-parse", "HEAD"), base: older },
        );
        assert.match(problem ?? "", /is not on a later base/);
      }),
    ),
  );

  it.effect("refuses a candidate that does not descend from the reported later base", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        repo.run("checkout", "-q", "main");
        repo.run("reset", "--hard", "-q", repo.base);
        repo.run("commit", "--allow-empty", "-qm", "empty move on main");
        const noopMain = repo.run("rev-parse", "HEAD");
        repo.run("checkout", "-q", "feature");
        repo.run("commit", "--amend", "-qm", "amended on approved base");
        const amendedOnOldBase = repo.run("rev-parse", "HEAD");
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head: amendedOnOldBase, base: noopMain },
        );
        assert.equal(problem, `${amendedOnOldBase} does not descend from its base ${noopMain}.`);
      }),
    ),
  );

  it.effect("refuses main merged into the approved commit", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        repo.run("merge", "-q", "--no-edit", "main");
        const head = repo.run("rev-parse", "HEAD");
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head, base: repo.moved },
        );
        assert.equal(
          problem,
          `${head} still contains ${repo.approved}, so it adds to the approved change instead of rebasing it.`,
        );
      }),
    ),
  );

  it.effect("refuses a merge commit on the new base", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        rebased(repo);
        repo.run("checkout", "-q", "-b", "side", "main");
        repo.write("side.txt", ["side", ""]);
        repo.commit("side");
        repo.run("checkout", "-q", "feature");
        repo.run("merge", "-q", "--no-ff", "--no-edit", "side");
        const head = repo.run("rev-parse", "HEAD");
        const problem = yield* rebaseReviewProblem(
          repo.git,
          { head: repo.approved, base: repo.base },
          { head, base: repo.moved },
        );
        assert.equal(problem, `${head} has a merge commit on its base.`);
      }),
    ),
  );

  it.effect("refuses what git cannot read, and a review without a recorded base", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const head = rebased(repo);
        const missing = "f".repeat(repo.base.length);
        assert.equal(
          yield* rebaseReviewProblem(
            repo.git,
            { head: repo.approved, base: missing },
            { head, base: repo.moved },
          ),
          `Git could not compare ${head} with ${repo.approved} in the reviewed checkout.`,
        );
        assert.match(
          (yield* rebaseReviewProblem(
            repo.git,
            { head: repo.approved },
            { head, base: repo.moved },
          )) ?? "",
          /recorded no base/,
        );
      }),
    ),
  );
});
