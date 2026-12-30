// @effect-diagnostics nodeBuiltinImport:off -- Tests verify real temp directories and standalone SQLite files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  CODESHIP_WORKTREE_OWNERS_V1,
  RELEASING_WORKSPACES_SQL,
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
  type PendingReleasesCursor,
  type PendingReleasesPage,
  type ReleaseRequest,
} from "./WorktreeOwnershipStore.ts";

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
      assert.isFalse(yield* store.completeRelease({ worktreePath, claimToken: "missing" }));
      assert.isFalse(
        yield* store.quarantineRelease({
          worktreePath,
          claimToken: "missing",
          holdReason: "should-fail",
        }),
      );

      const claim = yield* store.claimRelease({
        worktreePath,
        stage: "releasing",
        expectedRequestJson: queued.requestJson ?? undefined,
        allowedOwnerThreadIds: ["thread-owner"],
      });
      if (!claim.claimed) return assert.fail(claim.reason);
      assert.strictEqual(claim.workspace.state, "releasing");
      assert.strictEqual(claim.workspace.releaseEpoch, "epoch-1");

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
      assert.isFalse(
        yield* foreignStore.completeRelease({ worktreePath, claimToken: claim.claimToken }),
      );
      assert.isFalse(
        yield* foreignStore.quarantineRelease({
          worktreePath,
          claimToken: claim.claimToken,
          holdReason: "foreign-epoch",
        }),
      );

      const completed = yield* store.completeRelease({
        worktreePath,
        claimToken: claim.claimToken,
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

it.effect("takes back only the release claims that a sweep of this server left", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-sweep-" }));
    const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "this-server" });
    const other = yield* makeWorktreeOwnershipStore({ bootEpoch: "other-server" });
    const claim = Effect.fnUntraced(function* (
      owner: typeof store,
      name: string,
      stage: "releasing" | "reconciling",
    ) {
      const worktreePath = NodePath.join(temp, name);
      const queued = yield* owner.queueRelease({ request: makeRequest({ worktreePath }) });
      const expectedRequestJson = queued.requestJson ?? undefined;
      const claimed = yield* owner.claimRelease({ worktreePath, stage, expectedRequestJson });
      assert.isTrue(claimed.claimed);
      return { worktreePath, expectedRequestJson, claimToken: claimed.claimToken };
    });
    const releasing = yield* claim(store, "releasing", "releasing");
    const reconciling = yield* claim(store, "reconciling", "reconciling");
    const foreign = yield* claim(other, "foreign", "releasing");
    const setup = yield* claim(store, "setup", "releasing");
    for (const step of [
      { claimToken: setup.claimToken },
      { expectedReleaseStage: "setup", nextSetupToken: "preparing:first-setup" },
    ] as const)
      assert.isTrue(
        yield* store.setReleaseStage({
          ...step,
          worktreePath: setup.worktreePath,
          expectedRequestJson: setup.expectedRequestJson,
          state: "active",
          releaseStage: "setup",
        }),
      );
    const untouched = Effect.all([
      store.getWorkspace(foreign.worktreePath),
      store.getWorkspace(setup.worktreePath),
    ]);
    const before = yield* untouched;

    const taken = yield* store.takeBackOwnReleasing();

    assert.deepEqual(
      taken.map((row) => [NodePath.basename(row.canonicalPath), row.state, row.releaseStage]),
      [
        ["releasing", "quarantined", "releasing"],
        ["reconciling", "active", "queued"],
      ],
    );
    assert.deepEqual(yield* untouched, before);
    const { worktreePath, expectedRequestJson } = releasing;
    const again = yield* store.claimRelease({
      worktreePath,
      stage: "releasing",
      expectedRequestJson,
    });
    assert.isTrue(again.claimed);
    assert.isNull((yield* store.getWorkspace(reconciling.worktreePath))?.releaseClaimToken);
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
  "upgrades pre-token releases, clears prior preparing claims, and keeps running setup evidence",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-upgrade-" }));
      const dbPath = NodePath.join(root, "statev2.sqlite");
      const worktreePath = NodePath.join(root, "checkout");
      const request = makeRequest({ worktreePath });
      const expectedRequestJson = yield* encodeRequest(request);
      const database = NodeSqliteClient.layer({ filename: dbPath });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toCodeShipMigrationInclusive: 100 });
        const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "old" });
        yield* store.upsertWorkspace({ worktreePath });
        yield* sql`UPDATE workspaces SET state = 'releasing', release_stage = 'releasing',
          request_json = ${expectedRequestJson}, release_epoch = 'old' WHERE canonical_path = ${worktreePath}`;
        yield* runMigrations();
        yield* store.reconcileStaleReleasing();
        const recovered = yield* store.getWorkspace(worktreePath);
        assert.strictEqual(recovered?.state, "quarantined");
        assert.strictEqual(recovered?.requestJson, expectedRequestJson);
        assert.isNull(recovered?.releaseClaimToken);
        const setup = {
          worktreePath,
          expectedRequestJson,
          state: "active",
          releaseStage: "setup",
        } as const;
        assert.isTrue(
          yield* store.setReleaseStage({ ...setup, expectedReleaseStage: "releasing" }),
        );
        assert.isFalse(
          yield* store.setReleaseStage({ ...setup, expectedReleaseStage: "releasing" }),
        );
        assert.isTrue(
          yield* store.setReleaseStage({
            ...setup,
            expectedReleaseStage: "setup",
            nextSetupToken: "preparing:first-setup",
          }),
        );
        yield* store.reconcileStaleReleasing();
        assert.strictEqual(
          (yield* store.getWorkspace(worktreePath))?.releaseClaimToken,
          "preparing:first-setup",
        );
      }).pipe(Effect.provide(database));
      yield* Effect.gen(function* () {
        const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "new" });
        const setupRow = Effect.map(store.getWorkspace(worktreePath), (row) => ({
          stage: row?.releaseStage,
          token: row?.releaseClaimToken,
          request: row?.requestJson,
        }));
        yield* store.reconcileStaleReleasing();
        assert.deepStrictEqual(yield* setupRow, {
          stage: "setup",
          token: null,
          request: expectedRequestJson,
        });
        const claim = {
          worktreePath,
          expectedRequestJson,
          state: "active",
          expectedReleaseStage: "setup",
          releaseStage: "setup",
        } as const;
        const late = { ...claim, releaseStage: null, requestJson: null } as const;
        const restart = Effect.fn(function* (bootEpoch: string) {
          yield* (yield* makeWorktreeOwnershipStore({ bootEpoch })).reconcileStaleReleasing();
          return (yield* setupRow).token;
        });
        // setReleaseStageInDatabase writes release_epoch = NULL; startup still clears preparing:* claims.
        assert.isTrue(
          yield* setReleaseStageInDatabase(dbPath, {
            ...claim,
            nextSetupToken: "preparing:null-epoch",
          }),
        );
        assert.isNull(yield* restart("boot-2"));
        // Running setup claims preserve process evidence across restarts until proven stopped.
        assert.isTrue(
          yield* setReleaseStageInDatabase(dbPath, { ...claim, nextSetupToken: "running:proof-1" }),
        );
        assert.strictEqual(yield* restart("boot-3"), "running:proof-1");
        assert.isFalse(
          yield* store.setReleaseStage({ ...late, claimToken: "preparing:first-setup" }),
        );
        assert.isFalse(yield* store.setReleaseStage(late));
        assert.isFalse(yield* setReleaseStageInDatabase(dbPath, late));
        assert.isFalse(yield* store.withdrawRelease({ worktreePath, expectedRequestJson }));
        assert.isFalse(
          (yield* store.claimRelease({ worktreePath, stage: "releasing", expectedRequestJson }))
            .claimed,
        );
        assert.isFalse(
          yield* store.setReleaseStage({ ...claim, claimToken: "preparing:first-setup" }),
        );
        assert.isTrue(yield* store.setReleaseStage({ ...claim, claimToken: "running:proof-1" }));
        assert.deepStrictEqual(yield* setupRow, {
          stage: "setup",
          token: null,
          request: expectedRequestJson,
        });
        assert.isTrue(
          yield* store.setReleaseStage({ ...claim, nextSetupToken: "running:proof-2" }),
        );
        assert.strictEqual(yield* restart("boot-4"), "running:proof-2");
        assert.isTrue(yield* store.setReleaseStage({ ...late, claimToken: "running:proof-2" }));
        assert.deepStrictEqual(yield* setupRow, { stage: null, token: null, request: null });
      }).pipe(Effect.provide(database));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("rejects late callbacks after the same request is claimed again during one boot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-claim-" }));
    const worktreePath = NodePath.join(temp, "checkout");
    const dbPath = NodePath.join(temp, "statev2.sqlite");
    const request = makeRequest({ worktreePath });
    const expectedRequestJson = yield* encodeRequest(request);
    yield* Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "same-boot" });
      yield* store.queueRelease({ request });
      const claim = store.claimRelease({ worktreePath, stage: "releasing", expectedRequestJson });
      const first = yield* claim;
      if (!first.claimed) return assert.fail(first.reason);
      const late = { worktreePath, expectedRequestJson, claimToken: first.claimToken };
      assert.isTrue(yield* store.quarantineRelease({ ...late, holdReason: "interrupted" }));
      const second = yield* claim;
      if (!second.claimed) return assert.fail(second.reason);
      const revert = { ...late, state: "active", releaseStage: "queued" } as const;
      assert.isFalse(yield* store.setReleaseStage(revert));
      assert.isFalse(yield* store.quarantineRelease({ ...late, holdReason: "late" }));
      assert.isFalse(yield* store.completeRelease(late));
      assert.isFalse(yield* setReleaseStageInDatabase(dbPath, revert));
      assert.notStrictEqual(second.claimToken, first.claimToken);
      assert.strictEqual(
        (yield* getWorkspaceInDatabase(dbPath, worktreePath))?.releaseClaimToken,
        second.claimToken,
      );
      assert.isTrue(yield* store.completeRelease({ ...late, claimToken: second.claimToken }));
      assert.isNull((yield* store.getWorkspace(worktreePath))?.releaseClaimToken);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("keeps cleanup closed when owner synchronization fails at startup", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE orchestration_v2_projection_threads`;
    yield* Effect.gen(function* () {
      const store = yield* WorktreeOwnershipStore;
      const worktreePath = "/state/worktrees/repo/checkout";
      const change = { worktreePath, state: "active", releaseStage: null } as const;
      for (const attempt of [
        store.ensureReady,
        store.claimRelease({ worktreePath, stage: "releasing" }),
        store.withdrawRelease({ worktreePath }),
        store.setReleaseStage(change),
      ])
        assert.strictEqual((yield* Effect.exit(attempt))._tag, "Failure");
    }).pipe(Effect.provide(WorktreeOwnershipStoreLayer));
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
      assert.isFalse(
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: wt,
          state: "releasing",
          releaseStage: "releasing",
        }),
      );
      assert.isTrue(
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: wt,
          state: "quarantined",
          releaseStage: "releasing",
        }),
      );
      const replacement = yield* queueReleaseInDatabase(
        dbPath,
        other,
        yield* encodeRequest(other),
      ).pipe(Effect.result);
      assert.strictEqual(replacement._tag, "Failure");
      assert.strictEqual((yield* getWorkspaceInDatabase(dbPath, wt))?.requestJson, encoded);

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
      const quarantineClaim = yield* store1.claimRelease({
        worktreePath: wtQuarantined,
        stage: "releasing",
        expectedRequestJson: qQueued.requestJson ?? undefined,
      });
      if (!quarantineClaim.claimed) return assert.fail(quarantineClaim.reason);
      assert.isTrue(
        yield* store1.quarantineRelease({
          worktreePath: wtQuarantined,
          claimToken: quarantineClaim.claimToken,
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
      const recoveryClaim = yield* store2.claimRelease({
        worktreePath: wtSupersede,
        stage: "reconciling",
        expectedRequestJson: firstReq.requestJson ?? undefined,
      });
      if (!recoveryClaim.claimed) return assert.fail(recoveryClaim.reason);

      // F3: withdrawRelease refuses already-released workspaces.
      assert.isTrue(
        yield* store2.completeRelease({
          worktreePath: wtSupersede,
          claimToken: recoveryClaim.claimToken,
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
      yield* store.setHoldReason({ worktreePath: canonicalWt, holdReason: "Pending hold" });
      assert.strictEqual((yield* store.getWorkspace(canonicalWt))?.holdReason, "Pending hold");
      const okClaim = yield* store.claimRelease({
        worktreePath: canonicalWt,
        stage: "releasing",
        expectedRequestJson: queued.requestJson ?? undefined,
        allowedOwnerThreadIds: ["t-owner", "t-alias-sharer"],
      });
      if (!okClaim.claimed) return assert.fail(okClaim.reason);
      assert.isTrue(
        yield* store.completeRelease({
          worktreePath: canonicalWt,
          claimToken: okClaim.claimToken,
          expectedRequestJson: queued.requestJson ?? undefined,
        }),
      );
      yield* store.setHoldReason({ worktreePath: canonicalWt, holdReason: "Stale overwrite" });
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

      // 5. Both setReleaseStage and setReleaseStageInDatabase persist restored lastKnownHeadSha and clear it on release.
      const restoredHead = "b".repeat(40);
      assert.isTrue(
        yield* store.setReleaseStage({
          worktreePath: wtMixed,
          state: "active",
          releaseStage: "setup",
          lastKnownHeadSha: restoredHead,
        }),
      );
      assert.isTrue(
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: wtMixed,
          state: "active",
          releaseStage: "setup",
          lastKnownHeadSha: restoredHead,
        }),
      );
      assert.strictEqual((yield* store.getWorkspace(wtMixed))?.lastKnownHeadSha, restoredHead);
      assert.strictEqual(
        (yield* getWorkspaceInDatabase(dbPath, wtMixed))?.lastKnownHeadSha,
        restoredHead,
      );
      assert.isTrue(
        yield* store.setReleaseStage({
          worktreePath: wtMixed,
          state: "active",
          releaseStage: null,
          requestJson: null,
        }),
      );
      assert.isTrue(
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: wtMixed,
          state: "active",
          releaseStage: null,
          requestJson: null,
        }),
      );
      assert.strictEqual((yield* store.getWorkspace(wtMixed))?.lastKnownHeadSha, restoredHead);
      assert.strictEqual(
        (yield* getWorkspaceInDatabase(dbPath, wtMixed))?.lastKnownHeadSha,
        restoredHead,
      );

      // 6. Bounded pending-release paging (F10) and persisted active checkout holds (F5).
      const pendingRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pending-page-" });
      const realPendingRoot = yield* fs.realPath(pendingRoot);
      const createdPaths: Array<string> = [];
      for (let i = 0; i < 11; i++) {
        const wt = NodePath.join(realPendingRoot, `wt-${String(i).padStart(2, "0")}`);
        createdPaths.push(wt);
        yield* store.queueRelease({
          request: makeRequest({
            worktreePath: wt,
            threadId: ThreadId.make(`t-page-${i}`),
            runId: RunId.make(`r-page-${i}`),
          }),
        });
      }
      assert.isTrue(yield* store.hasPendingReleases());
      const seenIds = new Set<string>();
      let cursor: PendingReleasesCursor | null = null;
      let pageCount = 0;
      while (true) {
        const page: PendingReleasesPage = yield* store.listPendingReleasesPage({
          limit: 4,
          after: cursor,
        });
        pageCount += 1;
        assert.isAtMost(page.rows.length, 4);
        for (const row of page.rows) {
          assert.isFalse(seenIds.has(row.id));
          seenIds.add(row.id);
        }
        if (!page.hasMore || page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      assert.isAtLeast(pageCount, 3);
      for (const wt of createdPaths) {
        const row = yield* store.getWorkspace(wt);
        assert.isNotNull(row);
        assert.isTrue(seenIds.has(row!.id));
      }

      const wtHeld = NodePath.join(realPendingRoot, "wt-held-detached");
      yield* store.recordWorkspaceHold({
        worktreePath: wtHeld,
        projectId: ProjectId.make("proj-1"),
        branch: null,
        headState: "detached",
        lastKnownHeadSha: restoredHead,
        holdReason: "Detached checkout has uncommitted edits.",
      });
      const heldRow = yield* store.getWorkspace(wtHeld);
      assert.strictEqual(heldRow?.state, "active");
      assert.isNull(heldRow?.releaseStage);
      assert.isNull(heldRow?.branch);
      assert.strictEqual(heldRow?.headState, "detached");
      assert.strictEqual(heldRow?.holdReason, "Detached checkout has uncommitted edits.");
      yield* store.recordWorkspaceHold({
        worktreePath: wtHeld,
        projectId: ProjectId.make("proj-1"),
        branch: null,
        headState: "detached",
        lastKnownHeadSha: restoredHead,
        holdReason: null,
      });
      assert.isNull((yield* store.getWorkspace(wtHeld))?.holdReason);
    }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);

it.effect("finds the worktrees in release through the index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${RELEASING_WORKSPACES_SQL}`,
    );
    assert.include(plan.map(({ detail }) => detail).join("\n"), "workspaces_state_idx");
  }).pipe(Effect.provide(memoryWithMigrations), Effect.scoped),
);
