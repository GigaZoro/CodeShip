// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - Checkouts are built and compared by the native paths, links and processes the service reports, and database rows are seeded as raw JSON.
import type { Project } from "@t3tools/contracts/project";
import * as WorkspaceGuard from "./workspace/WorkspaceGuard.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type StorageCleanupSettings,
} from "@t3tools/contracts/settings";
import type { TerminalMetadataStreamEvent, TerminalSummary } from "@t3tools/contracts/terminal";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerConfig from "./config.ts";
import { layerLiftedProcessDeadlines } from "./testUtils/liftedProcessDeadlines.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import {
  WorktreeOwnershipStore,
  layer as worktreeOwnershipStoreLayer,
} from "./workspace/WorktreeOwnershipStore.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { DeletionFiles } from "./vcs/worktreeDeletion.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import {
  sealSetupMarkers,
  sealSetupTrees,
  setupFileStamp,
  writeSetupProof,
} from "../../../scripts/lib/worktree-setup-proof.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { resultFingerprint } from "./orchestration-v2/taskResultReadEvidence.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ServerActivation } from "./serverActivation.ts";
import { afterAll, expect } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

export const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");

export const DAY_MS = 24 * 60 * 60 * 1_000;

export function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

export function shell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

// Git hides `.git` on Windows, and opening a hidden file for plain write fails with EPERM.
export const overwriteGitFile = (fs: FileSystem.FileSystem, file: string, content: string) =>
  fs.truncate(file).pipe(Effect.andThen(fs.writeFileString(file, content, { flag: "r+" })));

const cleanupTemplateRepos = new Map<
  string,
  { readonly root: string; readonly repo: string; readonly worktree: string }
>();

export const toGitMetadataPath = (filePath: string) => filePath.replaceAll("\\", "/");

afterAll(async () => {
  for (const template of cleanupTemplateRepos.values()) {
    await NodeFSP.rm(template.root, { recursive: true, force: true, maxRetries: 3 });
  }
  cleanupTemplateRepos.clear();
});

const getCleanupTemplateRepo = (
  fs: FileSystem.FileSystem,
  command: (
    cwd: string,
    args: string[],
    env?: Record<string, string>,
  ) => Effect.Effect<{ readonly stdout: string }, GitCommandError>,
  managedLayout: boolean,
  objectFormat: "sha1" | "sha256",
) =>
  Effect.gen(function* () {
    const key = `${objectFormat}/${managedLayout}`;
    const existing = cleanupTemplateRepos.get(key);
    if (
      existing !== undefined &&
      (yield* fs.exists(existing.repo)) &&
      (yield* fs.exists(existing.worktree))
    ) {
      return existing;
    }
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectory({ prefix: "cleanup-repo-template-" }),
    );
    const templateRepo = NodePath.join(root, "repo");
    const templateWorktree = NodePath.join(root, "feature");
    yield* fs.makeDirectory(templateRepo, { recursive: true });
    // The oversized checkpoint fixture writes packed-refs directly.
    yield* command(templateRepo, ["init", "-b", "main", `--object-format=${objectFormat}`], {
      GIT_DEFAULT_REF_FORMAT: "files",
    });
    yield* command(templateRepo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(templateRepo, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(`${templateRepo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${templateRepo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
    yield* command(templateRepo, ["add", "."]);
    yield* command(templateRepo, ["commit", "-m", "initial"]);
    if (managedLayout) {
      const base = (yield* command(templateRepo, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(templateRepo, [
        "update-index",
        "--add",
        "--cacheinfo",
        "160000," + base + ",vendor/empty",
      ]);
      yield* command(templateRepo, ["commit", "-m", "Record an uninitialized gitlink"]);
    }
    yield* command(templateRepo, ["worktree", "add", "-b", "feature", templateWorktree]);
    const template = { root, repo: templateRepo, worktree: templateWorktree };
    cleanupTemplateRepos.set(key, template);
    return template;
  });

export const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  managedLayout = false,
  sqlOverride?: SqlClient.SqlClient,
  objectFormat: "sha1" | "sha256" = "sha1",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const ownershipStore = yield* WorktreeOwnershipStore;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = (cwd: string, args: string[], env?: Record<string, string>) =>
      git.execute({ operation: "cleanup-test", cwd, args, ...(env === undefined ? {} : { env }) });
    const template = yield* getCleanupTemplateRepo(fs, command, managedLayout, objectFormat);
    yield* fs.copy(template.repo, repo, { overwrite: true });
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = NodePath.resolve(
      config.worktreesDir,
      ...(managedLayout ? ["project", "feature"] : ["feature"]),
    );
    yield* fs.makeDirectory(NodePath.dirname(worktree), { recursive: true });
    yield* fs.copy(template.worktree, worktree, { overwrite: true });
    const realWorktree = yield* fs.realPath(worktree);
    yield* overwriteGitFile(
      fs,
      NodePath.join(worktree, ".git"),
      `gitdir: ${toGitMetadataPath(NodePath.join(repo, ".git", "worktrees", "feature"))}\n`,
    );
    yield* fs.writeFileString(
      NodePath.join(repo, ".git", "worktrees", "feature", "gitdir"),
      `${toGitMetadataPath(NodePath.join(realWorktree, ".git"))}\n`,
    );
    let settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let closedSideChats: ReadonlySet<ThreadId> = new Set();
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let beforeRemoval: Effect.Effect<void> = Effect.void;
    const undeletable = new Set<string>();
    let lateWrite: { readonly at: string; readonly write: () => Promise<unknown> } | undefined;
    const writeLate = async (moved: string) => {
      const late = lateWrite;
      if (!late) return;
      const { dir, base } = NodePath.parse(late.at);
      const file = NodePath.join(await NodeFSP.realpath(dir), base);
      if (!file.startsWith(moved + NodePath.sep)) return;
      lateWrite = undefined;
      await late.write();
    };
    let onStatus: Effect.Effect<void> = Effect.void;
    let onIndexRefreshWait: (gitDir: string) => Effect.Effect<boolean> = () =>
      Effect.succeed(false);
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let sessionLiveChecks = 0;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let outboxStatus: string | null = null;
    const sqlReads: Array<{ readonly query: string; readonly background: boolean }> = [];
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    let worktreeBaseRefs: Record<string, string> = {};
    let fullStatusCalls = 0;
    let statusCommands = 0;
    let gitInspections = 0;
    let trackingBranchFetches = 0;
    let failUnmergedCount = false;
    let snapshotReads = 0;
    let terminalListener: ((event: TerminalMetadataStreamEvent) => Effect.Effect<void>) | undefined;
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const activated = yield* Deferred.make<void>();
    const provideFixtureSql = (fallback: SqlClient.SqlClient) =>
      Effect.provideService(SqlClient.SqlClient, sqlOverride ?? fallback);
    const buildServices = Layer.build(
      Layer.merge(StorageCleanup.layer, ThreadCommandExecutor.layer),
    ).pipe(
      Effect.provideService(WorktreeOwnershipStore, ownershipStore),
      Effect.provideService(DeletionFiles, {
        rename: async (from, to) => {
          await writeLate(String(from));
          await NodeFSP.rename(from, to);
        },
        unlink: async (file) => {
          if (undeletable.has(NodePath.basename(String(file))))
            throw Object.assign(new Error("not permitted"), { code: "EPERM" });
          await NodeFSP.unlink(file);
        },
      }),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        fetchRemoteTrackingBranch: (input) =>
          Effect.suspend(() => {
            trackingBranchFetches++;
            return git.fetchRemoteTrackingBranch(input);
          }),
        execute: (input) =>
          Effect.gen(function* () {
            gitInspections++;
            if (input.args[0] === "status") {
              statusCommands++;
              yield* onStatus;
            }
            // Git's own status check comes before the last inspection, `remove` once the files are gone.
            if (input.args.includes("remove") || input.args.includes("--porcelain"))
              yield* beforeRemoval;
            return yield* git.execute(input);
          }),
        countUnmergedCommits: (input) =>
          failUnmergedCount
            ? Effect.fail(
                new GitCommandError({
                  operation: "test.countUnmergedCommits",
                  command: "git",
                  cwd: input.cwd,
                  detail: "branch is unreadable",
                }),
              )
            : git.countUnmergedCommits(input),
        statusDetailsLocal: (...args) => {
          fullStatusCalls++;
          return git.statusDetailsLocal(...args);
        },
        awaitWorktreeIndexRefresh: (gitDir) =>
          Effect.zipWith(
            onIndexRefreshWait(gitDir),
            git.awaitWorktreeIndexRefresh(gitDir),
            (stub, real) => stub || real,
          ),
      }),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.sync(() => settings),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        list: () => Effect.sync(() => projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
        listShells: () =>
          Effect.sync(() =>
            projectRoots.map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index + 1}`),
              workspaceRoot,
            })),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            snapshotReads++;
            const visible = threads.filter((thread) => thread.deletedAt === null);
            return {
              threads:
                input?.location === "archive"
                  ? []
                  : visible.filter((thread) => thread.archivedAt === null),
              archivedThreads:
                input?.location === "active"
                  ? []
                  : visible.filter((thread) => thread.archivedAt !== null),
            };
          }),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.deletedAt === null &&
              (input?.includeArchived === true || thread.archivedAt === null) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
        getThreadWorktreeBaseRef: (threadId: ThreadId) =>
          Effect.sync(() => worktreeBaseRefs[threadId] ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => ({
            threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          })),
        dispatch: (command: OrchestrationV2ServerCommand) =>
          Effect.sync(() => {
            if (command.type === "thread.metadata.update" && command.branch != null) {
              const branch = command.branch;
              threads = threads.map((thread) =>
                thread.id === command.threadId && thread.branch === command.expectedBranch
                  ? { ...thread, branch }
                  : thread,
              );
            }
            return { sequence: 0, storedEvents: [] };
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(GitWorkflowService.GitWorkflowService, {
        currentBranch: (cwd: string) =>
          command(cwd, ["branch", "--show-current"]).pipe(
            Effect.map((result) => result.stdout.trim() || null),
          ),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        occupiedWorkspaces: Effect.succeed([]),
        isLive: () =>
          Effect.sync(() => {
            sessionLiveChecks++;
            return sessionLive;
          }).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.suspend(() => events),
        delegatedTaskResultPending: () => Effect.succeed(false),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      provideFixtureSql(((strings: TemplateStringsArray) =>
        Effect.sync(() =>
          strings.join("").includes("retained_checkpoint_threads")
            ? []
            : strings.join("").includes('AS "deletedWorktree"')
              ? deletedThreads.map((thread) => ({
                  deletedWorktree: thread.worktreePath,
                  unused: closedSideChats.has(thread.id) ? JSON.stringify(thread) : null,
                }))
              : openSessionCwd !== null && strings.join("").includes("projection_provider_sessions")
                ? [
                    {
                      payload_json: JSON.stringify({
                        id: "session-1",
                        driver: "codex",
                        providerInstanceId: "codex",
                        status: "ready",
                        cwd: openSessionCwd,
                        model: null,
                        capabilities: CodexProviderCapabilitiesV2,
                        createdAt: "2026-06-01T12:00:00.000Z",
                        updatedAt: "2026-06-01T12:00:00.000Z",
                        lastError: null,
                      }),
                    },
                  ]
                : outboxStatus !== null &&
                    strings.join("").includes("orchestration_v2_effect_outbox")
                  ? [{ status: outboxStatus }]
                  : strings.join("").includes("deleted_at IS NOT NULL")
                    ? deletedThreads.map((thread) => ({
                        payload_json: JSON.stringify(thread),
                        workspaceRoot: repo,
                      }))
                    : strings.join("").includes('AS "worktreePath"')
                      ? [
                          ...threads.flatMap((thread) => thread.worktreePath ?? []),
                          ...storedWorktreePaths,
                        ].map((worktreePath) => ({ worktreePath }))
                      : strings.join("").includes("scheduled_tasks")
                        ? scheduledThreadIds.map((threadId) => ({ threadId }))
                        : [],
        ).pipe(
          Effect.tap(() =>
            Effect.map(NodeSqliteClient.Background, (background) => {
              sqlReads.push({ query: strings.join(""), background });
            }),
          ),
        )) as unknown as SqlClient.SqlClient),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: (input: { branch: string }) =>
          Effect.sync(() => branchPullRequests[input.branch] ?? null),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        subscribeMetadata: (
          listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
        ) =>
          Effect.sync(() => {
            terminalListener = listener;
            return () => {};
          }),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => taskFolders.find(target),
        remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
          taskFolders.remove(input),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );
    let running = yield* Scope.make();
    yield* Effect.addFinalizer(() => Effect.suspend(() => Scope.close(running, Exit.void)));
    const context = yield* buildServices.pipe(Scope.provide(running));
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      /** Stops the service in the middle of its work, as a server that shuts down does. */
      restart: Effect.gen(function* () {
        yield* Scope.close(running, Exit.void);
        running = yield* Scope.make();
        const restarted = yield* buildServices.pipe(Scope.provide(running));
        return Context.get(restarted, StorageCleanup.StorageCleanup);
      }),
      threadCommands: Context.get(context, ThreadCommandExecutor.ThreadCommandExecutor),
      ownershipStore,
      repo,
      /** Names of files that the removal of a worktree may not delete. */
      undeletable,
      trackingBranchFetches: () => trackingBranchFetches,
      setTaskFolders: (service: typeof taskFolders) => {
        taskFolders = service;
      },
      setTerminals: (terminals: TerminalSummary[]) =>
        terminalListener?.({ type: "snapshot", terminals }) ?? Effect.void,
      /** Writes once, after the last inspection, when the removal is about to move the file `at`. */
      writeDuringRemoval: (at: string, write: () => Promise<unknown>) => {
        lateWrite = { at, write };
      },
      setBeforeRemoval: (hook: Effect.Effect<void>) => {
        beforeRemoval = hook;
      },
      // The first status check runs between cleanup's first and second reads of a chat.
      setOnStatus: (hook: Effect.Effect<void>) => {
        onStatus = hook;
      },
      // Stands in for the driver's own background refresh of a new checkout's index.
      setOnIndexRefreshWait: (hook: (gitDir: string) => Effect.Effect<boolean>) => {
        onIndexRefreshWait = hook;
      },
      fs,
      worktree,
      config,
      command,
      enableFiles: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        };
      },
      setSettings: (next: Partial<typeof settings>) => {
        settings = { ...settings, ...next };
      },
      disable: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        };
      },
      setThreads: (next: typeof threads) => {
        threads = next;
      },
      setBranchPullRequests: (next: typeof branchPullRequests) => {
        branchPullRequests = next;
      },
      setWorktreeBaseRefs: (next: typeof worktreeBaseRefs) => {
        worktreeBaseRefs = next;
      },
      threadBranches: () => threads.map((thread) => thread.branch),
      setOnLiveCheck: (hook: Effect.Effect<void>) => {
        onLiveCheck = hook;
      },
      setOutboxStatus: (status: string | null) => {
        outboxStatus = status;
      },
      setScheduledThreadIds: (next: string[]) => {
        scheduledThreadIds = next;
      },
      setDeletedThreads: (next: OrchestrationV2ThreadShell[], finishedUnused: ThreadId[] = []) => {
        deletedThreads = next;
        closedSideChats = new Set(finishedUnused);
      },
      setStoredWorktreePaths: (paths: string[]) => {
        storedWorktreePaths = paths;
      },
      setProjectRoots: (roots: string[]) => {
        projectRoots = roots;
      },
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
      },
      sqlReads: () => sqlReads,
      openTerminal: (paths: {
        threadId?: string;
        terminalId?: string;
        cwd: string;
        worktreePath: string | null;
      }) =>
        terminalListener?.({
          type: "upsert",
          terminal: {
            threadId: "thread-1",
            terminalId: "terminal-1",
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-06-10T12:00:00.000Z",
            ...paths,
          },
        }) ?? Effect.void,
      gitInspections: () => gitInspections,
      closeTerminal: (target: { threadId: string; terminalId: string }) =>
        terminalListener?.({
          type: "remove",
          threadId: target.threadId,
          terminalId: target.terminalId,
        }) ?? Effect.void,
      fullStatusCalls: () => fullStatusCalls,
      failUnmergedCount: (fail: boolean) => {
        failUnmergedCount = fail;
      },
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
      sessionLiveChecks: () => sessionLiveChecks,
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent>) => {
        events = domainEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });

/** `slept` waits until the minute check is asleep again: its lookups are real work `drain` skips, and
 * a clock moved during them leaves the next check a minute behind. */
export const minuteCheckFixture = Effect.fnUntraced(function* (
  storageCleanup?: StorageCleanupSettings,
) {
  const clock = yield* Clock.Clock;
  const sleeps = yield* Queue.unbounded<void>();
  const fixture = yield* cleanupFixture(storageCleanup).pipe(
    Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) =>
        Duration.toMillis(duration) === 60_000
          ? Queue.offer(sleeps, undefined).pipe(Effect.andThen(clock.sleep(duration)))
          : clock.sleep(duration),
    }),
  );
  return { ...fixture, slept: Queue.take(sleeps) };
});

export const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const measuring = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) =>
          Effect.gen(function* () {
            if (directory === measuredPath) {
              yield* Deferred.succeed(measuring, undefined);
              yield* Deferred.await(resume);
            }
            return yield* fs.readDirectory(directory, options);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume };
  });

export const sqliteWithOwnershipLayer = worktreeOwnershipStoreLayer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

export const cleanupTestLayer = Layer.mergeAll(GitVcsDriver.layer, sqliteWithOwnershipLayer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerLiftedProcessDeadlines),
  ),
);

export const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | WorktreeOwnershipStore
    | SqlClient.SqlClient
    | Path.Path
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));

export const sealTestInstall = Effect.fn("test.sealInstall")(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
) {
  const fs = fixture.fs;
  const marker = "83c3b572-0640-4e21-bdc7-c24f84a7830c\n";
  yield* fs.makeDirectory(NodePath.join(fixture.worktree, ".t3"));
  yield* fs.writeFileString(NodePath.join(fixture.worktree, ".t3", "setup-done"), marker);
  yield* fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules"), { recursive: true });
  yield* fs.writeFileString(
    NodePath.join(fixture.worktree, "node_modules", "installed.js"),
    "module",
  );
  const admin = (yield* fixture.command(fixture.worktree, [
    "rev-parse",
    "--absolute-git-dir",
  ])).stdout.trim();
  const head = (yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"])).stdout.trim();
  yield* Effect.promise(async (signal) =>
    writeSetupProof(admin, NodePath.join(admin, "pending-setup"), {
      root: await NodeFSP.realpath(fixture.repo),
      checkout: setupFileStamp(
        await NodeFSP.lstat(NodePath.join(fixture.worktree, ".git"), { bigint: true }),
      ),
      head,
      marker,
      ...(await sealSetupTrees(fixture.worktree, ["node_modules"], signal)),
      markerMetadataV1: await sealSetupMarkers(fixture.worktree, "setup-done", signal),
      links: [],
    }),
  );
  return admin;
});

export const savedWorkFixture = Effect.fn("test.savedWorkFixture")(function* (
  layout: "plain" | "gitlink" | "install" = "plain",
  sql?: SqlClient.SqlClient,
) {
  const fixture = yield* cleanupFixture(undefined, true, sql);
  fixture.disable();
  const { worktree, command, fs, service } = fixture;
  const owner = shell({
    branch: "feature",
    worktreePath: worktree,
    status: "completed",
    latestRunId: RunId.make("saved-run"),
    latestRunCompletedAt: at(0),
    settledOverride: "settled",
    settledReason: "parked",
    settledAt: at(0),
  });
  fixture.setThreads([owner]);
  if (layout !== "gitlink") {
    yield* command(worktree, ["rm", "--cached", "vendor/empty"]);
    yield* fs.remove(NodePath.join(worktree, "vendor"), { recursive: true, force: true });
  }
  if (layout === "install") {
    yield* fs.writeFileString(NodePath.join(worktree, ".gitignore"), ".env\n.t3/\nnode_modules/\n");
    yield* command(worktree, ["add", ".gitignore"]);
  }
  yield* fs.writeFileString(NodePath.join(worktree, "tracked.txt"), "unfinished\n");
  yield* command(worktree, ["add", "tracked.txt"]);
  yield* command(worktree, ["commit", "-m", "work in progress"]);
  const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
  if (layout === "install") yield* sealTestInstall(fixture);
  const list = service.worktreeQueue({}).pipe(Effect.map((page) => page.entries[0]!));
  const initial = yield* list;
  expect(initial).toMatchObject({ state: "parked", action: "unload", branch: "feature", head });
  const unload = service.worktreeQueueAction({
    threadId: owner.id,
    generation: initial.generation,
    action: "unload",
  });
  return { ...fixture, owner, head, list, unload };
});

export const workspaceGuardLayer = (repo: string) =>
  WorkspaceGuard.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => Effect.succeedSome({ id, workspaceRoot: repo } as Project),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
        Settings.layerTest(),
      ),
    ),
  );

export const withLockedWindowsFile = <A, E, R>(
  target: string,
  whileLocked: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
            const child = NodeChildProcess.spawn(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:T3_LOCKED_FILE,'Open','Read','Read'); [Console]::Out.WriteLine('locked'); [Console]::In.ReadLine() > $null; $f.Dispose()",
              ],
              {
                env: { ...process.env, T3_LOCKED_FILE: target },
                stdio: ["pipe", "pipe", "pipe"],
              },
            );
            child.on("error", reject);
            child.once("exit", () =>
              reject(new Error("Windows file lock exited before acquisition")),
            );
            child.stdout.once("data", (data) =>
              String(data).includes("locked")
                ? resolve(child)
                : reject(new Error("Could not acquire Windows file lock")),
            );
          }),
      ),
      (child) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) return resolve();
              child.once("exit", () => resolve());
              child.stdin?.end("\n");
            }),
        ),
    );
    return yield* whileLocked;
  }).pipe(Effect.scoped);

export const removeLockedWindowsFile = (
  fs: FileSystem.FileSystem,
  target: string,
  options?: Parameters<FileSystem.FileSystem["remove"]>[1],
) => withLockedWindowsFile(target, fs.remove(target, options));

/** Leaves a file in the checkout's Git metadata that cannot be deleted, as after `git fetch` as root in a container. */
export const addUndeletableMetadata = Effect.fnUntraced(function* (
  { fs, command, undeletable }: Effect.Success<ReturnType<typeof cleanupFixture>>,
  checkout: string,
) {
  const adminDir = (yield* command(checkout, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  yield* fs.writeFileString(NodePath.join(adminDir, "FETCH_HEAD"), "x\n");
  undeletable.add("FETCH_HEAD");
  const common = NodePath.resolve(adminDir, "../..");
  /** Where a removal left the metadata. */
  const leftovers = fs
    .readDirectory(common)
    .pipe(
      Effect.map((names) =>
        names
          .filter((name) => name.startsWith("t3-removed-worktree-"))
          .map((name) => NodePath.join(common, name)),
      ),
    );
  return { leftovers };
});

export const seedDelegateResult = (
  sql: SqlClient.SqlClient,
  input: {
    readonly childId: ThreadId;
    readonly childRunId: RunId;
    readonly parentId: ThreadId;
    readonly observerRunId: RunId;
  },
) =>
  Effect.gen(function* () {
    const { childId, childRunId, parentId, observerRunId } = input;
    const taskId = NodeId.make("node:delegated-task:release-result");
    const spawnedAt = DateTime.formatIso(at(-3 * DAY_MS));
    const reportedAt = DateTime.formatIso(at(-2 * DAY_MS));
    const observedAt = DateTime.formatIso(at(-DAY_MS));
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES
        ('spawner', ${parentId}, 1, 'codex', 'completed', ${spawnedAt}, ${spawnedAt}, '{}'),
        (${childRunId}, ${childId}, 1, 'codex', 'completed', ${spawnedAt}, ${reportedAt},
          ${JSON.stringify({ delegatedTaskId: taskId })}),
        (${observerRunId}, ${parentId}, 2, 'codex', 'completed', ${reportedAt}, ${observedAt}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId}, ${parentId}, 'spawner', 'root', 'codex', ${childId}, 'app_owned',
        'completed', ${reportedAt}, ${reportedAt},
        ${JSON.stringify({
          result: "Finished delegated work",
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        })}, 'acknowledged')`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status,
       updated_at, payload_json)
      VALUES ('transfer', ${childId}, ${parentId}, 'spawner', 'subagent_result', 'consumed',
        ${reportedAt}, ${JSON.stringify({ sourcePoint: { runId: childRunId } })})`;
    return sql`UPDATE orchestration_v2_projection_subagents
      SET payload_json = json_set(payload_json, '$.completionDelivery.observedByRunId', ${observerRunId},
        '$.completionDelivery.observedAt', ${observedAt}, '$.completionDelivery.resultFingerprint', ${resultFingerprint("Finished delegated work")}),
        updated_at = ${observedAt}
      WHERE subagent_id = ${taskId}`;
  });

export const submoduleCleanupFixture = (objectFormat: "sha1" | "sha256" = "sha1") =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture(undefined, false, undefined, objectFormat);
    const { repo, worktree } = fixture;
    // Not in the settings of a submodule, where it would be the user's own.
    const command = (cwd: string, args: string[]) =>
      fixture.command(cwd, args, {
        GIT_AUTHOR_NAME: "Cleanup test",
        GIT_AUTHOR_EMAIL: "cleanup@example.test",
        GIT_COMMITTER_NAME: "Cleanup test",
        GIT_COMMITTER_EMAIL: "cleanup@example.test",
      });
    const submodule = `${worktree}/module`;
    const child = `${submodule}/child`;
    for (const [cwd, name] of [
      [worktree, "module"],
      [submodule, "child"],
    ] as const)
      yield* command(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", repo, name]);
    const recordSubmodules = () =>
      Effect.gen(function* () {
        yield* command(submodule, ["commit", "-am", "record child"]);
        yield* command(submodule, ["push", "origin", "HEAD:submodule"]);
        yield* command(worktree, ["commit", "-am", "record module"]);
      });
    yield* recordSubmodules();
    return { ...fixture, command, submodule, child, recordSubmodules };
  });

export const neverRun = {
  status: "idle",
  latestRunId: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
} as const;
