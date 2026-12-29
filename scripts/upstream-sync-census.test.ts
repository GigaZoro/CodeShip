// @effect-diagnostics nodeBuiltinImport:off - the census runs as a real process in a fixture repository.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, vi } from "vite-plus/test";

import {
  fixtureRepository,
  servicesRecording,
  type GitCall,
} from "./lib/upstream-sync-probe.testkit.ts";
import { census } from "./upstream-sync-census.ts";

const PROCESS_TIMEOUT_MS = 60_000;

describe("census", () => {
  type Fixture = ReturnType<typeof fixtureRepository>;

  /** The census of the `main` and `theirs` that `arrange` makes, with `more` commits on top of upstream. */
  const measure = Effect.fn("test.measure")(function* (
    arrange: (fixture: Fixture) => void,
    more: number,
  ) {
    const fixture = fixtureRepository();
    const { root, git, fill, state } = fixture;
    arrange(fixture);
    fill("theirs", more);
    git("update-ref", "refs/remotes/upstream/main", "theirs");
    git("update-ref", "refs/remotes/origin/main", "main");
    const before = state();
    const gitCalls: Array<GitCall> = [];
    const result = yield* census(root).pipe(
      Effect.scoped,
      Effect.provide(servicesRecording(gitCalls)),
    );
    assert.deepEqual(state(), before);
    return { result, gitCalls, ours: git("rev-parse", "main"), theirs: git("rev-parse", "theirs") };
  });

  const changeSameFile = ({ git, commit }: Fixture) => {
    commit({ "a.ts": "a\n" });
    git("checkout", "-q", "-b", "theirs");
    commit({ "a.ts": "upstream\n" });
    git("checkout", "-q", "main");
    commit({ "a.ts": "fork\n" });
  };

  it.live("counts conflicts with the fork as it is now and as the last sync left it", () =>
    Effect.gen(function* () {
      const syncs: Array<string> = [];
      const { result, theirs } = yield* measure(({ git, commit }) => {
        commit({ "a.ts": "a\n", "b.ts": "b\n" });
        git("checkout", "-q", "-b", "theirs");
        commit({ "c.ts": "c\n" });
        git("checkout", "-q", "main");
        commit({ "a.ts": "fork\n" });
        git("merge", "-q", "-m", "sync", "theirs");
        syncs.push(git("rev-parse", "main"));
        commit({ "b.ts": "fork\n" });
        git("checkout", "-q", "theirs");
        commit({ "a.ts": "upstream\n", "b.ts": "upstream\n" });
        git("checkout", "-q", "main");
      }, 50);

      assert.deepEqual([result.commits.forkAtMergeBase], syncs);
      assert.deepEqual(
        result.tranches.map(({ commits, conflictFiles }) => ({ commits, ...conflictFiles })),
        [{ commits: 50, forkAtMergeBase: 1, forkNow: 2 }],
      );
      assert.deepInclude(result, { pendingCommits: 51, pendingConflictFiles: 2 });
      assert.deepEqual(result.furthestUnderBudget, {
        budgetFiles: 25,
        commits: 51,
        upstreamCommit: theirs,
        conflictFiles: 2,
      });
    }),
  );

  it.live("finds the historical sync commit when it landed through a side branch", () =>
    Effect.gen(function* () {
      let landed = "";
      const { result } = yield* measure(({ git, commit }) => {
        commit({ "a.ts": "a\n", "b.ts": "b\n" });
        git("checkout", "-q", "-b", "theirs");
        commit({ "c.ts": "c\n" });
        git("checkout", "-q", "main");
        commit({ "d.ts": "fork\n" });
        git("checkout", "-q", "-b", "sync-branch");
        git("merge", "-q", "-m", "sync on branch", "theirs");
        commit({ "e.ts": "branch fix\n" });
        git("checkout", "-q", "main");
        git("merge", "-q", "--no-ff", "-m", "land sync branch", "sync-branch");
        landed = git("rev-parse", "main");
        commit({ "b.ts": "fork\n" });
        git("checkout", "-q", "theirs");
        commit({ "b.ts": "upstream\n" });
        git("checkout", "-q", "main");
      }, 49);

      assert.equal(result.commits.forkAtMergeBase, landed);
      assert.deepEqual(
        result.tranches.map(({ commits, conflictFiles }) => ({ commits, ...conflictFiles })),
        [{ commits: 50, forkAtMergeBase: 0, forkNow: 1 }],
      );
    }),
  );

  it.live("uses mergeBase itself when fork diverged on its first-parent line", () =>
    Effect.gen(function* () {
      let base = "";
      const { result } = yield* measure(({ git, commit }) => {
        base = commit({ "a.ts": "a\n" });
        git("checkout", "-q", "-b", "theirs");
        commit({ "a.ts": "upstream\n" });
        git("checkout", "-q", "main");
        commit({ "a.ts": "fork-1\n" });
        commit({ "a.ts": "fork-2\n" });
      }, 49);

      assert.equal(result.commits.mergeBase, base);
      assert.equal(result.commits.forkAtMergeBase, base);
      assert.deepEqual(
        result.tranches.map(({ commits, conflictFiles }) => ({ commits, ...conflictFiles })),
        [{ commits: 50, forkAtMergeBase: 0, forkNow: 1 }],
      );
    }),
  );

  it.live("uses mergeBase when fork has no commits beyond it", () =>
    Effect.gen(function* () {
      let base = "";
      const { result, gitCalls, theirs } = yield* measure(({ git, commit }) => {
        base = commit({ "a.ts": "a\n" });
        git("checkout", "-q", "-b", "theirs");
        commit({ "a.ts": "upstream\n" });
        git("checkout", "-q", "main");
      }, 49);

      assert.equal(result.commits.fork, base);
      assert.equal(result.commits.mergeBase, base);
      assert.equal(result.commits.forkAtMergeBase, base);
      assert.deepEqual(
        result.tranches.map(({ commits, conflictFiles }) => ({ commits, ...conflictFiles })),
        [{ commits: 50, forkAtMergeBase: 0, forkNow: 0 }],
      );
      const merges = gitCalls.flatMap(({ args, stdin }) =>
        args[0] === "merge-tree" ? stdin.trim().split("\n") : [],
      );
      assert.deepEqual(merges, [`${base} ${theirs}`]);
    }),
  );

  it.live("finds nothing pending in a fork that has all of upstream", () =>
    Effect.gen(function* () {
      const { result } = yield* measure(({ git, commit }) => {
        commit({ "a.ts": "a\n" });
        git("branch", "theirs");
        commit({ "a.ts": "fork\n" });
      }, 0);
      assert.deepInclude(result, {
        pendingCommits: 0,
        pendingConflictFiles: 0,
        tranches: [],
        furthestUnderBudget: null,
      });
    }),
  );

  it.live("measures the remote branches when a local one has the same name", () =>
    Effect.gen(function* () {
      const { result } = yield* measure((fixture) => {
        changeSameFile(fixture);
        for (const name of ["origin/main", "upstream/main"]) fixture.git("branch", name, "main");
      }, 0);
      assert.deepInclude(result, { pendingCommits: 1, pendingConflictFiles: 1 });
    }),
  );

  it.live("refuses a missing remote branch, whatever a local one is called", () =>
    Effect.gen(function* () {
      const { root, git, commit } = fixtureRepository();
      commit({ "a.ts": "a\n" });
      git("update-ref", "refs/remotes/origin/main", "main");
      git("update-ref", "refs/heads/refs/remotes/upstream/main", "main");

      const failure = yield* census(root).pipe(Effect.scoped, Effect.flip);

      assert.match(String(failure.cause), /refs\/remotes\/upstream\/main/);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("writes no trace into the checkout for a user whose Git settings ask for one", () =>
    Effect.gen(function* () {
      const { result } = yield* measure((fixture) => {
        changeSameFile(fixture);
        const { home, root, git } = fixture;
        const settings = NodePath.join(home, ".gitconfig");
        for (const target of ["normalTarget", "eventTarget", "perfTarget"]) {
          git("config", "--file", settings, `trace2.${target}`, NodePath.join(root, target));
        }
        vi.stubEnv("HOME", home);
      }, 0);
      assert.deepInclude(result, { pendingCommits: 1, pendingConflictFiles: 1 });
    }),
  );

  it.live("measures nothing twice", () =>
    Effect.gen(function* () {
      const { result, gitCalls, ours, theirs } = yield* measure(changeSameFile, 49);
      assert.deepInclude(result, { pendingCommits: 50, pendingConflictFiles: 1 });
      const merges = gitCalls.flatMap(({ args, stdin }) =>
        args[0] === "merge-tree" ? stdin.trim().split("\n") : [],
      );
      assert.deepEqual(merges, [`${result.commits.mergeBase} ${theirs}`, `${ours} ${theirs}`]);
      const reads = gitCalls.map(({ args, stdin }) => [...args, stdin].join(" "));
      assert.deepEqual(
        reads.filter((read, index) => reads.indexOf(read) !== index),
        [],
      );
    }),
  );

  const runCli = (cwd: string, args: ReadonlyArray<string> = []) => {
    const script = NodePath.join(import.meta.dirname, "upstream-sync-census.ts");
    return NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [script, ...args], {
      cwd,
      timeout: PROCESS_TIMEOUT_MS,
    });
  };

  it("prints a failure on stderr and nothing on stdout, which is for the JSON", async () => {
    const { root } = fixtureRepository();
    const failure = await runCli(root).then(
      () => assert.fail("the census found no upstream/main and passed"),
      (error: { code: number; stdout: string; stderr: string }) => error,
    );
    assert.deepEqual([failure.code, failure.stdout], [1, ""]);
    assert.match(failure.stderr, /git show-ref failed with exit code 128[^]*origin\/main/);
  });

  it("prints invalid arguments on stderr and nothing on stdout, while --help still prints usage", async () => {
    const { root } = fixtureRepository();
    for (const args of [["--unknown"], ["unexpected"]]) {
      const failure = await runCli(root, args).then(
        () => assert.fail(`the census accepted invalid args: ${args.join(" ")}`),
        (error: { code: number; stdout: string; stderr: string }) => error,
      );
      assert.deepEqual([failure.code, failure.stdout], [1, ""]);
      assert.match(failure.stderr, /USAGE/);
      assert.match(failure.stderr, /ERROR/);
    }

    const help = await runCli(root, ["--help"]);
    assert.equal(help.stderr, "");
    assert.match(help.stdout, /USAGE/);
  });
});
