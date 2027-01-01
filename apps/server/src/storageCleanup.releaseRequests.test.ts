// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "./config.ts";
import { withWorkspaceProcessStart } from "./workspace/workspaceLease.ts";
import {
  queueWorktreeRelease,
  readWorktreeReleaseQueueHealth,
} from "./workspace/worktreeRelease.ts";
import {
  SETUP_PREPARING_PREFIX,
  WorktreeOwnershipError,
  WorktreeOwnershipStore,
  decodeReleaseRequest,
  encodeRequest,
} from "./workspace/WorktreeOwnershipStore.ts";
import { encodeSetupProcessProof } from "./workspace/setupClaimProof.ts";
import { writeLegacySetupProof } from "./workspace/legacySetupProof.testkit.ts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { DAY_MS, at, cleanupFixture, runCleanupTest, shell } from "./storageCleanup.testkit.ts";

it.live.each(["direct land", "no change"] as const)(
  "releases only the owner's completed run after delivery and teardown (%s)",
  (delivery) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        if (delivery === "direct land") {
          yield* fixture.fs.writeFileString(
            NodePath.join(fixture.worktree, "tracked.txt"),
            "delivered\n",
          );
          yield* fixture.command(fixture.worktree, ["commit", "-am", "delivered"]);
          yield* fixture.command(fixture.repo, ["merge", "--ff-only", "feature"]);
        }
        const runId = RunId.make("run-1");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const outputs = [
          ".t3/setup-done",
          "node_modules/example/index.js",
          ".vite-hooks/_/pre-commit",
          "apps/server/tsconfig.tsbuildinfo",
          "apps/marketing/.astro/content.d.ts",
          "apps/mobile/.generated/app.json",
        ];
        yield* fixture.fs.writeFileString(
          NodePath.join(fixture.repo, ".git/info/exclude"),
          ".t3/\n.vite-hooks/_/\n*.tsbuildinfo\n.astro/\n.generated/\n",
        );
        for (const output of outputs) {
          const target = NodePath.join(fixture.worktree, output);
          yield* fixture.fs.makeDirectory(NodePath.dirname(target), { recursive: true });
          yield* fixture.fs.writeFileString(target, output);
        }
        const { savedFiles } = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
          saveIgnored: true,
        });
        fixture.setOpenSessionCwd(fixture.worktree);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Provider session is still open",
        );
        fixture.setOpenSessionCwd(null);
        fixture.setOutboxStatus("pending");
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        fixture.setOutboxStatus(null);
        yield* fixture.fs.writeFileString(NodePath.join(fixture.worktree, ".env"), "keep");
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        yield* fixture.fs.remove(NodePath.join(fixture.worktree, ".env"));
        if (isWindowsHost) {
          const refs = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          const refDir = NodePath.join(refs, "refs");
          const privateFile = NodePath.join(refDir, "owner.txt");
          yield* fixture.fs.makeDirectory(refDir, { recursive: true });
          yield* fixture.fs.writeFileString(privateFile, "preserve");
          expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
            "Worktree has private refs",
          );
          expect(yield* fixture.fs.readFileString(privateFile)).toBe("preserve");
          yield* fixture.fs.remove(privateFile);
        }
        const insideGitlink = NodePath.join(fixture.worktree, "vendor", "empty", ".env");
        yield* fixture.fs.writeFileString(insideGitlink, "local");
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Gitlink contains local data",
        );
        yield* fixture.fs.remove(insideGitlink);
        const alias = NodePath.join(fixture.repo, "alias");
        yield* linkDirectory(NodePath.join(fixture.worktree, "vendor"), alias);
        const admitted = yield* Deferred.make<void>();
        const finishStart = yield* Deferred.make<void>();
        const admission = yield* withWorkspaceProcessStart(
          Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Deferred.await(finishStart))),
          [alias],
        ).pipe(Effect.forkChild);
        yield* Deferred.await(admitted);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "A workspace process is starting",
        );
        yield* Deferred.succeed(finishStart, undefined);
        yield* Fiber.join(admission);
        fixture.setOpenSessionCwd(fixture.worktree);
        fixture.setSessionLive(false);
        fixture.setOnLiveCheck(
          withWorkspaceProcessStart(
            Effect.sync(() => fixture.setOnLiveCheck(Effect.void)),
            [alias],
          ),
        );
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "A workspace process started during inspection",
        );
        fixture.setOpenSessionCwd(null);
        const released = yield* fixture.service.runNow;
        expect(released.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "Owner released the completed run",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(
          (yield* fixture.fs.readDirectory(
            NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY),
          )).filter((name) => name.endsWith(".json")),
        ).toEqual([]);
        for (const output of outputs)
          expect(yield* fixture.fs.readFileString(NodePath.join(savedFiles!, output))).toBe(output);
      }),
    ),
);

it.live.skipIf(isWindowsHost)("releases a pre-reboot POSIX setup proof and queued receipt", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const { fs, command, repo } = fixture;
      const checkout = yield* fs.realPath(fixture.worktree);
      yield* fs.writeFileString(NodePath.join(repo, ".gitignore"), ".env\nnode_modules/\n.t3/\n");
      yield* command(repo, ["commit", "-am", "Ignore setup output"]);
      yield* command(checkout, ["merge", "--ff-only", "main"]);
      const admin = (yield* command(checkout, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const head = (yield* command(checkout, ["rev-parse", "HEAD"])).stdout.trim();
      const { identity, installed } = yield* Effect.promise(() =>
        writeLegacySetupProof(checkout, repo, admin, head),
      );
      const runId = RunId.make("finished-before-reboot");
      const owner = shell({
        worktreePath: checkout,
        branch: "feature",
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: checkout,
        durableRef: "refs/heads/main",
      });
      const queued = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(checkout))!.requestJson!,
      );
      expect(queued.requiresSetupProof).toBe(true);
      yield* fixture.ownershipStore.queueRelease({ request: { ...queued, identity } });

      yield* fs.writeFileString(installed, "B");
      yield* Effect.promise(() => NodeFSP.utimes(installed, 1, 1));
      const held = (yield* fixture.service.runNow).entries[0];
      expect(held).toMatchObject({
        outcome: "kept",
        reason: "Standard setup output changed or could not be verified",
      });
      expect(yield* fs.readFileString(installed)).toBe("B");
      yield* fs.writeFileString(installed, "A");
      yield* Effect.promise(() => NodeFSP.utimes(installed, 1, 1));
      const released = (yield* fixture.service.runNow).entries[0];
      expect(released).toMatchObject({
        outcome: "removed",
        reason: "Owner released the completed run",
      });
      expect(yield* fs.exists(checkout)).toBe(false);
      expect((yield* command(repo, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
        checkout,
      );
    }),
  ),
);

it.live(
  "unrelated process starts proceed during inspection and removal of a different worktree",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const ownershipStore = yield* WorktreeOwnershipStore;
        const removing = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            claimRelease: (input) =>
              Effect.gen(function* () {
                // All hosts claim the release after closing admission and before moving the checkout.
                if (input.stage === "releasing") {
                  yield* Deferred.succeed(removing, undefined);
                  yield* Deferred.await(finish);
                }
                return yield* ownershipStore.claimRelease(input);
              }),
          }),
        );
        fixture.disable();
        const sibling = fixture.worktree + "-sibling";
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "sibling", sibling]);
        const alias = NodePath.join(fixture.repo, "directory-alias");
        yield* linkDirectory(NodePath.join(fixture.worktree, "vendor"), alias);
        const runId = RunId.make("delivered");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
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
        fixture.setOpenSessionCwd(fixture.worktree);
        fixture.setSessionLive(false);
        fixture.setOnLiveCheck(
          withWorkspaceProcessStart(
            Effect.sync(() => fixture.setOnLiveCheck(Effect.void)),
            [sibling],
          ),
        );
        const sweep = yield* fixture.service.runNow.pipe(Effect.forkChild);
        expect(
          yield* Effect.raceFirst(
            Deferred.await(removing).pipe(Effect.as("removing")),
            Fiber.join(sweep).pipe(Effect.map((r) => r.entries[0]?.reason)),
          ),
        ).toBe("removing");
        const conflictingPath = (yield* HostProcess.isWindows)
          ? NodePath.toNamespacedPath(alias.toUpperCase())
          : alias;
        expect(yield* fs.realPath(conflictingPath)).toBe(
          yield* fs.realPath(NodePath.join(fixture.worktree, "vendor")),
        );
        const conflicting = yield* withWorkspaceProcessStart(fixture.fs.exists(fixture.worktree), [
          conflictingPath,
        ]).pipe(Effect.forkChild({ startImmediately: true }));
        const unknown = yield* withWorkspaceProcessStart(fixture.fs.exists(fixture.worktree), [
          null,
        ]).pipe(Effect.forkChild({ startImmediately: true }));
        for (const [caller, paths] of Object.entries({
          command: [sibling, fixture.repo],
          terminal: [sibling, NodePath.join(sibling, "vendor")],
          provider: [sibling],
        })) {
          expect(
            yield* withWorkspaceProcessStart(fixture.fs.exists(fixture.worktree), paths),
            caller,
          ).toBe(true);
        }
        yield* Deferred.succeed(finish, undefined);
        const entry = (yield* Fiber.join(sweep)).entries[0];
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* Fiber.join(conflicting)).toBe(false);
        expect(yield* Fiber.join(unknown)).toBe(false);
      }),
    ),
);

it.live.each(["truncated", "incompatible", "mismatched"] as const)(
  "isolates a %s release request from other worktrees and ordinary cleanup",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        const sibling = fixture.worktree + "-other";
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "other", sibling]);
        const runId = RunId.make("completed");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        const alias = NodePath.join(fixture.repo, "worktrees-alias");
        yield* linkDirectory(NodePath.dirname(sibling), alias);
        const other = shell({
          id: ThreadId.make("other"),
          branch: "other",
          worktreePath: NodePath.join(alias, NodePath.basename(sibling)),
        });
        fixture.setThreads([other, owner]);
        const queue = (thread: typeof owner) =>
          queueWorktreeRelease({
            stateDir: fixture.config.stateDir,
            threadId: thread.id,
            runId,
            worktreePath: thread.worktreePath!,
            durableRef: "refs/heads/main",
          });
        yield* queue(owner);
        yield* queue(other);
        const validJson = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const damagedJson = (yield* fixture.ownershipStore.getWorkspace(sibling))!.requestJson!;
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: sibling,
          state: "active",
          releaseStage: "queued",
          requestJson:
            kind === "truncated"
              ? "{"
              : kind === "mismatched"
                ? validJson
                : JSON.stringify({
                    ...JSON.parse(damagedJson),
                    version: 99,
                  }),
        });
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((e) => e.path === fixture.worktree)?.outcome).toBe("removed");
        expect(report.entries.find((e) => e.path === other.worktreePath)?.reason).toMatch(
          /release request/i,
        );
        expect(yield* fixture.fs.exists(sibling)).toBe(true);
        expect((yield* fixture.ownershipStore.getWorkspace(sibling))?.releaseStage).toBe("queued");
      }),
    ),
);

it.live("retains worktree-only history and rejects a release overtaken by a follow-up", () =>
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
      yield* fixture.command(fixture.worktree, ["commit", "--allow-empty", "-m", "private"]);
      const unique = (yield* fixture.command(fixture.worktree, [
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      yield* fixture.command(fixture.worktree, ["reset", "--hard", "main"]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const messageFile = (yield* fixture.command(fixture.worktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "COMMIT_EDITMSG",
      ])).stdout.trim();
      yield* fixture.fs.remove(messageFile);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Worktree has commits outside the durable ref",
      );
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      const archive = "refs/archive/worktree-handoff/private";
      yield* fixture.command(fixture.repo, ["update-ref", archive, unique]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
        alsoDurable: [archive],
      });
      fixture.setThreads([
        {
          ...owner,
          latestRunId: RunId.make("follow-up"),
          status: "running",
          latestRunCompletedAt: null,
        },
      ]);
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Thread is running or has pending work",
      );
      fixture.setThreads([owner]);
      const privateRef = "refs/worktree/review";
      yield* fixture.command(fixture.worktree, ["update-ref", privateRef, unique]);
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe("Worktree has private refs");
      yield* fixture.command(fixture.worktree, ["update-ref", "-d", privateRef]);
      const admin = (yield* fixture.command(fixture.worktree, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      yield* fixture.fs.makeDirectory(`${admin}/logs/refs/worktree`, { recursive: true });
      yield* fixture.fs.writeFileString(`${admin}/logs/refs/worktree/review`, "");
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Worktree has private reflogs",
      );
      // Deleting a worktree-only ref and its reflog leaves their emptied folders.
      yield* fixture.command(fixture.worktree, [
        "update-ref",
        "--create-reflog",
        privateRef,
        unique,
      ]);
      yield* fixture.command(fixture.worktree, ["update-ref", "-d", privateRef]);
      yield* fixture.fs.makeDirectory(`${admin}/refs/worktree`, { recursive: true });
      yield* fixture.fs.makeDirectory(`${admin}/logs/refs/worktree`, { recursive: true });
      if (!isWindowsHost) {
        const logs = NodePath.join(admin, "logs");
        const savedLogs = NodePath.join(fixture.repo, "saved-worktree-logs");
        const emptyDirectory = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.fs.rename(logs, savedLogs);
        yield* fixture.fs.symlink(emptyDirectory, logs);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Worktree has private reflogs",
        );
        yield* fixture.fs.remove(logs);
        yield* fixture.fs.rename(savedLogs, logs);
      }
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
    }),
  ),
);

it.live.each(["new receipt", "legacy receipt"] as const)(
  "keeps a queued checkout when its pull request base is set later (%s), then releases after requeue",
  (kind) =>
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
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        fixture.setThreads([owner]);
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        };
        yield* queueWorktreeRelease(input);
        if (kind === "legacy receipt") {
          const request = yield* decodeReleaseRequest(
            (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
          );
          const { branchBase, ...legacy } = request;
          void branchBase;
          yield* fixture.ownershipStore.setReleaseStage({
            worktreePath: fixture.worktree,
            state: "active",
            releaseStage: "queued",
            requestJson: yield* encodeRequest(legacy),
          });
        }
        yield* fixture.command(fixture.repo, [
          "config",
          "--local",
          "branch.feature.t3-merge-base",
          "main",
        ]);
        const held = yield* fixture.service.runNow;
        expect(held.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: "kept",
          reason:
            kind === "legacy receipt"
              ? "The release receipt predates base recording; queue the release again"
              : "The recorded pull request base changed",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        yield* queueWorktreeRelease(input);
        const released = yield* fixture.service.runNow;
        expect(released.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
);

it.live.each([
  "queued",
  "claimed",
  "published",
  "duplicate next to claim",
  "duplicate next to receipt",
  "later run retry with saved ignored files",
  "deleted owner",
  "rebound owner",
  "recreated from claim",
  "missing claim inside a task folder",
  "missing request beside a sibling checkout",
] as const)("records a queued release when Git already removed the checkout (%s)", (stage) =>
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
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
      let expectedContents = contents;
      let taskFolderRemovals = 0;
      const sibling = NodePath.join(NodePath.dirname(fixture.worktree), "sibling");
      let savedFile: string | undefined;
      if (stage === "later run retry with saved ignored files") {
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "released",
          releaseStage: "released",
        });
        const laterRunId = RunId.make("later-run");
        fixture.setThreads([{ ...owner, latestRunId: laterRunId }]);
        const ignored = NodePath.join(fixture.worktree, "node_modules");
        yield* fixture.fs.makeDirectory(ignored);
        yield* fixture.fs.writeFileString(NodePath.join(ignored, "retained.txt"), "keep");
        const retry = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: laterRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
          saveIgnored: true,
        });
        savedFile = NodePath.join(retry.savedFiles!, "node_modules", "retained.txt");
        expectedContents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        expect(expectedContents).not.toBe(contents);
      }
      yield* fixture.command(fixture.repo, [
        "worktree",
        "remove",
        ...(savedFile ? ["--force"] : []),
        "--",
        fixture.worktree,
      ]);
      if (
        [
          "claimed",
          "recreated from claim",
          "rebound owner",
          "missing claim inside a task folder",
        ].includes(stage)
      )
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "active",
          releaseStage: "reconciling",
        });
      if (stage === "missing request beside a sibling checkout")
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "sibling", sibling]);
      if (
        stage === "missing claim inside a task folder" ||
        stage === "missing request beside a sibling checkout"
      )
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: NodePath.dirname(fixture.worktree),
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath: fixture.worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: () =>
            Effect.sync(() => {
              taskFolderRemovals++;
              return { removed: [], kept: [] };
            }),
        });
      if (stage === "published" || stage === "duplicate next to receipt")
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "released",
          releaseStage: "released",
        });
      if (stage === "duplicate next to claim")
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
      if (stage === "deleted owner") {
        fixture.setDeletedThreads([{ ...owner, deletedAt: at(0) }]);
        fixture.setThreads([]);
      }
      if (stage === "rebound owner")
        fixture.setThreads([{ ...owner, worktreePath: fixture.worktree + "-replacement" }]);
      if (stage === "recreated from claim") yield* fixture.fs.makeDirectory(fixture.worktree);
      if (stage === "duplicate next to claim") yield* fixture.service.runNow;
      const report = yield* fixture.service.runNow;
      if (stage === "missing request beside a sibling checkout") {
        expect(taskFolderRemovals).toBe(0);
        expect(yield* fixture.fs.exists(sibling)).toBe(true);
      }
      if (stage === "rebound owner")
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            outcome: "kept",
            reason:
              "Withdrew release request because the checkout path is gone and no thread owns it",
          }),
        );
      const workspace = yield* fixture.ownershipStore.getWorkspace(fixture.worktree);
      if (stage === "recreated from claim") {
        expect(workspace, report.entries[0]?.reason).toMatchObject({
          state: "active",
          releaseStage: "reconciling",
          requestJson: contents,
        });
      } else if (stage === "deleted owner" || stage === "rebound owner") {
        expect(workspace, report.entries[0]?.reason).toMatchObject({
          state: "active",
          releaseStage: null,
          requestJson: null,
        });
      } else {
        expect(workspace, report.entries[0]?.reason).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: expectedContents,
        });
      }
      if (savedFile) expect(yield* fixture.fs.readFileString(savedFile)).toBe("keep");
    }),
  ),
);

it.live.each([
  "publisher replaces receipt",
  "publisher replaces receipt twice",
  "interrupted withdrawing claim",
  "interrupted withdrawing claim with newer receipt",
  "publisher repeats the exact receipt",
] as const)("keeps the newest release request actionable (%s)", (scenario) =>
  runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ownershipStore = yield* WorktreeOwnershipStore;
      let nextRequest: Parameters<typeof ownershipStore.queueRelease>[0] | undefined;
      let successorRequest: Parameters<typeof ownershipStore.queueRelease>[0] | undefined;
      let published = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...ownershipStore,
          claimRelease: (input) =>
            Effect.gen(function* () {
              if (nextRequest !== undefined && !published) {
                published = true;
                yield* ownershipStore.queueRelease(nextRequest);
                if (successorRequest !== undefined) {
                  yield* ownershipStore.queueRelease(successorRequest);
                }
              }
              return yield* ownershipStore.claimRelease(input);
            }),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const firstRow = (yield* ownershipStore.getWorkspace(fixture.worktree))!;
      const first = firstRow.requestJson!;
      const request = yield* decodeReleaseRequest(first);
      yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      const newer = {
        ...request,
        runId: RunId.make("newer-run"),
        identity: "v2/2/3/4",
      };
      const next = yield* encodeRequest(newer);
      const newest = {
        ...request,
        runId: RunId.make("newest-run"),
        identity: "v2/5/6/7",
      };
      const successor = yield* encodeRequest(newest);
      if (scenario.startsWith("interrupted withdrawing claim")) {
        yield* sql`
          UPDATE workspaces
          SET state = 'releasing', release_stage = 'withdrawing', release_epoch = 'stale-boot-epoch'
          WHERE canonical_path = ${firstRow.canonicalPath}
        `;
        const reconciled = yield* ownershipStore.reconcileStaleReleasing();
        expect(reconciled.reconciledCount).toBe(1);
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: null,
          requestJson: null,
        });
        if (scenario === "interrupted withdrawing claim with newer receipt") {
          yield* ownershipStore.queueRelease({ request: newest, requestJson: successor });
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
            requestJson: successor,
          });
          expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toHaveLength(1);
        } else {
          expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
        }
        return;
      }
      nextRequest =
        scenario === "publisher repeats the exact receipt"
          ? { request, requestJson: first }
          : { request: newer, requestJson: next };
      if (scenario === "publisher replaces receipt twice") {
        successorRequest = { request: newest, requestJson: successor };
      }
      const raced = yield* fixture.service.runNow;
      expect(published).toBe(true);
      if (scenario === "publisher repeats the exact receipt") {
        expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: first,
        });
        return;
      }
      expect(raced.entries[0]?.reason).toBe("Owner withdrew or replaced the release request");
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: scenario === "publisher replaces receipt twice" ? successor : next,
      });
    }),
  ),
);

it.live.each([false, true])(
  "recovers an interrupted release claim (concurrent publisher: %s)",
  (concurrentPublisher) =>
    runCleanupTest(
      Effect.gen(function* () {
        const ownershipStore = yield* WorktreeOwnershipStore;
        let publish: Effect.Effect<void, WorktreeOwnershipError> = Effect.void;
        let published = false;
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            claimRelease: (input) =>
              Effect.gen(function* () {
                if (concurrentPublisher && !published) {
                  published = true;
                  yield* publish;
                }
                return yield* ownershipStore.claimRelease(input);
              }),
          }),
        );
        fixture.disable();
        const runId = RunId.make("finished");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const original = (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
        const request = yield* decodeReleaseRequest(original);
        const nextRunId = RunId.make("next-run");
        const replacementRequest = { ...request, runId: nextRunId };
        const replacement = yield* encodeRequest(replacementRequest);
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
        if (!concurrentPublisher) {
          yield* ownershipStore.setReleaseStage({
            worktreePath: fixture.worktree,
            state: "quarantined",
            releaseStage: "releasing",
          });
        }
        publish = ownershipStore
          .queueRelease({ request: replacementRequest, requestJson: replacement })
          .pipe(
            Effect.asVoid,
            Effect.tap(() =>
              Effect.sync(() =>
                fixture.setThreads([
                  {
                    ...owner,
                    status: "running",
                    latestRunId: nextRunId,
                    latestRunCompletedAt: null,
                  },
                ]),
              ),
            ),
          );
        const report = yield* fixture.service.runNow;
        if (concurrentPublisher) {
          expect(published).toBe(true);
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
            requestJson: replacement,
          });
          yield* fixture.service.runNow;
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
            requestJson: replacement,
          });
        } else {
          expect(
            yield* ownershipStore.getWorkspace(fixture.worktree),
            report.entries[0]?.reason,
          ).toMatchObject({
            state: "released",
            releaseStage: "released",
            requestJson: original,
          });
        }
      }),
    ),
);

it.live.each(["reconciling", "releasing"] as const)(
  "resumes a %s claim beside an unrelated legacy partial file",
  (stage) =>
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
          latestRunCompletedAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        const { file } = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        if (stage === "reconciling")
          yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: stage === "reconciling" ? "active" : "quarantined",
          releaseStage: stage,
        });
        const legacyPartial = NodePath.join(
          fixture.config.stateDir,
          ServerConfig.WORKTREE_RELEASE_DIRECTORY,
          file,
        );
        const partial = contents.slice(0, 25);
        yield* fixture.fs.writeFileString(legacyPartial, partial);
        const report = yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(fixture.worktree), report.entries[0]?.reason).toBe(false);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: contents,
        });
        expect(yield* fixture.fs.readFileString(legacyPartial)).toBe(partial);
        expect(yield* fixture.fs.exists(legacyPartial + ".released")).toBe(false);
      }),
    ),
);

it.live.each([
  ["reconciling", "changed"],
  ["reconciling", "identical"],
  ["releasing", "changed"],
  ["releasing", "identical"],
] as const)("gives a fresh publication precedence over %s (%s)", ([stage, publication]) =>
  runCleanupTest(
    Effect.gen(function* () {
      const ownershipStore = yield* WorktreeOwnershipStore;
      let publish: Effect.Effect<void, WorktreeOwnershipError> = Effect.void;
      let published = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...ownershipStore,
          claimRelease: (input) =>
            Effect.gen(function* () {
              if (!published && input.stage === stage) {
                published = true;
                yield* publish;
              }
              return yield* ownershipStore.claimRelease(input);
            }),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const original = (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
      const request = yield* decodeReleaseRequest(original);
      const replacementRequest =
        publication === "identical"
          ? request
          : { ...request, durableRef: "refs/heads/retry-anchor" };
      const replacement =
        publication === "identical" ? original : yield* encodeRequest(replacementRequest);
      if (stage === "reconciling")
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      publish = ownershipStore
        .queueRelease({ request: replacementRequest, requestJson: replacement })
        .pipe(Effect.asVoid);

      const report = yield* fixture.service.runNow;
      expect(published, report.entries[0]?.reason ?? "No worktree report").toBe(true);
      if (publication === "identical") {
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: original,
        });
        return;
      }
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(stage === "releasing");
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: replacement,
      });

      yield* fixture.service.runNow;
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: replacement,
      });
      yield* fixture.command(fixture.repo, ["update-ref", "refs/heads/retry-anchor", "main"]);
      yield* fixture.service.runNow;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
        requestJson: replacement,
      });
    }),
  ),
);

it.live("records the durable ref hold and stale age for a missing checkout", () =>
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
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      const sql = yield* SqlClient.SqlClient;
      const ref = "refs/remotes/review/feature";
      yield* fixture.command(fixture.repo, ["update-ref", ref, "feature"]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: ref,
      });
      const queuedRow = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!;
      const oldIso = DateTime.formatIso(at(-2 * DAY_MS));
      yield* sql`
        UPDATE workspaces SET queued_at = ${oldIso} WHERE canonical_path = ${queuedRow.canonicalPath}
      `;
      yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      yield* fixture.command(fixture.repo, ["update-ref", "-d", ref]);
      const held = yield* fixture.service.runNow;
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
      });
      expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toMatchObject([
        { worktreePath: fixture.worktree, reason: "Durable ref is unavailable", stale: true },
      ]);
      expect(held.worktreeReleaseQueue).toMatchObject({ pendingCount: 1, staleCount: 1 });
      expect(held.worktreeReleaseQueue?.oldestPendingAgeMs).toBeGreaterThanOrEqual(DAY_MS);
      yield* fixture.command(fixture.repo, ["update-ref", ref, "feature"]);
      const recovered = yield* fixture.service.runNow;
      expect(
        yield* fixture.ownershipStore.getWorkspace(fixture.worktree),
        recovered.entries[0]?.reason,
      ).toMatchObject({ state: "released", releaseStage: "released" });
      expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
    }),
  ),
);

it.live.each([
  "branch changed",
  "run superseded",
  "checkout recreated",
  "replacement published during claim",
  "receipt exists",
  "deletion cleanup disabled",
] as const)("holds a missing checkout release when its %s", (scenario) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ownershipStore = yield* WorktreeOwnershipStore;
      let checkout: string | undefined;
      let replacementRequest:
        | Parameters<typeof ownershipStore.queueRelease>[0]["request"]
        | undefined;
      let replacement: string | undefined;
      let intercepted = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...ownershipStore,
          claimRelease: (input) =>
            Effect.gen(function* () {
              const cwd = checkout;
              if (!intercepted && input.stage === "reconciling" && cwd) {
                if (replacementRequest !== undefined && replacement !== undefined) {
                  intercepted = true;
                  yield* fs.makeDirectory(cwd).pipe(Effect.orDie);
                  yield* ownershipStore.queueRelease({
                    request: replacementRequest,
                    requestJson: replacement,
                  });
                } else if (scenario === "checkout recreated") {
                  intercepted = true;
                  const result = yield* ownershipStore.claimRelease(input);
                  yield* fs.makeDirectory(cwd).pipe(Effect.orDie);
                  return result;
                }
              }
              return yield* ownershipStore.claimRelease(input);
            }),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        status: "completed",
        branch: "feature",
        worktreePath: fixture.worktree,
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      if (scenario === "deletion cleanup disabled") {
        fixture.setDeletedThreads([{ ...owner, deletedAt: at(0) }]);
        fixture.setThreads([]);
      } else {
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      }
      checkout = fixture.worktree;
      const current = yield* decodeReleaseRequest(
        (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      if (scenario === "replacement published during claim") {
        replacementRequest = { ...current, runId: RunId.make("publisher-retry") };
        replacement = yield* encodeRequest(replacementRequest);
      }
      const olderReceipt = yield* encodeRequest({
        ...current,
        identity: "v2/2/3/4",
      });
      if (scenario === "receipt exists") {
        yield* ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "released",
          releaseStage: "released",
          requestJson: olderReceipt,
        });
      }
      if (scenario === "branch changed") fixture.setThreads([{ ...owner, branch: "renamed" }]);
      if (scenario === "run superseded")
        fixture.setThreads([{ ...owner, latestRunId: RunId.make("later-run") }]);
      const report = yield* fixture.service.runNow;
      if (scenario === "replacement published during claim") {
        expect(report.entries[0]?.reason).toBe("Owner withdrew or replaced the release request");
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: "queued",
          requestJson: replacement,
        });
        return;
      }
      if (scenario === "run superseded") {
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Withdrew release request superseded by finished run later-run",
        });
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: null,
          requestJson: null,
        });
        return;
      }
      if (scenario === "receipt exists") {
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: olderReceipt,
        });
        expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
        return;
      }
      expect((yield* ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe("queued");
      const reason = {
        "branch changed": "Checkout does not have the requested sole owner",
        "checkout recreated": "Checkout path reappeared during removal",
        "deletion cleanup disabled": "Worktree cleanup on thread deletion is disabled",
      }[scenario];
      expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toMatchObject([
        { reason },
      ]);
    }),
  ),
);

it.live.each([
  "unmatched present",
  "unmatched missing project",
  "live missing project",
  "shared checkout",
] as const)("reports an actionable worktree release hold (%s)", (scenario) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("finished");
      const root = shell({
        title: "Root owner",
        status: "completed",
        branch: "feature",
        worktreePath: fixture.worktree,
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      const child = {
        ...root,
        id: ThreadId.make("child-release"),
        title: "Child owner",
        lineage: {
          ...root.lineage,
          parentThreadId: root.id,
          relationshipToParent: "subagent" as const,
        },
      };
      const owner = scenario === "shared checkout" ? child : root;
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      if (scenario === "shared checkout") fixture.setThreads([root, child]);
      if (scenario.startsWith("unmatched"))
        fixture.setThreads([{ ...owner, worktreePath: fixture.worktree + "-replacement" }]);
      if (scenario.endsWith("missing project")) {
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
        fixture.setProjectRoots([]);
      }
      yield* fixture.service.runNow;
      const [pending] = yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir);
      const expected = {
        "unmatched present": "Checkout still exists without a matching owner",
        "unmatched missing project":
          "Cannot verify Git registration because the project is unavailable",
        "live missing project": "Project is unavailable",
        "shared checkout": "Root owner (thread-1), Child owner (child-release)",
      }[scenario];
      expect(pending?.reason).toContain(expected);
      if (scenario === "shared checkout")
        expect(pending?.reason).toContain("Re-release from the root thread with its family");
      expect((yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe(
        "queued",
      );
    }),
  ),
);

it.live("reports pending releases before the first cleanup sweep", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const oldIso = DateTime.formatIso(DateTime.makeUnsafe(1_000));
      yield* sql`
        INSERT INTO workspaces (
          id, canonical_path, folded_path, workspace_kind, state, release_stage,
          request_json, queued_at, created_at, updated_at
        ) VALUES (
          ${"0".repeat(64)}, '/tmp/stale-worktree', '/tmp/stale-worktree', 'worktree',
          'active', 'queued', '{}', ${oldIso}, ${oldIso}, ${oldIso}
        )
      `;
      const fixture = yield* cleanupFixture();
      expect(yield* fixture.service.latestReport).toMatchObject({
        queueOnly: true,
        worktreeReleaseQueue: { pendingCount: 1, staleCount: 1 },
      });
    }),
  ),
);

it.live("releases a legacy receipt when no pull request base exists", () =>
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
        latestRunCompletedAt: at(-DAY_MS),
        settledAt: at(-DAY_MS),
        settledOverride: "settled",
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const request = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      const { branchBase, ...legacy } = request;
      void branchBase;
      yield* fixture.ownershipStore.setReleaseStage({
        worktreePath: fixture.worktree,
        state: "active",
        releaseStage: "queued",
        requestJson: yield* encodeRequest(legacy),
      });
      expect(
        (yield* fixture.service.runNow).entries.find((entry) => entry.threadId === owner.id),
      ).toMatchObject({ outcome: "removed" });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }),
  ),
);

it.live(
  "prunes only unreferenced stale setup-locks outside the grace window and skips while a setup attempt is preparing",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: false,
        });
        fixture.setThreads([]);
        const locksDir = NodePath.join(fixture.config.stateDir, "setup-locks");
        yield* fixture.fs.makeDirectory(locksDir, { recursive: true });
        const referencedLock = NodePath.join(locksDir, "referenced.lock");
        const freshLock = NodePath.join(locksDir, "fresh.lock");
        const staleLock = NodePath.join(locksDir, "stale.lock");
        yield* fixture.fs.writeFileString(referencedLock, "");
        yield* fixture.fs.writeFileString(freshLock, "");
        yield* fixture.fs.writeFileString(staleLock, "");
        const twoHoursAgo = DateTime.toDate(DateTime.subtract(yield* DateTime.now, { hours: 2 }));
        NodeFS.utimesSync(referencedLock, twoHoursAgo, twoHoursAgo);
        NodeFS.utimesSync(staleLock, twoHoursAgo, twoHoursAgo);

        // Seed one workspace referencing referencedLock and another holding a preparing: claim.
        const preparingPath = NodePath.join(fixture.config.worktreesDir, "preparing-wt");
        for (const target of [fixture.worktree, preparingPath]) {
          yield* fixture.ownershipStore.upsertWorkspace({
            worktreePath: target,
            workspaceKind: "worktree",
            projectId: ProjectId.make("project-1"),
            branch: "feature",
            headState: "branch",
          });
          expect(
            yield* fixture.ownershipStore.setReleaseStage({
              worktreePath: target,
              state: "active",
              releaseStage: "setup",
              requestJson: "{}",
            }),
          ).toBe(true);
        }
        expect(
          yield* fixture.ownershipStore.setReleaseStage({
            worktreePath: fixture.worktree,
            state: "active",
            releaseStage: "setup",
            expectedReleaseStage: "setup",
            expectedRequestJson: "{}",
            nextSetupToken: encodeSetupProcessProof({
              v: 1,
              token: "ref-tok",
              host: "lock-host",
              pid: 4321,
              recordedAt: 1_700_000_000_000,
              startTime: null,
              terminalId: "setup-install",
              lockFile: referencedLock,
              envMarker: true,
            }),
          }),
        ).toBe(true);
        const preparingToken = `${SETUP_PREPARING_PREFIX}prep-tok`;
        expect(
          yield* fixture.ownershipStore.setReleaseStage({
            worktreePath: preparingPath,
            state: "active",
            releaseStage: "setup",
            expectedReleaseStage: "setup",
            expectedRequestJson: "{}",
            nextSetupToken: preparingToken,
          }),
        ).toBe(true);

        // While a preparing: claim exists, no lockfile may be removed.
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(referencedLock)).toBe(true);
        expect(yield* fixture.fs.exists(freshLock)).toBe(true);
        expect(yield* fixture.fs.exists(staleLock)).toBe(true);

        // Once preparing clears, only the unreferenced stale lock outside the 1-hour grace window is removed.
        expect(
          yield* fixture.ownershipStore.setReleaseStage({
            worktreePath: preparingPath,
            state: "active",
            releaseStage: null,
            expectedReleaseStage: "setup",
            expectedRequestJson: "{}",
            claimToken: preparingToken,
            requestJson: null,
          }),
        ).toBe(true);
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(referencedLock)).toBe(true);
        expect(yield* fixture.fs.exists(freshLock)).toBe(true);
        expect(yield* fixture.fs.exists(staleLock)).toBe(false);
      }),
    ),
);

it.live("writes worktree-pending-cursor only after processing an automatic page", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = shell({
        id: ThreadId.make("cursor-order-owner"),
        branch: "feature",
        worktreePath: fixture.worktree,
        deletedAt: at(0),
      });
      fixture.setThreads([]);
      fixture.setDeletedThreads([owner]);

      const head = (yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"])).stdout.trim();
      // Place fixture.worktree on page 1 alongside 9 more pending rows so page 1 has a nextCursor.
      yield* fixture.ownershipStore.queueRelease({
        queuedAt: "2026-01-01T00:00:00.000Z",
        request: {
          threadId: owner.id,
          runId: RunId.make("cursor-order-run"),
          worktreePath: fixture.worktree,
          branch: "feature",
          durableRef: "refs/heads/main",
          head,
          identity: "v2/1/2/3/4/5",
        },
      });
      for (let i = 1; i <= 9; i++) {
        yield* fixture.ownershipStore.queueRelease({
          queuedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
          request: {
            threadId: ThreadId.make(`cursor-extra-thread-${i}`),
            runId: RunId.make(`cursor-extra-run-${i}`),
            worktreePath: NodePath.join(
              fixture.config.worktreesDir,
              `cursor-extra-${String(i).padStart(2, "0")}`,
            ),
            branch: `feat/extra-${i}`,
            durableRef: "refs/heads/main",
            head,
            identity: "v2/1/2/3/4/5",
          },
        });
      }

      const pendingCursorPath = NodePath.join(fixture.config.stateDir, "worktree-pending-cursor");
      let sawMidPage = false;
      let cursorExistedMidPage: boolean | null = null;
      fixture.setTaskFolders({
        find: (target) =>
          Effect.gen(function* () {
            if (target === fixture.worktree && !sawMidPage) {
              sawMidPage = true;
              cursorExistedMidPage = yield* fixture.fs.exists(pendingCursorPath).pipe(Effect.orDie);
            }
            return null;
          }),
        remove: () => Effect.succeed({ removed: [], kept: [] }),
      });

      yield* fixture.activate(Stream.empty);
      yield* fixture.service.reports.pipe(
        Stream.filter((entry) => entry !== null && !entry.queueOnly),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;

      expect(sawMidPage).toBe(true);
      expect(cursorExistedMidPage).toBe(false);
      expect(yield* fixture.fs.exists(pendingCursorPath)).toBe(true);
      const savedCursor = JSON.parse(yield* fixture.fs.readFileString(pendingCursorPath));
      expect(savedCursor).toMatchObject({
        sortAt: expect.any(String),
        id: expect.any(String),
      });
    }),
  ),
);
