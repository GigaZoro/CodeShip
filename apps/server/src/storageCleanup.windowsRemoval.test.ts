// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { RunId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import * as SqlClient from "effect/sql/SqlClient";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsJobStartTimeout } from "@t3tools/shared/windowsJobSpawner";
import * as ServerConfig from "./config.ts";
import { withWorkspaceProcessStart } from "./workspace/workspaceLease.ts";
import { queueWorktreeRelease, recoverInterruptedWorktree } from "./workspace/worktreeRelease.ts";
import {
  WorktreeOwnershipError,
  WorktreeOwnershipStore,
  decodeReleaseRequest,
  encodeRequest,
  releaseDigest,
} from "./workspace/WorktreeOwnershipStore.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import {
  prepareLinkedWorktreeRemoval,
  windowsRemovalPlanName,
  windowsRemovalStage,
} from "./vcs/worktreeRemoval.ts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  DAY_MS,
  at,
  cleanupFixture,
  cleanupTestLayer,
  removeLockedWindowsFile,
  runCleanupTest,
  sealTestInstall,
  shell,
  sqliteWithOwnershipLayer,
} from "./storageCleanup.testkit.ts";

it.live("keeps a replacement checkout when the release claim had no tracked modes", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const store = yield* WorktreeOwnershipStore;
      const fs = yield* FileSystem.FileSystem;
      let replaced = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...store,
          claimRelease: (claim) =>
            store.claimRelease(claim).pipe(
              Effect.tap((result) =>
                Effect.gen(function* () {
                  if (!result.claimed || claim.stage !== "releasing") return;
                  const pointer = NodePath.join(claim.worktreePath, ".git");
                  yield* fs.copyFile(pointer, pointer + ".replacement");
                  yield* fs.rename(pointer + ".replacement", pointer);
                  replaced = true;
                }).pipe(Effect.orDie),
              ),
            ),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished");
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
      const receipt = (yield* store.getWorkspace(fixture.worktree))!.requestJson!;
      expect((yield* decodeReleaseRequest(receipt)).trackedModesV1).toBeUndefined();
      const entry = (yield* fixture.service.runNow).entries[0];
      expect(replaced, entry?.reason).toBe(true);
      expect(entry?.outcome).toBe("kept");
      expect(yield* fs.exists(fixture.worktree)).toBe(true);
      expect((yield* store.getWorkspace(fixture.worktree))?.requestJson).toBe(receipt);
    }),
  ),
);

it.live.each(["lock acquired", "staged", "pointer removed"] as const)(
  "finishes an interrupted Windows release after %s and permits the next release",
  (stop) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let stage: string | undefined;
        let stopped = false;
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              Effect.gen(function* () {
                if (!stopped && to === stage && stop === "lock acquired") {
                  stopped = true;
                  return yield* fs.remove(NodePath.join(from, "injected-stop"));
                }
                yield* fs.rename(from, to);
                if (!stopped && to === stage && stop === "staged") {
                  stopped = true;
                  yield* fs.remove(NodePath.join(to, "injected-stop"));
                }
              }),
            remove: (target, options) =>
              fs.remove(target, options).pipe(
                Effect.andThen(() => {
                  if (
                    stopped ||
                    !stage ||
                    target !== NodePath.join(stage, ".git") ||
                    stop !== "pointer removed"
                  )
                    return Effect.void;
                  stopped = true;
                  return fs.remove(NodePath.join(stage, "injected-stop"));
                }),
              ),
          }),
        );
        fixture.disable();
        stage = windowsRemovalStage(fixture.worktree);
        const runId = RunId.make("finished-windows");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const queue = () =>
          queueWorktreeRelease({
            stateDir: fixture.config.stateDir,
            threadId: owner.id,
            runId,
            worktreePath: fixture.worktree,
            durableRef: "refs/heads/main",
          });
        yield* queue();
        const first = yield* fixture.service.runNow;
        expect(stopped, first.entries[0]?.reason).toBe(true);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "quarantined",
          releaseStage: "releasing",
        });
        expect(yield* fs.exists(fixture.worktree)).toBe(stop === "lock acquired");
        expect(yield* fs.exists(stage)).toBe(stop !== "lock acquired");

        yield* fixture.command(fixture.repo, ["worktree", "prune", "--expire", "now"]);
        if (stop === "lock acquired") {
          const listing = yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"]);
          expect(listing.stdout).toContain("locked ");
        } else if (stop === "staged") {
          const listing = yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"]);
          expect(listing.stdout).toContain("branch refs/heads/feature");
          expect(yield* fs.readFileString(NodePath.join(stage, "tracked.txt"))).toBe("original\n");
        } else expect(yield* fs.readDirectory(stage)).toEqual([]);

        const recovered = yield* fixture.service.runNow;
        expect(
          yield* fixture.ownershipStore.getWorkspace(fixture.worktree),
          recovered.entries[0]?.reason,
        ).toMatchObject({ state: "released", releaseStage: "released" });
        expect(yield* fs.exists(stage)).toBe(false);
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "active",
          releaseStage: null,
          requestJson: null,
          holdReason: null,
        });
        yield* fixture.command(fixture.repo, [
          "worktree",
          "add",
          "--",
          fixture.worktree,
          "feature",
        ]);
        yield* queue();
        const next = yield* fixture.service.runNow;
        expect(next.entries[0]?.outcome, next.entries[0]?.reason).toBe("removed");
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    ),
);

it.live("preserves a Windows checkout switched during the final removal status", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let switched = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            git.execute(input).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (
                    switched ||
                    input.operation !== "StorageCleanup.cleanupGit" ||
                    !input.args.includes("--porcelain") ||
                    !input.args.includes("--ignore-submodules=none")
                  )
                    return;
                  yield* git.execute({
                    operation: "test.switchBranch",
                    cwd: input.cwd,
                    args: ["switch", "-c", "replacement"],
                  });
                  switched = true;
                }),
              ),
            ),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished-windows");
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
      const receipt = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
      const cleanup = fixture.service.runNow;
      const entry = (yield* cleanup).entries[0];
      expect(switched, entry?.reason).toBe(true);
      expect(entry?.outcome, entry?.reason).toBe("kept");
      expect(
        (yield* fixture.command(fixture.worktree, ["symbolic-ref", "HEAD"])).stdout.trim(),
      ).toBe("refs/heads/replacement");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: receipt,
      });
      yield* fixture.command(fixture.worktree, ["switch", "feature"]);
      expect((yield* cleanup).entries[0]?.outcome).toBe("removed");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.effect("the cleanup test layer lifts Git's default deadline and the job host start limit", () =>
  Effect.gen(function* () {
    expect(Duration.isFinite(yield* GitVcsDriver.DefaultCommandTimeout)).toBe(false);
    expect(Duration.isFinite(yield* WindowsJobStartTimeout)).toBe(false);
  }).pipe(Effect.provide(cleanupTestLayer)),
);

it.live.each([
  { release: "a", operations: ["StorageCleanup.cleanupGit"] },
  {
    release: "a Windows",
    platform: "win32" as const,
    operations: ["StorageCleanup.cleanupGit", "StorageCleanup.worktreeRepository"],
  },
])("gives every git call of $release release the cleanup limit", ({ platform, operations }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const calls: Array<{ readonly operation: string; readonly limit: number }> = [];
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) => {
            calls.push({ operation: input.operation, limit: input.timeoutMs ?? 0 });
            return git.execute(input);
          },
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished-admin-dir");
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
      const entry = (yield* fixture.service.runNow).entries[0];
      expect(entry?.outcome, entry?.reason).toBe("removed");
      const removal = calls.filter(({ operation }) => operations.includes(operation));
      expect(new Set(removal.map(({ operation }) => operation))).toEqual(new Set(operations));
      expect(
        removal.filter(({ limit }) => limit <= GitVcsDriver.DEFAULT_COMMAND_TIMEOUT_MS),
      ).toEqual([]);
    }).pipe(platform ? Effect.provideService(HostProcess.Platform, platform) : identity),
  ),
);

it.live("recovers the original Windows checkout after a file blocks receipt removal", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let checkout = "";
      let inject = true;
      let partial = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (target, options) =>
            Effect.gen(function* () {
              const stage = windowsRemovalStage(checkout);
              if (inject && target === NodePath.join(stage, "tracked.txt")) {
                partial = !(yield* fs.exists(NodePath.join(stage, ".gitignore")));
                yield* fs.writeFileString(NodePath.join(stage, "late-note"), "owner data");
                if (isWindowsHost) return yield* removeLockedWindowsFile(fs, target, options);
                return yield* fs.remove(NodePath.join(target, "locked"));
              }
              return yield* fs.remove(target, options);
            }),
        }),
      );
      checkout = fixture.worktree;
      fixture.disable();
      const runId = RunId.make("locked-windows-release");
      const owner = shell({
        branch: "feature",
        worktreePath: checkout,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      const localSetup = NodePath.join(checkout, ".env");
      yield* fs.writeFileString(localSetup, "retained setup value");
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: checkout,
        durableRef: "refs/heads/main",
        saveIgnored: true,
      });
      const contents = (yield* fixture.ownershipStore.getWorkspace(checkout))!.requestJson!;
      const request = yield* decodeReleaseRequest(contents);
      const failed = (yield* fixture.service.runNow).entries[0];
      inject = false;
      expect(failed?.outcome, failed?.reason).toBe("failed");
      expect(partial).toBe(true);
      const pointer = yield* Effect.promise(() =>
        NodeFSP.lstat(NodePath.join(checkout, ".git"), { bigint: true }),
      );
      expect(["v2", pointer.ino, pointer.birthtimeNs, pointer.ctimeNs].join("/")).toBe(
        request.identity,
      );
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "quarantined",
        releaseStage: "releasing",
        requestJson: contents,
      });
      expect(yield* fs.readFileString(NodePath.join(checkout, ".gitignore"))).toBe(
        yield* fs.readFileString(NodePath.join(fixture.repo, ".gitignore")),
      );
      expect(yield* fs.readFileString(NodePath.join(checkout, "late-note"))).toBe("owner data");
      expect(yield* fs.readFileString(localSetup)).toBe("retained setup value");
      yield* recoverInterruptedWorktree(checkout, fixture.repo, "feature", {
        original: {
          ...request,
          backupDirectory: NodePath.join(
            fixture.config.stateDir,
            ServerConfig.WORKTREE_RELEASE_DIRECTORY,
          ),
        },
      });
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      yield* fs.remove(NodePath.join(checkout, "late-note"));
      const retry = (yield* fixture.service.runNow).entries[0];
      expect(retry?.outcome, retry?.reason).toBe("removed");
      expect(yield* fs.exists(checkout)).toBe(false);
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "released",
        releaseStage: "released",
        requestJson: contents,
      });
      expect(
        (yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"])).stdout,
      ).not.toContain("refs/heads/feature");
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each([
  "locked root",
  "interrupted after the directory rename",
  "interrupted during file removal",
  "interrupted after Git unregisters the checkout",
] as const)("retries the Windows receipt when removal stops at the final directory (%s)", (stop) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let checkout = "";
      let stage = "";
      let inject = true;
      const duringRemoval = stop === "interrupted during file removal";
      const afterUnregister = stop === "interrupted after Git unregisters the checkout";
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (target, options) =>
            Effect.gen(function* () {
              if (inject && afterUnregister && target === NodePath.join(stage, ".git"))
                return yield* Effect.die("interrupted after unregistering");
              yield* fs.remove(target, options);
              if (
                inject &&
                duringRemoval &&
                target === NodePath.join(stage || checkout, ".gitignore")
              )
                return yield* Effect.die("interrupted removal");
            }),
          rename: (from, to) =>
            Effect.gen(function* () {
              if (!inject || from !== checkout) return yield* fs.rename(from, to);
              stage = to;
              if (duringRemoval || afterUnregister) return yield* fs.rename(from, to);
              if (stop === "interrupted after the directory rename") yield* fs.rename(from, to);
              return yield* fs.remove(NodePath.join(to, "simulated-failure"));
            }),
        }),
      );
      checkout = fixture.worktree;
      fixture.disable();
      const run = RunId.make("blocked-directory");
      const owner = shell({
        branch: "feature",
        worktreePath: checkout,
        status: "completed",
        latestRunId: run,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId: run,
        worktreePath: checkout,
        durableRef: "refs/heads/main",
      });
      const contents = (yield* fixture.ownershipStore.getWorkspace(checkout))!.requestJson!;
      const request = yield* decodeReleaseRequest(contents);
      if (duringRemoval || afterUnregister)
        expect(Exit.isFailure(yield* Effect.exit(fixture.service.runNow))).toBe(true);
      else expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("failed");
      inject = false;
      const original = stop === "locked root";
      expect(yield* fs.exists(checkout)).toBe(original);
      const pointer = yield* Effect.promise(() =>
        NodeFSP.lstat(NodePath.join(original ? checkout : stage, ".git"), { bigint: true }),
      );
      expect(["v2", pointer.ino, pointer.birthtimeNs, pointer.ctimeNs].join("/")).toBe(
        request.identity,
      );
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "quarantined",
        releaseStage: "releasing",
        requestJson: contents,
      });
      if (!original) {
        const late = NodePath.join(stage, "unexpected");
        yield* fs.writeFileString(late, "preserve me");
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        expect(yield* fs.readFileString(late)).toBe("preserve me");
        yield* fs.remove(late);
      }
      const retry = (yield* fixture.service.runNow).entries[0];
      if (afterUnregister) expect(retry).toBeUndefined();
      else expect(retry?.outcome, retry?.reason).toBe("removed");
      expect(yield* fs.exists(stage)).toBe(false);
      expect(yield* fs.exists(checkout)).toBe(false);
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "released",
        releaseStage: "released",
        requestJson: contents,
      });
      expect(
        (yield* fixture.command(fixture.repo, [
          "rev-parse",
          "--verify",
          "refs/heads/feature",
        ])).stdout.trim(),
      ).toBe(request.head);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.skipIf(!isWindowsHost)(
  "keeps a tracked NTFS stream written after the owner queues an ordinary release",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("finished");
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
        const queued = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
        const stream = NodePath.join(fixture.worktree, "tracked.txt:private");
        yield* Effect.promise(() => NodeFSP.writeFile(stream, "owner data"));

        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: "kept",
          reason:
            "Windows worktree contains data or filesystem entries that could not be verified (private-stream at tracked.txt)",
        });
        expect(yield* Effect.promise(() => NodeFSP.readFile(stream, "utf8"))).toBe("owner data");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: "queued",
          requestJson: queued,
        });
        const { stdout } = yield* fixture.command(fixture.repo, [
          "worktree",
          "list",
          "--porcelain",
        ]);
        expect(stdout.split(/\r?\n/)).toContain("branch refs/heads/feature");
      }),
    ),
);

it.live("keeps a partially removed Windows setup stage", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      const payload = NodePath.join(worktree, ".t3/setup-stage/payload");
      yield* fs.makeDirectory(payload, { recursive: true });
      yield* fs.writeFileString(NodePath.join(payload, "owner.txt"), "keep");
      expect((yield* service.runNow).entries[0]).toMatchObject({
        outcome: "kept",
        reason: "Worktree has a preserved setup stage",
      });
      expect(yield* fs.readFileString(NodePath.join(payload, "owner.txt"))).toBe("keep");
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each([
  "backup deleted",
  "legacy plan missing saved",
  "backup intact",
  "idle cache preserved",
  "idle cache replaced during interruption",
  "private backup deleted after idle cleanup",
  "legacy plan after remount",
  "legacy plan with a foreign device",
] as const)(
  "verifies saved user file backup links before unlinking during interrupted Windows setup removal (%s)",
  (mode) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("saved-setup-resume");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* fs.writeFileString(
          NodePath.join(fixture.repo, ".gitignore"),
          ".t3/\nnode_modules/\nprivate.txt\n..env\n",
        );
        yield* fixture.command(fixture.repo, ["add", ".gitignore"]);
        yield* fixture.command(fixture.repo, ["commit", "-m", "ignore setup and private"]);
        yield* fixture.command(fixture.worktree, ["merge", "--ff-only", "main"]);
        const admin = yield* sealTestInstall(fixture);
        yield* fs.writeFileString(
          NodePath.join(fixture.worktree, "private.txt"),
          "irreplaceable user data",
        );
        yield* fs.writeFileString(NodePath.join(fixture.worktree, "..env"), "SECRET=1");
        const idle =
          mode === "idle cache preserved" ||
          mode === "idle cache replaced during interruption" ||
          mode === "private backup deleted after idle cleanup";
        const cache = "node_modules/.vite-temp";
        const bundle = NodePath.join(cache, "bundle.txt");
        if (idle) {
          yield* fs.makeDirectory(NodePath.join(fixture.worktree, cache));
          yield* fs.writeFileString(NodePath.join(fixture.worktree, bundle), "cached build");
        }
        const { savedFiles } = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        expect(savedFiles).toBeDefined();
        const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const request = yield* decodeReleaseRequest(contents);
        expect(request.savedSetupExtras).toBe(true);
        if (idle) {
          expect(request.savedSetupCaches?.roots).toEqual([cache]);
          yield* fs.remove(NodePath.join(fixture.worktree, "node_modules"), { recursive: true });
        }
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        const stage = windowsRemovalStage(fixture.worktree);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const operation = "test.savedSetupInterrupted";
        const prepared = yield* prepareLinkedWorktreeRemoval({
          operation,
          cwd: fixture.repo,
          worktreePath: fixture.worktree,
          force: false,
          release: { ...request, setupReceiptHash: releaseDigest(contents) },
          execute: driver.execute,
          awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
          run: (args) => driver.execute({ operation, cwd: fixture.repo, args }),
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target === NodePath.join(stage, "private.txt")
                ? fs.remove(NodePath.join(target, "locked"))
                : fs.remove(target, options),
          }),
        );
        yield* Effect.flip(prepared);
        expect(yield* fs.exists(NodePath.join(stage, "private.txt"))).toBe(true);
        let resumeStage = stage;
        if (mode === "backup deleted" || mode === "private backup deleted after idle cleanup") {
          yield* fs.remove(NodePath.join(savedFiles!, "private.txt"));
        } else if (mode === "idle cache replaced during interruption") {
          yield* fs.remove(NodePath.join(savedFiles!, bundle));
          yield* fs.writeFileString(NodePath.join(savedFiles!, bundle), "replacement");
        } else if (mode === "legacy plan missing saved") {
          const planPath = NodePath.join(admin, windowsRemovalPlanName);
          const parsed = JSON.parse(yield* fs.readFileString(planPath));
          delete parsed.saved;
          yield* fs.writeFileString(planPath, JSON.stringify(parsed));
        } else if (
          mode === "legacy plan after remount" ||
          mode === "legacy plan with a foreign device"
        ) {
          const current = yield* Effect.promise(() => NodeFSP.lstat(stage, { bigint: true }));
          const oldDevice = current.dev + 1n;
          const legacyStamp = (stamp: string, device = oldDevice) =>
            stamp.replace(/^(linked\/)?(?:v2|\d+)\//, (_, linked = "") => `${linked}${device}/`);
          const identity = legacyStamp(request.identity);
          const requestJson = yield* encodeRequest({
            ...request,
            identity,
            directoryIdentity: legacyStamp(request.directoryIdentity!),
          });
          const planPath = NodePath.join(admin, windowsRemovalPlanName);
          const plan = JSON.parse(yield* fs.readFileString(planPath)) as {
            root: string;
            checkout: Record<string, string>;
            admin: Record<string, string>;
            receiptHash: string;
          };
          plan.root = legacyStamp(plan.root);
          for (const entries of [plan.checkout, plan.admin]) {
            for (const [name, stamp] of Object.entries(entries)) entries[name] = legacyStamp(stamp);
          }
          if (mode === "legacy plan with a foreign device")
            plan.checkout["private.txt"] = legacyStamp(plan.checkout["private.txt"]!, current.dev);
          plan.receiptHash = releaseDigest(requestJson);
          yield* fs.writeFileString(planPath, JSON.stringify(plan));
          yield* fixture.ownershipStore.setReleaseStage({
            worktreePath: fixture.worktree,
            state: "quarantined",
            releaseStage: "releasing",
            requestJson,
          });
          resumeStage = windowsRemovalStage(fixture.worktree, identity);
          yield* fs.rename(stage, resumeStage);
        }

        const report = yield* fixture.service.runNow;
        if (
          mode === "backup intact" ||
          mode === "legacy plan after remount" ||
          mode === "idle cache preserved"
        ) {
          expect(report.entries).toEqual([]);
          if (idle)
            expect(yield* fs.readFileString(NodePath.join(savedFiles!, bundle))).toBe(
              "cached build",
            );
          expect(yield* fs.exists(resumeStage)).toBe(false);
          expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "released",
            releaseStage: "released",
          });
          expect(yield* fs.readFileString(NodePath.join(savedFiles!, "private.txt"))).toBe(
            "irreplaceable user data",
          );
          expect(yield* fs.readFileString(NodePath.join(savedFiles!, "..env"))).toBe("SECRET=1");
        } else {
          expect(yield* fs.readFileString(NodePath.join(resumeStage, "private.txt"))).toBe(
            "irreplaceable user data",
          );
          expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "quarantined",
            releaseStage: "releasing",
          });
          expect(report.entries[0]?.outcome).toBe("failed");
        }
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    ),
);

it.live("releases a second checkout past an unidentified empty legacy Windows stage", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("second-release");
      const owner = shell({
        status: "completed",
        branch: "feature",
        worktreePath: fixture.worktree,
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
        settledAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      const legacyStage = windowsRemovalStage(fixture.worktree);
      yield* fs.makeDirectory(legacyStage);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const report = yield* fixture.service.runNow;
      expect(report.counts.removed).toBe(1);
      expect(yield* fs.exists(fixture.worktree)).toBe(false);
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
      // The unidentified empty legacy stage directory must remain untouched.
      expect(yield* fs.readDirectory(legacyStage)).toEqual([]);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each(["terminal", "command", "process start"] as const)(
  "blocks interrupted Windows staged deletion when %s is active inside the stage",
  (blocker) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const runId = RunId.make("staged-admission");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* fs.writeFileString(
          NodePath.join(fixture.repo, ".gitignore"),
          ".t3/\nnode_modules/\n",
        );
        yield* fixture.command(fixture.repo, ["add", ".gitignore"]);
        yield* fixture.command(fixture.repo, ["commit", "-m", "ignore setup"]);
        yield* fixture.command(fixture.worktree, ["merge", "--ff-only", "main"]);
        yield* sealTestInstall(fixture);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const request = yield* decodeReleaseRequest(contents);
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        const stage = windowsRemovalStage(fixture.worktree);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const operation = "test.stagedAdmission";
        const prepared = yield* prepareLinkedWorktreeRemoval({
          operation,
          cwd: fixture.repo,
          worktreePath: fixture.worktree,
          force: false,
          release: { ...request, setupReceiptHash: releaseDigest(contents) },
          execute: driver.execute,
          awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
          run: (args) => driver.execute({ operation, cwd: fixture.repo, args }),
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target === NodePath.join(stage, "node_modules", "installed.js")
                ? fs.remove(NodePath.join(target, "locked"))
                : fs.remove(target, options),
          }),
        );
        yield* Effect.flip(prepared);
        expect(yield* fs.exists(NodePath.join(stage, "node_modules", "installed.js"))).toBe(true);

        let openedTerminal: { threadId: string; terminalId: string } | null = null;
        if (blocker === "terminal") {
          openedTerminal = { threadId: "other-thread", terminalId: "term-stage" };
          yield* fixture.openTerminal({
            threadId: openedTerminal.threadId,
            terminalId: openedTerminal.terminalId,
            cwd: NodePath.join(stage, "node_modules"),
            worktreePath: null,
          });
        } else if (blocker === "command") {
          yield* sql`
            INSERT INTO command_runs
              (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES ('cmd-stage', 'other-thread', 'other-run', 'echo hi', ${NodePath.join(stage, "node_modules")}, ${fixture.config.stateDir}, 'running', NULL, ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(DAY_MS))}, NULL, NULL)
          `;
        }

        const runCleanup = fixture.service.runNow;
        const report =
          blocker === "process start"
            ? yield* Effect.scoped(
                Effect.gen(function* () {
                  const started = yield* Deferred.make<void>();
                  const done = yield* Deferred.make<void>();
                  const fiber = yield* withWorkspaceProcessStart(
                    Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(done))),
                    [NodePath.join(stage, "node_modules")],
                  ).pipe(Effect.forkScoped);
                  yield* Deferred.await(started);
                  const result = yield* runCleanup;
                  yield* Deferred.succeed(done, undefined);
                  yield* Fiber.join(fiber);
                  return result;
                }),
              )
            : yield* runCleanup;

        expect(report.counts.kept).toBe(1);
        expect(report.entries[0]?.reason).toBe(
          blocker === "terminal"
            ? "Open terminal"
            : blocker === "command"
              ? "Command or command delivery is pending"
              : "A workspace process is starting",
        );
        expect(yield* fs.exists(NodePath.join(stage, "node_modules", "installed.js"))).toBe(true);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "quarantined",
          releaseStage: "releasing",
        });

        // Once the active blocker clears, the next cleanup pass finishes removing the stage.
        if (openedTerminal) {
          yield* fixture.closeTerminal(openedTerminal);
        } else if (blocker === "command") {
          yield* sql`DELETE FROM command_runs WHERE task_id = 'cmd-stage'`;
        }
        const cleared = yield* runCleanup;
        expect(cleared.entries).toEqual([]);
        expect(yield* fs.exists(stage)).toBe(false);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provide(sqliteWithOwnershipLayer),
      ),
    ),
);

it.live("fails closed without deleting a quarantined worktree when listPendingReleases fails", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseStore = yield* WorktreeOwnershipStore;
      let failPendingRead = false;
      const failingStore = {
        ...baseStore,
        hasPendingReleases: () =>
          failPendingRead
            ? Effect.fail(
                new WorktreeOwnershipError({
                  operation: "hasPendingReleases",
                  detail: "simulated SQLite read failure",
                }),
              )
            : baseStore.hasPendingReleases(),
        listPendingReleasesPage: (input: Parameters<typeof baseStore.listPendingReleasesPage>[0]) =>
          failPendingRead
            ? Effect.fail(
                new WorktreeOwnershipError({
                  operation: "listPendingReleasesPage",
                  detail: "simulated SQLite read failure",
                }),
              )
            : baseStore.listPendingReleasesPage(input),
        listPendingReleases: () =>
          failPendingRead
            ? Effect.fail(
                new WorktreeOwnershipError({
                  operation: "listPendingReleases",
                  detail: "simulated SQLite read failure",
                }),
              )
            : baseStore.listPendingReleases(),
      };
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 0,
      }).pipe(Effect.provideService(WorktreeOwnershipStore, failingStore));

      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: "thread-1",
        runId: "run-quarantined",
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      }).pipe(Effect.provideService(WorktreeOwnershipStore, failingStore));
      yield* failingStore.setReleaseStage({
        worktreePath: fixture.worktree,
        state: "quarantined",
        releaseStage: "releasing",
        holdReason: "Interrupted removal requires recovery",
      });

      failPendingRead = true;
      const report = yield* fixture.service.runNow;
      expect(report.counts.removed).toBe(0);
      expect(report.counts.failed).toBe(1);
      expect(report.entries[0]?.outcome).toBe("failed");
      expect(report.entries[0]?.reason).toContain("simulated SQLite read failure");
      expect(yield* fs.exists(fixture.worktree)).toBe(true);
      expect(yield* baseStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "quarantined",
        releaseStage: "releasing",
      });
    }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
  ),
);
