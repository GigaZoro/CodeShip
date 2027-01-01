// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  WorktreeOwnershipError,
  WorktreeOwnershipStore,
  decodeReleaseRequest,
} from "./workspace/WorktreeOwnershipStore.ts";
import { encodeSetupProcessProof } from "./workspace/setupClaimProof.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { windowsRemovalStage } from "./vcs/worktreeRemoval.ts";
import { describe, expect, it } from "@effect/vitest";
import { runCleanupTest, savedWorkFixture } from "./storageCleanup.testkit.ts";

it.live.each(["cancel", "resume"] as const)(
  "lets the queue %s a release while a record that cannot be read blocks cleanup",
  (action) =>
    runCleanupTest(
      Effect.gen(function* () {
        const store = yield* WorktreeOwnershipStore;
        let blocked = true;
        const { service, worktree, fs, owner, list, unload } = yield* savedWorkFixture().pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...store,
            ensureReady: Effect.suspend(() =>
              blocked
                ? Effect.fail(new WorktreeOwnershipError({ operation: "test", detail: "unread" }))
                : Effect.void,
            ),
          }),
        );
        expect((yield* Effect.result(unload))._tag).toBe("Failure");
        blocked = false;
        yield* unload;
        if (action === "resume") yield* service.runNow;
        const { generation, ...entry } = yield* list;
        expect(entry).toMatchObject({ action });
        blocked = true;

        yield* service.worktreeQueueAction({ threadId: owner.id, generation, action });

        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
);

it.live(
  "saves a parked branch locally and resumes its exact commit without changing the project",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, ownershipStore, worktree, fs, command, repo, head, owner, list, unload } =
          yield* savedWorkFixture();
        yield* unload;
        expect(yield* list).toMatchObject({ state: "queued", action: "cancel", head });
        const entry = (yield* service.runNow).entries[0];
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
        const saved = yield* list;
        expect(saved).toMatchObject({ state: "saved", head, action: "resume" });
        expect((yield* command(repo, ["rev-parse", "feature"])).stdout.trim()).toBe(head);
        const resume = service.worktreeQueueAction({
          threadId: owner.id,
          generation: saved.generation,
          action: "resume",
        });
        const main = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(repo, ["update-ref", "refs/heads/feature", main, head]);
        expect((yield* Effect.result(resume))._tag).toBe("Failure");
        expect(yield* fs.exists(worktree)).toBe(false);
        expect((yield* command(repo, ["rev-parse", "feature"])).stdout.trim()).toBe(main);
        yield* command(repo, ["update-ref", "refs/heads/feature", head, main]);
        const results = yield* Effect.all([Effect.result(resume), Effect.result(resume)], {
          concurrency: 2,
        });
        expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
        expect((yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
        expect(yield* fs.readFileString(NodePath.join(worktree, "tracked.txt"))).toBe(
          "unfinished\n",
        );
        expect((yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim()).toBe(main);
        expect(yield* list).toMatchObject({
          state: "restoring",
          hold: "Setup will run on the next message.",
          action: null,
        });
        const setupRow = yield* ownershipStore.getWorkspace(worktree);
        expect(
          yield* ownershipStore.setReleaseStage({
            worktreePath: worktree,
            state: "active",
            releaseStage: "setup",
            expectedReleaseStage: "setup",
            expectedRequestJson: setupRow!.requestJson!,
            nextSetupToken: encodeSetupProcessProof({
              v: 1,
              token: "setup-proof",
              host: "queue-host",
              pid: 8888,
              recordedAt: 1_700_000_000_000,
              startTime: null,
              terminalId: "setup-install",
            }),
          }),
        ).toBe(true);
        expect(yield* list).toMatchObject({
          state: "restoring",
          hold: "An earlier setup process (PID 8888 on queue-host) could not be confirmed stopped. Wait for it to finish or stop it, then send a follow-up.",
          action: null,
        });
      }),
    ),
);

// A Windows release stages its files in another way; a test below covers it.
it.live.skipIf(isWindowsHost)(
  "keeps a file written while a saved checkout is deleted, and deletes the checkout once it is gone",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* savedWorkFixture("install");
        const { service, worktree, fs, command, list, unload } = fixture;
        const cache = NodePath.join(worktree, "node_modules", ".vitest-cache");
        yield* fs.makeDirectory(cache);
        yield* fs.writeFileString(NodePath.join(cache, "build"), "local cache");
        yield* unload;
        const tracked = NodePath.join(worktree, "tracked.txt");
        fixture.writeDuringRemoval(tracked, () => NodeFSP.writeFile(tracked, "late edit\n"));

        const report = yield* service.runNow;

        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Files changed during removal (tracked.txt)",
        });
        expect(yield* fs.readFileString(tracked)).toBe("late edit\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe(
          " M tracked.txt\n",
        );
        expect(yield* list).toMatchObject({
          state: "queued",
          hold: "Files changed during removal (tracked.txt)",
        });

        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        const entry = (yield* service.runNow).entries[0];
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* list).toMatchObject({ state: "saved" });
      }),
    ),
);

describe.skipIf(isWindowsHost)("a release interrupted while it moves the checkout", () => {
  it.live.each(["plain", "install"] as const)("finishes on a later sweep (%s)", (layout) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* savedWorkFixture(layout);
        const { service, worktree, fs, unload } = fixture;
        yield* unload;
        const tracked = NodePath.join(worktree, "tracked.txt");
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        fixture.writeDuringRemoval(tracked, async () => {
          reached.resolve();
          await resume.promise;
        });
        yield* Effect.forkChild(service.runNow);
        yield* Effect.promise(() => reached.promise);
        const restart = yield* Effect.forkChild(fixture.restart, { startImmediately: true });
        resume.resolve();
        const restarted = yield* Fiber.join(restart);
        const list = restarted.worktreeQueue({}).pipe(Effect.map((page) => page.entries[0]));
        expect(yield* fs.readFileString(tracked)).toBe("unfinished\n");
        expect(yield* list).toMatchObject({
          state: "queued",
          hold: "Interrupted during worktree removal",
        });

        const entry = (yield* restarted.runNow).entries[0];

        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* list).toMatchObject({ state: "saved" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );

  it.live("stays queued when the server stops right after it claimed the release", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const ownershipStore = yield* WorktreeOwnershipStore;
        const claimed = yield* Deferred.make<void>();
        const fixture = yield* savedWorkFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              Effect.gen(function* () {
                const row = yield* ownershipStore.getWorkspace(input.cwd).pipe(Effect.orDie);
                const stops =
                  row?.releaseStage === "releasing" &&
                  (yield* Deferred.succeed(claimed, undefined));
                return yield* stops ? Effect.never : git.execute(input);
              }),
          }),
        );
        yield* fixture.unload;
        yield* Effect.forkChild(fixture.service.runNow);
        yield* Deferred.await(claimed);

        const restarted = yield* fixture.restart;

        const list = restarted.worktreeQueue({}).pipe(Effect.map((page) => page.entries[0]));
        expect(yield* list).toMatchObject({
          state: "queued",
          hold: "Interrupted during worktree removal",
        });
        const entry = (yield* restarted.runNow).entries[0];
        expect(entry?.outcome, entry?.reason).toBe("removed");
      }),
    ),
  );
});

it.live.each(["install", "plain"] as const)(
  "keeps a file written while a Windows release moves its %s checkout aside",
  (layout) =>
    runCleanupTest(
      Effect.gen(function* () {
        const localFs = yield* FileSystem.FileSystem;
        let wrote = false;
        const { service, worktree, fs, unload } = yield* savedWorkFixture(layout).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...localFs,
            rename: (from, to) =>
              Effect.gen(function* () {
                if (!wrote && to === windowsRemovalStage(from)) {
                  wrote = true;
                  yield* localFs.writeFileString(NodePath.join(from, "tracked.txt"), "late edit\n");
                }
                yield* localFs.rename(from, to);
              }),
          }),
        );
        yield* unload;

        const entry = (yield* service.runNow).entries[0];

        expect(wrote, entry?.reason).toBe(true);
        expect(entry?.outcome, entry?.reason).toBe("failed");
        const kept = (yield* fs.exists(worktree)) ? worktree : windowsRemovalStage(worktree);
        expect(yield* fs.readFileString(NodePath.join(kept, "tracked.txt"))).toBe("late edit\n");
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    ),
);

it.live("unloads and restores empty gitlinks but preserves files hidden inside them", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { worktree, fs, service, owner, list, unload } = yield* savedWorkFixture("gitlink");
      const dir = NodePath.join(worktree, "vendor", "empty");
      const local = NodePath.join(dir, "notes");
      yield* fs.writeFileString(local, "keep");
      expect((yield* Effect.result(unload))._tag).toBe("Failure");
      expect(yield* fs.readFileString(local)).toBe("keep");
      yield* fs.remove(local);
      yield* unload;
      const entry = (yield* service.runNow).entries[0];
      expect(entry?.outcome, entry?.reason).toBe("removed");
      yield* service.worktreeQueueAction({
        threadId: owner.id,
        generation: (yield* list).generation,
        action: "resume",
      });
      expect(yield* fs.readDirectory(dir)).toEqual([]);
    }),
  ),
);

it.live("unloads a verified install with a local cache backup and holds other ignored files", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { worktree, fs, service, list, unload, ownershipStore } =
        yield* savedWorkFixture("install");
      const cache = "node_modules/.vitest-cache";
      yield* fs.makeDirectory(NodePath.join(worktree, cache));
      yield* fs.writeFileString(NodePath.join(worktree, cache, "build"), "local cache");
      const local = NodePath.join(worktree, ".env");
      yield* fs.writeFileString(local, "private");
      expect((yield* Effect.result(unload))._tag).toBe("Failure");
      expect(yield* fs.readFileString(local)).toBe("private");
      yield* fs.remove(local);
      yield* unload;
      expect(yield* list).toMatchObject({ state: "queued", hasBackup: true });
      const row = yield* ownershipStore.getWorkspace(worktree);
      const saved = yield* decodeReleaseRequest(row!.requestJson!);
      expect(saved.savedSetupCaches?.roots).toEqual([cache]);
      const entry = (yield* service.runNow).entries[0];
      expect(entry?.outcome, entry?.reason).toBe("removed");
      expect(yield* fs.readFileString(NodePath.join(saved.savedFiles!, cache, "build"))).toBe(
        "local cache",
      );
    }),
  ),
);

it.live.each([".env", "other.txt", "tracked.txt"] as const)(
  "refuses local data in %s when saving work",
  (name) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { worktree, fs, list, unload } = yield* savedWorkFixture();
        const target = NodePath.join(worktree, name);
        yield* fs.writeFileString(target, "private\n");
        expect((yield* Effect.result(unload))._tag).toBe("Failure");
        expect((yield* list).state).toBe("parked");
        expect(yield* fs.readFileString(target)).toBe("private\n");
      }),
    ),
);

it.live.each(["pin", "private file"] as const)(
  "keeps the checkout when the %s changes during the unload claim",
  (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        const store = yield* WorktreeOwnershipStore;
        const fs = yield* FileSystem.FileSystem;
        const git = yield* GitVcsDriver.GitVcsDriver;
        let changed = false;
        const fixture = yield* savedWorkFixture().pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...store,
            claimRelease: (claim) =>
              store.claimRelease(claim).pipe(
                Effect.tap((result) =>
                  Effect.gen(function* () {
                    if (!result.claimed || claim.stage !== "releasing") return;
                    if (change === "private file") {
                      yield* fs.writeFileString(
                        NodePath.join(claim.worktreePath, ".env"),
                        "private",
                      );
                    } else {
                      yield* git.execute({
                        operation: "test.removeSavedPin",
                        cwd: claim.worktreePath,
                        args: ["update-ref", "-d", result.workspace.durableRef!],
                      });
                    }
                    changed = true;
                  }).pipe(Effect.orDie),
                ),
              ),
          }),
        );
        yield* fixture.unload;
        const entry = (yield* fixture.service.runNow).entries[0];
        expect(changed, entry?.reason).toBe(true);
        expect(entry?.outcome).toBe("kept");
        expect(yield* fs.exists(fixture.worktree)).toBe(true);
        if (change === "private file")
          expect(yield* fs.readFileString(NodePath.join(fixture.worktree, ".env"))).toBe("private");
      }),
    ),
);

it.live("rejects a new filter before resuming a saved commit", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, worktree, fs, owner, repo, list, unload } = yield* savedWorkFixture();
      yield* unload;
      expect((yield* service.runNow).entries[0]?.outcome).toBe("removed");
      const saved = yield* list;
      yield* fs.writeFileString(
        NodePath.join(repo, ".git", "info", "attributes"),
        "tracked.txt filter=custom\n",
      );
      const resume = service.worktreeQueueAction({
        threadId: owner.id,
        generation: saved.generation,
        action: "resume",
      });
      expect((yield* Effect.result(resume))._tag).toBe("Failure");
      expect(yield* fs.exists(worktree)).toBe(false);
      expect((yield* list).state).toBe("saved");
    }),
  ),
);

it.live(
  "cancelling a saved work request preserves the checkout and rejects a stale generation",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, fs, owner, list, unload, command, activate } =
          yield* savedWorkFixture();
        yield* unload;
        const queued = yield* list;
        yield* service.worktreeQueueAction({
          threadId: owner.id,
          generation: queued.generation,
          action: "cancel",
        });
        yield* activate(Stream.empty);
        yield* service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* service.drain;
        expect((yield* list).state).toBe("parked");
        yield* command(worktree, ["commit", "--allow-empty", "-m", "later"]);
        expect((yield* Effect.result(unload))._tag).toBe("Failure");
        yield* service.runNow;
        expect(yield* fs.exists(worktree)).toBe(true);
        expect((yield* list).state).toBe("parked");
      }),
    ),
);

it.live.each([
  { failing: ["getWorkspace"], stage: "queued" },
  { failing: ["getWorkspace", "setReleaseStage"], stage: "releasing" },
] as const)("releases a checkout later when $failing failed once after the claim", (scenario) =>
  runCleanupTest(
    Effect.gen(function* () {
      const store = yield* WorktreeOwnershipStore;
      const pending = new Set<string>();
      const failOnce = <A>(
        operation: "getWorkspace" | "setReleaseStage",
        worktreePath: string,
        effect: Effect.Effect<A, WorktreeOwnershipError>,
      ) =>
        Effect.suspend(() =>
          pending.delete(operation)
            ? Effect.fail(
                new WorktreeOwnershipError({
                  operation,
                  worktreePath,
                  detail: "database is locked",
                }),
              )
            : effect,
        );
      let claims = 0;
      const fixture = yield* savedWorkFixture().pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...store,
          claimRelease: (claim) =>
            store.claimRelease(claim).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (claims++ === 0) for (const step of scenario.failing) pending.add(step);
                }),
              ),
            ),
          getWorkspace: (target) => failOnce("getWorkspace", target, store.getWorkspace(target)),
          setReleaseStage: (input) =>
            failOnce("setReleaseStage", input.worktreePath, store.setReleaseStage(input)),
        }),
      );
      yield* fixture.unload;

      const first = (yield* fixture.service.runNow).entries[0];
      const row = yield* store.getWorkspace(fixture.worktree);
      const second = (yield* fixture.service.runNow).entries[0];

      expect(first).toMatchObject({
        outcome: "failed",
        reason: expect.stringContaining("database is locked"),
      });
      expect([...pending]).toEqual([]);
      expect(row?.releaseStage).toBe(scenario.stage);
      expect(second?.outcome, second?.reason).toBe("removed");
    }),
  ),
);

it.live("finishes a release whose checkout is gone after its record could not be closed once", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const store = yield* WorktreeOwnershipStore;
      let failures = 0;
      const fixture = yield* savedWorkFixture().pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...store,
          completeRelease: (input) =>
            Effect.suspend(() =>
              failures++ === 0
                ? Effect.fail(
                    new WorktreeOwnershipError({
                      operation: "completeRelease",
                      worktreePath: input.worktreePath,
                      detail: "database is locked",
                    }),
                  )
                : store.completeRelease(input),
            ),
        }),
      );
      yield* fixture.unload;
      yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.worktree]);

      yield* fixture.service.runNow;
      expect(yield* store.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
      });
      yield* fixture.service.runNow;

      expect(failures).toBe(2);
      expect((yield* fixture.list).state).toBe("saved");
    }),
  ),
);
