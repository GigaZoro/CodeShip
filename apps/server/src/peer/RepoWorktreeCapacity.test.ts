import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError, GitManagerError } from "@t3tools/contracts/git";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";

const worktree = (threadId: string) => ({
  threadId: ThreadId.make(threadId),
  cwd: `/worktrees/${threadId}`,
  revision: "head",
});

const withCheck = (
  unmergedWork: GitWorkflowService.GitWorkflowService["Service"]["unmergedWork"],
) =>
  Effect.provide(
    RepoWorktreeCapacity.layer.pipe(
      Layer.provide(Layer.mock(GitWorkflowService.GitWorkflowService)({ unmergedWork })),
    ),
  );

const nodeServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** The real Git workflow, whose repository lookup is `detect`. */
const withRepositoryDetection = (
  detect: VcsDriverRegistry.VcsDriverRegistry["Service"]["detect"],
) =>
  Effect.provide(
    RepoWorktreeCapacity.layer.pipe(
      Layer.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({ detect })),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
          Layer.provide(Layer.mock(ProjectStore.ProjectStoreV2)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-capacity-" }).pipe(
              Layer.provide(nodeServices),
            ),
          ),
          Layer.provideMerge(nodeServices),
        ),
      ),
    ),
  );

/** The first read starts the check; this answers once the check has had `after` to finish. */
const readAfter = (threadId: string, after: Duration.Input) =>
  Effect.gen(function* () {
    const capacity = yield* RepoWorktreeCapacity.RepoWorktreeCapacity;
    const first = yield* capacity.read(worktree(threadId)).pipe(Effect.forkChild);
    yield* TestClock.adjust(after);
    yield* Fiber.join(first);
    return yield* capacity.read(worktree(threadId));
  });

describe("RepoWorktreeCapacity", () => {
  it.effect("classifies a check that outlives its time limit as timed out, with its run time", () =>
    readAfter("thread:wedged", "10 seconds").pipe(
      withCheck(() => Effect.never),
      Effect.map((reading) =>
        assert.deepStrictEqual(reading, {
          reason: "worktree status unavailable",
          check: { outcome: "timed_out", elapsedMs: 10_000 },
        }),
      ),
    ),
  );

  it.effect("classifies Git's own command timeout as timed out", () =>
    readAfter("thread:git-timeout", "3 seconds").pipe(
      withCheck(({ cwd }) =>
        Effect.fail(
          new GitCommandError({
            operation: "GitVcsDriver.statusDetailsLocal",
            command: "git status",
            cwd,
            reason: "timed_out",
            detail: "Git did not answer.",
          }),
        ).pipe(Effect.delay("3 seconds")),
      ),
      Effect.map((reading) =>
        assert.deepStrictEqual(reading.check, { outcome: "timed_out", elapsedMs: 3_000 }),
      ),
    ),
  );

  it.effect(
    "classifies a check that fails before its time limit as failed, with its run time",
    () =>
      readAfter("thread:broken", "1500 millis").pipe(
        withCheck(({ cwd }) =>
          Effect.fail(
            new GitManagerError({
              operation: "GitWorkflowService.unmergedWork",
              cwd,
              detail: "Git does not recognize this worktree's .git.",
            }),
          ).pipe(Effect.delay("1500 millis")),
        ),
        Effect.map((reading) =>
          assert.deepStrictEqual(reading, {
            reason: "worktree status unavailable",
            check: { outcome: "failed", elapsedMs: 1_500 },
          }),
        ),
      ),
  );

  it.effect("reports how long an unanswered check has waited", () =>
    Effect.gen(function* () {
      const capacity = yield* RepoWorktreeCapacity.RepoWorktreeCapacity;
      const read = yield* capacity.read(worktree("thread:waiting")).pipe(Effect.forkChild);
      yield* TestClock.adjust("250 millis");
      assert.deepStrictEqual(yield* Fiber.join(read), {
        reason: "worktree check pending",
        check: { outcome: "pending", elapsedMs: 250 },
      });
    }).pipe(withCheck(() => Effect.never)),
  );

  it.effect("keeps each check's own classification and timing when several go unanswered", () =>
    Effect.gen(function* () {
      const capacity = yield* RepoWorktreeCapacity.RepoWorktreeCapacity;
      const ids = ["thread:a-wedged", "thread:b-broken", "thread:c-wedged", "thread:d-broken"];
      // Started together, as the machine's check slots allow, so each has run the full 10 seconds.
      const first = yield* Effect.forEach(ids, (id) => capacity.read(worktree(id)), {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(first);
      const readings = yield* Effect.forEach(ids, (id) => capacity.read(worktree(id)));
      assert.deepStrictEqual(
        readings.map(({ check }) => check),
        [
          { outcome: "timed_out", elapsedMs: 10_000 },
          { outcome: "failed", elapsedMs: 2_000 },
          { outcome: "timed_out", elapsedMs: 10_000 },
          { outcome: "failed", elapsedMs: 2_000 },
        ],
      );
    }).pipe(
      withCheck(({ cwd }) =>
        cwd.includes("broken")
          ? Effect.fail(
              new GitManagerError({ operation: "test", cwd, detail: "broken checkout" }),
            ).pipe(Effect.delay("2 seconds"))
          : Effect.never,
      ),
    ),
  );

  it.effect("classifies a repository lookup that timed out inside a Git workflow error", () =>
    readAfter("thread:slow-lookup", "5 seconds").pipe(
      withRepositoryDetection(({ cwd }) =>
        Effect.fail(
          new VcsProcessTimeoutError({
            operation: "GitVcsDriver.detectRepository",
            command: "git",
            cwd,
            timeoutMs: 5000,
          }),
        ).pipe(Effect.delay("5 seconds")),
      ),
      Effect.map((reading) =>
        assert.deepStrictEqual(reading, {
          reason: "worktree status unavailable",
          check: { outcome: "timed_out", elapsedMs: 5_000 },
        }),
      ),
    ),
  );

  it.effect(
    "tells a read a newer revision superseded how long that revision's check has waited",
    () =>
      Effect.gen(function* () {
        const capacity = yield* RepoWorktreeCapacity.RepoWorktreeCapacity;
        const moved = worktree("thread:moved");
        const older = yield* capacity
          .read({ ...moved, revision: "older" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("50 millis");
        yield* capacity
          .read({ ...moved, revision: "newer" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("50 millis");
        assert.deepStrictEqual(yield* Fiber.join(older), {
          reason: "worktree check pending",
          check: { outcome: "pending", elapsedMs: 50 },
        });
      }).pipe(
        withCheck(() =>
          Effect.succeed({ refName: "topic", changedFileCount: 0, unmergedCommitCount: 0 }).pipe(
            Effect.delay("100 millis"),
          ),
        ),
      ),
  );

  it.effect("adds no check detail to a check that answered", () =>
    readAfter("thread:unlanded", "100 millis").pipe(
      withCheck(() =>
        Effect.succeed({ refName: "topic", changedFileCount: 0, unmergedCommitCount: 2 }).pipe(
          Effect.delay("100 millis"),
        ),
      ),
      Effect.map((reading) => assert.deepStrictEqual(reading, { reason: "unmerged commits" })),
    ),
  );
});
