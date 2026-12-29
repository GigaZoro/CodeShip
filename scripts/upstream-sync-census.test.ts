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
      assert.deepEqual(merges, [`${ours} ${theirs}`]);
      const reads = gitCalls.map(({ args, stdin }) => [...args, stdin].join(" "));
      assert.deepEqual(
        reads.filter((read, index) => reads.indexOf(read) !== index),
        [],
      );
    }),
  );

  it("prints a failure on stderr and nothing on stdout, which is for the JSON", async () => {
    const { root } = fixtureRepository();
    const script = NodePath.join(import.meta.dirname, "upstream-sync-census.ts");
    const run = NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [script], {
      cwd: root,
      timeout: PROCESS_TIMEOUT_MS,
    });
    const failure = await run.then(
      () => assert.fail("the census found no upstream/main and passed"),
      (error: { code: number; stdout: string; stderr: string }) => error,
    );
    assert.deepEqual([failure.code, failure.stdout], [1, ""]);
    assert.match(failure.stderr, /git show-ref failed with exit code 128[^]*origin\/main/);
  });
});
