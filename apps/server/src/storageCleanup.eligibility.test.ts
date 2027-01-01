// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { ProjectId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS, WorktreeCleanupRules } from "@t3tools/contracts/settings";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { SCAN_CACHE_DIRECTORY_NAME } from "./usage/usageScanCache.ts";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { observeWorkspaceStarts } from "./workspace/workspaceLease.ts";
import * as ParkedWork from "./orchestration-v2/ParkedWork.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { queueWorktreeRelease } from "./workspace/worktreeRelease.ts";
import { decodeReleaseRequest } from "./workspace/WorktreeOwnershipStore.ts";
import * as GitManager from "./git/GitManager.ts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  storageCleanupActivityAt,
  storageCleanupPullRequestMerged,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";
import {
  DAY_MS,
  NOW_MS,
  at,
  cleanupFixture,
  cleanupTestLayer,
  pausedMeasurementFixture,
  runCleanupTest,
  seedDelegateResult,
  shell,
  sqliteWithOwnershipLayer,
} from "./storageCleanup.testkit.ts";

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each(["running", "starting", "preparing", "waiting", "queued"] as const)(
    "retains a worktree while its thread is %s",
    (status) => {
      expect(
        storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while background work is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
          },
          NOW_MS,
          DEFAULT_SERVER_SETTINGS,
        ),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while a runtime request is pending",
    (status) => {
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus(status),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-1"),
              kind: "command",
              createdAt: at(0),
            },
          },
          NOW_MS,
          DEFAULT_SERVER_SETTINGS,
        ),
      ).toBe(false);
    },
  );

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), activeRunId: RunId.make("run") },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), latestUserMessageAt: at(-1_000) },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each([
    { name: "snoozed until a future reset", snooze: true, resetIn: DAY_MS, idle: false },
    { name: "set to auto-resume", autoResume: true, resetIn: DAY_MS, idle: false },
    { name: "with recovery turned off", resetIn: DAY_MS, idle: true },
    { name: "auto-resuming after the reset", autoResume: true, resetIn: -1_000, idle: false },
    { name: "snoozed past its reset", snooze: true, resetIn: -1_000, idle: true },
    {
      name: "settled with an auto-resume pending",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    { name: "not yet armed by the recovery worker", armed: false, resetIn: DAY_MS, idle: false },
    {
      name: "not yet armed, auto-resume after reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -1_000,
      idle: false,
    },
    {
      name: "never armed because its reset is days overdue",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
    {
      name: "not armed with recovery settings off",
      armed: false,
      settingsOff: true,
      resetIn: DAY_MS,
      idle: true,
    },
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      settingsOff,
      resetIn,
      idle,
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume, snooze } : null,
          },
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting, snoozeLimitedThreads: !settingsOff },
        ),
      ).toBe(idle);
    },
  );

  it("uses V2 run activity instead of metadata refreshes for retention", () => {
    const thread = candidate();
    const runTime = at(-3 * DAY_MS);
    expect(
      storageCleanupActivityAt({ ...thread, latestRunCompletedAt: runTime, updatedAt: at(0) }),
    ).toBe(DateTime.toEpochMillis(runTime));
  });

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["was merged into its stack parent", { baseRef: "stack-parent" }],
    ["was merged without a reported head commit", { headSha: null }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
    ["was closed without merging", { state: "closed" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

it.live("releases the bound family only after every member settles and delivers", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fixture = yield* cleanupFixture(undefined, true, sql);
      fixture.disable();
      const ownerRunId = RunId.make("root-run");
      const childRunId = RunId.make("child-run");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: ownerRunId,
        latestRunCompletedAt: at(-DAY_MS),
        settledAt: at(-DAY_MS),
        settledOverride: "settled",
      });
      const child = {
        ...owner,
        id: ThreadId.make("child"),
        latestRunId: childRunId,
        latestRunCompletedAt: at(-2 * DAY_MS),
        lineage: {
          ...owner.lineage,
          parentThreadId: owner.id,
          relationshipToParent: "subagent" as const,
        },
      };
      fixture.setThreads([child, owner]);
      const recordParentRead = yield* seedDelegateResult(sql, {
        childId: child.id,
        childRunId,
        parentId: owner.id,
        observerRunId: ownerRunId,
      });
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId: ownerRunId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      const baseRequest = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      const request = {
        ...baseRequest,
        family: [child, owner].map((member) => ({
          threadId: member.id,
          runId: member.latestRunId!,
          projectId: member.projectId,
          lineage: member.lineage,
        })),
      };
      yield* fixture.ownershipStore.queueRelease({ request });
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Parent has not received this delegate's result",
      );
      yield* recordParentRead;
      for (const changed of [
        { ...child, status: "failed" as const, settledAt: at(-3 * DAY_MS) },
        { ...child, latestRunId: RunId.make("another-run"), latestUserMessageAt: at(0) },
        { ...child, settledAt: null },
      ]) {
        fixture.setThreads([owner, changed]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      }
      fixture.setThreads([owner, { ...child, latestRunId: RunId.make("another-run") }]);
      expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
        outcome: "kept",
        reason: "Withdrew release request superseded by finished run another-run",
      });
      expect((yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe(
        null,
      );
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      yield* fixture.ownershipStore.queueRelease({ request });
      fixture.setThreads([
        owner,
        child,
        shell({ id: ThreadId.make("other"), worktreePath: fixture.worktree }),
      ]);
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      const staleParent = NodePath.join(fixture.repo, "former-worktree-parent");
      yield* fixture.fs.writeFileString(staleParent, "replacement");
      const historical = shell({
        id: ThreadId.make("historical"),
        worktreePath: NodePath.join(staleParent, NodePath.basename(fixture.worktree)),
        archivedAt: at(-DAY_MS),
      });
      fixture.setThreads([child, owner, historical]);
      const waiting = yield* Deferred.make<void>();
      const withLock = fixture.threadCommands.withLock;
      const tracked = NodePath.join(fixture.worktree, "tracked.txt");
      const localData = isWindowsHost
        ? tracked + ":owner-data"
        : NodePath.join(fixture.repo, "tracked-alias");
      const sweep = yield* withLock(
        child.id,
        Effect.gen(function* () {
          using _lock = vi
            .spyOn(fixture.threadCommands, "withLock")
            .mockImplementation(
              <A, E, R>(id: ThreadId, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
                (id === child.id ? Deferred.succeed(waiting, undefined) : Effect.void).pipe(
                  Effect.andThen(withLock(id, effect)),
                ),
            );
          const checking = yield* fixture.service.runNow.pipe(Effect.forkChild);
          expect(
            yield* Effect.raceFirst(
              Deferred.await(waiting).pipe(Effect.as("waiting")),
              Fiber.join(checking).pipe(Effect.map((r) => r.entries[0]?.reason)),
            ),
          ).toBe("waiting");
          if (isWindowsHost)
            yield* Effect.promise(() => NodeFSP.writeFile(localData, "owner data"));
          else yield* fixture.fs.link(tracked, localData);
          return checking;
        }),
      );
      const held = (yield* Fiber.join(sweep)).entries.find((item) => item.threadId === owner.id);
      expect(held?.outcome, held?.reason).toBe("kept");
      expect(held?.reason).toContain(
        isWindowsHost ? "private-stream" : 'unverified hard links at "tracked.txt"',
      );
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
      });
      if (isWindowsHost)
        expect(yield* Effect.promise(() => NodeFSP.readFile(localData, "utf8"))).toBe("owner data");
      yield* Effect.promise(() => NodeFSP.unlink(localData));
      const report = yield* fixture.service.runNow;
      const entry = report.entries.find((item) => item.threadId === owner.id);
      expect(report.entries.some((item) => item.threadId === historical.id)).toBe(false);
      expect(entry?.outcome, entry?.reason).toBe("removed");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      expect(
        (yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"])).stdout,
      ).not.toContain(fixture.worktree);
    }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
  ),
);

const insertNativeSubagent = (
  sql: SqlClient.SqlClient,
  row: {
    id: string;
    parentThreadId: ThreadId;
    runId: string | null;
    childThreadId: ThreadId;
    status: string;
    at: DateTime.Utc;
  },
) => {
  const time = DateTime.formatIso(row.at);
  return sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
      status, started_at, completed_at, updated_at, payload_json
    ) VALUES (
      ${row.id}, ${row.parentThreadId}, ${row.runId}, 'node:parent', 'antigravity',
      ${row.childThreadId}, 'provider_native', ${row.status}, ${time}, ${time}, ${time}, '{}'
    )
  `;
};

it.live(
  "removes a released family with finished provider-native subagents and holds while one runs or is superseded",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerRunId = RunId.make("root-run");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRunId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        const nativeChild = {
          ...owner,
          id: ThreadId.make("thread:subagent:native-1"),
          status: "idle" as const,
          latestRunId: null,
          latestRunCompletedAt: null,
          settledAt: at(-2 * DAY_MS),
          settledOverride: "settled" as const,
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            ...owner.lineage,
            parentThreadId: owner.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([nativeChild, owner]);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
          ) VALUES (
            ${ownerRunId}, ${owner.id}, 1, 'antigravity', 'completed', ${DateTime.formatIso(at(-2 * DAY_MS))},
            ${DateTime.formatIso(at(-DAY_MS))}, '{}'
          )
        `;
        yield* insertNativeSubagent(sql, {
          id: "node:native-1",
          parentThreadId: owner.id,
          runId: ownerRunId,
          childThreadId: nativeChild.id,
          status: "idle",
          at: at(-2 * DAY_MS),
        });
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: ownerRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const baseRequest = yield* decodeReleaseRequest(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
        );
        yield* fixture.ownershipStore.queueRelease({
          request: {
            ...baseRequest,
            family: [
              {
                threadId: owner.id,
                runId: ownerRunId,
                projectId: owner.projectId,
                lineage: owner.lineage,
              },
              {
                threadId: nativeChild.id,
                runId: ownerRunId,
                projectId: nativeChild.projectId,
                lineage: nativeChild.lineage,
              },
            ],
          },
        });

        // While running, the checkout stays held.
        yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET status = 'running', completed_at = NULL
          WHERE subagent_id = 'node:native-1'
        `;
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");

        // A newer native subagent invocation on another run holds the approved release.
        yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET status = 'idle', completed_at = ${DateTime.formatIso(at(-2 * DAY_MS))}
          WHERE subagent_id = 'node:native-1'
        `;
        yield* insertNativeSubagent(sql, {
          id: "node:native-2",
          parentThreadId: owner.id,
          runId: "root-run-2",
          childThreadId: nativeChild.id,
          status: "completed",
          at: at(-DAY_MS),
        });
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");

        yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'node:native-2'`;

        // The native child's pending or running durable effect holds the release; a failed one
        // is terminal, so it does not.
        const effectAt = DateTime.formatIso(at(-DAY_MS));
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "native-steer",
          command_id: "native-steer",
          thread_id: nativeChild.id,
          effect_type: "provider-turn.steer",
          payload_json: "{}",
          status: "pending",
          available_at: effectAt,
          created_at: effectAt,
          updated_at: effectAt,
        })}`;
        for (const status of ["pending", "running"]) {
          yield* sql`UPDATE orchestration_v2_effect_outbox SET status = ${status} WHERE effect_id = 'native-steer'`;
          const held = (yield* fixture.service.runNow).entries.find(
            (item) => item.threadId === owner.id,
          );
          expect(held?.outcome, held?.reason).toBe("kept");
          expect(held?.reason).toContain("durable effect is pending");
        }
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'failed' WHERE effect_id = 'native-steer'`;

        // Once only the approved finished native subagent remains, cleanup removes the worktree.
        const report = yield* fixture.service.runNow;
        const entry = report.entries.find((item) => item.threadId === owner.id);
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.live(
  "removes a released family with a finished nested provider-native subagent under its ancestor's run and holds while it runs",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerRunId = RunId.make("root-run");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRunId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        const nativeSubagent = (id: string, parentThreadId: ThreadId) => ({
          ...owner,
          id: ThreadId.make(id),
          status: "idle" as const,
          latestRunId: null,
          latestRunCompletedAt: null,
          settledAt: at(-2 * DAY_MS),
          settledOverride: "settled" as const,
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            ...owner.lineage,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        });
        const workflow = nativeSubagent("thread:subagent:workflow", owner.id);
        const critic = nativeSubagent("thread:subagent:critic", workflow.id);
        fixture.setThreads([critic, workflow, owner]);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
          ) VALUES (
            ${ownerRunId}, ${owner.id}, 1, 'antigravity', 'completed', ${DateTime.formatIso(at(-2 * DAY_MS))},
            ${DateTime.formatIso(at(-DAY_MS))}, '{}'
          )
        `;
        yield* insertNativeSubagent(sql, {
          id: "node:workflow",
          parentThreadId: owner.id,
          runId: ownerRunId,
          childThreadId: workflow.id,
          status: "completed",
          at: at(-2 * DAY_MS),
        });
        yield* insertNativeSubagent(sql, {
          id: "node:critic",
          parentThreadId: workflow.id,
          runId: null,
          childThreadId: critic.id,
          status: "running",
          at: at(-2 * DAY_MS),
        });
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: ownerRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const baseRequest = yield* decodeReleaseRequest(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
        );
        yield* fixture.ownershipStore.queueRelease({
          request: {
            ...baseRequest,
            family: [owner, workflow, critic].map((member) => ({
              threadId: member.id,
              runId: ownerRunId,
              projectId: member.projectId,
              lineage: member.lineage,
            })),
          },
        });

        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");

        yield* sql`
          UPDATE orchestration_v2_projection_subagents SET status = 'completed'
          WHERE subagent_id = 'node:critic'
        `;
        const report = yield* fixture.service.runNow;
        const entry = report.entries.find((item) => item.threadId === owner.id);
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.live("releases a settled family through ancestor aliases and rechecks new alias owners", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const parent = NodePath.dirname(fixture.worktree);
      const ownerAlias = NodePath.join(fixture.repo, "owner-worktrees");
      const otherAlias = NodePath.join(fixture.repo, "other-worktrees");
      const linkedCheckout = NodePath.join(fixture.repo, "checkout-link");
      for (const [target, alias] of [
        [parent, ownerAlias],
        [parent, otherAlias],
        [fixture.worktree, linkedCheckout],
      ] as const)
        yield* Effect.promise(() =>
          NodeFSP.symlink(target, alias, isWindowsHost ? "junction" : "dir"),
        );
      const root = shell({
        branch: "feature",
        worktreePath: NodePath.join(ownerAlias, NodePath.basename(fixture.worktree)),
        status: "completed",
        latestRunId: RunId.make("finished-root"),
        latestRunCompletedAt: at(-3 * DAY_MS),
        settledAt: at(-DAY_MS),
        settledOverride: "settled",
      });
      const side = shell({
        id: ThreadId.make("side"),
        latestRunId: RunId.make("finished-side"),
        latestRunCompletedAt: at(-2 * DAY_MS),
        status: "completed",
        branch: root.branch,
        worktreePath: fixture.worktree,
        lineage: {
          rootThreadId: root.id,
          parentThreadId: root.id,
          relationshipToParent: "fork",
          sideChat: true,
        },
      });
      fixture.setThreads([root, side]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: root.id,
        runId: root.latestRunId!,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const baseRequest = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      const request = {
        ...baseRequest,
        family: [root, side].map((member) => ({
          threadId: member.id,
          projectId: member.projectId,
          runId: member.latestRunId!,
          lineage: member.lineage,
        })),
      };
      yield* fixture.ownershipStore.queueRelease({ request });
      for (const changes of [
        { worktreePath: linkedCheckout },
        { settledOverride: "active" as const },
        { autoSettleDisabledAt: at(-DAY_MS) },
        { latestRunCompletedAt: at(0) },
        { updatedAt: at(0) },
        { snoozedUntil: at(DAY_MS) },
      ]) {
        fixture.setThreads([root, { ...side, ...changes }]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      }
      fixture.setThreads([root, side]);
      const unrelated = shell({
        id: ThreadId.make("unrelated-alias"),
        branch: root.branch,
        worktreePath: NodePath.join(otherAlias, NodePath.basename(fixture.worktree)),
      });
      fixture.setOpenSessionCwd(fixture.worktree);
      fixture.setSessionLive(false);
      fixture.setOnLiveCheck(Effect.sync(() => fixture.setThreads([root, side, unrelated])));
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Checkout is shared by another thread",
      );
      expect((yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe(
        "queued",
      );
      fixture.setOnLiveCheck(Effect.void);
      fixture.setThreads([root, side]);
      fixture.setDeletedThreads([{ ...unrelated, deletedAt: at(0) }]);
      expect(
        (yield* fixture.service.runNow).entries.find((entry) => entry.threadId === root.id)?.reason,
      ).toBe("Checkout still has a deleted owner");
      fixture.setDeletedThreads([]);
      {
        const receipt = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const switchBranch = fixture
          .command(fixture.worktree, ["switch", "-c", "replacement"])
          .pipe(
            Effect.asVoid,
            Effect.orDie,
            Effect.tap(() => Effect.sync(() => fixture.setOnLiveCheck(Effect.void))),
          );
        // Change only the branch, during the last session lookup with both family locks held.
        const withLock = fixture.threadCommands.withLock;
        using _lock = vi
          .spyOn(fixture.threadCommands, "withLock")
          .mockImplementation(
            <A, E, R>(id: ThreadId, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
              withLock(
                id,
                id === side.id
                  ? Effect.sync(() => fixture.setOnLiveCheck(switchBranch)).pipe(
                      Effect.andThen(effect),
                    )
                  : effect,
              ),
          );
        const held = (yield* fixture.service.runNow).entries[0];
        expect(held?.outcome, held?.reason).toBe("kept");
        expect(
          (yield* fixture.command(fixture.worktree, ["branch", "--show-current"])).stdout.trim(),
        ).toBe("replacement");
        expect(
          (yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"])).stdout.trim(),
        ).toBe(request.head);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: "queued",
          requestJson: receipt,
        });
        yield* fixture.command(fixture.worktree, ["switch", "feature"]);
      }
      const result = (yield* fixture.service.runNow).entries[0];
      expect(result?.outcome, result?.reason).toBe("removed");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
    }),
  ),
);

it.live(
  "rechecks deleted owners and ignores only a finished unused side chat from this checkout family",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const root = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: RunId.make("finished-root"),
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        const closed = shell({
          id: ThreadId.make("closed-side"),
          branch: root.branch,
          worktreePath: root.worktreePath,
          deletedAt: at(-DAY_MS),
          lineage: {
            rootThreadId: root.id,
            parentThreadId: root.id,
            relationshipToParent: "fork",
            sideChat: true,
          },
        });
        fixture.setThreads([root]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: root.id,
          runId: root.latestRunId!,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        fixture.setDeletedThreads([closed]);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Checkout still has a deleted owner",
        );
        fixture.setDeletedThreads([{ ...closed, projectId: ProjectId.make("other") }], [closed.id]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        fixture.setDeletedThreads(
          [{ ...closed, lineage: { ...closed.lineage, parentThreadId: ThreadId.make("missing") } }],
          [closed.id],
        );
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        fixture.setDeletedThreads([closed], [closed.id]);
        // A different deleted owner appears after the first ownership check.
        fixture.setOpenSessionCwd(fixture.worktree);
        fixture.setSessionLive(false);
        fixture.setOnLiveCheck(
          Effect.sync(() =>
            fixture.setDeletedThreads(
              [closed, { ...closed, id: ThreadId.make("another-owner") }],
              [closed.id],
            ),
          ),
        );
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Checkout still has a deleted owner",
        );
        fixture.setOnLiveCheck(Effect.void);
        fixture.setDeletedThreads([closed], [closed.id]);
        const result = (yield* fixture.service.runNow).entries[0];
        expect(result?.outcome, result?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
      }),
    ),
);

describe("subagent worktree ownership", () => {
  it.effect.each([
    "child",
    "grandchild",
    "immediate",
    "active-parent",
    "recent-settle",
    "settle-grace",
    "recent-child-activity",
    "running-child",
    "pending-child",
    "running-parent",
    "pending-parent",
    "unsettled-child",
    "pinned-child",
    "fork",
    "missing-parent",
    "cycle",
    "parked",
    "parking",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
        settledAt:
          scenario === "active-parent"
            ? null
            : scenario === "recent-settle" || scenario === "settle-grace"
              ? at(-30_000)
              : scenario === "immediate"
                ? at(-120_000)
                : at(-20 * DAY_MS),
        settledOverride: scenario === "active-parent" ? null : "settled",
        ...(scenario === "parked" ? { settledReason: "parked" as const } : {}),
        updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : ["grandchild", "running-parent", "pending-parent"].includes(scenario)
                  ? ThreadId.make("middle")
                  : root.id,
          rootThreadId: root.id,
          relationshipToParent: scenario === "fork" ? "fork" : "subagent",
        },
        status: scenario === "running-child" ? "running" : "completed",
        pendingBackgroundTasks:
          scenario === "pending-child" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt: scenario === "recent-child-activity" ? at(-2 * DAY_MS) : null,
        settledOverride: scenario === "unsettled-child" ? "active" : null,
        pinnedAt: scenario === "pinned-child" ? at(-DAY_MS) : null,
      });
      const middle = shell({
        id: ThreadId.make("middle"),
        status: scenario === "running-parent" ? "running" : "idle",
        pendingBackgroundTasks:
          scenario === "pending-parent" ? [{ taskId: "task", kind: "command" }] : [],
        lineage: {
          parentThreadId: root.id,
          rootThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, middle, root]);
      const report = yield* scenario === "parking"
        ? Effect.scoped(
            observeWorkspaceStarts(fixture.worktree, { operation: "park" }).pipe(
              Effect.andThen(fixture.service.runNow),
            ),
          )
        : fixture.service.runNow;
      const removed = ["child", "grandchild", "immediate"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "parked"
            ? "Work is parked"
            : scenario === "parking"
              ? "Parking is using this checkout"
              : scenario === "settle-grace"
                ? "Settled moments ago"
                : scenario === "recent-settle"
                  ? "Settled for 0 of 8 days"
                  : scenario === "recent-child-activity"
                    ? "Settled for 2 of 8 days"
                    : scenario === "running-child" || scenario === "pending-child"
                      ? "Thread is running or has pending work"
                      : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "keeps a parked chat's untracked, ignored and staged files through cleanup and un-settle",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
          worktreeAfterDays: 8,
        });
        const { worktree, command, fs } = fixture;
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
        const exclude = (yield* command(worktree, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        ])).stdout.trim();
        yield* fs.makeDirectory(NodePath.dirname(exclude), { recursive: true });
        yield* fs.writeFileString(exclude, "secret.env\n");
        yield* fs.writeFileString(`${worktree}/secret.env`, "ignored\n");
        const state = Effect.gen(function* () {
          return {
            status: (yield* command(worktree, ["status", "--porcelain=v1", "--ignored"])).stdout,
            staged: (yield* command(worktree, ["show", ":tracked.txt"])).stdout,
            untracked: yield* fs.readFileString(`${worktree}/draft.txt`),
            ignored: yield* fs.readFileString(`${worktree}/secret.env`),
          };
        });
        const before = yield* state;

        // Parking without a tracker takes work a remote holds.
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(worktree, ["remote", "add", "origin", remote]);
        yield* command(worktree, ["push", "origin", "main", "feature"]);
        const parked = yield* ParkedWork.ParkedWork.pipe(
          Effect.provide(ParkedWork.layer.pipe(Layer.provide(VcsProcess.layer))),
        );
        const result = yield* parked.park({
          threadId: "child",
          title: "Parked",
          worktreePath: worktree,
          branch: "feature",
          activityAtMs: NOW_MS,
          handoffCommand: null,
          stillIdle: Effect.succeed(true),
        });
        expect(result.status).toBe("parked");

        const chat = (overrides: Parameters<typeof shell>[0]) =>
          shell({
            id: ThreadId.make("child"),
            branch: "feature",
            worktreePath: worktree,
            updatedAt: at(-20 * DAY_MS),
            ...overrides,
          });
        for (const thread of [
          chat({
            settledOverride: "settled",
            settledReason: "parked",
            settledAt: at(-20 * DAY_MS),
          }),
          // Un-settled: back under the rules for open chats, which keep unlanded work.
          chat({ settledOverride: "active", settledAt: null }),
        ]) {
          fixture.setThreads([thread]);
          yield* fixture.service.runNow;
          expect(yield* state).toEqual(before);
        }
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a reopened chat's untracked and ignored files until it runs again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 0,
        worktreeAfterDays: 8,
      });
      const { worktree, fs } = fixture;
      yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
      // Un-settled from parked: no settled reason is left, and nothing ran since.
      fixture.setThreads([
        shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          updatedAt: at(-DAY_MS),
          latestRunRequestedAt: at(-20 * DAY_MS),
          latestUserMessageAt: at(-20 * DAY_MS),
          settledOverride: "active",
          settledAt: null,
          unsettledAt: at(-DAY_MS),
        }),
      ]);
      yield* fixture.service.runNow;
      expect(yield* fs.readFileString(`${worktree}/draft.txt`)).toBe("untracked\n");
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps files when a chat is parked and un-settled while cleanup checks it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 8,
      });
      const { worktree, fs } = fixture;
      yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
      const open = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: worktree,
        updatedAt: at(-20 * DAY_MS),
        latestRunRequestedAt: at(-20 * DAY_MS),
        latestUserMessageAt: at(-20 * DAY_MS),
      });
      fixture.setThreads([open]);
      fixture.setOnStatus(
        Effect.sync(() =>
          fixture.setThreads([
            { ...open, settledOverride: "active", unsettledAt: at(0), updatedAt: at(0) },
          ]),
        ),
      );
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        outcome: "kept",
        reason: "Reopened and not run since",
      });
      expect(yield* fs.readFileString(`${worktree}/draft.txt`)).toBe("untracked\n");
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps an idle subagent checkout whose parent is parked while cleanup checks it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 8,
      });
      const { worktree, fs } = fixture;
      yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
      const idle = {
        updatedAt: at(-20 * DAY_MS),
        latestRunRequestedAt: at(-20 * DAY_MS),
        latestUserMessageAt: at(-20 * DAY_MS),
      };
      // The parent is open at first, so the child's first settlement chain is empty.
      const parent = shell({ ...idle });
      const child = shell({
        ...idle,
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: worktree,
        lineage: {
          parentThreadId: parent.id,
          rootThreadId: parent.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, parent]);
      fixture.setOnStatus(
        Effect.sync(() =>
          fixture.setThreads([
            child,
            { ...parent, settledOverride: "settled", settledReason: "parked", settledAt: at(0) },
          ]),
        ),
      );
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({ outcome: "kept", reason: "Work is parked" });
      expect(yield* fs.readFileString(`${worktree}/draft.txt`)).toBe("untracked\n");
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["merge", "squash"] as const)(
    "removes an isolated subagent worktree whose branch reached the default branch through its parent's merged pull request (%s)",
    (strategy) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent work\n");
        yield* command(worktree, ["commit", "-am", "subagent work"]);
        // The parent merges the subagent's branch into its own and ships one pull request.
        yield* command(repo, ["branch", "parent-branch", "main"]);
        yield* command(repo, ["checkout", "parent-branch"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge subagent", "feature"]);
        yield* command(repo, ["checkout", "main"]);
        if (strategy === "merge") {
          yield* command(repo, [
            "merge",
            "--no-ff",
            "-m",
            "merge parent pull request",
            "parent-branch",
          ]);
        } else {
          yield* command(repo, ["merge", "--squash", "parent-branch"]);
          yield* command(repo, ["commit", "-m", "squash parent pull request"]);
        }
        yield* command(repo, ["push", "origin", "main"]);
        const parentHead = (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim();
        fixture.setBranchPullRequests({
          "parent-branch": {
            number: 7,
            title: "Parent work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "parent-branch",
            headSha: parentHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          settledAt: at(-DAY_MS),
          createdAt: at(-3 * DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);

        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  // A review subagent starts at its parent's unpushed commit; a parent that amends it lands it on
  // the default branch under another hash, so only that start commit shows the subagent added nothing.
  it.effect.each([
    { checkout: "untouched", outcome: "removed", reason: "It is still at the commit it was given" },
    { checkout: "committed", outcome: "kept", reason: "Inactive for 2 of 30 days" },
    { checkout: "dirty", outcome: "kept", reason: "Has uncommitted changes (1 file)" },
    { checkout: "started-from-branch", outcome: "kept", reason: "Inactive for 2 of 30 days" },
    { checkout: "unrecorded-start", outcome: "kept", reason: "Inactive for 2 of 30 days" },
    { checkout: "parent-active", outcome: "kept", reason: "Inactive for 2 of 30 days" },
  ] as const)(
    "a finished subagent's worktree at the commit it was started from is removed only while untouched ($checkout)",
    ({ checkout, outcome, reason }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "parent work before amend\n");
        yield* command(worktree, ["commit", "-am", "parent work before amend"]);
        const started = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        if (checkout === "started-from-branch") fixture.setWorktreeBaseRefs({ child: "feature" });
        else if (checkout !== "unrecorded-start") fixture.setWorktreeBaseRefs({ child: started });
        if (checkout === "committed") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent fix\n");
          yield* command(worktree, ["commit", "-am", "subagent fix"]);
        }
        if (checkout === "dirty") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "uncommitted subagent fix\n");
        }
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          ...(checkout === "parent-active" ? {} : { settledAt: at(-DAY_MS) }),
          createdAt: at(-3 * DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);

        const report = yield* fixture.service.runNow;

        expect(report.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
          outcome,
          reason,
        });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "parent-unsettled",
    "parent-resettled",
    "child-unsettled",
    "intermediate-running",
    "intermediate-pending",
  ] as const)("cancels inherited settlement during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        const root = shell({ settledAt: at(-20 * DAY_MS), settledOverride: "settled" });
        const middle = shell({
          id: ThreadId.make("middle"),
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: middle.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          { ...child, settledOverride: change === "child-unsettled" ? "active" : null },
          {
            ...middle,
            status: change === "intermediate-running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "intermediate-pending" ? [{ taskId: "task", kind: "command" }] : [],
          },
          change === "child-unsettled" || change.startsWith("intermediate-")
            ? root
            : {
                ...root,
                settledAt: change === "parent-resettled" ? at(0) : null,
                settledOverride: change === "parent-resettled" ? "settled" : "active",
                updatedAt: at(0),
              },
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Parent settlement changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "idle",
    "grandchild",
    "branchless",
    "branchless-running",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "running",
    "pending",
    "unrelated",
    "fork",
    "side-chat",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: ["branchless", "branchless-running"].includes(scenario) ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" || scenario === "side-chat"
              ? "fork"
              : scenario === "unrelated"
                ? null
                : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
        },
        status: ["running", "branchless-running"].includes(scenario) ? "running" : "completed",
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.runNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner", "side-chat"].includes(
        scenario,
      );
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : ["running", "pending", "branchless-running"].includes(scenario)
            ? "Thread is running or has pending work"
            : shared
              ? "Shared by 2 threads"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "A subagent thread's branch differs from this worktree's branch"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : scenario === "branchless"
                        ? "Thread has no branch"
                        : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a checkout two top-level threads store through a symlinked parent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      });
      const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
      yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({ ...settled, id: ThreadId.make("other"), worktreePath: `${linkedParent}/feature` }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ outcome: "kept", reason: "Shared by 2 threads" }),
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a checkout two top-level threads store in different case on Windows", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({
          ...settled,
          id: ThreadId.make("other"),
          worktreePath: fixture.worktree.toUpperCase(),
        }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ outcome: "kept", reason: "Shared by 2 threads" }),
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "running",
    "pending",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads", "snoozeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a task folder when settings change after its checks began", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        let removals = 0;
        fixture.setTaskFolders({
          find: () =>
            Effect.sync(() => {
              fixture.setSettings({ autoResumeLimitedThreads: true });
              return {
                root: fixture.worktree,
                projectId: ProjectId.make("project-1"),
                projectRoot: fixture.repo,
                anchor: fixture.repo,
                projectPath: fixture.worktree,
                projectIsWorktree: true,
                repositories: [],
              };
            }),
          remove: () =>
            Effect.sync(() => {
              removals += 1;
              return { removed: [], kept: [] };
            }),
        });
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settings changed since check",
        });
        expect(removals).toBe(0);
      }),
    ),
  );
  it.effect("keeps a task folder's checkout when settings change while it is measured", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: fixture.worktree,
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath: fixture.worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: (input) =>
            Effect.gen(function* () {
              const verdict = yield* input.inspect!({
                worktreePath: fixture.worktree,
                repositoryPath: fixture.repo,
              });
              return {
                removed: [],
                kept:
                  verdict.keep === null ? [] : [{ path: fixture.worktree, reason: verdict.keep }],
              };
            }),
        });
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setSettings({ autoResumeLimitedThreads: true });
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(run);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settings changed since check",
        });
      }),
    ),
  );
  it.effect.each([{ settledAt: null }, { settledAt: at(DAY_MS) }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

it.effect("keeps saved usage data when removing a settled checkout", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeSettledAfterDays: 0 },
      });
      fixture.setThreads([
        shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
      ]);
      const storeDir = `${fixture.config.stateDir}/${SCAN_CACHE_DIRECTORY_NAME}`;
      yield* fixture.fs.makeDirectory(storeDir, { recursive: true });
      const cachePath = `${storeDir}/00000000-0000-4000-8000-000000000000-1.json`;
      const savedUsage = JSON.stringify({ tokens: 12345, cost: 1.25 });
      yield* fixture.fs.writeFileString(cachePath, savedUsage);
      expect((yield* fixture.service.runNow).counts.removed).toBe(1);
      expect(yield* fixture.fs.readFileString(cachePath)).toBe(savedUsage);
    }),
  ),
);

it("reads every WorktreeCleanupRules setting key on the server so no dead setting drifts", () => {
  const source = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "storageCleanup.ts"),
    "utf8",
  );
  for (const key of Object.keys(WorktreeCleanupRules.fields)) {
    expect(source, `storageCleanup.ts must read WorktreeCleanupRules.${key}`).toMatch(
      new RegExp(`\\.${key}\\b`),
    );
  }
});
