// @effect-diagnostics nodeBuiltinImport:off - the census runs as a real process in a fixture repository.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import {
  fixtureRepository,
  servicesWithGitHub,
  type GitCall,
} from "./lib/upstream-sync-probe.testkit.ts";
import { census, hotFiles } from "./upstream-sync-census.ts";

const PROCESS_TIMEOUT_MS = 60_000;

describe("hotFiles", () => {
  it("ranks by fork-changed lines times upstream touches and drops files only one side changed", () => {
    const numstat = [
      "1\t1\tsmall.ts",
      "30\t20\tbig.ts",
      "9\t9\tfork-only.ts",
      "-\t-\ticon.png",
      "",
    ];
    const touched = ["small.ts", "big.ts", "small.ts", "icon.png", "upstream-only.ts", ""];
    assert.deepEqual(hotFiles(numstat, touched), [
      { file: "big.ts", forkChangedLines: 50, upstreamTouches: 1, score: 50 },
      { file: "small.ts", forkChangedLines: 2, upstreamTouches: 2, score: 4 },
    ]);
  });
});

describe("census", () => {
  type Files = Parameters<ReturnType<typeof fixtureRepository>["commit"]>[0];

  /** Upstream has `more` commits after its change: with 50, a tranche of 50 and one commit. */
  const measure = Effect.fn("test.measure")(function* (sides: {
    readonly base: Files;
    readonly upstream: Files;
    readonly fork: Files;
    /** Adds to the upstream branch, or around it. */
    readonly arrange?: (fixture: ReturnType<typeof fixtureRepository>) => void;
    readonly more?: number;
    readonly isUnchecked?: boolean;
  }) {
    const fixture = fixtureRepository();
    const { root, git, commit, fill, state } = fixture;
    commit(sides.base);
    git("checkout", "-q", "-b", "theirs");
    commit(sides.upstream);
    sides.arrange?.(fixture);
    fill("theirs", sides.more ?? 50, 7);
    git("update-ref", "refs/remotes/upstream/main", "theirs");
    git("checkout", "-q", "main");
    commit(sides.fork);
    git("update-ref", "refs/remotes/origin/main", "main");
    const before = state();
    const asked = new Set<string>();
    const gitCalls: Array<GitCall> = [];
    const github = servicesWithGitHub((sha) => {
      if (sides.isUnchecked) return null;
      // Another answer the second time, as when a check is run again during the census.
      const isFirst = !asked.has(sha);
      asked.add(sha);
      return isFirst ? "SUCCESS" : "FAILURE";
    }, gitCalls);
    const result = yield* census(root).pipe(Effect.scoped, Effect.provide(github));
    assert.deepEqual(state(), before);
    return { result, git, gitCalls };
  });

  it.live("counts a file the fork deleted, and none that only moved with its folder", () =>
    Effect.gen(function* () {
      const text = "one\ntwo\nthree\nfour\n";
      const { result } = yield* measure({
        base: { "gone.ts": "a\n", "before/one.ts": text, "before/two.ts": `${text}five\n` },
        upstream: { "gone.ts": "b\n", "before/added.ts": "new\n" },
        fork: {
          "gone.ts": null,
          "before/one.ts": null,
          "before/two.ts": null,
          "after/one.ts": text,
          "after/two.ts": `${text}five\n`,
        },
      });
      assert.deepEqual(result.tranches[0]?.conflictFiles, {
        forkAtMergeBase: 2,
        forkNow: 2,
        forkNowDeletedByFork: 1,
      });
    }),
  );

  it.live("puts the anchor and each count of commits next to upstream's head", () =>
    Effect.gen(function* () {
      const { result, git } = yield* measure({
        base: { "a.ts": "a\n" },
        upstream: { "a.ts": "b\n" },
        fork: { "a.ts": "c\n" },
      });
      assert.deepInclude(result, { pendingCommits: 51, pendingConflictFiles: 1 });
      assert.deepInclude(result.settledGreenAnchor.anchor, {
        upstreamCommit: git("rev-parse", "theirs"),
        commitsBehindUpstream: 0,
      });
      assert.deepInclude(result.upstreamChecks, { commits: 52, green: 52 });
    }),
  );

  it.live("measures the remote branches when a local one has the same name", () =>
    Effect.gen(function* () {
      const { result } = yield* measure({
        base: { "a.ts": "a\n" },
        upstream: { "a.ts": "b\n" },
        fork: { "a.ts": "c\n" },
        arrange: ({ git }) =>
          ["origin/main", "upstream/main"].map((name) => git("branch", name, "main")),
      });
      assert.deepInclude(result, { pendingCommits: 51, pendingConflictFiles: 1 });
    }),
  );

  it.live("counts the commits of the last 30 days, also those behind older ones", () =>
    Effect.gen(function* () {
      const { result } = yield* measure({
        base: { "a.ts": "a\n" },
        upstream: { "a.ts": "b\n" },
        fork: { "a.ts": "c\n" },
        arrange: ({ fill }) => {
          fill("theirs", 40, 29 * 24);
          fill("theirs", 60, 31 * 24);
        },
      });
      const changed = { file: "a.ts", forkChangedLines: 2, upstreamTouches: 2, score: 4 };
      assert.deepInclude(result, { upstreamCommitsPerDay: 3, hotFiles: [changed] });
    }),
  );

  it.live("reads an upstream that has file names in another encoding", () =>
    Effect.gen(function* () {
      const { result } = yield* measure({
        base: { "a.ts": "a\n" },
        upstream: { "a.ts": "b\n" },
        fork: { "a.ts": "c\n" },
        arrange: ({ fill }) => fill("theirs", 1, 8, "caf\\351"),
      });
      assert.deepInclude(result, { pendingCommits: 52, pendingConflictFiles: 1 });
    }),
  );

  it.live("measures nothing twice", () =>
    Effect.gen(function* () {
      const { result, git, gitCalls } = yield* measure({
        base: { "a.ts": "a\n" },
        upstream: { "a.ts": "b\n" },
        fork: { "a.ts": "c\n" },
        more: 49,
        isUnchecked: true,
      });
      assert.deepInclude(result, { pendingCommits: 50, pendingConflictFiles: 1 });
      assert.strictEqual(result.settledGreenAnchor.anchor?.checks, "none");
      const merges = gitCalls.flatMap(({ args, stdin }) =>
        args[0] === "merge-tree" ? stdin.trim().split("\n") : [],
      );
      assert.sameMembers(merges, [`${git("rev-parse", "main")} ${git("rev-parse", "theirs")}`]);
      const reads = gitCalls.map(({ args, stdin }) => [...args, stdin].join(" "));
      assert.deepEqual(
        reads.filter((read, index) => reads.indexOf(read) !== index),
        [],
      );
    }),
  );

  const TEXT = "one\ntwo\nthree\n";
  it.live.each([
    ["counts a file as deleted that the fork deleted and upstream renamed", TEXT, {}, 1],
    ["counts one that upstream also changed as it renamed it", `${TEXT}four\n`, {}, 1],
    [
      "leaves out one whose new name the fork gave to a file of its own",
      TEXT,
      { "new.ts": "own\n" },
      0,
    ],
  ] as const)("%s", ([, renamed, added, forkNowDeletedByFork]) =>
    Effect.gen(function* () {
      const { result } = yield* measure({
        base: { "old.ts": TEXT },
        upstream: { "old.ts": null, "new.ts": renamed },
        fork: { "old.ts": null, ...added },
      });
      assert.deepEqual(result.tranches[0]?.conflictFiles, {
        forkAtMergeBase: 1,
        forkNow: 1,
        forkNowDeletedByFork,
      });
    }),
  );

  it.live("counts no file as deleted that the fork renamed", () =>
    Effect.gen(function* () {
      const text = (line: string) => ["1", "2", "3", "4", "5", line, "7", "8", ""].join("\n");
      const { result } = yield* measure({
        base: { "old.ts": text("6") },
        upstream: { "old.ts": null, "upstream.ts": text("upstream") },
        fork: { "old.ts": null, "fork.ts": text("fork") },
      });
      assert.deepInclude(result.tranches[0]?.conflictFiles, { forkNowDeletedByFork: 0 });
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
    assert.match(failure.stderr, /git rev-parse failed with exit code 128[^]*origin\/main/);
  });
});
