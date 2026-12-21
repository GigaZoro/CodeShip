// @effect-diagnostics nodeBuiltinImport:off -- Real git repositories in temp folders are the fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { SupersededHeadGit } from "../git/supersededHead.ts";
import { rebaseReviewProblem } from "./reviewRebaseCheck.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: NodeOS.devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

const SOURCE = ['import { a } from "a";', 'import { b } from "b";', "", "export const x = 1;", ""];

/**
 * Round 3 approved `approved` (one commit on `base`), then main moved and the branch was rebased.
 * Main's change sits within git's context lines of the approved hunk, so the rebased patch differs
 * from the approved one while replaying it changes nothing else: AB#11551's refused rebase.
 */
const approvedThenMainMoved = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-rebase-"));
  dirs.push(dir);
  const run = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: ENV,
      stdio: "pipe",
    }).trim();
  const write = (file: string, lines: ReadonlyArray<string>) =>
    NodeFS.writeFileSync(NodePath.join(dir, file), lines.join("\n"));
  const commit = (message: string) => {
    run("add", "-A");
    run("commit", "-qm", message);
    return run("rev-parse", "HEAD");
  };
  const git: SupersededHeadGit = (args) =>
    Effect.sync(() => {
      const result = NodeChildProcess.spawnSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: ENV,
      });
      return result.status === null ? null : { exitCode: result.status, stdout: result.stdout };
    });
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
  return { run, write, commit, git, base, approved, moved };
};

const rebased = (repo: ReturnType<typeof approvedThenMainMoved>) => {
  repo.run("rebase", "-q", "main");
  return repo.run("rev-parse", "HEAD");
};

describe("rebaseReviewProblem", () => {
  it.effect("passes the approved change rebased onto a later main", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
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
  );

  it.effect("passes a rebase that resolved a conflict in the conflicting file", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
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
      repo.run("-c", "core.editor=true", "rebase", "--continue");
      const problem = yield* rebaseReviewProblem(
        repo.git,
        { head: repo.approved, base: repo.base },
        { head: repo.run("rev-parse", "HEAD"), base: conflicting },
      );
      assert.equal(problem, undefined);
    }),
  );

  it.effect("refuses a rebase that also changes a file the replay leaves alone", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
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
  );

  it.effect("refuses a change on the base it was approved on", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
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
  );

  it.effect("refuses a base that does not descend from the approved base", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
      repo.run("rebase", "-q", "--onto", "main~2", "main~1");
      const older = repo.run("rev-parse", "main~2");
      const problem = yield* rebaseReviewProblem(
        repo.git,
        { head: repo.approved, base: repo.base },
        { head: repo.run("rev-parse", "HEAD"), base: older },
      );
      assert.match(problem ?? "", /is not on a later base/);
    }),
  );

  it.effect("refuses main merged into the approved commit", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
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
  );

  it.effect("refuses a merge commit on the new base", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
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
  );

  it.effect("refuses what git cannot read, and a review without a recorded base", () =>
    Effect.gen(function* () {
      const repo = approvedThenMainMoved();
      const head = rebased(repo);
      const missing = "f".repeat(40);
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
  );
});
