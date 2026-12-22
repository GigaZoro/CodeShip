// @effect-diagnostics nodeBuiltinImport:off -- Real git repositories in temp folders are the fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  capturePushWatch,
  isCancellablePureCheckCommand,
  isStrictAncestor,
  pushedPast,
  strictAncestorStatus,
  type SupersededHeadGit,
} from "./supersededHead.ts";

/** A checkout on `cs/work` whose first commit is pushed to a bare `origin` remote. */
const makeCheckout = (options?: {
  readonly defaultBranch?: string;
  readonly setOriginHead?: boolean;
}) => {
  const defaultBranch = options?.defaultBranch ?? "main";
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "superseded-head-")),
  );
  const remote = NodePath.join(root, "remote.git");
  const fork = NodePath.join(root, "fork.git");
  const work = NodePath.join(root, "work");
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
  run(root, "init", "-q", "--bare", "-b", defaultBranch, remote);
  run(root, "init", "-q", "--bare", "-b", defaultBranch, fork);
  run(root, "init", "-q", "-b", defaultBranch, work);
  const git = (...args: ReadonlyArray<string>) => run(work, ...args);
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", defaultBranch);
  if (options?.setOriginHead !== false) {
    git("remote", "set-head", "origin", "-a");
  }
  git("checkout", "-q", "-b", "cs/work");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("push", "-q", "-u", "origin", "cs/work");
  const read: SupersededHeadGit = (args) =>
    Effect.sync(() => {
      const res = NodeChildProcess.spawnSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
        { cwd: work, encoding: "utf8" },
      );
      if (res.error || res.status === null) return null;
      return { exitCode: res.status, stdout: res.stdout };
    });
  return {
    root,
    work,
    remote,
    fork,
    git,
    read,
    head: git("rev-parse", "HEAD"),
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
};

describe("capturePushWatch & pushedPast", () => {
  it.effect("captures the exact tracking ref and cancels on a subsequent push past HEAD", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      const watch = yield* capturePushWatch(checkout.read, {
        worktree: checkout.work,
        branch: "cs/work",
      });
      assert.deepStrictEqual(watch, {
        worktree: checkout.work,
        branch: "cs/work",
        trackingRef: "refs/remotes/origin/cs/work",
        baselineTip: checkout.head,
      });

      checkout.git("commit", "-q", "--allow-empty", "-m", "second");
      checkout.git("push", "-q", "origin", "cs/work");

      const tip = yield* pushedPast(checkout.read, {
        head: checkout.head,
        trackingRef: watch!.trackingRef,
        baselineTip: watch!.baselineTip,
      });

      assert.equal(tip, checkout.git("rev-parse", "HEAD"));
    }),
  );

  it.effect("does not cancel when the remote ref was already ahead and stays unchanged", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      checkout.git("commit", "-q", "--allow-empty", "-m", "already-ahead");
      const aheadTip = checkout.git("rev-parse", "HEAD");
      checkout.git("push", "-q", "origin", "cs/work");
      checkout.git("reset", "-q", "--hard", checkout.head);

      const watch = yield* capturePushWatch(checkout.read, {
        worktree: checkout.work,
        branch: "cs/work",
      });
      assert.equal(watch?.baselineTip, aheadTip);

      // Unchanged already-ahead remote must NOT cancel.
      const unchanged = yield* pushedPast(checkout.read, {
        head: checkout.head,
        trackingRef: watch!.trackingRef,
        baselineTip: watch!.baselineTip,
      });
      assert.isUndefined(unchanged);

      // A subsequent push past that baseline DOES cancel.
      checkout.git("reset", "-q", "--hard", aheadTip);
      checkout.git("commit", "-q", "--allow-empty", "-m", "subsequent");
      checkout.git("push", "-q", "origin", "cs/work");
      const subsequent = yield* pushedPast(checkout.read, {
        head: checkout.head,
        trackingRef: watch!.trackingRef,
        baselineTip: watch!.baselineTip,
      });
      assert.equal(subsequent, checkout.git("rev-parse", "HEAD"));
    }),
  );

  it.effect(
    "distinguishes an absent remote ref (first push not yet made) from a failed git lookup",
    () =>
      Effect.gen(function* () {
        using checkout = makeCheckout();
        checkout.git("checkout", "-q", "-b", "cs/unpushed");
        const head = checkout.git("rev-parse", "HEAD");

        // Verified absent tracking ref -> baselineTip is null, and a later push cancels.
        const watch = yield* capturePushWatch(checkout.read, {
          worktree: checkout.work,
          branch: "cs/unpushed",
        });
        assert.deepStrictEqual(watch, {
          worktree: checkout.work,
          branch: "cs/unpushed",
          trackingRef: "refs/remotes/origin/cs/unpushed",
          baselineTip: null,
        });

        // Pushing HEAD itself does NOT cancel.
        checkout.git("push", "-q", "origin", "cs/unpushed");
        assert.isUndefined(
          yield* pushedPast(checkout.read, {
            head,
            trackingRef: watch!.trackingRef,
            baselineTip: watch!.baselineTip,
          }),
        );

        // Pushing a descendant commit DOES cancel.
        checkout.git("commit", "-q", "--allow-empty", "-m", "second");
        checkout.git("push", "-q", "origin", "cs/unpushed");
        assert.equal(
          yield* pushedPast(checkout.read, {
            head,
            trackingRef: watch!.trackingRef,
            baselineTip: watch!.baselineTip,
          }),
          checkout.git("rev-parse", "HEAD"),
        );

        // Failed git lookup during baseline read must return null, never fabricate baselineTip: null.
        const failingRead: SupersededHeadGit = (args) =>
          args[0] === "for-each-ref" && args.includes("refs/remotes/origin/cs/unpushed")
            ? Effect.succeed({ exitCode: 128, stdout: "" })
            : checkout.read(args);
        assert.isNull(
          yield* capturePushWatch(failingRead, {
            worktree: checkout.work,
            branch: "cs/unpushed",
          }),
        );
      }),
  );

  it.effect("ignores a different remote with a same-name branch ahead of HEAD", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      checkout.git("remote", "add", "fork", checkout.fork);
      checkout.git("push", "-q", "fork", "cs/work");

      const watch = yield* capturePushWatch(checkout.read, {
        worktree: checkout.work,
        branch: "cs/work",
      });
      assert.equal(watch?.trackingRef, "refs/remotes/origin/cs/work");

      checkout.git("commit", "-q", "--allow-empty", "-m", "fork-only");
      checkout.git("push", "-q", "fork", "cs/work");

      assert.isUndefined(
        yield* pushedPast(checkout.read, {
          head: checkout.head,
          trackingRef: watch!.trackingRef,
          baselineTip: watch!.baselineTip,
        }),
      );
    }),
  );

  it.effect("prefers %(push) over %(upstream) in triangular workflows", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      checkout.git("remote", "add", "fork", checkout.fork);
      checkout.git("config", "branch.cs/work.pushRemote", "fork");
      checkout.git("config", "push.default", "current");

      const watch = yield* capturePushWatch(checkout.read, {
        worktree: checkout.work,
        branch: "cs/work",
      });
      assert.equal(watch?.trackingRef, "refs/remotes/fork/cs/work");
      assert.isNull(watch?.baselineTip);

      // Pushing to origin (upstream, not push target) does NOT cancel.
      checkout.git("commit", "-q", "--allow-empty", "-m", "next");
      checkout.git("push", "-q", "origin", "cs/work");
      assert.isUndefined(
        yield* pushedPast(checkout.read, {
          head: checkout.head,
          trackingRef: watch!.trackingRef,
          baselineTip: watch!.baselineTip,
        }),
      );

      // Pushing to fork (exact push target) DOES cancel.
      checkout.git("push", "-q", "fork", "cs/work");
      assert.equal(
        yield* pushedPast(checkout.read, {
          head: checkout.head,
          trackingRef: watch!.trackingRef,
          baselineTip: watch!.baselineTip,
        }),
        checkout.git("rev-parse", "HEAD"),
      );
    }),
  );

  it.effect("excludes main, master, custom remote HEAD default branches, and unowned remotes", () =>
    Effect.gen(function* () {
      using mainCheckout = makeCheckout({ defaultBranch: "main" });
      assert.isNull(
        yield* capturePushWatch(mainCheckout.read, {
          worktree: mainCheckout.work,
          branch: "main",
        }),
      );
      // A branch whose upstream tracks origin/main is also excluded.
      mainCheckout.git("checkout", "-q", "-b", "cs/tracks-main", "--track", "origin/main");
      assert.isNull(
        yield* capturePushWatch(mainCheckout.read, {
          worktree: mainCheckout.work,
          branch: "cs/tracks-main",
        }),
      );

      // Custom remote default branch `trunk` (via refs/remotes/origin/HEAD) is excluded.
      using trunkCheckout = makeCheckout({ defaultBranch: "trunk" });
      assert.isNull(
        yield* capturePushWatch(trunkCheckout.read, {
          worktree: trunkCheckout.work,
          branch: "trunk",
        }),
      );

      // Without `origin` or explicit tracking config, no remote is guessed.
      mainCheckout.git("checkout", "-q", "-b", "cs/no-origin");
      mainCheckout.git("remote", "remove", "origin");
      mainCheckout.git("remote", "add", "fork", mainCheckout.fork);
      assert.isNull(
        yield* capturePushWatch(mainCheckout.read, {
          worktree: mainCheckout.work,
          branch: "cs/no-origin",
        }),
      );
    }),
  );

  it.effect(
    "never watches a differently named upstream base branch (stacked PR, trunk without origin/HEAD, or t3-merge-base)",
    () =>
      Effect.gen(function* () {
        using checkout = makeCheckout();
        // Stacked PR: cs/part-2 branches from origin/cs/work (its upstream is a different branch).
        checkout.git("checkout", "-q", "-b", "cs/part-2", "--track", "origin/cs/work");
        assert.isNull(
          yield* capturePushWatch(checkout.read, {
            worktree: checkout.work,
            branch: "cs/part-2",
          }),
        );

        // Even with push.default = upstream, a branch's recorded t3-merge-base-ref / t3-merge-base is never watched.
        checkout.git("config", "push.default", "upstream");
        checkout.git("config", "branch.cs/part-2.t3-merge-base-ref", "refs/remotes/origin/cs/work");
        assert.isNull(
          yield* capturePushWatch(checkout.read, {
            worktree: checkout.work,
            branch: "cs/part-2",
          }),
        );
        checkout.git("config", "--unset", "branch.cs/part-2.t3-merge-base-ref");
        checkout.git("config", "branch.cs/part-2.t3-merge-base", "cs/work");
        assert.isNull(
          yield* capturePushWatch(checkout.read, {
            worktree: checkout.work,
            branch: "cs/part-2",
          }),
        );
        checkout.git("config", "--unset", "push.default");
        checkout.git("config", "--unset", "branch.cs/part-2.t3-merge-base");

        // Once cs/part-2 tracks its own remote branch, watching it succeeds.
        checkout.git("push", "-q", "-u", "origin", "cs/part-2");
        const ownWatch = yield* capturePushWatch(checkout.read, {
          worktree: checkout.work,
          branch: "cs/part-2",
        });
        assert.equal(ownWatch?.trackingRef, "refs/remotes/origin/cs/part-2");

        // Custom default branch `trunk` without refs/remotes/origin/HEAD: a child tracking origin/trunk is excluded.
        using trunkCheckout = makeCheckout({ defaultBranch: "trunk" });
        trunkCheckout.git("symbolic-ref", "-d", "refs/remotes/origin/HEAD");
        trunkCheckout.git("checkout", "-q", "-b", "cs/from-trunk", "--track", "origin/trunk");
        assert.isNull(
          yield* capturePushWatch(trunkCheckout.read, {
            worktree: trunkCheckout.work,
            branch: "cs/from-trunk",
          }),
        );
      }),
  );

  it.effect("ignores a force push that dropped HEAD and ignores a commit made but not pushed", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      const watch = (yield* capturePushWatch(checkout.read, {
        worktree: checkout.work,
        branch: "cs/work",
      }))!;

      // Local-only commit does not cancel.
      checkout.git("commit", "-q", "--allow-empty", "-m", "unpushed");
      assert.isUndefined(
        yield* pushedPast(checkout.read, {
          head: checkout.head,
          trackingRef: watch.trackingRef,
          baselineTip: watch.baselineTip,
        }),
      );

      // Force push that rewrites history dropping HEAD does not cancel.
      checkout.git("reset", "-q", "--hard", "main");
      checkout.git("commit", "-q", "--allow-empty", "-m", "rewritten");
      checkout.git("push", "-q", "--force", "origin", "cs/work");
      assert.isUndefined(
        yield* pushedPast(checkout.read, {
          head: checkout.head,
          trackingRef: watch.trackingRef,
          baselineTip: watch.baselineTip,
        }),
      );
    }),
  );
});

describe("isStrictAncestor", () => {
  it.effect(
    "accepts forward descendants and rejects reverse/reset, equal, and rewritten commits",
    () =>
      Effect.gen(function* () {
        using checkout = makeCheckout();
        const first = checkout.head;
        checkout.git("commit", "-q", "--allow-empty", "-m", "second");
        const second = checkout.git("rev-parse", "HEAD");
        checkout.git("reset", "-q", "--hard", "main");
        checkout.git("commit", "-q", "--allow-empty", "-m", "diverged");
        const diverged = checkout.git("rev-parse", "HEAD");

        assert.isTrue(yield* isStrictAncestor(checkout.read, first, second));
        assert.isFalse(yield* isStrictAncestor(checkout.read, second, first));
        assert.isFalse(yield* isStrictAncestor(checkout.read, first, first));
        assert.isFalse(yield* isStrictAncestor(checkout.read, first, diverged));

        assert.strictEqual(yield* strictAncestorStatus(checkout.read, first, second), "ancestor");
        assert.strictEqual(
          yield* strictAncestorStatus(checkout.read, first, diverged),
          "not-ancestor",
        );
        assert.strictEqual(
          yield* strictAncestorStatus(() => Effect.succeed(null), "1".repeat(40), "2".repeat(40)),
          "error",
        );
        assert.strictEqual(
          yield* strictAncestorStatus(
            () => Effect.succeed({ exitCode: 128, stdout: "" }),
            "1".repeat(40),
            "2".repeat(40),
          ),
          "error",
        );
      }),
  );
});

describe("isCancellablePureCheckCommand", () => {
  it.each([
    "vp run check:changed",
    "vp run check-changed",
    "vp run typecheck",
    "vp run build",
    "vp run test",
    "vp run --filter @t3tools/server typecheck",
    "vp run --filter=@t3tools/server test",
    "vp test run apps/server/src/git/supersededHead.test.ts",
    'vp test run foo.test.ts -t "handles a && b"',
    "pnpm exec vp run check:changed",
    "npx vitest run src/foo.test.ts",
    "vitest run src/foo.test.ts",
    "node --test wait.test.cjs",
    "node scripts/check-changed.ts --base origin/main",
    "pnpm test",
    "pnpm --filter @t3tools/server run typecheck",
    "dotnet test Foo.sln --no-restore",
    "CI=1 timeout 300 vp run check:changed",
    "env CI=1 NODE_ENV=test vp test",
  ])("allows pure check command: %s", (command) => {
    assert.isTrue(isCancellablePureCheckCommand(command));
  });

  it.each([
    "vp run check:changed && node .github/scripts/landing-turn.cjs land",
    'git commit -m "fix" && vp test && git push',
    "vp test && git push origin cs/work",
    "vp test; git push",
    "vp test || true",
    "cd apps/server && vp test",
    "node .github/scripts/landing-turn.cjs land",
    "node scripts/upstream-sync.ts",
    "git push origin cs/work",
    'git commit -m "msg"',
    'bash -c "vp run check:changed"',
    'sh -lc "vp test && git push"',
    "vp check --fix",
    "vp run check --write",
    "vitest run -u",
    "vitest --update-snapshots",
    'node --test -e "process.exit(0)"',
    "node --test --require=./mutate.cjs a.test.cjs",
    "vp test > out.log",
    "vp test | tee out.log",
    "$(echo vp) test",
    'vp test "$(git push)"',
    "vp test\ngit push",
    String.raw`vp test $'\'' && git push #\'`,
    "vp run dev",
    "vp fmt",
  ])("rejects non-pure, compound, mutating, or wrapped command: %s", (command) => {
    assert.isFalse(isCancellablePureCheckCommand(command));
  });
});
