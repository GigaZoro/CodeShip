import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import type * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { checkMissingWorktreeBranch } from "./missingWorktreeBranch.ts";

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-missing-worktree-config-" }).pipe(
      Layer.provide(services),
    ),
  ),
  Layer.provideMerge(services),
);

const noPullRequest: GitManager.GitManager["Service"]["branchPullRequest"] = () =>
  Effect.succeed(null);

const mergedPullRequest =
  (
    headSha: string,
    baseRef = "main",
    repositoryKey = "example.test/owner/repository",
  ): GitManager.GitManager["Service"]["branchPullRequest"] =>
  () =>
    Effect.succeed({
      number: 7,
      title: "Feature",
      url: "https://example.test/owner/repository/pull/7",
      baseRef,
      headRef: "feature",
      state: "merged",
      repositoryKey,
      updatedAt: "2026-12-10T00:00:00.000Z",
      closedAt: null,
      mergedAt: "2026-12-10T00:00:00.000Z",
      headSha,
    });

/** A project repository cloned from a bare origin, with `feature` one commit ahead of main. */
const project = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-missing-worktree-" });
  const origin = `${root}/origin.git`;
  const cwd = `${root}/project`;
  const git = (args: ReadonlyArray<string>, at = cwd) =>
    driver
      .execute({ operation: "test.missingWorktree", cwd: at, args: [...args] })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const commit = (message: string) =>
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", message]);
  yield* git(["init", "--bare", "-b", "main", origin], root);
  yield* git(["clone", origin, cwd], root);
  yield* commit("base");
  yield* git(["push", "origin", "main"]);
  yield* git(["switch", "-c", "feature"]);
  const tip = yield* commit("feature work").pipe(Effect.andThen(git(["rev-parse", "HEAD"])));
  yield* git(["switch", "main"]);
  const check = (
    branchPullRequest = noPullRequest,
    branch = "feature",
    recordedTip?: string,
    asked = driver,
  ) =>
    checkMissingWorktreeBranch(
      {
        repositoryPath: cwd,
        branch,
        repositoryKey: "example.test/owner/repository",
        threadId: "thread:missing",
        recordedTip: recordedTip ?? null,
      },
      { driver: asked, branchPullRequest },
    );
  return { cwd, origin, driver, git, tip, check };
});

it.layer(layer)("checkMissingWorktreeBranch", (it) => {
  it.effect("reports a local branch one commit ahead of main as unlanded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { tip, check } = yield* project;
        assert.deepEqual(yield* check(), { status: "unlanded", tip });
      }),
    ),
  );

  it.effect("reports the branch as landed once main holds it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, check } = yield* project;
        yield* git(["merge", "--ff-only", "feature"]);
        yield* git(["push", "origin", "main"]);
        assert.deepEqual(yield* check(), { status: "landed" });
      }),
    ),
  );

  it.effect("reports a squash merge as landed through its merged pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { tip, check } = yield* project;
        assert.deepEqual(yield* check(mergedPullRequest(tip)), { status: "landed" });
        assert.deepEqual(yield* check(mergedPullRequest(tip, "side")), { status: "unlanded", tip });
        assert.deepEqual(
          yield* check(mergedPullRequest(tip, "main", "example.test/other/repository")),
          { status: "unlanded", tip },
        );
        assert.deepEqual(yield* check(mergedPullRequest("older-head")), {
          status: "unlanded",
          tip,
        });
      }),
    ),
  );

  it.effect("finds a branch deleted locally on origin", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, tip, check } = yield* project;
        yield* git(["push", "origin", "feature"]);
        yield* git(["branch", "-D", "feature"]);
        yield* git(["update-ref", "-d", "refs/remotes/origin/feature"]);
        assert.deepEqual(yield* check(), { status: "unlanded", tip });
      }),
    ),
  );

  it.effect("holds a branch that no ref holds any more", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, check } = yield* project;
        yield* git(["branch", "-D", "feature"]);
        assert.equal((yield* check()).status, "unknown");
      }),
    ),
  );

  it.effect("checks a retained tip after both branch heads disappear and after name reuse", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, check, tip } = yield* project;
        yield* git(["update-ref", `refs/t3/parked/thread-missing/${tip}`, tip]);
        yield* git(["branch", "-D", "feature"]);
        assert.deepEqual(yield* check(), { status: "unlanded", tip });
        yield* git(["branch", "feature", "main"]);
        assert.notEqual((yield* check()).status, "landed");
      }),
    ),
  );

  it.effect("checks the last recorded commit when the branch is gone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, check, tip } = yield* project;
        yield* git(["branch", "-D", "feature"]);
        assert.deepEqual(yield* check(noPullRequest, "feature", tip), { status: "unlanded", tip });
      }),
    ),
  );

  it.effect("does not trust a stale default branch when refresh fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, check, cwd } = yield* project;
        yield* git(["merge", "--ff-only", "feature"]);
        yield* git(["push", "origin", "main"]);
        yield* git(["remote", "set-url", "origin", `${cwd}/missing`]);
        assert.equal((yield* check()).status, "unknown");
      }),
    ),
  );

  it.effect.each(["listing the branches", "fetching the default branch"] as const)(
    "leaves a remote alone for ten minutes that it could not connect to while %s",
    (step) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { driver, git, origin, check } = yield* project;
          yield* git(["merge", "--ff-only", "feature"]);
          yield* git(["push", "origin", "main"]);
          const cutOff = git(["remote", "set-url", "origin", "https://127.0.0.1:1/repo.git"]);
          if (step === "listing the branches") yield* cutOff;
          const first = yield* check(noPullRequest, "feature", undefined, {
            ...driver,
            fetchRemoteTrackingBranch: (input) =>
              cutOff.pipe(Effect.andThen(driver.fetchRemoteTrackingBranch(input))),
          });
          assert.equal(first.status, "unknown");
          yield* git(["remote", "set-url", "origin", origin]);
          assert.equal((yield* check()).status, "unknown");
          yield* TestClock.adjust("10 minutes");
          assert.deepEqual(yield* check(), { status: "landed" });
        }),
      ),
  );

  it.effect("reports a landed branch only on origin as landed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, check } = yield* project;
        yield* git(["push", "origin", "feature"]);
        yield* git(["merge", "--ff-only", "feature"]);
        yield* git(["push", "origin", "main"]);
        yield* git(["branch", "-D", "feature"]);
        yield* git(["update-ref", "-d", "refs/remotes/origin/feature"]);
        assert.deepEqual(yield* check(), { status: "landed" });
      }),
    ),
  );

  it.effect.each(["main^0", "main~0", "main@{0}", "mai*", "-main", "", "a..b"])(
    "reports the branch name %j as unknown rather than reading it as a revision",
    (branch) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { check } = yield* project;
          const result = yield* check(noPullRequest, branch);
          assert.equal(result.status, "unknown");
        }),
      ),
  );

  it.effect("reports a failed git call as unknown, never landed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const notRepository = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-missing-worktree-none-",
        });
        const result = yield* checkMissingWorktreeBranch(
          {
            repositoryPath: notRepository,
            branch: "feature",
            repositoryKey: null,
            recordedTip: null,
            threadId: "missing",
          },
          { driver, branchPullRequest: noPullRequest },
        );
        assert.equal(result.status, "unknown");
      }),
    ),
  );
});
