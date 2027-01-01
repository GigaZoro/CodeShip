// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import * as WorkspaceGuard from "./workspace/WorkspaceGuard.ts";
import { DeviceService } from "./device/DeviceService.ts";
import { PreviewManager } from "./preview/Manager.ts";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { inspectQueueCheckout, queueWorktreeRelease } from "./workspace/worktreeRelease.ts";
import { disposableBranchControl } from "./vcs/worktreeRemoval.ts";
import { setupProofName } from "../../../scripts/lib/worktree-setup-proof.ts";
import { expect, it } from "@effect/vitest";
import {
  NOW_MS,
  at,
  minuteCheckFixture,
  neverRun,
  runCleanupTest,
  savedWorkFixture,
  seedDelegateResult,
  shell,
  sqliteWithOwnershipLayer,
  workspaceGuardLayer,
} from "./storageCleanup.testkit.ts";

it.live(
  "automatically saves completed work after its last terminal exits without settling the chat",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* savedWorkFixture();
        const { service, owner, head, worktree, fs, list } = fixture;
        fixture.setThreads([
          { ...owner, settledAt: null, settledReason: null, settledOverride: null },
        ]);
        yield* fixture.openTerminal({ cwd: worktree, worktreePath: worktree });
        yield* fixture.activate(Stream.empty);
        yield* service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* service.drain;
        expect(yield* fs.exists(worktree)).toBe(true);
        yield* fixture.closeTerminal({ threadId: owner.id, terminalId: "terminal-1" });
        yield* service.drain;
        expect(yield* list).toMatchObject({ state: "saved", head });
        expect(yield* fs.exists(worktree)).toBe(false);
        expect((yield* service.runNow).counts.removed).toBe(0);
      }),
    ),
);

it.live.each(["device", "preview"] as const)("keeps a checkout with a live %s", (kind) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* savedWorkFixture();
      yield* fixture.activate(Stream.empty);
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(DeviceService)({
            subscribe: Effect.never,
            sessionsForThread: (threadId) =>
              Effect.succeed(
                kind === "device"
                  ? [
                      {
                        threadId,
                        hostId: "local",
                        deviceId: "test",
                        platform: "android" as const,
                        openedAt: "2026-12-20T00:00:00Z",
                      },
                    ]
                  : [],
              ),
          }),
          Layer.mock(PreviewManager)({
            list: ({ threadId }) =>
              Effect.succeed({
                serverEpoch: "test",
                revision: 1,
                sessions:
                  kind === "preview"
                    ? [
                        {
                          threadId,
                          tabId: "tab",
                          navStatus: { _tag: "Idle" as const },
                          canGoBack: false,
                          canGoForward: false,
                          updatedAt: "2026-12-20T00:00:00Z",
                        },
                      ]
                    : [],
              }),
            events: Stream.empty,
          }),
        ),
      ),
    ),
  ),
);

it.effect("reads nothing on a quiet minute and still picks up a queued release", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* minuteCheckFixture();
      const { service } = fixture;
      fixture.disable();
      yield* fixture.activate(Stream.empty);
      yield* service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* service.drain;
      yield* fixture.slept;
      const work = () => ({ reads: fixture.snapshotReads(), git: fixture.gitInspections() });
      const before = work();
      const report = yield* service.latestReport;
      for (let minute = 0; minute < 3; minute++) {
        yield* TestClock.adjust("1 minute");
        yield* fixture.slept;
      }
      expect({ ...work(), report: yield* service.latestReport }).toEqual({ ...before, report });
      const runId = RunId.make("queued-run");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      yield* TestClock.adjust("1 minute");
      yield* fixture.slept;
      expect(yield* service.latestReport).not.toBe(report);
    }),
  ),
);

it.live.each(["disposable", "user", "reused", "late delivery", "other owner"] as const)(
  "automatically retires only a delivered app branch and recovers its exact commit (%s)",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* savedWorkFixture();
        const { repo, worktree, command, owner, service, head, list, fs } = fixture;
        const live = yield* inspectQueueCheckout(worktree, "feature");
        const control = yield* disposableBranchControl(
          NodePath.join(repo, ".git"),
          "feature",
          owner.id,
          live!.identity,
        );
        if (kind !== "user") yield* command(repo, ["update-ref", control!.ref, control!.created]);
        // A top-level chat settles by one of the automatic rules, never as a handed-back child.
        const delivered = { ...owner, settledReason: "inactivity" } as const;
        const later = kind === "late delivery" || kind === "other owner";
        if (!later) {
          yield* command(repo, ["merge", "--ff-only", "feature"]);
          fixture.setThreads([delivered]);
        }
        yield* fixture.activate(Stream.empty);
        yield* service.reports.pipe(
          Stream.filter((r) => r !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* service.drain;
        if (later) {
          expect((yield* command(repo, ["branch", "--list", "feature"])).stdout.trim()).toBe(
            "feature",
          );
          yield* command(repo, ["merge", "--ff-only", "feature"]);
          fixture.setThreads(
            kind === "other owner"
              ? [delivered, { ...owner, id: ThreadId.make("thread-2"), worktreePath: null }]
              : [delivered],
          );
          yield* fixture.closeTerminal({ threadId: owner.id, terminalId: "terminal-1" });
          yield* service.drain;
        }
        const saved = yield* list;
        expect(saved).toMatchObject({ state: "saved", head });
        expect((yield* command(repo, ["branch", "--list", "feature"])).stdout.trim()).toBe(
          kind === "user" || kind === "other owner" ? "feature" : "",
        );
        if (kind === "reused") yield* command(repo, ["branch", "feature", "main~1"]);
        const result = yield* Effect.result(
          service.worktreeQueueAction({
            threadId: owner.id,
            generation: saved.generation,
            action: "resume",
          }),
        );
        if (kind === "reused") {
          expect(result._tag).toBe("Failure");
          expect(yield* fs.exists(worktree)).toBe(false);
        } else {
          expect(result._tag).toBe("Success");
          expect((yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
        }
      }),
    ),
);

type SavedWorkFixture = Effect.Success<ReturnType<typeof savedWorkFixture>>;

/** Another finished chat's checkout beside the fixture's own, at the same commit. */
const addSavedWork = Effect.fn("test.addSavedWork")(function* (
  { repo, worktree, command, owner, head }: SavedWorkFixture,
  branch: string,
) {
  const worktreePath = NodePath.join(NodePath.dirname(worktree), branch);
  yield* command(repo, ["worktree", "add", "-q", "-b", branch, worktreePath, head]);
  const id = ThreadId.make("work-" + branch);
  return {
    ...owner,
    id,
    branch,
    worktreePath,
    latestRunId: RunId.make("run-" + branch),
    lineage: { ...owner.lineage, rootThreadId: id },
  };
});

/** Starts the host, waits for its first sweep, and returns a reader of each chat's queue state. */
const startSavedWork = Effect.fn("test.startSavedWork")(function* ({
  activate,
  service,
}: SavedWorkFixture) {
  yield* activate(Stream.empty);
  yield* service.reports.pipe(
    Stream.filter((report) => report !== null),
    Stream.take(1),
    Stream.runDrain,
  );
  yield* service.drain;
  return service
    .worktreeQueue({})
    .pipe(
      Effect.map(({ entries }) =>
        Object.fromEntries(entries.map(({ threadId, state }) => [threadId, state])),
      ),
    );
});

it.live.skipIf(isWindowsHost)(
  "keeps the original unload refusal when archiving the idle install also fails",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* savedWorkFixture("install");
        const { fs, worktree, command, ownershipStore, service, unload } = fixture;
        const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
        const proof = NodePath.join(admin, setupProofName);
        const original = yield* fs.readFileString(proof);
        yield* fs.writeFileString(proof, "invalid");
        const refusal = yield* Effect.flip(unload);
        expect(refusal.message).toContain("setup proof is malformed");
        const states = yield* startSavedWork(fixture);
        expect(yield* states).toMatchObject({ [fixture.owner.id]: "parked" });
        const report = yield* service.latestReport;
        const kept = report?.entries.find((entry) => entry.path === worktree);
        expect(kept).toMatchObject({ outcome: "kept", reason: refusal.message });
        expect((yield* ownershipStore.getWorkspace(worktree))?.holdReason).toBe(refusal.message);
        expect(yield* fixture.list).toMatchObject({ hold: refusal.message, action: "unload" });
        yield* fs.writeFileString(proof, original);
        yield* unload;
        expect(yield* fixture.list).toMatchObject({ state: "queued", hold: null });
      }),
    ),
);

it.live("saves an idle checkout and leaves private and shared ones where they are", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* savedWorkFixture();
      const { owner, worktree, fs } = fixture;
      const privateWork = yield* addSavedWork(fixture, "private");
      const shared = yield* addSavedWork(fixture, "shared");
      const secret = NodePath.join(privateWork.worktreePath, ".env");
      yield* fs.writeFileString(secret, "keep local\n");
      fixture.setThreads([
        owner,
        privateWork,
        shared,
        { ...shared, id: ThreadId.make("co-owner") },
      ]);
      const states = yield* startSavedWork(fixture);
      expect(yield* states).toMatchObject({
        [owner.id]: "saved",
        [privateWork.id]: "parked",
        [shared.id]: "parked",
      });
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.readFileString(secret)).toBe("keep local\n");
      expect(yield* fs.exists(shared.worktreePath)).toBe(true);
    }),
  ),
);

type AutomaticOnlyWork = "family" | "detached" | "unused";

/** The chats of one checkout that automatic cleanup may save and Unload may not. */
const addAutomaticOnlyWork = Effect.fn("test.addAutomaticOnlyWork")(function* (
  fixture: SavedWorkFixture,
  kind: AutomaticOnlyWork,
) {
  const work = yield* addSavedWork(fixture, kind);
  if (kind === "unused") return [{ ...work, ...neverRun }];
  if (kind === "detached") {
    yield* fixture.command(work.worktreePath, ["checkout", "-q", "--detach"]);
    return [{ ...work, branch: null }];
  }
  const fork = {
    ...work,
    id: ThreadId.make("work-fork"),
    lineage: {
      parentThreadId: work.id,
      relationshipToParent: "fork" as const,
      rootThreadId: work.id,
      sideChat: true,
    },
  };
  return [work, fork];
});

it.live("offers Unload only where it works", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* savedWorkFixture();
      const { owner, service } = fixture;
      const family = yield* addAutomaticOnlyWork(fixture, "family");
      const detached = yield* addAutomaticOnlyWork(fixture, "detached");
      const unused = yield* addAutomaticOnlyWork(fixture, "unused");
      fixture.setThreads([owner, ...family, ...detached, ...unused]);

      const { entries } = yield* service.worktreeQueue({});
      expect(
        Object.fromEntries(entries.map(({ threadId, action, hold }) => [threadId, [action, hold]])),
      ).toEqual({
        [owner.id]: ["unload", null],
        [family[0]!.id]: [
          null,
          "Several chats share this checkout. Only automatic cleanup can unload it.",
        ],
        [detached[0]!.id]: [
          null,
          "This checkout has no branch. Only automatic cleanup can unload it.",
        ],
        [unused[0]!.id]: [
          null,
          "This chat has not run yet. Only automatic cleanup can unload its checkout.",
        ],
      });
      for (const { threadId, generation, action } of entries) {
        const result = yield* Effect.result(
          service.worktreeQueueAction({ threadId, generation, action: action ?? "unload" }),
        );
        expect(result._tag, threadId).toBe(action === null ? "Failure" : "Success");
      }
    }),
  ),
);

it.live.each(["family", "detached", "unused"] as const)(
  "still saves an idle checkout that offers no Unload (%s)",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* savedWorkFixture();
        const threads = yield* addAutomaticOnlyWork(fixture, kind);
        fixture.setThreads(threads);
        const states = yield* yield* startSavedWork(fixture);
        expect(states).toEqual({ [threads[0]!.id]: "saved" });
        expect(yield* fixture.fs.exists(threads[0]!.worktreePath)).toBe(false);
      }),
    ),
);

it.live("saves a delegate's checkout while its parent is parked", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fixture = yield* savedWorkFixture("plain", sql);
      const { owner } = fixture;
      const child = {
        ...(yield* addSavedWork(fixture, "child")),
        settledReason: "inactivity" as const,
        lineage: {
          parentThreadId: owner.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: owner.id,
        },
      };
      yield* yield* seedDelegateResult(sql, {
        childId: child.id,
        childRunId: child.latestRunId,
        parentId: owner.id,
        observerRunId: owner.latestRunId!,
      });
      fixture.setThreads([owner, child]);
      expect(yield* yield* startSavedWork(fixture)).toMatchObject({ [child.id]: "saved" });
      expect(yield* fixture.fs.exists(child.worktreePath)).toBe(false);
    }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
  ),
);

it.live("saves a busy checkout once its terminal closes, without repeating an earlier save", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* savedWorkFixture();
      const { owner, service, worktree, fs, ownershipStore } = fixture;
      const busy = yield* addSavedWork(fixture, "busy");
      fixture.setThreads([owner, busy]);
      yield* fixture.openTerminal({
        threadId: busy.id,
        cwd: busy.worktreePath,
        worktreePath: busy.worktreePath,
      });
      const states = yield* startSavedWork(fixture);
      expect(yield* states).toMatchObject({ [owner.id]: "saved", [busy.id]: "parked" });
      const original = (yield* ownershipStore.getWorkspace(worktree))?.requestJson;
      expect(original).toBeTruthy();
      const rescan = fixture
        .closeTerminal({ threadId: busy.id, terminalId: "terminal-1" })
        .pipe(Effect.andThen(service.drain));
      yield* rescan;
      yield* rescan;
      expect(yield* states).toMatchObject({ [owner.id]: "saved", [busy.id]: "saved" });
      expect((yield* ownershipStore.getWorkspace(worktree))?.requestJson).toBe(original);
      expect(yield* fs.exists(busy.worktreePath)).toBe(false);
    }),
  ),
);

it.live(
  "restores a saved checkout at its exact commit when a message and a terminal ask at once, without a Resume",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* savedWorkFixture();
        const { repo, owner, worktree, command, head } = fixture;
        expect(yield* yield* startSavedWork(fixture)).toMatchObject({ [owner.id]: "saved" });
        const guard = yield* WorkspaceGuard.WorkspaceGuard.pipe(
          Effect.provide(workspaceGuardLayer(repo)),
        );
        yield* Effect.all(
          [
            guard.ensure(owner, { entryPoint: "send" }),
            guard.ensure(owner, { entryPoint: "terminal" }),
          ],
          { concurrency: 2 },
        );
        expect((yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
        expect((yield* command(worktree, ["branch", "--show-current"])).stdout.trim()).toBe(
          owner.branch,
        );
        expect((yield* command(repo, ["branch", "--show-current"])).stdout.trim()).toBe("main");
      }),
    ),
);

it.live("keeps an explicit project opt-out during startup reconciliation", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* savedWorkFixture();
      fixture.setSettings({ worktreeCleanup: { mode: "off" } });
      yield* fixture.activate(Stream.empty);
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(yield* fixture.list).toMatchObject({ state: "parked" });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }),
  ),
);
