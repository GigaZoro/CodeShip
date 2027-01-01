// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import {
  CheckpointScopeId,
  EventId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "./persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import { admitWorkspaceProcess, observeWorkspaceStarts } from "./workspace/workspaceLease.ts";
import { inspectQueueCheckout, queueWorktreeRelease } from "./workspace/worktreeRelease.ts";
import { savedWorkRef } from "./workspace/WorktreeOwnershipStore.ts";
import { encodeSetupProcessProof } from "./workspace/setupClaimProof.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { DEFAULT_MAX_OUTPUT_BYTES } from "./vcs/VcsProcess.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  DAY_MS,
  NOW_MS,
  at,
  cleanupFixture,
  cleanupTestLayer,
  minuteCheckFixture,
  runCleanupTest,
  savedWorkFixture,
  shell,
} from "./storageCleanup.testkit.ts";

const firstEntry = (
  service: StorageCleanup.StorageCleanup["Service"],
  outcome: "kept" | "removed",
) =>
  service.reports.pipe(
    Stream.map((report) => report?.entries.find((entry) => entry.outcome === outcome)),
    Stream.filter((entry) => entry !== undefined),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup, false, sql);
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: "project-1",
    title: "Checkpoint cleanup",
    workspace_root: repo,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: timestamp,
  })}`;
  const addThread = Effect.fn("test.addCheckpointThread")(function* (
    id: string,
    options: { deleted?: boolean; archived?: boolean; source?: string; legacyOnly?: boolean } = {},
  ) {
    const scopeId = CheckpointScopeId.make(`scope:${id}`);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
      archived_at: options.archived ? timestamp : null,
      deleted_at: options.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: options.source ? { type: "run", threadId: options.source } : null,
      }),
    })}`;
    if (!options.legacyOnly)
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
        scope_id: scopeId,
        thread_id: id,
        node_id: `node:${id}`,
        kind: "root_run",
        ordinal_within_parent: 0,
        advances_app_run_count: 1,
        created_at: timestamp,
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    return refs;
  });
  const listRefs = () =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd: repo,
        args: ["for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
});

describe("checkpoint ref cleanup", () => {
  it.live("prunes refs owned by deleted threads after their worktree is removed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const deleted = yield* addThread("deleted", { deleted: true });
        yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
        const active = yield* addThread("active");
        const retained = [
          ...active,
          ...(yield* addThread("archived", { archived: true })),
          legacyCheckpointRef("unknown-owner", 0),
        ];
        const fs = yield* FileSystem.FileSystem;
        const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, `${repo}/.git`);
        const captureIndexOf = (ref: string) =>
          `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
        for (const ref of [deleted.at(-1)!, active.at(-1)!]) {
          yield* fs.makeDirectory(captureIndexOf(ref), { recursive: true });
        }
        yield* command(repo, ["update-ref", retained.at(-1)!, "HEAD"]);
        yield* command(repo, ["pack-refs", "--all"]);
        yield* command(repo, ["worktree", "remove", worktree]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        // A deleted thread's capture index goes with its refs; a live thread keeps its own.
        expect(yield* fs.exists(captureIndexOf(deleted.at(-1)!))).toBe(false);
        expect(yield* fs.exists(captureIndexOf(active.at(-1)!))).toBe(true);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps deleted fork ancestry while a live or archived descendant needs it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const root = yield* addThread("root", { deleted: true });
        const intermediate = yield* addThread("intermediate", { deleted: true, source: "root" });
        const child = yield* addThread("child", { archived: true, source: "intermediate" });
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("waits for a deleted thread's pending checkpoint effects", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const refs = yield* addThread("capturing", { deleted: true });
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "capture",
          command_id: "capture",
          thread_id: "capturing",
          effect_type: "checkpoint.capture",
          payload_json: "{}",
          status: "running",
          available_at: "2026-01-01T00:00:00Z",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        })}`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(refs.toSorted());
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("deletes a symbolic checkpoint ref without its target or neighbouring refs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, command, addThread, listRefs } = yield* checkpointCleanupFixture();
        const refs = yield* addThread("deleted", { deleted: true });
        yield* command(repo, ["symbolic-ref", refs[0]!, "refs/heads/main"]);
        const retained = [
          "refs/t3/unrelated/0",
          `${refs[1]}-other`,
          refs[1]!.replace(/1$/, "2/nested"),
        ];
        for (const ref of retained) yield* command(repo, ["update-ref", ref, "HEAD"]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        yield* command(repo, ["show-ref", "--verify", "refs/heads/main"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  const recordCheckpointRefDeletions = (batches: string[][]) =>
    Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.map(GitVcsDriver.GitVcsDriver, (git) => ({
        ...git,
        execute: (input: Parameters<typeof git.execute>[0]) => {
          if (input.args.join(" ") === "update-ref --no-deref -z --stdin") {
            batches.push(
              (input.stdin ?? "")
                .split("\0\0")
                .filter(Boolean)
                .map((line) => line.replace(/^delete /, "")),
            );
          }
          return git.execute(input);
        },
      })),
    );
  // Packed in one write: thousands of loose ref locks would dominate the test.
  const addEligibleBacklog = Effect.fn("test.addEligibleBacklog")(function* (
    fixture: Effect.Success<ReturnType<typeof checkpointCleanupFixture>>,
    owned: string[],
    unrelated: string[],
  ) {
    const scopeRef = owned[0]!;
    const backlog = Array.from(
      { length: StorageCleanup.CHECKPOINT_REF_DELETE_BATCH_SIZE * 2 - 1 },
      (_, index) => scopeRef.replace(/0$/, String(index + 2)),
    );
    const head = (yield* fixture.command(fixture.repo, ["rev-parse", "HEAD"])).stdout.trim();
    yield* fixture.command(fixture.repo, ["pack-refs", "--all"]);
    const packedRefsPath = NodePath.join(fixture.repo, ".git", "packed-refs");
    const existing = (yield* fixture.fs.readFileString(packedRefsPath)).replace(/^#.*\n/, "");
    yield* fixture.fs.writeFileString(
      packedRefsPath,
      existing + [...backlog, ...unrelated].map((ref) => `${head} ${ref}\n`).join(""),
    );
    return [...owned, ...backlog].sort();
  });

  it.live("deletes a large eligible backlog in bounded update-ref batches", () => {
    const batches: string[][] = [];
    return runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture();
        const { service, repo, command, addThread, listRefs } = fixture;
        const owned = yield* addThread("backlog", { deleted: true });
        const unrelated = [
          owned[0]!.replace(/\/0$/, "/notanordinal"),
          legacyCheckpointRef("unknown-owner", 0),
          "refs/t3/unrelated/0",
        ];
        const eligible = yield* addEligibleBacklog(fixture, owned, unrelated);
        yield* command(repo, ["symbolic-ref", owned[0]!, "refs/heads/main"]);
        yield* command(repo, ["symbolic-ref", "refs/t3/unrelated-symbolic", "refs/heads/main"]);
        yield* service.runNow;
        const size = StorageCleanup.CHECKPOINT_REF_DELETE_BATCH_SIZE;
        expect(batches.map((batch) => batch.length)).toEqual([size, size, 2]);
        expect(batches.flat()).toEqual(eligible);
        expect(yield* listRefs()).toEqual([...unrelated, "refs/t3/unrelated-symbolic"].sort());
        expect(
          (yield* command(repo, ["symbolic-ref", "refs/t3/unrelated-symbolic"])).stdout.trim(),
        ).toBe("refs/heads/main");
        yield* command(repo, ["show-ref", "--verify", "refs/heads/main"]);
      }).pipe(
        Effect.provide(Layer.merge(recordCheckpointRefDeletions(batches), Sqlite.layerMemory)),
      ),
    );
  });

  it.live("keeps the progress of earlier batches when a later batch fails, then retries", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture();
        const { service, fs, repo, addThread, listRefs } = fixture;
        const owned = yield* addThread("backlog", { deleted: true });
        const unrelated = ["refs/t3/unrelated/0"];
        const eligible = yield* addEligibleBacklog(fixture, owned, unrelated);
        const size = StorageCleanup.CHECKPOINT_REF_DELETE_BATCH_SIZE;
        // Another writer's lock on one ref fails that batch's whole transaction.
        const lockPath = NodePath.join(repo, ".git", `${eligible[size]!}.lock`);
        yield* fs.makeDirectory(NodePath.dirname(lockPath), { recursive: true });
        yield* fs.writeFileString(lockPath, "");
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...eligible.slice(size), ...unrelated].sort());
        yield* fs.remove(lockPath);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(unrelated);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("cleans checkpoint refs listed past Git's default output cap", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const ownedRefs = yield* addThread("many-checkpoints", { deleted: true });
        // Pack the filler in one write to avoid thousands of loose ref locks. Its encoded
        // legacy ref names sort before all owned refs, including the owned legacy ref.
        const unrelatedRefs = Array.from({ length: 12_283 }, (_, ordinal) =>
          legacyCheckpointRef("Unrelated-checkpoint-output-regression-scope", ordinal),
        ).sort();
        const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(repo, ["pack-refs", "--all"]);
        const packedRefsPath = NodePath.join(repo, ".git", "packed-refs");
        const existingRefs = (yield* fs.readFileString(packedRefsPath)).replace(/^#.*\n/, "");
        yield* fs.writeFileString(
          packedRefsPath,
          existingRefs + unrelatedRefs.map((ref) => `${head} ${ref}\n`).join(""),
        );
        const listing = Buffer.from(`${(yield* listRefs()).join("\n")}\n`);
        for (const ref of ownedRefs) {
          expect(listing.indexOf(`${ref}\n`), ref).toBeGreaterThanOrEqual(DEFAULT_MAX_OUTPUT_BYTES);
        }
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(unrelatedRefs);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

describe("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each(["no subagents", "native subagent"] as const)(
    "removes a deleted thread's worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup);
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          threadId: owner.id,
          outcome: "removed",
          reason: "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    ["only what setup makes again", null, null],
    ["a private file", ".env.local", ".env.local"],
    ["private data beside the setup marker", ".t3/notes.txt", ".t3/"],
    ["a setup that has not finished", ".t3/setup-running", ".t3/"],
    ["private data in a folder named like a marker", ".t3/setup-failed/notes.txt", ".t3/"],
  ] as const)("cleans up a deleted thread's installed worktree with %s", ([, file, kept]) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup);
      const { fs, repo, worktree } = fixture;
      const owner = parent(worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      yield* fs.writeFileString(
        NodePath.join(repo, ".git/info/exclude"),
        ".env.local\n.t3/\nbuild/\ntools\n",
      );
      yield* fs.makeDirectory(NodePath.join(worktree, "node_modules/pkg"), { recursive: true });
      yield* fs.writeFileString(NodePath.join(worktree, "node_modules/pkg/index.js"), "installed");
      yield* fs.makeDirectory(NodePath.join(worktree, "build"));
      yield* fs.makeDirectory(NodePath.join(worktree, ".t3"));
      yield* fs.writeFileString(NodePath.join(worktree, ".t3/setup-done"), "");
      const shared = NodePath.join(yield* fs.makeTempDirectoryScoped(), "tools");
      yield* fs.makeDirectory(shared);
      yield* fs.writeFileString(NodePath.join(shared, "shared.txt"), "keep");
      yield* linkDirectory(shared, NodePath.join(worktree, "tools"));
      if (file !== null) {
        yield* fs.makeDirectory(NodePath.dirname(NodePath.join(worktree, file)), {
          recursive: true,
        });
        yield* fs.writeFileString(NodePath.join(worktree, file), "keep");
      }

      expect((yield* fixture.service.runNow).entries[0]).toMatchObject(
        kept === null
          ? { outcome: "removed", reason: "Thread was deleted" }
          : { outcome: "kept", reason: `Has ignored files (${kept})` },
      );
      expect(yield* fs.exists(worktree)).toBe(kept !== null);
      expect(yield* fs.readFileString(NodePath.join(shared, "shared.txt"))).toBe("keep");
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("leaves a deleted owner's subagent on the owner's saved branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner)]);
      yield* fixture.command(fixture.worktree, ["switch", "-c", "renamed"]);
      expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Repository or branch changed",
      });
      // The deleted owner cannot follow, so moving its subagent would split their records.
      expect(fixture.threadBranches()).toEqual(["feature"]);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("applies the remaining subagent's rules when deletion cleanup is off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 8,
        worktreeOnDelete: false,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: "removed",
        reason: "Inactive for 30 days",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: Effect.Effect<void> = Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      yield* beforeStop;
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        owner.id,
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      // These rechecks hold the workspace lease a turn start waits for.
      const recheckLanes = fixture
        .sqlReads()
        .filter((read) => /projection_provider_sessions|effect_outbox/.test(read.query))
        .map((read) => read.background);
      expect(new Set(recheckLanes)).toEqual(new Set([false]));
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("removes a deleted thread's worktree once a live thread's session in it stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        child.id,
        Effect.gen(function* () {
          expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
            threadId: owner.id,
            outcome: "kept",
            reason: "Provider session is still open",
          });
          fixture.setSessionLive(false);
        }),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a deleted thread's worktree once its terminal closes and its session stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.setTerminals([
          {
            threadId: owner.id,
            terminalId: "terminal-1",
            cwd: fixture.worktree,
            worktreePath: fixture.worktree,
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: DateTime.formatIso(at(0)),
          },
        ]);
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          owner.id,
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Open terminal",
            });
            yield* fixture.setTerminals([]);
          }),
          fixture.repo,
        );
        expect(reads).toBeGreaterThan(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "retries a deleted thread's worktree kept for another reason when a session in it stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          owner.id,
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Has uncommitted changes (1 file)",
            });
            yield* fixture.fs
              .writeFileString(`${fixture.worktree}/tracked.txt`, "original\n")
              .pipe(Effect.orDie);
          }),
        );
        expect(reads).toBeGreaterThan(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("does not sweep for a kept deleted worktree when a session elsewhere stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      fixture.setDeletedThreads([parent(fixture.worktree)]);
      fixture.setThreads([]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        ThreadId.make("thread-elsewhere"),
        Effect.void,
        fixture.repo,
      );
      expect(reads).toBe(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "does not sweep for a deleted thread whose cleanup effect failed when a session elsewhere stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        fixture.setOutboxStatus("failed");
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          ThreadId.make("thread-elsewhere"),
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Thread deletion is still pending",
            });
          }),
          fixture.repo,
        );
        expect(reads).toBe(0);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a deleted thread's worktree when its session stops during the deletion's sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setThreads([]);
        const startupSwept = yield* Deferred.make<void>();
        const sessionChecked = yield* Deferred.make<void>();
        const delivered = yield* Deferred.make<void>();
        const deleted = {
          id: EventId.make("event:thread-deleted"),
          type: "thread.deleted",
          threadId: owner.id,
          occurredAt: at(0),
          payload: owner,
        } as unknown as OrchestrationV2DomainEvent;
        const stopped: OrchestrationV2DomainEvent = {
          id: EventId.make("event:session-stopped"),
          type: "provider-session.updated",
          threadId: owner.id,
          occurredAt: at(0),
          payload: {
            id: ProviderSessionId.make("session-1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "stopped",
            cwd: fixture.worktree,
            model: null,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: at(-DAY_MS),
            updatedAt: at(0),
            lastError: null,
          },
        };
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(startupSwept)).pipe(
            Stream.flatMap(() => Stream.make(deleted)),
            Stream.concat(Stream.fromEffect(Deferred.await(sessionChecked)).pipe(Stream.drain)),
            Stream.concat(Stream.make(stopped)),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
            ),
          ),
        );
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        fixture.setDeletedThreads([owner]);
        fixture.setOpenSessionCwd(fixture.worktree);
        // The deletion's sweep sees the session live; it stops before that sweep publishes its result.
        fixture.setOnLiveCheck(
          Effect.gen(function* () {
            fixture.setOnLiveCheck(Effect.void);
            yield* Deferred.succeed(sessionChecked, undefined);
            yield* Deferred.await(delivered);
            fixture.setSessionLive(false);
          }),
        );
        yield* Deferred.succeed(startupSwept, undefined);
        yield* Deferred.await(delivered);
        yield* fixture.service.drain;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree within a minute of its last user leaving", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* minuteCheckFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const { service } = fixture;
      fixture.setDeletedThreads([parent(fixture.worktree)]);
      fixture.setThreads([]);
      // The browser reads the Changes of a chat for some seconds after it is deleted.
      const viewer = yield* Scope.make();
      yield* admitWorkspaceProcess([fixture.worktree]).pipe(Scope.provide(viewer));

      yield* fixture.activate(Stream.empty);
      expect(yield* firstEntry(service, "kept")).toMatchObject({
        reason: "A workspace process is starting",
      });
      yield* service.drain;
      yield* fixture.slept;
      const reads = fixture.snapshotReads();
      yield* TestClock.adjust("1 minute");
      yield* fixture.slept;
      expect(fixture.snapshotReads(), "swept while the folder was still in use").toBe(reads);

      yield* Scope.close(viewer, Exit.void);
      yield* TestClock.adjust("1 minute");
      expect(yield* firstEntry(service, "removed")).toMatchObject({ reason: "Thread was deleted" });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a deleted thread's worktree within a minute of its park, without a sweep before",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* minuteCheckFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const { service } = fixture;
        fixture.setDeletedThreads([parent(fixture.worktree)]);
        fixture.setThreads([]);
        const parking = yield* Scope.make();
        yield* observeWorkspaceStarts(fixture.worktree, { operation: "park" }).pipe(
          Effect.asVoid,
          Scope.provide(parking),
        );
        yield* fixture.activate(Stream.empty);
        expect((yield* firstEntry(service, "kept")).reason).toBe("Parking is using this checkout");
        yield* service.drain;
        yield* fixture.slept;
        const reads = [fixture.snapshotReads()];
        for (let minute = 0; minute < 3; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* fixture.slept;
          reads.push(fixture.snapshotReads());
        }
        expect(reads).toEqual(reads.map(() => reads[0]));

        yield* Scope.close(parking, Exit.void);
        yield* TestClock.adjust("1 minute");
        expect(yield* firstEntry(service, "removed")).toMatchObject({
          reason: "Thread was deleted",
        });
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  const deletedReason = "Thread was deleted";
  const interruptedReason =
    "Removal was interrupted and the chat is deleted. Delete the folder, then run cleanup again";
  it.live.each<{
    release: string;
    reason?: string;
    detached?: true;
    cleanupOff?: true;
    stage?: "queued" | "releasing";
  }>([
    { release: "queued by its only chat", reason: deletedReason },
    { release: "waiting for its folder's return", reason: deletedReason },
    { release: "shared with a native subagent", reason: deletedReason },
    { release: "shared with a deleted fork", reason: deletedReason },
    { release: "followed by a local change", reason: "Has uncommitted changes" },
    { release: "shared with a live fork" },
    { release: "queued before its chat left the folder" },
    { release: "interrupted during removal", reason: interruptedReason, stage: "releasing" },
    { release: "queued by its only chat", detached: true, reason: "Thread has no branch" },
    {
      release: "queued by its only chat",
      detached: true,
      cleanupOff: true,
      reason: "Worktree cleanup on thread deletion is disabled",
      stage: "queued",
    },
    { release: "shared with a live fork", detached: true },
    { release: "shared with a live fork", detached: true, cleanupOff: true },
    {
      release: "interrupted during removal",
      detached: true,
      reason: interruptedReason,
      stage: "releasing",
    },
  ])("frees a deleted chat's release $release, detached $detached, off $cleanupOff", (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { release, reason, detached = false, stage = null } = scenario;
        const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup, true);
        if (scenario.cleanupOff) fixture.disable();
        const { ownershipStore, worktree } = fixture;
        if (detached) yield* fixture.command(worktree, ["checkout", "-q", "--detach"]);
        const branch = detached ? null : "feature";
        const runId = RunId.make("finished");
        const owner = {
          ...parent(worktree),
          branch,
          status: "completed" as const,
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
        };
        const child = subagent(owner);
        const fork = shell({
          id: ThreadId.make("fork"),
          branch,
          worktreePath: worktree,
          lineage: { ...child.lineage, relationshipToParent: "fork" },
        });
        const checkout = yield* inspectQueueCheckout(worktree, branch);
        if (!checkout) return yield* Effect.die("missing checkout");
        const generation = "a".repeat(64);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: worktree,
          durableRef: savedWorkRef({ automatic: true, generation }, checkout.head),
          save: {
            ...checkout,
            automatic: true,
            detached,
            branch,
            generation,
            projectRoot: fixture.repo,
            projectId: owner.projectId,
          },
          ...(release === "shared with a native subagent" && {
            family: [owner, child].map((member) => ({
              threadId: member.id,
              runId,
              projectId: member.projectId,
              lineage: member.lineage,
            })),
          }),
        });
        if (release === "waiting for its folder's return")
          yield* ownershipStore.setReleaseStage({
            worktreePath: worktree,
            state: "active",
            releaseStage: "reconciling",
          });
        if (release === "interrupted during removal")
          yield* ownershipStore.setReleaseStage({
            worktreePath: worktree,
            state: "quarantined",
            releaseStage: "releasing",
          });
        if (release === "followed by a local change")
          yield* fixture.fs.writeFileString(NodePath.join(worktree, "draft.md"), "keep");
        fixture.setDeletedThreads(
          release === "shared with a deleted fork"
            ? [owner, fork]
            : release === "queued before its chat left the folder"
              ? [{ ...owner, worktreePath: null }]
              : [owner],
        );
        fixture.setThreads(
          release === "shared with a native subagent"
            ? [child]
            : release === "shared with a live fork"
              ? [fork]
              : [],
        );

        const { entries } = yield* fixture.service.runNow;

        const removed = reason === deletedReason;
        if (reason !== undefined)
          expect(entries).toEqual([
            expect.objectContaining({
              outcome: removed ? "removed" : "kept",
              reason: expect.stringContaining(reason),
            }),
          ]);
        expect(yield* fixture.fs.exists(worktree)).toBe(!removed);
        expect((yield* ownershipStore.getWorkspace(worktree))?.releaseStage ?? null).toBe(stage);
      }),
    ),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

it.live(
  "removes Git Trace2 directories for deleted and expired orphan threads while preserving archived and settled threads for resume",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, sql, config, addThread, enableFiles } = yield* checkpointCleanupFixture();
        yield* addThread("trace-deleted", { deleted: true });
        yield* addThread("trace-archived", { archived: true });
        yield* addThread("trace-active");
        yield* addThread("trace-settled");
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = ${JSON.stringify({ settledAt: "2026-06-10T11:00:00.000Z", activeRunId: null })}
          WHERE thread_id = 'trace-settled'`;

        const {
          GENERIC_GIT_TRACE_SHELL_LAUNCH,
          inspectThreadGitTraceForScratchSettle,
          recordAttributedThreadGitTraceRun,
          threadGitTracePaths,
          withThreadGitTraceEnvironment,
        } = yield* Effect.promise(() => import("@t3tools/provider-core/server/threadGitTrace"));
        const ids = [
          "trace-deleted",
          "trace-archived",
          "trace-active",
          "trace-settled",
          "trace-orphan-expired",
        ] as const;
        for (const id of ids) {
          const { eventsDir } = threadGitTracePaths(config.stateDir, id);
          yield* fs.makeDirectory(eventsDir, { recursive: true });
          expect(
            yield* recordAttributedThreadGitTraceRun({
              stateDir: config.stateDir,
              threadId: id,
              runId: "run-1",
              environment: withThreadGitTraceEnvironment(process.env, eventsDir),
              shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
            }),
          ).toBe(true);
        }
        const orphanRoot = threadGitTracePaths(config.stateDir, "trace-orphan-expired").rootDir;
        const ancientEpochSeconds = 946_684_800;
        yield* fs.utimes(orphanRoot, ancientEpochSeconds, ancientEpochSeconds);

        yield* service.runNow;

        expect(
          yield* fs.exists(threadGitTracePaths(config.stateDir, "trace-deleted").rootDir),
        ).toBe(false);
        expect(yield* fs.exists(orphanRoot)).toBe(true);

        enableFiles();
        yield* service.runNow;
        expect(yield* fs.exists(orphanRoot)).toBe(false);
        expect(yield* fs.exists(threadGitTracePaths(config.stateDir, "trace-active").rootDir)).toBe(
          true,
        );
        for (const resumableId of ["trace-archived", "trace-settled"] as const) {
          const resumablePaths = threadGitTracePaths(config.stateDir, resumableId);
          expect(yield* fs.exists(resumablePaths.rootDir)).toBe(true);
          expect(
            yield* recordAttributedThreadGitTraceRun({
              stateDir: config.stateDir,
              threadId: resumableId,
              runId: "run-2",
              environment: withThreadGitTraceEnvironment(process.env, resumablePaths.eventsDir),
              shellLaunch: GENERIC_GIT_TRACE_SHELL_LAUNCH,
            }),
          ).toBe(true);
          expect(
            yield* inspectThreadGitTraceForScratchSettle({
              stateDir: config.stateDir,
              threadId: resumableId,
              startedRunIds: ["run-1", "run-2"],
              hasReceipts: false,
            }),
          ).toEqual({ allowed: true, referencedPaths: [] });
        }
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
);

it.live(
  "keeps a deleted thread's quarantined checkout when its pending row sits outside the bounded automatic page",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = shell({
          id: ThreadId.make("deleted-quarantined-owner"),
          branch: "feature",
          worktreePath: fixture.worktree,
          deletedAt: at(0),
        });
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);

        // Seed 10 older pending releases (> batch limit 8) so the quarantined row falls outside page 1.
        const head = (yield* fixture.command(fixture.worktree, [
          "rev-parse",
          "HEAD",
        ])).stdout.trim();
        for (let i = 0; i < 10; i++) {
          const olderPath = NodePath.join(
            fixture.config.worktreesDir,
            `older-pending-${String(i).padStart(2, "0")}`,
          );
          yield* fixture.ownershipStore.queueRelease({
            queuedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
            request: {
              threadId: ThreadId.make(`older-thread-${i}`),
              runId: RunId.make(`older-run-${i}`),
              worktreePath: olderPath,
              branch: `feat/older-${i}`,
              durableRef: "refs/heads/main",
              head,
              identity: "v2/1/2/3/4/5",
            },
          });
        }
        yield* fixture.ownershipStore.queueRelease({
          queuedAt: "2026-01-01T00:01:00.000Z",
          request: {
            threadId: owner.id,
            runId: RunId.make("quarantined-run"),
            worktreePath: fixture.worktree,
            branch: "feature",
            durableRef: "refs/heads/main",
            head,
            identity: "v2/1/2/3/4/5",
          },
        });
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
          holdReason: "Interrupted removal requires recovery",
        });

        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((entry) => entry !== null && !entry.queueOnly),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;

        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        expect(report?.counts.removed).toBe(0);
        expect(report?.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: "kept",
          reason: "Interrupted removal requires recovery",
        });
        const row = yield* fixture.ownershipStore.getWorkspace(fixture.worktree);
        expect(row?.state).toBe("quarantined");
      }),
    ),
);

it.live("removes the resumed checkout of a deleted thread that never ran setup", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const resumed = yield* savedWorkFixture();
      yield* resumed.unload;
      expect((yield* resumed.service.runNow).entries[0]?.outcome).toBe("removed");
      expect(yield* resumed.fs.exists(resumed.worktree)).toBe(false);

      const generation = (yield* resumed.list).generation;
      yield* resumed.service.worktreeQueueAction({
        threadId: resumed.owner.id,
        generation,
        action: "resume",
      });
      expect(yield* resumed.fs.exists(resumed.worktree)).toBe(true);
      expect(yield* resumed.ownershipStore.getWorkspace(resumed.worktree)).toMatchObject({
        state: "active",
        releaseStage: "setup",
        releaseClaimToken: null,
      });

      // Fast-forward main so the resumed branch is clean & merged, then delete the thread without sending a message.
      yield* resumed.command(resumed.repo, ["merge", "--ff-only", resumed.head]);
      resumed.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        },
      });
      resumed.setThreads([]);
      resumed.setDeletedThreads([{ ...resumed.owner, deletedAt: at(0) }]);

      const firstSweep = yield* resumed.service.runNow;
      expect(firstSweep.entries.find((e) => e.threadId === resumed.owner.id)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* resumed.fs.exists(resumed.worktree)).toBe(false);
      expect((yield* resumed.ownershipStore.getWorkspace(resumed.worktree))?.releaseStage).toBe(
        null,
      );
    }),
  ),
);

it.live("keeps the resumed checkout of a deleted thread while its setup claim is held", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const heldSetup = yield* savedWorkFixture();
      yield* heldSetup.unload;
      expect((yield* heldSetup.service.runNow).entries[0]?.outcome).toBe("removed");
      yield* heldSetup.service.worktreeQueueAction({
        threadId: heldSetup.owner.id,
        generation: (yield* heldSetup.list).generation,
        action: "resume",
      });
      const heldSetupRow = yield* heldSetup.ownershipStore.getWorkspace(heldSetup.worktree);
      expect(
        yield* heldSetup.ownershipStore.setReleaseStage({
          worktreePath: heldSetup.worktree,
          state: "active",
          releaseStage: "setup",
          expectedReleaseStage: "setup",
          expectedRequestJson: heldSetupRow!.requestJson!,
          nextSetupToken: encodeSetupProcessProof({
            v: 1,
            token: "active-setup-tok",
            host: "setup-host",
            pid: 8888,
            recordedAt: 1_700_000_000_000,
            startTime: null,
            terminalId: "setup-install",
            envMarker: true,
          }),
        }),
      ).toBe(true);
      yield* heldSetup.command(heldSetup.repo, ["merge", "--ff-only", heldSetup.head]);
      heldSetup.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        },
      });
      heldSetup.setThreads([]);
      heldSetup.setDeletedThreads([{ ...heldSetup.owner, deletedAt: at(0) }]);
      const heldReport = yield* heldSetup.service.runNow;
      expect(yield* heldSetup.fs.exists(heldSetup.worktree)).toBe(true);
      expect(heldReport.entries.find((e) => e.threadId === heldSetup.owner.id)).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("PID 8888"),
      });
    }),
  ),
);

it.live("keeps a checkout that is being restored until its thread is deleted", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const restoringFixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 0,
        worktreeOnDelete: true,
      });
      const restoringOwner = shell({
        id: ThreadId.make("restoring-owner"),
        branch: "feature",
        worktreePath: restoringFixture.worktree,
        updatedAt: at(0),
      });
      restoringFixture.setThreads([restoringOwner]);
      yield* restoringFixture.ownershipStore.upsertWorkspace({
        worktreePath: restoringFixture.worktree,
        workspaceKind: "worktree",
        projectId: restoringOwner.projectId,
        branch: "feature",
        headState: "branch",
      });
      expect(
        yield* restoringFixture.ownershipStore.setReleaseStage({
          worktreePath: restoringFixture.worktree,
          state: "released",
          releaseStage: "restoring",
        }),
      ).toBe(true);
      const liveRestoringReport = yield* restoringFixture.service.runNow;
      expect(yield* restoringFixture.fs.exists(restoringFixture.worktree)).toBe(true);
      expect(
        liveRestoringReport.entries.find((e) => e.threadId === restoringOwner.id),
      ).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("restored from saved work"),
      });

      restoringFixture.setThreads([]);
      restoringFixture.setDeletedThreads([{ ...restoringOwner, deletedAt: at(0) }]);
      const deletedRestoringReport = yield* restoringFixture.service.runNow;
      expect(
        deletedRestoringReport.entries.find((e) => e.threadId === restoringOwner.id),
      ).toMatchObject({ outcome: "removed" });
      expect(yield* restoringFixture.fs.exists(restoringFixture.worktree)).toBe(false);
      expect(
        (yield* restoringFixture.ownershipStore.getWorkspace(restoringFixture.worktree))
          ?.releaseStage,
      ).toBe(null);
    }),
  ),
);

it.live("keeps a deleted thread's checkout that a released ownership record says is gone", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const releasedDirFixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const releasedDirOwner = shell({
        id: ThreadId.make("released-dir-owner"),
        branch: "feature",
        worktreePath: releasedDirFixture.worktree,
        deletedAt: at(0),
      });
      releasedDirFixture.setThreads([]);
      releasedDirFixture.setDeletedThreads([releasedDirOwner]);
      yield* releasedDirFixture.ownershipStore.upsertWorkspace({
        worktreePath: releasedDirFixture.worktree,
        workspaceKind: "worktree",
        projectId: releasedDirOwner.projectId,
        branch: "feature",
        headState: "branch",
      });
      expect(
        yield* releasedDirFixture.ownershipStore.setReleaseStage({
          worktreePath: releasedDirFixture.worktree,
          state: "released",
          releaseStage: "released",
        }),
      ).toBe(true);
      let ranStatus = false;
      releasedDirFixture.setOnStatus(
        Effect.sync(() => {
          ranStatus = true;
        }),
      );
      const releasedDirReport = yield* releasedDirFixture.service.runNow;
      expect(yield* releasedDirFixture.fs.exists(releasedDirFixture.worktree)).toBe(true);
      expect(
        releasedDirReport.entries.find((e) => e.threadId === releasedDirOwner.id),
      ).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("released ownership record"),
      });
      expect(ranStatus).toBe(false);
    }),
  ),
);
