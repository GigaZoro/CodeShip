// @effect-diagnostics nodeBuiltinImport:off -- Tests verify real temp directories and standalone SQLite files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  CODESHIP_WORKTREE_OWNERS_V1,
  WorktreeOwnershipStore,
  encodeRequest,
  findCaseVariantWorkspaceInDatabase,
  getWorkspaceInDatabase,
  isWorktreeReservedInDatabase,
  layer as WorktreeOwnershipStoreLayer,
  listBackupsInDatabase,
  listPendingReleasesInDatabase,
  makeWorktreeOwnershipStore,
  queueReleaseInDatabase,
  setReleaseStageInDatabase,
  worktreeReleaseName,
  type ReleaseRequest,
} from "./WorktreeOwnershipStore.ts";
import { listWorktreeBackups, readWorktreeReleaseQueueHealth } from "./worktreeRelease.ts";

const makeRequest = (
  overrides: Partial<ReleaseRequest> & { worktreePath: string },
): ReleaseRequest => ({
  threadId: ThreadId.make("thread-owner"),
  runId: RunId.make("run-1"),
  branch: "feat/worktree-ownership",
  durableRef: "refs/heads/main",
  head: "1".repeat(40),
  identity: "dev/123/456/789",
  ...overrides,
});

const volumeFolds = (root: string) =>
  Effect.promise(async () => {
    const [actual, flipped] = await Promise.all([
      NodeFSP.stat(root, { bigint: true }),
      NodeFSP.stat(NodePath.join(NodePath.dirname(root), NodePath.basename(root).toUpperCase()), {
        bigint: true,
      }).catch(() => null),
    ]);
    return flipped !== null && flipped.dev === actual.dev && flipped.ino === actual.ino;
  });

const memoryWithMigrations = Layer.provideMerge(
  Layer.effectDiscard(runMigrations()),
  NodeSqliteClient.layer({ filename: ":memory:" }),
).pipe(Layer.provideMerge(NodeServices.layer));

it.effect(
  "owns active -> releasing -> released lifecycle transitions and clears reservation when re-attached",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-life-" }),
      );
      const worktreePath = NodePath.join(temp, "wt-1");
      yield* fs.makeDirectory(worktreePath, { recursive: true });

      const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-1" });
      assert.strictEqual(store.schemaVersion, CODESHIP_WORKTREE_OWNERS_V1);

      const attached = yield* store.attachOwner({
        worktreePath,
        threadId: "thread-owner",
        runId: "run-1",
        projectId: "proj-1",
        branch: "feat/worktree-ownership",
        adminName: "wt-1",
        headState: "branch",
        lastKnownHeadSha: "1".repeat(40),
      });
      assert.isTrue(attached.attached);
      assert.strictEqual(attached.workspace.state, "active");
      assert.isFalse(yield* store.isReserved(worktreePath));

      const request = makeRequest({ worktreePath });
      const queued = yield* store.queueRelease({ request, adminName: "wt-1" });
      assert.strictEqual(queued.state, "active");
      assert.strictEqual(queued.releaseStage, "queued");
      assert.isTrue(yield* store.isReserved(worktreePath));

      // completeRelease / quarantineRelease must refuse unclaimed workspaces.
      assert.isFalse(yield* store.completeRelease({ worktreePath }));
      assert.isFalse(yield* store.quarantineRelease({ worktreePath, holdReason: "should-fail" }));

      const claim = yield* store.claimRelease({
        worktreePath,
        stage: "releasing",
        expectedRequestJson: queued.requestJson ?? undefined,
        allowedOwnerThreadIds: ["thread-owner"],
      });
      assert.isTrue(claim.claimed);
      if (claim.claimed) {
        assert.strictEqual(claim.workspace.state, "releasing");
        assert.strictEqual(claim.workspace.releaseEpoch, "epoch-1");
      }

      // A second claim within the same boot epoch must also be refused (exclusive claim).
      const duplicateClaim = yield* store.claimRelease({
        worktreePath,
        stage: "releasing",
        expectedRequestJson: queued.requestJson ?? undefined,
        allowedOwnerThreadIds: ["thread-owner"],
      });
      assert.isFalse(duplicateClaim.claimed);

      // A foreign boot epoch cannot complete or quarantine this server's claim.
      const foreignStore = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-other" });
      assert.isFalse(yield* foreignStore.completeRelease({ worktreePath }));
      assert.isFalse(
        yield* foreignStore.quarantineRelease({ worktreePath, holdReason: "foreign-epoch" }),
      );

      const completed = yield* store.completeRelease({
        worktreePath,
        expectedRequestJson: queued.requestJson ?? undefined,
      });
      assert.isTrue(completed);

      const after = yield* store.getWorkspace(worktreePath);
      assert.isNotNull(after);
      assert.strictEqual(after?.state, "released");
      assert.strictEqual(after?.releaseStage, "released");
      assert.isNull(after?.releaseEpoch);
      // The receipt keeps the released head; recovery must not restore the old checkout's tip.
      assert.isNull(after?.lastKnownHeadSha);
      assert.isTrue(yield* store.isReserved(worktreePath));

      const viewRows = yield* sql<{ readonly state: string; readonly thread_id: string }>`
        SELECT state, thread_id FROM codeship_worktree_owners_v1 WHERE canonical_path = ${worktreePath}
      `;
      assert.deepStrictEqual(viewRows, [{ state: "released", thread_id: "thread-owner" }]);

      // Re-attaching a new owner after release clears the released reservation cleanly.
      const reattached = yield* store.attachOwner({
        worktreePath,
        threadId: "thread-recreated",
        branch: "feat/recreated",
      });
      assert.isTrue(reattached.attached);
      assert.strictEqual(reattached.workspace.state, "active");
      assert.isNull(reattached.workspace.releaseStage);
      assert.isNull(reattached.workspace.requestJson);
      assert.isNull(reattached.workspace.durableRef);
      assert.isFalse(yield* store.isReserved(worktreePath));
    }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.effect(
  "reconciles stale releasing rows from a prior server boot epoch on startup crash recovery and refuses attach while quarantined",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-crash-" }),
      );
      const wtMidRelease = NodePath.join(temp, "wt-mid-release");
      const wtReconciling = NodePath.join(temp, "wt-reconciling");
      const wtWithdrawing = NodePath.join(temp, "wt-withdrawing");
      const wtCurrentEpoch = NodePath.join(temp, "wt-current");

      // Server boot 1 claims three releases and then crashes before completing them.
      const server1 = yield* makeWorktreeOwnershipStore({ bootEpoch: "pid-100.boot-1.uuid-a" });
      for (const [wt, stage] of [
        [wtMidRelease, "releasing"],
        [wtReconciling, "reconciling"],
        [wtWithdrawing, "withdrawing"],
      ] as const) {
        const queued = yield* server1.queueRelease({ request: makeRequest({ worktreePath: wt }) });
        const claimed = yield* server1.claimRelease({
          worktreePath: wt,
          stage,
          expectedRequestJson: queued.requestJson ?? undefined,
        });
        assert.isTrue(claimed.claimed);
      }

      // Server boot 2 starts with a new boot epoch and also claims a fresh release of its own.
      const server2 = yield* makeWorktreeOwnershipStore({ bootEpoch: "pid-200.boot-2.uuid-b" });
      const freshQueued = yield* server2.queueRelease({
        request: makeRequest({ worktreePath: wtCurrentEpoch }),
      });
      const freshClaimed = yield* server2.claimRelease({
        worktreePath: wtCurrentEpoch,
        stage: "releasing",
        expectedRequestJson: freshQueued.requestJson ?? undefined,
      });
      assert.isTrue(freshClaimed.claimed);

      const reconciled = yield* server2.reconcileStaleReleasing();
      assert.strictEqual(reconciled.reconciledCount, 3);

      const midAfter = yield* server2.getWorkspace(wtMidRelease);
      assert.strictEqual(midAfter?.state, "quarantined");
      assert.strictEqual(midAfter?.releaseStage, "releasing");
      assert.isNull(midAfter?.releaseEpoch);
      assert.include(midAfter?.holdReason ?? "", "prior server boot epoch");

      // Attaching a new thread while quarantined must be refused.
      const quarantinedAttach = yield* server2.attachOwner({
        worktreePath: wtMidRelease,
        threadId: "thread-blocked-by-quarantine",
      });
      assert.isFalse(quarantinedAttach.attached);

      const recAfter = yield* server2.getWorkspace(wtReconciling);
      assert.strictEqual(recAfter?.state, "active");
      assert.strictEqual(recAfter?.releaseStage, "queued");
      assert.isNull(recAfter?.releaseEpoch);

      const withdrawAfter = yield* server2.getWorkspace(wtWithdrawing);
      assert.strictEqual(withdrawAfter?.state, "active");
      assert.isNull(withdrawAfter?.releaseStage);
      assert.isNull(withdrawAfter?.releaseEpoch);
      assert.isNull(withdrawAfter?.requestJson);

      const currentAfter = yield* server2.getWorkspace(wtCurrentEpoch);
      assert.strictEqual(currentAfter?.state, "releasing");
      assert.strictEqual(currentAfter?.releaseEpoch, "pid-200.boot-2.uuid-b");
    }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.effect("serializes concurrent launch-vs-release races atomically with zero torn ownership", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-race-" }));
    const wt1 = NodePath.join(temp, "wt-race-1");
    const wt2 = NodePath.join(temp, "wt-race-2");
    const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-race" });

    // Case 1: Release claimed first -> concurrent attachOwner is refused.
    const queued1 = yield* store.queueRelease({ request: makeRequest({ worktreePath: wt1 }) });
    const claim1 = yield* store.claimRelease({
      worktreePath: wt1,
      stage: "releasing",
      expectedRequestJson: queued1.requestJson ?? undefined,
      allowedOwnerThreadIds: ["thread-owner"],
    });
    assert.isTrue(claim1.claimed);
    const lateAttach = yield* store.attachOwner({
      worktreePath: wt1,
      threadId: "thread-newcomer",
    });
    assert.isFalse(lateAttach.attached);

    // Case 2: Concurrent attachOwner vs claimRelease race -> linearizable (never both succeed!).
    const queued2 = yield* store.queueRelease({ request: makeRequest({ worktreePath: wt2 }) });
    const [attachResult, claimResult] = yield* Effect.all(
      [
        store.attachOwner({ worktreePath: wt2, threadId: "thread-newcomer" }),
        store.claimRelease({
          worktreePath: wt2,
          stage: "releasing",
          expectedRequestJson: queued2.requestJson ?? undefined,
          allowedOwnerThreadIds: ["thread-owner"],
        }),
      ],
      { concurrency: 2 },
    );

    assert.notStrictEqual(attachResult.attached, claimResult.claimed);
    const finalWorkspace = yield* store.getWorkspace(wt2);
    const finalOwners = yield* store.listOwners(wt2);
    if (claimResult.claimed) {
      assert.strictEqual(finalWorkspace?.state, "releasing");
      assert.isFalse(finalOwners.some((o) => o.threadId === "thread-newcomer"));
    } else {
      assert.strictEqual(finalWorkspace?.state, "active");
      assert.isTrue(finalOwners.some((o) => o.threadId === "thread-newcomer"));
    }
  }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.effect(
  "performs one-shot startup import of legacy sidecar receipt JSON files, upgrades backfilled active rows, and deletes sidecars cleanly",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-import-" }),
      );
      const stateDir = NodePath.join(temp, "state");
      const releaseDir = NodePath.join(stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
      yield* fs.makeDirectory(releaseDir, { recursive: true });

      const wtQueued = NodePath.join(temp, "wt-queued");
      const wtReleased = NodePath.join(temp, "wt-released");
      const wtReleasing = NodePath.join(temp, "wt-releasing");
      const savedDir = NodePath.join(releaseDir, "saved-backup1");
      yield* fs.makeDirectory(savedDir, { recursive: true });
      yield* fs.writeFileString(NodePath.join(savedDir, "keep.txt"), "preserved");

      const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-import" });

      // Simulate migration 078 having already backfilled an active row for wtQueued before import.
      yield* store.upsertWorkspace({
        worktreePath: wtQueued,
        projectId: "proj-1",
        branch: "feat/worktree-ownership",
      });

      const reqQueued = makeRequest({
        worktreePath: wtQueued,
        threadId: ThreadId.make("t-queued"),
        savedFiles: savedDir,
        savedAllocatedBytes: 4096,
        family: [
          {
            threadId: ThreadId.make("t-queued"),
            runId: RunId.make("run-1"),
            projectId: ProjectId.make("proj-1"),
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: ThreadId.make("t-queued"),
            },
          },
        ],
      });
      const reqReleased = makeRequest({
        worktreePath: wtReleased,
        threadId: ThreadId.make("t-rel"),
      });
      const reqReleasing = makeRequest({
        worktreePath: wtReleasing,
        threadId: ThreadId.make("t-mid"),
      });

      const queuedFile = worktreeReleaseName(wtQueued);
      yield* fs.writeFileString(
        NodePath.join(releaseDir, queuedFile),
        yield* encodeRequest(reqQueued),
      );
      yield* fs.writeFileString(
        NodePath.join(releaseDir, worktreeReleaseName(wtReleased) + ".released"),
        yield* encodeRequest(reqReleased),
      );
      yield* fs.writeFileString(
        NodePath.join(releaseDir, worktreeReleaseName(wtReleasing) + ".releasing"),
        yield* encodeRequest(reqReleasing),
      );
      yield* fs.writeFileString(
        NodePath.join(releaseDir, "queue-status.json"),
        JSON.stringify([
          {
            file: queuedFile,
            modifiedAt: 1_700_000_000_000,
            worktreePath: wtQueued,
            reason: "Waiting on run completion",
          },
        ]),
      );
      yield* fs.writeFileString(
        NodePath.join(releaseDir, "saved-backup1.json"),
        yield* encodeRequest(reqQueued),
      );

      const first = yield* store.importLegacyReleaseReceipts(stateDir);
      assert.isFalse(first.skipped);
      assert.strictEqual(first.importedCount, 3);
      assert.strictEqual(first.deletedFiles, 5);

      // Zero orphaned sidecar JSON files remain, while saved-backup1/ directory is preserved.
      const remaining = yield* fs.readDirectory(releaseDir);
      assert.deepStrictEqual(remaining, ["saved-backup1"]);
      assert.strictEqual(
        yield* fs.readFileString(NodePath.join(savedDir, "keep.txt")),
        "preserved",
      );

      const importedQueued = yield* store.getWorkspace(wtQueued);
      assert.strictEqual(importedQueued?.state, "active");
      assert.strictEqual(importedQueued?.releaseStage, "queued");
      assert.strictEqual(importedQueued?.holdReason, "Waiting on run completion");

      const importedReleased = yield* store.getWorkspace(wtReleased);
      assert.strictEqual(importedReleased?.state, "released");
      assert.strictEqual(importedReleased?.releaseStage, "released");

      const importedReleasing = yield* store.getWorkspace(wtReleasing);
      assert.strictEqual(importedReleasing?.state, "quarantined");
      assert.strictEqual(importedReleasing?.releaseStage, "releasing");

      const backups = yield* store.listBackups();
      expect(backups).toMatchObject([
        {
          savedFiles: savedDir,
          threadId: "t-queued",
          savedAllocatedBytes: 4096,
        },
      ]);

      // Second run is strictly one-shot (skipped: true).
      const second = yield* store.importLegacyReleaseReceipts(stateDir);
      assert.isTrue(second.skipped);
      assert.strictEqual(second.importedCount, 0);
    }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.effect("detects case-variant reservations according to host volume case folding", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-case-" }));
    const folds = yield* volumeFolds(temp);
    const original = NodePath.join(temp, "Checkout");
    const variant = NodePath.join(temp, "checkout");
    const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-case" });

    yield* store.queueRelease({ request: makeRequest({ worktreePath: original }) });
    const foundVariant = yield* store.findCaseVariantWorkspace(variant);
    if (folds) {
      assert.strictEqual(foundVariant?.canonicalPath, original);
      assert.isTrue(yield* store.isReserved(variant));
    } else {
      assert.isNull(foundVariant);
      assert.isFalse(yield* store.isReserved(variant));
    }
  }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.effect("protects a newer hold on an identical CLI requeue in the same millisecond", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-hold-" }));
    const filename = NodePath.join(root, "statev2.sqlite");
    const worktreePath = NodePath.join(root, "worktree");
    const request = makeRequest({ worktreePath });
    yield* Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* makeWorktreeOwnershipStore();
      yield* store.queueRelease({ request });
      const [first] = yield* store.listPendingReleases();
      assert.ok(first);
      yield* queueReleaseInDatabase(filename, request, first.requestJson!);
      const [current] = yield* store.listPendingReleases();
      assert.ok(current);
      assert.strictEqual(current.queuedAt, first.queuedAt);
      assert.isTrue(yield* store.setHoldReason({ observed: current, holdReason: "New hold" }));
      const held = yield* store.getWorkspace(worktreePath);
      assert.isFalse(yield* store.setHoldReason({ observed: first, holdReason: "Old hold" }));
      assert.deepStrictEqual(yield* store.getWorkspace(worktreePath), held);

      assert.isTrue(yield* store.withdrawRelease({ worktreePath }));
      const withdrawn = yield* store.getWorkspace(worktreePath);
      assert.isFalse(yield* store.setHoldReason({ observed: current, holdReason: "Old hold" }));
      assert.deepStrictEqual(yield* store.getWorkspace(worktreePath), withdrawn);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("binds a malformed request's hold to the observed nullable fields", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sql = yield* SqlClient.SqlClient;
    const store = yield* makeWorktreeOwnershipStore();
    const worktreePath = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const queued = yield* store.queueRelease({ request: makeRequest({ worktreePath }) });
    yield* sql`UPDATE workspaces SET request_json = NULL, queued_at = NULL WHERE id = ${queued.id}`;
    const [invalid] = yield* store.listPendingReleases();
    assert.ok(invalid);
    assert.isTrue(yield* store.setHoldReason({ observed: invalid, holdReason: "Invalid request" }));
    yield* sql`UPDATE workspaces SET request_json = ${queued.requestJson} WHERE id = ${queued.id}`;
    assert.isFalse(yield* store.setHoldReason({ observed: invalid, holdReason: "Stale hold" }));
    assert.strictEqual((yield* store.getWorkspace(worktreePath))?.holdReason, "Invalid request");
  }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.effect(
  "standalone CLI SQLite helpers require an existing database and queue/query releases with zero sidecar JSON files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-cli-" }));
      const missingDbPath = NodePath.join(temp, "does-not-exist.sqlite");
      const dbPath = NodePath.join(temp, "statev2.sqlite");
      const wt = NodePath.join(temp, "wt-cli");
      const savedDir = NodePath.join(temp, "saved-cli");
      const req = makeRequest({
        worktreePath: wt,
        savedFiles: savedDir,
        savedAllocatedBytes: 128,
      });
      const encoded = yield* encodeRequest(req);

      const missingResult = yield* queueReleaseInDatabase(missingDbPath, req, encoded).pipe(
        Effect.result,
      );
      assert.strictEqual(missingResult._tag, "Failure");
      assert.isFalse(yield* fs.exists(missingDbPath));

      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(dbPath);
        db.close();
      });

      const row = yield* queueReleaseInDatabase(dbPath, req, encoded);
      assert.strictEqual(row.state, "active");
      assert.strictEqual(row.releaseStage, "queued");
      assert.isTrue(yield* isWorktreeReservedInDatabase(dbPath, wt));

      const pending = yield* listPendingReleasesInDatabase(dbPath);
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0]?.canonicalPath, wt);

      const other = makeRequest({
        worktreePath: wt,
        runId: RunId.make("other"),
        head: "2".repeat(40),
      });
      for (const state of ["releasing", "quarantined"] as const) {
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: wt,
          state,
          releaseStage: "releasing",
        });
        const replacement = yield* queueReleaseInDatabase(
          dbPath,
          other,
          yield* encodeRequest(other),
        ).pipe(Effect.result);
        assert.strictEqual(replacement._tag, "Failure");
        assert.strictEqual((yield* getWorkspaceInDatabase(dbPath, wt))?.requestJson, encoded);
      }

      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath: wt,
        state: "released",
        releaseStage: "released",
      });
      const replaced = { ...other, identity: "different-checkout" };
      const refused = yield* queueReleaseInDatabase(
        dbPath,
        replaced,
        yield* encodeRequest(replaced),
      ).pipe(Effect.result);
      assert.strictEqual(refused._tag, "Failure");
      const later = yield* queueReleaseInDatabase(dbPath, other, yield* encodeRequest(other));
      assert.strictEqual(later.state, "active");
      assert.strictEqual(later.releaseStage, "queued");

      const backups = yield* listBackupsInDatabase(dbPath);
      assert.strictEqual(backups.length, 1);
      assert.strictEqual(backups[0]?.savedFiles, savedDir);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "guards withdrawRelease and queueRelease against active claims/quarantine, syncs live projection owners, and canonicalizes backups",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-guards-" }),
      );
      const realParent = NodePath.join(temp, "real");
      const aliasParent = NodePath.join(temp, "alias");
      yield* fs.makeDirectory(realParent, { recursive: true });
      yield* Effect.promise(() => NodeFSP.symlink(realParent, aliasParent, "junction"));
      const wtClaimed = NodePath.join(realParent, "wt-claimed");
      const wtQuarantined = NodePath.join(realParent, "wt-quarantined");
      const wtAlias = NodePath.join(aliasParent, "wt-claimed");
      const savedDir = NodePath.join(temp, "saved-symlink");

      const store1 = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-a" });
      const store2 = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-b" });

      // N1: withdrawRelease refuses when another claim holds releasing.
      const queued = yield* store1.queueRelease({
        request: makeRequest({ worktreePath: wtClaimed }),
      });
      assert.isTrue(
        (yield* store1.claimRelease({
          worktreePath: wtClaimed,
          stage: "releasing",
          expectedRequestJson: queued.requestJson ?? undefined,
        })).claimed,
      );
      assert.isFalse(yield* store2.withdrawRelease({ worktreePath: wtClaimed }));
      assert.isFalse(yield* store1.withdrawRelease({ worktreePath: wtClaimed }));
      assert.strictEqual((yield* store1.getWorkspace(wtClaimed))?.state, "releasing");

      // N2: queueRelease onto a quarantined row keeps it quarantined with its holdReason,
      // and withdrawRelease also refuses quarantined rows.
      const qQueued = yield* store1.queueRelease({
        request: makeRequest({ worktreePath: wtQuarantined }),
      });
      assert.isTrue(
        (yield* store1.claimRelease({
          worktreePath: wtQuarantined,
          stage: "releasing",
          expectedRequestJson: qQueued.requestJson ?? undefined,
        })).claimed,
      );
      assert.isTrue(
        yield* store1.quarantineRelease({
          worktreePath: wtQuarantined,
          holdReason: "Windows open handle held checkout",
        }),
      );
      assert.isFalse(yield* store1.withdrawRelease({ worktreePath: wtQuarantined }));
      const reQueued = yield* store1.queueRelease({
        request: makeRequest({ worktreePath: wtQuarantined }),
      });
      assert.strictEqual(reQueued.state, "quarantined");
      assert.strictEqual(reQueued.holdReason, "Windows open handle held checkout");

      // N4: rememberBackup canonicalizes symlinked worktree paths to match workspaces.id.
      const saved = yield* store1.rememberBackup(
        makeRequest({ worktreePath: wtAlias, savedFiles: savedDir, savedAllocatedBytes: 64 }),
      );
      assert.isTrue(saved);
      const workspaceRow = yield* store1.getWorkspace(wtClaimed);
      const backups = yield* store1.listBackups();
      assert.strictEqual(backups[0]?.worktreePath, wtClaimed);
      assert.strictEqual(backups[0]?.workspaceId, workspaceRow?.id);

      // N3: syncLiveOwnersFromProjection adds live threads and removes settled/deleted owners.
      const wtLive = NodePath.join(realParent, "wt-proj-live");
      const wtGone = NodePath.join(realParent, "wt-proj-gone");
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, provider_instance_id,
          runtime_mode, interaction_mode, active_provider_thread_id,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          't-live-sync', 'proj-1', 'live', 'codex', 'codex',
          'full-access', 'default', NULL,
          '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z', NULL, NULL,
          ${JSON.stringify({ worktreePath: wtLive, branch: "feat/live", archivedAt: null, settledOverride: null })}
        )
      `;
      yield* store1.attachOwner({ worktreePath: wtGone, threadId: "t-stale-proj" });
      const synced = yield* store1.syncLiveOwnersFromProjection();
      assert.strictEqual(synced.syncedOwners, 1);
      assert.strictEqual(synced.removedOwners, 1);
      assert.deepStrictEqual(
        (yield* store1.listOwners(wtLive)).map((o) => o.threadId),
        ["t-live-sync"],
      );
      assert.deepStrictEqual(yield* store1.listOwners(wtGone), []);

      // Publication can replace a queued request, but cannot change the evidence under a worker.
      const wtSupersede = NodePath.join(realParent, "wt-supersede");
      const firstReq = yield* store1.queueRelease({
        request: makeRequest({ worktreePath: wtSupersede, runId: RunId.make("run-1") }),
      });
      assert.isTrue(
        (yield* store1.claimRelease({
          worktreePath: wtSupersede,
          stage: "releasing",
          expectedRequestJson: firstReq.requestJson ?? undefined,
        })).claimed,
      );
      const replace = store2
        .queueRelease({
          request: makeRequest({
            worktreePath: wtSupersede,
            runId: RunId.make("run-2"),
            head: "2".repeat(40),
          }),
        })
        .pipe(Effect.result);
      assert.strictEqual((yield* replace)._tag, "Failure");
      assert.strictEqual(
        (yield* store1.getWorkspace(wtSupersede))?.requestJson,
        firstReq.requestJson,
      );
      assert.strictEqual((yield* store1.listOwners(wtSupersede))[0]?.runId, "run-1");
      yield* store2.reconcileStaleReleasing();
      assert.strictEqual((yield* replace)._tag, "Failure");
      assert.strictEqual(
        (yield* store2.getWorkspace(wtSupersede))?.requestJson,
        firstReq.requestJson,
      );
      assert.isTrue(
        (yield* store2.claimRelease({
          worktreePath: wtSupersede,
          stage: "reconciling",
          expectedRequestJson: firstReq.requestJson ?? undefined,
        })).claimed,
      );

      // F3: withdrawRelease refuses already-released workspaces.
      assert.isTrue(
        yield* store2.completeRelease({
          worktreePath: wtSupersede,
          expectedRequestJson: firstReq.requestJson ?? undefined,
        }),
      );
      assert.isFalse(yield* store2.withdrawRelease({ worktreePath: wtSupersede }));
      assert.strictEqual((yield* store2.getWorkspace(wtSupersede))?.state, "released");
      const later = yield* replace;
      assert.strictEqual(later._tag, "Success");
      assert.strictEqual((yield* store2.getWorkspace(wtSupersede))?.state, "active");
      assert.strictEqual((yield* store2.getWorkspace(wtSupersede))?.releaseStage, "queued");

      // F2: queueRelease preserves live projection sharers (run_id IS NULL) so claimRelease blocks.
      const wtShared = NodePath.join(realParent, "wt-shared");
      for (const tid of ["t-sharer-a", "t-sharer-b"]) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id,
            runtime_mode, interaction_mode, active_provider_thread_id,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${tid}, 'proj-1', ${tid}, 'codex', 'codex',
            'full-access', 'default', NULL,
            '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z', NULL, NULL,
            ${JSON.stringify({ worktreePath: wtShared, branch: "feat/shared", archivedAt: null, settledOverride: null })}
          )
        `;
      }
      yield* store1.syncLiveOwnersFromProjection();
      const sharedQueued = yield* store1.queueRelease({
        request: makeRequest({ worktreePath: wtShared, threadId: ThreadId.make("t-sharer-a") }),
      });
      const sharedClaim = yield* store1.claimRelease({
        worktreePath: wtShared,
        stage: "releasing",
        expectedRequestJson: sharedQueued.requestJson ?? undefined,
        allowedOwnerThreadIds: ["t-sharer-a"],
      });
      assert.isFalse(sharedClaim.claimed);
      if (!sharedClaim.claimed) {
        assert.include(sharedClaim.reason, "t-sharer-b");
      }
    }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.live(
  "WorktreeOwnershipStore.layer imports legacy receipts on boot and backs queue health and backups from SQLite",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-import-" });
      const realBase = yield* fs.realPath(baseDir);
      const config = yield* ServerConfig.deriveServerPaths(realBase, undefined);
      const releaseDir = NodePath.join(config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
      yield* fs.makeDirectory(releaseDir, { recursive: true });

      const wtQueued = NodePath.join(realBase, "wt-boot-queued");
      const savedDir = NodePath.join(releaseDir, "saved-boot123");
      yield* fs.makeDirectory(savedDir, { recursive: true });
      const req = makeRequest({
        worktreePath: wtQueued,
        savedFiles: savedDir,
        savedAllocatedBytes: 2048,
      });
      const encoded = yield* encodeRequest(req);
      const legacyReceiptPath = NodePath.join(releaseDir, worktreeReleaseName(wtQueued));
      yield* fs.writeFileString(legacyReceiptPath, encoded);
      const nowMs = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(
        NodePath.join(releaseDir, "queue-status.json"),
        JSON.stringify([
          {
            file: worktreeReleaseName(wtQueued),
            modifiedAt: nowMs,
            worktreePath: wtQueued,
            reason: "Waiting on legacy boot hold",
          },
        ]),
      );

      const bootLayer = WorktreeOwnershipStoreLayer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(realBase, realBase)),
        Layer.provideMerge(memoryWithMigrations),
      );
      yield* Effect.gen(function* () {
        const store = yield* WorktreeOwnershipStore;
        // Legacy JSON receipt and queue-status.json must be imported and deleted on boot.
        assert.isFalse(yield* fs.exists(legacyReceiptPath));
        assert.isFalse(yield* fs.exists(NodePath.join(releaseDir, "queue-status.json")));

        const row = yield* store.getWorkspace(wtQueued);
        assert.isNotNull(row);
        assert.strictEqual(row?.releaseStage, "queued");
        assert.strictEqual(row?.holdReason, "Waiting on legacy boot hold");

        // Queue health and backups must read from SQLite with zero JSON sidecar files on disk.
        const health = yield* readWorktreeReleaseQueueHealth(config.stateDir);
        assert.strictEqual(health.length, 1);
        assert.strictEqual(health[0]?.worktreePath, wtQueued);
        assert.strictEqual(health[0]?.reason, "Waiting on legacy boot hold");

        const backups = yield* listWorktreeBackups(config.stateDir);
        assert.strictEqual(backups.length, 1);
        assert.strictEqual(backups[0]?.savedFiles, savedDir);
        assert.strictEqual(backups[0]?.threadId, req.threadId);
        assert.strictEqual(backups[0]?.savedAllocatedBytes, 2048);
      }).pipe(Effect.provide(bootLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "preserves corrupt legacy receipts without deleting them, quarantines identifiable paths, and canonicalizes stage priority",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-corrupt-import-" });
      const realRoot = yield* fs.realPath(root);
      const stateDir = NodePath.join(realRoot, "userdata");
      const releaseDir = NodePath.join(stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
      yield* fs.makeDirectory(releaseDir, { recursive: true });

      const wtCorrupt = NodePath.join(realRoot, "wt-corrupt");
      const corruptFile = NodePath.join(releaseDir, worktreeReleaseName(wtCorrupt) + ".released");
      const corruptBody = JSON.stringify({ worktreePath: wtCorrupt, unknownField: true });
      yield* fs.writeFileString(corruptFile, corruptBody);

      const unparseableFile = NodePath.join(releaseDir, "f".repeat(64) + ".json.released");
      yield* fs.writeFileString(unparseableFile, "{not-valid-json");

      const realParent = NodePath.join(realRoot, "real-parent");
      const aliasParent = NodePath.join(realRoot, "alias-parent");
      yield* fs.makeDirectory(realParent, { recursive: true });
      yield* Effect.promise(() => NodeFSP.symlink(realParent, aliasParent, "junction"));
      const canonicalWt = NodePath.join(realParent, "wt-alias");
      const aliasedWt = NodePath.join(aliasParent, "wt-alias");
      const queuedReq = makeRequest({ worktreePath: canonicalWt, runId: RunId.make("run-queued") });
      const releasedReq = makeRequest({
        worktreePath: aliasedWt,
        runId: RunId.make("run-released"),
      });
      yield* fs.writeFileString(
        NodePath.join(releaseDir, worktreeReleaseName(canonicalWt)),
        yield* encodeRequest(queuedReq),
      );
      yield* fs.writeFileString(
        NodePath.join(releaseDir, worktreeReleaseName(aliasedWt) + ".released"),
        yield* encodeRequest(releasedReq),
      );

      const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-corrupt-import" });
      yield* store.importLegacyReleaseReceipts(stateDir);

      // Corrupt/unparseable receipts must NOT be deleted on disk.
      assert.isTrue(yield* fs.exists(corruptFile));
      assert.isTrue(yield* fs.exists(unparseableFile));

      // Corrupt receipt with extractable worktreePath must be quarantined fail-closed in SQLite.
      const corruptRow = yield* store.getWorkspace(wtCorrupt);
      assert.isNotNull(corruptRow);
      assert.strictEqual(corruptRow?.state, "quarantined");
      assert.strictEqual(corruptRow?.releaseStage, "released");
      assert.isTrue(yield* store.isReserved(wtCorrupt));

      // Higher-priority .released stage under aliased spelling wins over bare queued receipt.
      const mergedRow = yield* store.getWorkspace(canonicalWt);
      assert.strictEqual(mergedRow?.state, "released");
      assert.strictEqual(mergedRow?.releaseStage, "released");
      assert.isFalse(yield* fs.exists(NodePath.join(releaseDir, worktreeReleaseName(canonicalWt))));
      assert.isFalse(
        yield* fs.exists(NodePath.join(releaseDir, worktreeReleaseName(aliasedWt) + ".released")),
      );
    }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.live(
  "syncWorkspaceOwnersFromProjection preserves symlink-aliased sharers, guards setHoldReason, filters case-variant stages, and canonicalizes ENOTDIR ancestors",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-guards-" });
      const realRoot = yield* fs.realPath(root);
      const realParent = NodePath.join(realRoot, "real-parent");
      const aliasParent = NodePath.join(realRoot, "alias-parent");
      yield* fs.makeDirectory(realParent, { recursive: true });
      yield* Effect.promise(() => NodeFSP.symlink(realParent, aliasParent, "junction"));

      const canonicalWt = NodePath.join(realParent, "wt-sync");
      const aliasedWt = NodePath.join(aliasParent, "wt-sync");
      const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-guards" });

      // 1. syncWorkspaceOwnersFromProjection finds live sharer stored under symlinked parent.
      for (const [tid, wt] of [
        ["t-owner", canonicalWt],
        ["t-alias-sharer", aliasedWt],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id,
            runtime_mode, interaction_mode, active_provider_thread_id,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${tid}, 'proj-1', ${tid}, 'codex', 'codex',
            'full-access', 'default', NULL,
            '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z', NULL, NULL,
            ${JSON.stringify({ worktreePath: wt, branch: "feat/sync", archivedAt: null, settledOverride: null })}
          )
        `;
      }
      const queued = yield* store.queueRelease({
        request: makeRequest({ worktreePath: canonicalWt, threadId: ThreadId.make("t-owner") }),
      });
      yield* store.syncWorkspaceOwnersFromProjection(canonicalWt);
      const blockedClaim = yield* store.claimRelease({
        worktreePath: canonicalWt,
        stage: "releasing",
        expectedRequestJson: queued.requestJson ?? undefined,
        allowedOwnerThreadIds: ["t-owner"],
      });
      assert.isFalse(blockedClaim.claimed);
      if (!blockedClaim.claimed) {
        assert.include(blockedClaim.reason, "t-alias-sharer");
      }

      // 2. setHoldReason updates pending rows and refuses to overwrite released/cleared rows.
      const [observed] = yield* store.listPendingReleases();
      assert.ok(observed);
      assert.isTrue(yield* store.setHoldReason({ observed, holdReason: "Pending hold" }));
      assert.strictEqual((yield* store.getWorkspace(canonicalWt))?.holdReason, "Pending hold");
      const okClaim = yield* store.claimRelease({
        worktreePath: canonicalWt,
        stage: "releasing",
        expectedRequestJson: queued.requestJson ?? undefined,
        allowedOwnerThreadIds: ["t-owner", "t-alias-sharer"],
      });
      assert.isTrue(okClaim.claimed);
      assert.isTrue(
        yield* store.completeRelease({
          worktreePath: canonicalWt,
          expectedRequestJson: queued.requestJson ?? undefined,
        }),
      );
      assert.isFalse(yield* store.setHoldReason({ observed, holdReason: "Stale overwrite" }));
      assert.isNull((yield* store.getWorkspace(canonicalWt))?.holdReason);

      // 3. ENOTDIR canonicalization resolves deepest existing ancestor across symlinks (store + CLI).
      const replacedDir = NodePath.join(realParent, "replaced-dir");
      yield* fs.makeDirectory(replacedDir, { recursive: true });
      const wtUnderReplaced = NodePath.join(replacedDir, "child-wt");
      const wtUnderReplacedAlias = NodePath.join(aliasParent, "replaced-dir", "child-wt");
      const reqReplaced = makeRequest({ worktreePath: wtUnderReplaced });
      yield* store.queueRelease({ request: reqReplaced });

      const dbPath = NodePath.join(realRoot, "standalone.sqlite");
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.close();
      yield* queueReleaseInDatabase(dbPath, reqReplaced, yield* encodeRequest(reqReplaced));

      // Replace parent directory with a regular file to trigger ENOTDIR on dirname(wt).
      yield* fs.remove(replacedDir, { recursive: true });
      yield* fs.writeFileString(replacedDir, "not-a-directory");

      const storeHit = yield* store.getWorkspace(wtUnderReplacedAlias);
      assert.isNotNull(storeHit);
      assert.strictEqual(storeHit?.canonicalPath, wtUnderReplaced);
      const cliHit = yield* getWorkspaceInDatabase(dbPath, wtUnderReplacedAlias);
      assert.isNotNull(cliHit);
      assert.strictEqual(cliHit?.canonicalPath, wtUnderReplaced);

      // 4. findCaseVariantWorkspace & CLI twin honor the stages filter.
      const folds = yield* volumeFolds(realParent);
      const wtMixed = NodePath.join(realParent, "StageFilter");
      const wtLower = NodePath.join(realParent, "stagefilter");
      const reqMixed = makeRequest({ worktreePath: wtMixed });
      yield* store.queueRelease({ request: reqMixed });
      yield* queueReleaseInDatabase(dbPath, reqMixed, yield* encodeRequest(reqMixed));

      // Queued stage must NOT match recovery stages filter.
      assert.isNull(
        yield* store.findCaseVariantWorkspace(wtLower, [
          "released",
          "restoring",
          "releasing",
          "setup",
        ]),
      );
      assert.isNull(
        yield* findCaseVariantWorkspaceInDatabase(dbPath, wtLower, [
          "released",
          "restoring",
          "releasing",
          "setup",
        ]),
      );

      // Transition to released; now case-folding volumes match recovery stages filter.
      yield* store.setReleaseStage({
        worktreePath: wtMixed,
        state: "released",
        releaseStage: "released",
      });
      yield* setReleaseStageInDatabase(dbPath, {
        worktreePath: wtMixed,
        state: "released",
        releaseStage: "released",
      });
      const storeVariant = yield* store.findCaseVariantWorkspace(wtLower, [
        "released",
        "restoring",
        "releasing",
        "setup",
      ]);
      const cliVariant = yield* findCaseVariantWorkspaceInDatabase(dbPath, wtLower, [
        "released",
        "restoring",
        "releasing",
        "setup",
      ]);
      assert.strictEqual(storeVariant !== null, folds);
      assert.strictEqual(cliVariant !== null, folds);
    }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);
