import type { Project } from "@t3tools/contracts/project";
import * as WorkspaceGuard from "./workspace/WorkspaceGuard.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { DeviceService } from "./device/DeviceService.ts";
import { PreviewManager } from "./preview/Manager.ts";
import {
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  WorktreeCleanupRules,
  type ServerSettings,
  type StorageCleanupReportEntry,
  type StorageCleanupSettings,
} from "@t3tools/contracts/settings";
import type { TerminalMetadataStreamEvent, TerminalSummary } from "@t3tools/contracts/terminal";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercises the real setup script in a linked Git checkout.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Only ext4 fixtures exercise its real link ceiling.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Link identity requires native lstat, including dangling links.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fixture paths must match the host-normalized ones the service reports, outside any Effect layer.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { SCAN_CACHE_DIRECTORY_NAME } from "./usage/usageScanCache.ts";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "./persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { isDarwinHost, isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory, symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { compactLegacyIdsInJson } from "@t3tools/provider-core/server/compactId";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ownProcessGroup } from "@t3tools/shared/processGroup";
import { processPipe } from "@t3tools/shared/testing/leftoverChild";
import { WindowsJobStartTimeout } from "@t3tools/shared/windowsJobSpawner";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerConfig from "./config.ts";
import { countSpans } from "./observability/spanCounts.testkit.ts";
import { layerLiftedProcessDeadlines } from "./testUtils/liftedProcessDeadlines.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import {
  admitWorkspaceProcess,
  observeWorkspaceStarts,
  withWorkspaceProcessStart,
} from "./workspace/workspaceLease.ts";
import { BackupLinks, verifyCopies } from "./workspace/worktreeBackup.ts";
import * as ParkedWork from "./orchestration-v2/ParkedWork.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import {
  inspectQueueCheckout,
  queueWorktreeRelease,
  readWorktreeReleaseQueueHealth,
  recoverInterruptedWorktree,
} from "./workspace/worktreeRelease.ts";
import {
  SETUP_PREPARING_PREFIX,
  WorktreeOwnershipError,
  WorktreeOwnershipStore,
  decodeReleaseRequest,
  encodeRequest,
  releaseDigest,
  savedWorkRef,
  layer as worktreeOwnershipStoreLayer,
} from "./workspace/WorktreeOwnershipStore.ts";
import { retireSavedWorkPin } from "./workspace/worktreeProvenance.ts";
import { encodeSetupProcessProof } from "./workspace/setupClaimProof.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { gitHasReftable } from "./vcs/GitVcsDriverCore.testkit.ts";
import { DeletionFiles, prepareUnattendedRemoval } from "./vcs/worktreeDeletion.ts";
import { DEFAULT_MAX_OUTPUT_BYTES } from "./vcs/VcsProcess.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import {
  disposableBranchControl,
  prepareLinkedWorktreeRemoval,
  windowsRemovalPlanName,
  windowsRemovalStage,
} from "./vcs/worktreeRemoval.ts";
import { EXT_FILESYSTEM } from "../../../scripts/lib/pnpm-store-links.ts";
import {
  sealSetupMarkers,
  sealSetupTrees,
  setupFileStamp,
  setupProofName,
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
import {
  delegateResultReceipt,
  peerResultHold,
  recordDelegateReceipt,
} from "./peer/DelegateResultReceipt.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ServerActivation } from "./serverActivation.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { writeLegacySetupProof } from "./workspace/legacySetupProof.testkit.ts";
import { afterAll, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  storageCleanupActivityAt,
  storageCleanupPullRequestMerged,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
// Above what all sweeps of one test repeat for their own steps, so only a span per row reaches it.
const PER_ROW_PROBE = 400;
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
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

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  Effect.gen(function* () {
    const isWindows = yield* HostProcess.isWindows;
    const stat = yield* fs.stat(file);
    return Option.getOrElse(
      Option.map(stat.blocks, (blocks) =>
        isWindows && blocks === 0n ? Number(stat.size) : Number(blocks) * 512,
      ),
      () => Number(stat.size),
    );
  });

// Git hides `.git` on Windows, and opening a hidden file for plain write fails with EPERM.
const overwriteGitFile = (fs: FileSystem.FileSystem, file: string, content: string) =>
  fs.truncate(file).pipe(Effect.andThen(fs.writeFileString(file, content, { flag: "r+" })));

const underWorktrees = (
  fixture: { readonly config: { readonly worktreesDir: string } },
  relative: string,
) => NodePath.resolve(fixture.config.worktreesDir, relative);

const cleanupTemplateRepos = new Map<
  string,
  { readonly root: string; readonly repo: string; readonly worktree: string }
>();

const toGitMetadataPath = (filePath: string) => filePath.replaceAll("\\", "/");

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

const cleanupFixture = (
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

const minuteCheckFixture = Effect.fnUntraced(function* (storageCleanup?: StorageCleanupSettings) {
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
const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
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
const sqliteWithOwnershipLayer = worktreeOwnershipStoreLayer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const cleanupTestLayer = Layer.mergeAll(GitVcsDriver.layer, sqliteWithOwnershipLayer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerLiftedProcessDeadlines),
  ),
);
const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  if (isWindowsHost) {
    // Windows resolves ".." before crossing a junction.
    const commonDir = (yield* fixture.command(worktree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).stdout.trim();
    yield* fixture.fs.writeFileString(
      NodePath.join(adminDir.trim(), "commondir"),
      commonDir + "\n",
    );
  }
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* linkDirectory(adminDir.trim(), NodePath.join(worktree, ".git"));
});

const runCleanupTest = <A, E>(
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

it.live.each(["repository", "uppercase", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const nested = `${worktree}/dist/nested`;
        if (kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

const packageRelease = Effect.fn("test.packageRelease")(function* () {
  const fixture = yield* cleanupFixture(undefined, true);
  fixture.disable();
  const runId = RunId.make("delivered");
  const owner = shell({
    branch: "feature",
    worktreePath: fixture.worktree,
    status: "completed",
    latestRunId: runId,
    latestRunCompletedAt: at(0),
  });
  fixture.setThreads([owner]);
  const modules = NodePath.join(fixture.worktree, "node_modules");
  yield* fixture.fs.makeDirectory(modules);
  const source = NodePath.join(modules, "package");
  const store = NodePath.join(fixture.repo, "store");
  yield* fixture.fs.writeFileString(store, "local edits");
  yield* fixture.fs.link(store, source);
  const input = {
    stateDir: fixture.config.stateDir,
    threadId: owner.id,
    runId,
    worktreePath: fixture.worktree,
    durableRef: "refs/heads/main",
  };
  yield* queueWorktreeRelease(input);
  return { ...fixture, source, store, modules, input: { ...input, saveIgnored: true } };
});

const withLinkLimit = (limit: bigint, link = NodeFSP.link) =>
  Effect.provideService(BackupLinks, { limit: async () => limit, link });

const pnpmAlias = "node_modules/.pnpm/pkg@file+modules+pkg/node_modules/pkg/src/index.ts";

// A pnpm file: dependency hard-links the tracked package folder into the virtual store.
const pnpmLinkedRelease = Effect.fn("test.pnpmLinkedRelease")(function* () {
  const fixture = yield* packageRelease();
  const { fs, worktree, repo, command } = fixture;
  const tracked = NodePath.join(worktree, "modules/pkg/src/index.ts");
  yield* fs.makeDirectory(NodePath.dirname(tracked), { recursive: true });
  yield* fs.writeFileString(tracked, "export {};\n");
  yield* command(worktree, ["add", "modules/pkg"]);
  yield* command(worktree, ["commit", "-m", "local package"]);
  yield* command(repo, ["merge", "--ff-only", "feature"]);
  const alias = NodePath.join(worktree, pnpmAlias);
  yield* fs.makeDirectory(NodePath.dirname(alias), { recursive: true });
  yield* fs.link(tracked, alias);
  return { ...fixture, tracked };
});

it.live.skipIf(isWindowsHost)(
  "releases a checkout whose pnpm file: dependency hard-linked tracked files, requeued too",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, tracked, input, service } = yield* pnpmLinkedRelease();

        const first = yield* queueWorktreeRelease(input);
        const requeued = yield* queueWorktreeRelease(input);
        const links = (yield* Effect.promise(() => NodeFSP.lstat(tracked))).nlink;
        const release = (yield* service.runNow).entries[0];

        expect(links).toBe(4);
        expect(release?.outcome, release?.reason).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
        for (const saved of [first.savedFiles!, requeued.savedFiles!])
          expect(yield* fs.readFileString(NodePath.join(saved, pnpmAlias))).toBe("export {};\n");
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "refuses a pnpm-linked tracked file that also has a name outside the checkout before any backup",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, repo, tracked, input, config } = yield* pnpmLinkedRelease();
        yield* fs.link(tracked, NodePath.join(repo, "elsewhere.ts"));
        const releases = NodePath.join(config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
        const before = yield* fs.readDirectory(releases);
        let links = 0;
        const counted = withLinkLimit(10n, async (from, to) => {
          links++;
          await NodeFSP.link(from, to);
        });

        const refusal = yield* Effect.flip(queueWorktreeRelease(input).pipe(counted));

        expect(refusal.message).toContain(
          `unverified hard links at "modules/pkg/src/index.ts". Its other name is "${pnpmAlias}": pnpm linked the package folder "modules/pkg" into node_modules. Replace each tracked file in that folder with its own copy (cp -p it to a new name, then move the copy over it). That changes the setup output, so release with --save-ignored.`,
        );
        expect(links).toBe(0);
        expect(yield* fs.readDirectory(releases)).toEqual(before);

        yield* fs.copyFile(tracked, `${tracked}.copy`);
        yield* fs.rename(`${tracked}.copy`, tracked);
        const { savedFiles } = yield* queueWorktreeRelease(input).pipe(counted);
        expect(savedFiles).toBeDefined();
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "releases a pnpm-linked tracked file with stricter permissions after its backup links the alias, requeued too",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, tracked, input, service, ownershipStore } =
          yield* pnpmLinkedRelease();
        yield* fs.chmod(tracked, 0o600);

        yield* queueWorktreeRelease(input);
        yield* queueWorktreeRelease(input);
        const queued = yield* decodeReleaseRequest(
          (yield* ownershipStore.getWorkspace(worktree))!.requestJson!,
        );
        const release = (yield* service.runNow).entries[0];

        expect(queued.trackedModesV1?.files.map(({ path, mode }) => [path, mode])).toEqual([
          ["modules/pkg/src/index.ts", 0o600],
        ]);
        expect(release?.outcome, release?.reason).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
);

describe.skipIf(isWindowsHost)("a setup-sealed pnpm-linked checkout", () => {
  it.live.each(["removal", "recovery"] as const)(
    "passes %s when requeued without --save-ignored after a backup",
    (step) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture(undefined, true);
          fixture.disable();
          const { fs, repo, worktree, command, service, ownershipStore } = fixture;
          const runId = RunId.make("sealed-pnpm");
          const owner = shell({
            status: "completed",
            branch: "feature",
            worktreePath: worktree,
            latestRunId: runId,
            latestRunCompletedAt: at(-DAY_MS),
            settledAt: at(-DAY_MS),
          });
          fixture.setThreads([owner]);
          yield* fs.writeFileString(NodePath.join(repo, ".gitignore"), ".t3/\nnode_modules/\n");
          yield* command(repo, ["add", ".gitignore"]);
          yield* command(repo, ["commit", "-m", "ignore setup"]);
          yield* command(worktree, ["merge", "--ff-only", "main"]);
          const tracked = NodePath.join(worktree, "modules/pkg/src/index.ts");
          yield* fs.makeDirectory(NodePath.dirname(tracked), { recursive: true });
          yield* fs.writeFileString(tracked, "export {};\n");
          yield* command(worktree, ["add", "modules/pkg"]);
          yield* command(worktree, ["commit", "-m", "local package"]);
          yield* command(repo, ["merge", "--ff-only", "feature"]);
          const alias = NodePath.join(worktree, pnpmAlias);
          yield* fs.makeDirectory(NodePath.dirname(alias), { recursive: true });
          yield* fs.link(tracked, alias);
          yield* fs.chmod(tracked, 0o600);
          const admin = yield* sealTestInstall(fixture);
          const input = {
            stateDir: fixture.config.stateDir,
            threadId: owner.id,
            runId,
            worktreePath: worktree,
            durableRef: "refs/heads/main",
          };

          const backup = yield* queueWorktreeRelease({ ...input, saveIgnored: true });
          // Setup runs again after the backup: a fresh marker and proof, while the pnpm alias keeps its saved link.
          yield* fs.remove(NodePath.join(worktree, ".t3"), { recursive: true });
          yield* fs.remove(NodePath.join(worktree, "node_modules", "installed.js"));
          yield* fs.remove(NodePath.join(admin, setupProofName));
          yield* sealTestInstall(fixture);
          const requeued = yield* queueWorktreeRelease(input);
          const links = (yield* Effect.promise(() => NodeFSP.lstat(tracked))).nlink;
          const request = yield* decodeReleaseRequest(
            (yield* ownershipStore.getWorkspace(worktree))!.requestJson!,
          );
          const outcome =
            step === "removal"
              ? yield* service.runNow.pipe(
                  Effect.map(({ entries: [release] }) =>
                    release?.outcome === "removed" ? "removed" : release?.reason,
                  ),
                )
              : yield* Effect.gen(function* () {
                  yield* ownershipStore.setReleaseStage({
                    worktreePath: worktree,
                    state: "quarantined",
                    releaseStage: "releasing",
                  });
                  return yield* recoverInterruptedWorktree(worktree, repo, "feature", {
                    original: {
                      ...request,
                      backupDirectory: NodePath.join(
                        fixture.config.stateDir,
                        ServerConfig.WORKTREE_RELEASE_DIRECTORY,
                      ),
                    },
                  }).pipe(
                    Effect.match({
                      onFailure: (error) => error.message,
                      onSuccess: () => "recovered",
                    }),
                  );
                });

          expect([
            backup.savedFiles !== undefined,
            requeued.savedFiles,
            request.trackedModesV1?.files.length,
            links,
          ]).toEqual([true, undefined, 1, 3]);
          expect(outcome).toBe(step === "removal" ? "removed" : "recovered");
          expect(yield* fs.exists(worktree)).toBe(step === "recovery");
        }),
      ),
  );
});

it.live.skipIf(isWindowsHost)(
  "refuses staged changes beside stricter tracked modes before any backup",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, command, input } = yield* packageRelease();
        const regular = NodePath.join(worktree, "tracked.txt");
        yield* fs.writeFileString(regular, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        yield* fs.chmod(regular, 0o600);
        let links = 0;
        const counted = withLinkLimit(10n, async (from, to) => {
          links++;
          await NodeFSP.link(from, to);
        });

        const refusal = yield* Effect.flip(queueWorktreeRelease(input).pipe(counted));

        expect(refusal.message).toContain("Check for staged changes.");
        expect(links).toBe(0);
      }),
    ),
);

const sealTestInstall = Effect.fn("test.sealInstall")(function* (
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

const savedWorkFixture = Effect.fn("test.savedWorkFixture")(function* (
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
const workspaceGuardLayer = (repo: string) =>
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

describe("a removal that the death of the server cut", () => {
  const LEFTOVERS = "Holds files that changed during the removal or could not be deleted";
  const decodeRemovalRecord = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({ moves: Schema.Array(Schema.Struct({ to: Schema.String })) }),
    ),
  );
  const recordsOf = ({ stateDir }: { readonly stateDir: string }) =>
    NodePath.join(stateDir, "worktree-removals");

  /** Stops a removal for good at one step. Returns the folders that its record names. */
  const dieDuringRemoval = Effect.fn("test.dieDuringRemoval")(function* (
    { config, fs }: Effect.Success<ReturnType<typeof cleanupFixture>>,
    checkout: string,
    step: "first move" | "last move" | "first deleted file",
  ) {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const reached = Promise.withResolvers<void>();
    const dead = new Promise<never>(() => {});
    const lastRename = { "first move": 1, "last move": 2, "first deleted file": null }[step];
    let renames = 0;
    let deleting = false;
    const files = {
      rename: async (...[from, to]: Parameters<typeof NodeFSP.rename>) => {
        await NodeFSP.rename(from, to);
        if (++renames !== lastRename) return;
        reached.resolve();
        await dead;
      },
      unlink: async (file: Parameters<typeof NodeFSP.unlink>[0]) => {
        if (deleting) return dead;
        deleting = true;
        await NodeFSP.unlink(file);
        reached.resolve();
        return dead;
      },
    };
    yield* Effect.gen(function* () {
      const { remove } = yield* prepareUnattendedRemoval({
        operation: "cleanup-test.remove",
        worktreePath: checkout,
        records: recordsOf(config),
        execute: git.execute,
        awaitIndexRefresh: git.awaitWorktreeIndexRefresh,
      });
      yield* Effect.forkDetach(remove);
    }).pipe(Effect.provideService(DeletionFiles, files));
    yield* Effect.promise(() => reached.promise);
    const [record] = yield* fs.readDirectory(recordsOf(config));
    const { moves } = yield* decodeRemovalRecord(
      yield* fs.readFileString(NodePath.join(recordsOf(config), record!)),
    );
    return moves.map(({ to }) => to);
  });

  it.live("is undone when the server starts, and a sweep removes the checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree, command } = fixture;
        yield* dieDuringRemoval(fixture, worktree, "first move");
        expect((yield* Effect.result(command(worktree, ["status"])))._tag).toBe("Failure");

        const service = yield* fixture.restart;

        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries).toEqual([
          expect.objectContaining({ path: worktree, outcome: "removed" }),
        ]);
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );

  it.live("keeps an edit that was made before the server started again", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree } = fixture;
        const tracked = NodePath.join(worktree, "tracked.txt");
        yield* dieDuringRemoval(fixture, worktree, "first move");
        yield* fs.writeFileString(tracked, "late edit\n");

        const report = yield* (yield* fixture.restart).runNow;

        expect(report.entries).toEqual([
          expect.objectContaining({
            path: worktree,
            outcome: "kept",
            reason: "Has uncommitted changes (1 file)",
          }),
        ]);
        expect(yield* fs.readFileString(tracked)).toBe("late edit\n");
      }),
    ),
  );

  it.live("is reported in every sweep until somebody removed what it left", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree } = fixture;
        const places = yield* dieDuringRemoval(fixture, worktree, "first deleted file");

        const service = yield* fixture.restart;
        const { entries } = yield* service.runNow;

        expect(entries).toEqual(
          places.map((path) =>
            expect.objectContaining({ path, outcome: "kept", reason: LEFTOVERS }),
          ),
        );
        expect((yield* service.runNow).entries).toEqual(entries);
        for (const place of places) yield* fs.remove(place, { recursive: true });
        expect((yield* service.runNow).entries).toEqual([]);
      }),
    ),
  );

  it.live("leaves a checkout alone that took the place of the old one", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, repo, worktree, command } = fixture;
        const places = yield* dieDuringRemoval(fixture, worktree, "first deleted file");
        yield* command(repo, ["worktree", "add", worktree, "feature"]);
        const tracked = NodePath.join(worktree, "tracked.txt");
        yield* fs.writeFileString(tracked, "new work\n");

        const report = yield* (yield* fixture.restart).runNow;

        expect(report.entries.map(({ path, outcome }) => ({ path, outcome }))).toEqual(
          [...places, worktree].map((path) => ({ path, outcome: "kept" })),
        );
        expect(yield* fs.readFileString(tracked)).toBe("new work\n");
      }),
    ),
  );

  // A Windows release stages its files in another way and has a resume of its own.
  describe.skipIf(isWindowsHost)("of a release", () => {
    const dieDuringRelease = Effect.fn("test.dieDuringRelease")(function* (
      fixture: Effect.Success<ReturnType<typeof savedWorkFixture>>,
      step: Parameters<typeof dieDuringRemoval>[2],
    ) {
      const sql = yield* SqlClient.SqlClient;
      const { worktree, ownershipStore, unload } = fixture;
      yield* unload;
      const row = (yield* ownershipStore.getWorkspace(worktree))!;
      const claim = yield* ownershipStore.claimRelease({
        worktreePath: row.canonicalPath,
        stage: "releasing",
        expectedRequestJson: row.requestJson!,
      });
      expect(claim.claimed).toBe(true);
      const places = yield* dieDuringRemoval(fixture, worktree, step);
      yield* sql`
        UPDATE workspaces SET release_epoch = 'stale-boot-epoch'
        WHERE canonical_path = ${row.canonicalPath}
      `;
      yield* ownershipStore.reconcileStaleReleasing();
      return places;
    });

    it.live("waits while the disk that holds its checkout is away", () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* savedWorkFixture();
          const { fs, worktree, list } = fixture;
          const disk = NodePath.dirname(worktree);
          yield* dieDuringRelease(fixture, "last move");
          yield* fs.rename(disk, `${disk}-away`);
          const service = yield* fixture.restart;

          yield* service.runNow;
          const whileAway = yield* list;
          yield* fs.rename(`${disk}-away`, disk);
          const { entries } = yield* service.runNow;

          expect(whileAway).toMatchObject({
            state: "held",
            hold: expect.stringContaining(
              "A removal was interrupted and it could not be moved back",
            ),
          });
          expect(entries).toEqual([
            expect.objectContaining({ path: worktree, outcome: "removed" }),
          ]);
        }),
      ),
    );

    it.live.each([
      { step: "first move", left: false },
      { step: "last move", left: false },
      { step: "first deleted file", left: true },
    ] as const)("is finished after a cut at its $step", ({ step, left }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* savedWorkFixture();
          const { worktree } = fixture;
          const places = yield* dieDuringRelease(fixture, step);

          const service = yield* fixture.restart;
          const { entries } = yield* service.runNow;

          expect(entries.map(({ path, outcome }) => ({ path, outcome }))).toEqual(
            left
              ? places.map((path) => ({ path, outcome: "kept" }))
              : [{ path: worktree, outcome: "removed" }],
          );
          expect((yield* service.worktreeQueue({})).entries[0]).toMatchObject({ state: "saved" });
        }),
      ),
    );
  });

  it.live("holds the task folder that the checkout belongs to", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
        const { fs, taskFolder } = fixture;
        const { root } = taskFolder;
        fixture.setThreads([shell({ branch: "task", worktreePath: root })]);
        const places = yield* dieDuringRemoval(
          fixture,
          NodePath.join(root, "dist", "api"),
          "first deleted file",
        );

        const { entries } = yield* (yield* fixture.restart).runNow;

        expect(entries.map(({ path, reason }) => ({ path, reason }))).toEqual(
          [...places, root].map((path) => ({ path, reason: LEFTOVERS })),
        );
        expect(yield* fs.exists(NodePath.join(root, "dist", "web", "tracked.txt"))).toBe(true);
      }),
    ),
  );

  it.live("is reported when its record cannot be read, and other checkouts still go", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, worktree } = yield* cleanupFixture();
        const record = NodePath.join(recordsOf(config), "0a1b2c3d.json");
        yield* fs.makeDirectory(recordsOf(config), { recursive: true });
        yield* fs.writeFileString(record, "{");

        const { entries } = yield* service.runNow;

        expect(entries).toEqual([
          expect.objectContaining({
            path: record,
            outcome: "failed",
            reason: expect.stringMatching(/^Could not read the record of a removal: /),
          }),
          expect.objectContaining({ path: worktree, outcome: "removed" }),
        ]);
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

it.live.skipIf(isWindowsHost)("releases stricter tracked modes only as queued", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const store = yield* WorktreeOwnershipStore;
      const local = yield* FileSystem.FileSystem;
      let changeAtClaim = true;
      const { fs, worktree, command, repo, input, service } = yield* packageRelease().pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...store,
          claimRelease: (claim) =>
            store.claimRelease(claim).pipe(
              Effect.tap((result) =>
                Effect.gen(function* () {
                  if (!changeAtClaim || !result.claimed || claim.stage !== "releasing") return;
                  changeAtClaim = false;
                  yield* local
                    .chmod(NodePath.join(claim.worktreePath, "tracked.txt"), 0o644)
                    .pipe(Effect.orDie);
                }),
              ),
            ),
        }),
      );
      const regular = NodePath.join(worktree, "tracked.txt");
      const executable = NodePath.join(worktree, "run");
      yield* fs.writeFileString(executable, "run\n");
      yield* fs.chmod(executable, 0o755);
      yield* command(worktree, ["add", "--chmod=+x", "run"]);
      yield* command(worktree, ["commit", "-m", "executable"]);
      yield* command(repo, ["merge", "--ff-only", "feature"]);
      yield* fs.chmod(regular, 0o600);
      yield* queueWorktreeRelease(input);
      expect((yield* service.runNow).entries[0]?.outcome).toBe("kept");
      expect(changeAtClaim).toBe(false);
      expect((yield* fs.stat(regular)).mode & 0o777).toBe(0o644);
      expect((yield* fs.stat(executable)).mode & 0o777).toBe(0o755);
      yield* queueWorktreeRelease(input);
      const entry = (yield* service.runNow).entries[0];
      expect(entry?.outcome, entry?.reason).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
      expect((yield* store.getWorkspace(worktree))?.releaseStage).toBe("released");
    }),
  ),
);

it.live("releases linked and copied package aliases together during Windows removal", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, modules, store, input, service, worktree } = yield* packageRelease();
      yield* fs.link(store, NodePath.join(modules, "linked"));
      const busy = NodePath.join(modules, "busy");
      yield* fs.writeFileString(busy, "busy package");
      yield* fs.link(busy, NodePath.join(modules, "busy-2"));
      yield* fs.link(busy, NodePath.join(modules, "busy-3"));
      const capture = yield* queueWorktreeRelease(input).pipe(withLinkLimit(6n));
      expect(capture.independentCopies).toBe(1);
      const release = (yield* service.runNow).entries[0];
      expect(release?.outcome, release?.reason).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
      for (const name of ["linked", "package", "busy", "busy-2", "busy-3"]) {
        expect(
          yield* fs.readFileString(NodePath.join(capture.savedFiles!, "node_modules", name)),
        ).toBe(name.startsWith("busy") ? "busy package" : "local edits");
      }
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live("releases a large package with just one checkout name during Windows removal", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, source, input, service, worktree } = yield* packageRelease();
      const size = 512 * 1024 ** 2 + 1;
      yield* Effect.promise(() => NodeFSP.truncate(source, size));
      const capture = yield* queueWorktreeRelease(input);
      expect(capture.independentCopies).toBe(0);
      const release = (yield* service.runNow).entries[0];
      expect(release?.outcome, release?.reason).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
      const saved = NodePath.join(capture.savedFiles!, "node_modules", "package");
      expect((yield* Effect.promise(() => NodeFSP.lstat(saved))).size).toBe(size);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each([8, 127])("keeps linking when LINK_MAX is the generic value %i", (limit) =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, repo, input, store } = yield* packageRelease();
      for (let i = 2; i < limit; i++) yield* fs.link(store, NodePath.join(repo, String(i)));
      const capture = yield* queueWorktreeRelease(input).pipe(withLinkLimit(BigInt(limit)));
      expect(capture.independentCopies).toBe(0);
      expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(limit + 1);
    }),
  ),
);

it.live.each(["unchanged", "changed"] as const)(
  "rolls back only redundant independent package aliases after publication fails (%s)",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, input, ownershipStore, modules, store, worktree } = yield* packageRelease();
        yield* fs.link(store, NodePath.join(modules, "alias"));
        yield* fs.writeFileString(NodePath.join(modules, "other"), "linked");
        const previous = yield* ownershipStore.getWorkspace(worktree);
        let saved: string | undefined;
        yield* queueWorktreeRelease(input).pipe(
          withLinkLimit(4n),
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            queueRelease: ({ request }) =>
              Effect.gen(function* () {
                saved = request.savedFiles;
                if (kind === "changed")
                  yield* fs.writeFileString(store, "later edits").pipe(Effect.orDie);
                return yield* new WorktreeOwnershipError({
                  operation: "queueRelease",
                  detail: "simulated publication failure",
                });
              }),
          }),
          Effect.flip,
        );
        expect(saved).toBeDefined();
        expect((yield* ownershipStore.getWorkspace(worktree))?.requestJson).toBe(
          previous?.requestJson,
        );
        expect(yield* fs.exists(saved!)).toBe(kind === "changed");
        if (kind === "changed") {
          expect(yield* fs.readFileString(NodePath.join(saved!, "node_modules", "alias"))).toBe(
            "local edits",
          );
          expect(yield* fs.readFileString(store)).toBe("later edits");
        }
      }),
    ),
);

it.live.each(["last free link", "two names", "mid-capture EMLINK"] as const)(
  "keeps independent package backups through owner release and retry (%s)",
  (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* packageRelease();
        const { fs, modules, source, store, input, worktree } = fixture;
        const aliases = scenario === "last free link" ? 1 : 2;
        if (aliases === 2) {
          yield* fs.makeDirectory(NodePath.join(modules, "nested"));
          yield* fs.link(store, NodePath.join(modules, "nested", "second"));
        }
        let attempts = 0;
        const racing = scenario === "mid-capture EMLINK";
        const capture = queueWorktreeRelease(input).pipe(
          withLinkLimit(racing ? 10n : BigInt(aliases + 2), async (from, to) => {
            if (++attempts === 2)
              throw Object.assign(new Error("concurrent install"), { code: "EMLINK" });
            await NodeFSP.link(from, to);
          }),
        );
        const first = yield* capture;
        expect(attempts).toBe(racing ? 2 : 0);
        expect(first.independentCopies).toBe(1);
        const saved = NodePath.join(first.savedFiles!, "node_modules", "package");
        expect((yield* Effect.promise(() => NodeFSP.lstat(saved))).nlink).toBe(aliases);
        expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(aliases + 1);
        fixture.setOpenSessionCwd(worktree);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(
          /session is still open/i,
        );
        fixture.setOpenSessionCwd(null);
        yield* fs.writeFileString(store, "later edits");
        const held = (yield* fixture.service.runNow).entries[0];
        expect(held?.outcome).toBe("kept");
        expect(held?.reason).not.toContain(worktree);
        expect(held?.reason).toContain("--save-ignored");
        expect(yield* fs.readFileString(source)).toBe("later edits");
        expect(yield* fs.readFileString(saved)).toBe("local edits");
        const retry = yield* queueWorktreeRelease(input).pipe(withLinkLimit(3n));
        const removed = (yield* fixture.service.runNow).entries[0];
        expect(removed?.outcome, removed?.reason).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.readFileString(saved)).toBe("local edits");
        const recovered = NodePath.join(fixture.repo, "restored");
        yield* fs.copy(NodePath.join(retry.savedFiles!, "node_modules"), recovered);
        expect(yield* fs.readFileString(NodePath.join(recovered, "package"))).toBe("later edits");
        if (aliases === 2)
          expect(yield* fs.readFileString(NodePath.join(recovered, "nested", "second"))).toBe(
            "later edits",
          );
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "rechecks a retained package's provenance after its source is gone",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { input, ownershipStore, worktree, fs, source } = yield* packageRelease();
        const { savedFiles } = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
        const row = yield* ownershipStore.getWorkspace(worktree);
        const request = yield* decodeReleaseRequest(row!.requestJson!);
        const [copy] = request.savedCopiesV1!;
        expect(copy!.provenance).toMatch(/^[a-f0-9]{64}$/);
        yield* fs.remove(source);
        const verify = (provenance: string) =>
          verifyCopies(
            worktree,
            savedFiles!,
            [{ ...copy!, provenance }],
            AbortSignal.timeout(10000),
            () => false,
          );
        yield* Effect.promise(() => verify(copy!.provenance!));
        yield* Effect.promise(() =>
          expect(verify("0".repeat(64))).rejects.toMatchObject({
            relativePath: copy!.names[0],
            onSavedCopy: true,
            cause: { safeReason: "file provenance changed" },
          }),
        );
      }),
    ),
);

it.live("rolls back a failed package capture without replacing the prior owner request", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, worktree, input, ownershipStore, modules, store } = yield* packageRelease();
      yield* fs.link(store, NodePath.join(modules, "alias"));
      const previous = yield* ownershipStore.getWorkspace(worktree);
      let linked = false;
      const failure = yield* queueWorktreeRelease(input).pipe(
        withLinkLimit(10n, async (from, to) => {
          if (linked) throw Object.assign(new Error(String(from)), { code: "ENOSPC" });
          await NodeFSP.link(from, to);
          linked = true;
        }),
        Effect.flip,
      );
      expect(failure.message).toMatch(/disk space.*--save-ignored/);
      expect(failure.message).not.toContain(worktree);
      expect((yield* ownershipStore.getWorkspace(worktree))?.requestJson).toBe(
        previous?.requestJson,
      );
      expect(yield* ownershipStore.listBackups()).toEqual([]);
      expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(3);
      expect(yield* fs.readFileString(store)).toBe("local edits");
    }),
  ),
);

it.live("keeps the previous request when package backup is interrupted", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, worktree, input, ownershipStore, source } = yield* packageRelease();
      const previous = yield* ownershipStore.getWorkspace(worktree);
      const start = Promise.withResolvers<void>();
      const saving = yield* queueWorktreeRelease(input).pipe(
        Effect.provideService(BackupLinks, {
          link: NodeFSP.link,
          limit: async (_, signal) => {
            start.resolve();
            return new Promise<bigint>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        }),
        Effect.forkChild,
      );
      yield* Effect.promise(() => start.promise);
      yield* Fiber.interrupt(saving);
      expect((yield* ownershipStore.getWorkspace(worktree))?.requestJson).toBe(
        previous?.requestJson,
      );
      expect(yield* ownershipStore.listBackups()).toEqual([]);
      expect(yield* fs.readFileString(source)).toBe("local edits");
    }),
  ),
);

it.live("rechecks copied bytes even when size and modification time match", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* packageRelease();
      const { input, store, fs, source } = fixture;
      const time = 1700000000;
      yield* Effect.promise(() => NodeFSP.utimes(store, time, time));
      const result = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
      const saved = NodePath.join(result.savedFiles!, "node_modules", "package");
      yield* fs.writeFileString(saved, "other edits");
      yield* Effect.promise(() => NodeFSP.utimes(saved, time, time));
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      expect(yield* fs.readFileString(source)).toBe("local edits");
    }),
  ),
);

it.live.skipIf(!isLinuxHost && !isWindowsHost)(
  "keeps a copied package while a writer holds an external alias",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* packageRelease();
        yield* queueWorktreeRelease(fixture.input).pipe(withLinkLimit(2n));
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* fixture.fs.open(fixture.store, { flag: "r+" });
            expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
            expect(yield* fixture.fs.exists(fixture.source)).toBe(true);
          }),
        );
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
      }),
    ),
);

it.live.skipIf(isWindowsHost)("preserves permissions and holds a changed package mode", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* packageRelease();
      const { input, source, fs } = fixture;
      yield* fs.chmod(source, 0o750);
      const result = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
      const saved = NodePath.join(result.savedFiles!, "node_modules", "package");
      expect((yield* fs.stat(saved)).mode & 0o777).toBe(0o750);
      yield* fs.chmod(source, 0o700);
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      expect((yield* fs.stat(source)).mode & 0o777).toBe(0o700);
    }),
  ),
);

it.live.skipIf(!symlinksSupported)("refuses a symlink substituted for a package backup", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* packageRelease();
      const { input, store, fs, source } = fixture;
      const result = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
      const saved = NodePath.join(result.savedFiles!, "node_modules", "package");
      yield* fs.remove(saved);
      yield* fs.symlink(store, saved);
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      expect(yield* fs.readFileString(source)).toBe("local edits");
    }),
  ),
);

it.live.skipIf(!isLinuxHost || NodeFS.statfsSync(NodeOS.tmpdir()).type !== 0xef53)(
  "releases a package at the ext4 hard-link limit and restores independent aliases",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* packageRelease();
        const { fs, modules, store, repo, input } = fixture;
        yield* fs.link(store, NodePath.join(modules, "alias"));
        const links = yield* fs.makeTempDirectoryScoped({ directory: repo });
        const ceiling = 65_000;
        yield* Effect.sync(() => {
          for (let i = 3; i < ceiling; i++) NodeFS.linkSync(store, NodePath.join(links, String(i)));
        });
        yield* Effect.promise(() =>
          expect(NodeFSP.link(store, NodePath.join(links, "more"))).rejects.toMatchObject({
            code: "EMLINK",
          }),
        );
        const result = yield* queueWorktreeRelease(input);
        const backup = NodePath.join(result.savedFiles!, "node_modules");
        const saved = NodePath.join(backup, "package");
        const copy = yield* Effect.promise(() => NodeFSP.lstat(saved, { bigint: true }));
        expect(copy.nlink).toBe(2n);
        expect(result.savedAllocatedBytes).toBe(Number(copy.blocks * 512n));
        expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(ceiling);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
        yield* fs.writeFileString(store, "store changed");
        const restored = NodePath.join(repo, "recovered");
        yield* fs.copy(backup, restored);
        for (const name of ["package", "alias"])
          expect(yield* fs.readFileString(NodePath.join(restored, name))).toBe("local edits");
      }),
    ),
);

describe.skipIf(isWindowsHost)("physical links in ignored dependency trees", () => {
  it.live("preserves directory, file, dangling and external symlinks and holds a replacement", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("delivered");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const modules = NodePath.join(fixture.worktree, "node_modules");
        yield* fixture.fs.makeDirectory(modules);
        const external = NodePath.join(fixture.repo, "external-file");
        yield* fixture.fs.writeFileString(external, "outside");
        const targets = ["../vendor", "../tracked.txt", "../absent", external];
        for (let i = 0; i < 1024; i++)
          yield* fixture.fs.symlink(
            targets[i % targets.length]!,
            NodePath.join(modules, String(i)),
          );
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        };
        yield* queueWorktreeRelease(input);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(/local data/i);
        const { savedFiles } = yield* queueWorktreeRelease({ ...input, saveIgnored: true });
        for (const [i, target] of targets.entries()) {
          const saved = NodePath.join(savedFiles!, "node_modules", String(i));
          const original = yield* Effect.promise(() =>
            NodeFSP.lstat(NodePath.join(modules, String(i)), { bigint: true }),
          );
          const copy = yield* Effect.promise(() => NodeFSP.lstat(saved, { bigint: true }));
          expect([copy.isSymbolicLink(), copy.dev, copy.ino]).toEqual([
            true,
            original.dev,
            original.ino,
          ]);
          expect(yield* fixture.fs.readLink(saved)).toBe(target);
        }
        const replaced = NodePath.join(modules, "0");
        yield* fixture.fs.remove(replaced);
        yield* fixture.fs.symlink(targets[0]!, replaced);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(/changed or lack/);
        yield* fixture.fs.remove(replaced);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fixture.fs.readFileString(external)).toBe("outside");
      }),
    ),
  );
});

it.live("disposes partial capture after a sibling directory fails inspection", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      const modules = NodePath.join(fixture.worktree, "node_modules");
      const nested = NodePath.join(modules, "local", ".git");
      yield* fixture.fs.makeDirectory(nested, { recursive: true });
      for (let i = 0; i < 128; i++)
        yield* fixture.fs.writeFileString(NodePath.join(modules, String(i)), "installed");
      const result = yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: "owner",
        runId: "run",
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
        saveIgnored: true,
      }).pipe(Effect.flip);
      expect(result.message).toMatch(/nested repositor.*--save-ignored/i);
      expect(result.message).not.toContain(fixture.worktree);
      expect(result.message).not.toContain(fixture.config.stateDir);
      expect(
        yield* fixture.fs.readDirectory(
          NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY),
        ),
      ).toEqual([]);
      expect(yield* fixture.fs.readFileString(NodePath.join(modules, "0"))).toBe("installed");
      expect(yield* fixture.fs.exists(nested)).toBe(true);
    }),
  ),
);

it.live(
  "nested repository refuses --save-ignored and holds --no-save-ignored until removed, then cleanup removes the worktree",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("delivered");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const devRepo = NodePath.join(
          fixture.worktree,
          ".t3",
          "provider-homes",
          "codex",
          ".tmp",
          "plugins",
        );
        yield* fixture.fs.writeFileString(
          NodePath.join(fixture.repo, ".git/info/exclude"),
          ".t3/\n",
        );
        yield* fixture.fs.makeDirectory(NodePath.join(devRepo, ".git"), { recursive: true });
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        };
        const refusal = yield* queueWorktreeRelease({ ...input, saveIgnored: true }).pipe(
          Effect.flip,
        );
        expect(refusal.message).toContain(".t3/provider-homes/codex/.tmp/plugins");
        expect(refusal.message).toMatch(/nested repository/i);

        // Retrying without --save-ignored while the nested repository remains still holds cleanup.
        yield* queueWorktreeRelease(input);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);

        // Clearing the named regenerable dev folder lets ordinary release remove the worktree.
        yield* fixture.fs.remove(NodePath.join(fixture.worktree, ".t3"), { recursive: true });
        yield* queueWorktreeRelease(input);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
);

it.live.each(["redundant", "unique", "published"] as const)(
  "disposes only unpublished redundant backup links after a %s staging failure",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        const source = NodePath.join(fixture.worktree, ".env");
        yield* fixture.fs.writeFileString(source, "accepted");
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: "owner",
          runId: "run",
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
          saveIgnored: true,
        };
        const accepted = yield* queueWorktreeRelease(input);
        yield* fixture.fs.remove(source);
        yield* fixture.fs.writeFileString(source, "second");
        const second = yield* queueWorktreeRelease(input).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...fixture.ownershipStore,
            queueRelease: (queueInput) =>
              Effect.gen(function* () {
                if (kind === "published")
                  return yield* fixture.ownershipStore.queueRelease(queueInput);
                if (kind === "unique") yield* fixture.fs.remove(source);
                return yield* new WorktreeOwnershipError({
                  operation: "queueRelease",
                  worktreePath: queueInput.request.worktreePath,
                  detail: "simulated staging failure",
                });
              }),
          }),
          Effect.result,
        );
        expect(second._tag).toBe(kind === "published" ? "Success" : "Failure");
        expect(yield* fixture.fs.readFileString(NodePath.join(accepted.savedFiles!, ".env"))).toBe(
          "accepted",
        );
        const dir = NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
        const names = yield* fixture.fs.readDirectory(dir);
        const acceptedName = NodePath.basename(accepted.savedFiles!);
        const backups = names.filter(
          (name) => name.startsWith("saved-") && !name.endsWith(".json"),
        );
        const other = backups.filter((name) => name !== acceptedName);
        expect(other).toHaveLength(kind === "redundant" ? 0 : 1);
        expect(names.filter((name) => name.endsWith(".json"))).toEqual([]);
        if (other.length)
          expect(yield* fixture.fs.readFileString(NodePath.join(dir, other[0]!, ".env"))).toBe(
            "second",
          );
        const row = yield* fixture.ownershipStore.getWorkspace(fixture.worktree);
        expect(JSON.parse(row!.requestJson!).savedFiles).toBe(
          kind === "published" ? NodePath.join(dir, other[0]!) : accepted.savedFiles,
        );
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

const withLockedWindowsFile = <A, E, R>(target: string, whileLocked: Effect.Effect<A, E, R>) =>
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

const removeLockedWindowsFile = (
  fs: FileSystem.FileSystem,
  target: string,
  options?: Parameters<FileSystem.FileSystem["remove"]>[1],
) => withLockedWindowsFile(target, fs.remove(target, options));

/** Leaves a file in the checkout's Git metadata that cannot be deleted, as after `git fetch` as root in a container. */
const addUndeletableMetadata = Effect.fnUntraced(function* (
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

describe("owned setup output", () => {
  const scenarios = [
    "standard setup only",
    "idle dependencies removed after queueing",
    "idle dependencies removed after saving a build cache",
    "a locked installed file during release",
    "an added dependency file",
    "an edited dependency file",
    "a replaced done marker",
    "a changed proof",
    "a legacy done marker",
    "a real dotenv file",
    "a missing dotenv source",
    "a retargeted dependency symlink",
    "a dependency added during setup",
    "a dirty install input",
    "a dead setup owner",
    "a reused setup owner pid",
    "an unpublished success marker",
    "a prior proof without dependencies",
    "an unknown proof directory with saved ignored files",
    "an external junction",
    "a private file stream",
    "a private directory stream",
    "unverifiable staged setup output",
    "a failed private install",
    "an in-place failure after stage inspection",
    "a completed setup with a leftover stage",
    "a custom dependency ACL",
    "an existing stage junction",
    "a tracked stream on repeat",
    "a crashed setup publication",
    "a staged pnpmfile outside the checkout",
    "a dirty lock on repeat",
    "a dirty manifest on repeat",
    "an ignored override on repeat",
    "a committed lock change",
    "two in-place reruns",
    "an interrupted install followed by two reruns",
    "an unrelated source edit on repeat",
    "a build cache added after setup",
    "a hangup during install",
    "a setup with no time left for its proof",
    "a pnpm store that setup cannot find",
  ] as const;
  const checkSetups = <E>(
    title: string,
    run: (
      scenario: (typeof scenarios)[number],
      windowsRemoval?: boolean,
    ) => Effect.Effect<void, E, Scope.Scope>,
  ) => {
    const windowsOnly = [
      "an external junction",
      "a private file stream",
      "a private directory stream",
      "unverifiable staged setup output",
      "a failed private install",
      "an in-place failure after stage inspection",
      "a completed setup with a leftover stage",
      "a custom dependency ACL",
      "an existing stage junction",
      "a tracked stream on repeat",
      "a crashed setup publication",
      "a staged pnpmfile outside the checkout",
      "a dirty lock on repeat",
      "a dirty manifest on repeat",
      "an ignored override on repeat",
      "a committed lock change",
      "two in-place reruns",
      "an interrupted install followed by two reruns",
      "an unrelated source edit on repeat",
      "a setup with no time left for its proof",
    ];
    const windowsWithPosix = [
      "standard setup only",
      "idle dependencies removed after queueing",
      "idle dependencies removed after saving a build cache",
      "a locked installed file during release",
      "an edited dependency file",
      "a dirty install input",
      "a build cache added after setup",
      "a reused setup owner pid",
    ];
    describe.skipIf(isWindowsHost)("POSIX", () => {
      it.live.each(scenarios.filter((name) => !windowsOnly.includes(name)))(title, (name) =>
        run(name),
      );
      it.live("also exercises Windows removal after idle cleanup of a saved build cache", () =>
        run("idle dependencies removed after saving a build cache", true),
      );
    });
    describe.runIf(isWindowsHost)("Windows", () => {
      it.live.each(
        scenarios.filter((name) => windowsOnly.includes(name) || windowsWithPosix.includes(name)),
      )(title, (name) => run(name));
    });
  };

  checkSetups(
    "releases an ordinary completed worktree only with unchanged setup output (%s)",
    (scenario, windowsRemoval) =>
      runCleanupTest(
        Effect.gen(function* () {
          const localFs = yield* FileSystem.FileSystem;
          let stage = "";
          let markerRemoved = false;
          let injectLocked = scenario === "a locked installed file during release";
          const fixture = yield* cleanupFixture(undefined, true).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...localFs,
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    injectLocked &&
                    target === NodePath.join(stage, "node_modules/shared-dependency.js")
                  ) {
                    markerRemoved = !(yield* localFs.exists(
                      NodePath.join(stage, ".t3/setup-done"),
                    ));
                    if (isWindowsHost)
                      return yield* removeLockedWindowsFile(localFs, target, options);
                    return yield* localFs.remove(NodePath.join(target, "locked"));
                  }
                  yield* localFs.remove(target, options);
                }),
            }),
          );
          fixture.disable();
          const { fs, repo, command } = fixture;
          const worktree = yield* fs.realPath(fixture.worktree);
          stage = windowsRemovalStage(worktree);
          yield* fs.writeFileString(
            NodePath.join(repo, ".gitignore"),
            ".env\n.npmrc\nnode_modules/\n.t3/\n",
          );
          yield* fs.makeDirectory(NodePath.join(repo, "scripts/lib"), { recursive: true });
          yield* fs.makeDirectory(NodePath.join(repo, "packages/shared/src"), { recursive: true });
          yield* fs.makeDirectory(NodePath.join(repo, "apps/server"), { recursive: true });
          yield* fs.writeFileString(NodePath.join(repo, "apps/server/package.json"), "{}");
          yield* fs.writeFileString(
            NodePath.join(repo, "apps/server/local-source.txt"),
            "linked package source",
          );
          yield* fs.writeFileString(
            NodePath.join(repo, "pnpm-workspace.yaml"),
            "packages:\n  - apps/*\n",
          );
          yield* fs.writeFileString(NodePath.join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
          for (const file of [
            "t3.json",
            "scripts/setup-worktree.ts",
            "scripts/lib/install-worktree-dependencies.ts",
            "scripts/lib/check-error.ts",
            "scripts/lib/pnpm-store-links.ts",
            "scripts/lib/worktree-setup-progress.ts",
            "scripts/lib/worktree-setup-proof.ts",
            "scripts/lib/worktree-identity.ts",
            "scripts/lib/posix-worktree-metadata.ts",
            "scripts/lib/windows-worktree-files.ts",
            "packages/shared/src/processProbe.ts",
            "packages/shared/src/processStartTime.ts",
            "packages/shared/src/windowsSystem.ts",
          ]) {
            yield* fs.copyFile(
              NodePath.resolve(import.meta.dirname, "../../../", file),
              NodePath.join(repo, file),
            );
          }
          yield* command(repo, ["add", "."]);
          yield* command(repo, ["commit", "-m", "Configure standard setup"]);
          yield* command(worktree, ["merge", "--ff-only", "main"]);
          const mainEnv = NodePath.join(repo, ".env");
          const worktreeEnv = NodePath.join(worktree, ".env");
          const sentinel = NodePath.join(repo, "sentinel.txt");
          const existingStage = scenario === "an existing stage junction";
          if (existingStage) {
            yield* fs.writeFileString(sentinel, "keep");
            yield* fs.makeDirectory(NodePath.join(worktree, ".t3"));
            yield* Effect.promise(() =>
              NodeFSP.symlink(repo, NodePath.join(worktree, ".t3/setup-stage"), "junction"),
            );
          }
          if (!isWindowsHost) yield* fs.writeFileString(mainEnv, "example-main-value");
          if (scenario === "a real dotenv file")
            yield* fs.writeFileString(worktreeEnv, "local-value");
          if (scenario === "a dirty install input" || scenario === "two in-place reruns")
            yield* fs.writeFileString(
              NodePath.join(worktree, ".pnpmfile.cjs"),
              "use live checkout",
            );
          const fixturePackageManager = yield* fs.makeTempDirectoryScoped({ prefix: "setup-vp-" });
          yield* fs.writeFileString(
            NodePath.join(fixturePackageManager, "install.mjs"),
            String.raw`import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
if (process.env.T3_TEST_REJECT_INSTALL) throw new Error("unexpected repeat install");
if (process.env.T3_TEST_HANG_INSTALL) {
  // Ends with its pipe, so it outlives neither the test nor a setup that exited before it connected.
  const pipe = net.connect(process.env.T3_TEST_HANG_INSTALL, () => pipe.write(String(process.pid)));
  pipe.on("error", () => {});
  pipe.on("close", () => process.exit(1));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
const inWindowsStage = process.platform === "win32" && process.cwd().includes(path.sep + "setup-stage" + path.sep);
fs.appendFileSync(process.env.T3_TEST_INSTALL_LOG, (inWindowsStage ? "stage" : "install") + "\n");
if (!inWindowsStage && process.env.T3_TEST_FAIL_FALLBACK) throw new Error("failed fallback");
if (inWindowsStage && process.env.T3_TEST_SETUP_PID) {
  fs.writeFileSync("owner-sentinel.txt", "keep");
  process.kill(Number(process.env.T3_TEST_SETUP_PID), "SIGKILL");
  process.exit(1);
}
const withWindowsAliases = (value) =>
  inWindowsStage ? value[0].toLowerCase() + value.slice(1).split(path.sep).join("/") : value;
fs.mkdirSync("node_modules/.pnpm/example/node_modules/example", { recursive: true });
fs.mkdirSync("apps/server/node_modules", { recursive: true });
fs.writeFileSync("apps/server/node_modules/helper.js", "module");
if (!fs.existsSync("apps/server/node_modules/hardlinked.txt")) {
  fs.linkSync("apps/server/local-source.txt", "apps/server/node_modules/hardlinked.txt");
}
if (process.env.T3_TEST_CONCURRENT_WORKTREE) {
  const added = path.join(process.env.T3_TEST_CONCURRENT_WORKTREE, "apps/server/node_modules");
  fs.mkdirSync(added, { recursive: true });
  fs.writeFileSync(path.join(added, "local.js"), "added during setup");
}

fs.writeFileSync("node_modules/.pnpm/example/node_modules/example/index.js", "module");
fs.writeFileSync("node_modules/shared-dependency.js", "other installed module");
fs.mkdirSync("node_modules/.pnpm/copied@1.0.0/node_modules/copied", { recursive: true });
fs.writeFileSync("node_modules/.pnpm/copied@1.0.0/node_modules/copied/package.json", "{}");

if (!fs.existsSync("node_modules/example")) {
  const target = ".pnpm/example/node_modules/example";
  fs.symlinkSync(process.platform === "win32" ? withWindowsAliases(path.resolve("node_modules", target)) : target,
    "node_modules/example", process.platform === "win32" ? "junction" : "dir");
}
if (process.env.T3_TEST_STORE && !fs.existsSync("node_modules/shared.js")) {
  fs.linkSync(path.join(process.env.T3_TEST_STORE, "shared.js"), "node_modules/shared.js");
}
if (process.env.T3_TEST_STAGE_STREAM && inWindowsStage) {
  fs.writeFileSync("node_modules/.pnpm/example/node_modules/example/index.js:private", "keep");
  fs.symlinkSync(process.env.T3_TEST_VP, "node_modules/outside", "junction");
  if (process.env.T3_TEST_FAIL_STAGE) throw new Error("failed private install");
}
// pnpm writes the paths of its records and command shims in full on Windows only.
const cwd = process.cwd();
const windows = process.platform === "win32";
// Without work, or with another modulesDir, pnpm leaves the record of an earlier install as it is.
if (!process.env.T3_TEST_KEEP_RECORD) fs.writeFileSync("node_modules/.modules.yaml", JSON.stringify({
  // A storeDir setting can read a variable that only the install gets.
  storeDir: process.env.T3CODE_WORKTREE_PATH && process.env.T3_TEST_STORE_DIR,
  virtualStoreDir: windows ? path.join(cwd, "node_modules/.pnpm") : ".pnpm",
}));
if (windows) {
  const slashed = cwd.split(path.sep).join("/");
  const mounted = "/mnt/" + slashed[0].toLowerCase() + slashed.slice(2);
  for (const folder of ["node_modules/.bin", "apps/server/node_modules/.bin"]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "example.ps1"), [cwd, slashed, mounted].join("\n"));
  }
}
fs.writeFileSync("node_modules/.pnpm-workspace-state-v1.json", JSON.stringify({
  projects: { [withWindowsAliases(cwd)]: {}, [withWindowsAliases(path.join(cwd, "apps/server"))]: {} },
  pnpmfiles: [
    inWindowsStage && process.env.T3_TEST_OUTSIDE_PNPMFILE ||
    withWindowsAliases(path.join(cwd, ".pnpmfile.cjs"))
  ],
}));
if (fs.existsSync(".pnpmfile.cjs")) {
  fs.copyFileSync(".pnpmfile.cjs", "node_modules/seen-input.cjs");
}
fs.writeFileSync("node_modules/seen-inputs.json", JSON.stringify(Object.fromEntries(
  ["pnpm-lock.yaml", "pnpm-workspace.yaml", "apps/server/package.json", ".npmrc"]
    .filter((name) => fs.existsSync(name))
    .map((name) => [name, fs.readFileSync(name, "utf8")])
)));
`,
          );
          for (const [name, body] of [
            ["vp", '#!/bin/sh\nexec "$T3_TEST_NODE" "$T3_TEST_VP/install.mjs"\n'],
            ["vp.cmd", '@"%T3_TEST_NODE%" "%T3_TEST_VP%\\install.mjs"\r\n'],
          ] as const) {
            yield* fs.writeFileString(NodePath.join(fixturePackageManager, name), body, {
              mode: 0o755,
            });
          }
          yield* fs.writeFileString(NodePath.join(fixturePackageManager, "shared.js"), "shared");
          const race = scenario === "a dependency added during setup";
          const failFallback = scenario === "an in-place failure after stage inspection";
          const failStage = scenario === "a failed private install";
          const stageStream =
            scenario === "unverifiable staged setup output" || failFallback || failStage;
          const outsidePnpmfile = scenario === "a staged pnpmfile outside the checkout";
          const outsideConfig = NodePath.join(fixturePackageManager, "outside.cjs");
          const installLog = NodePath.join(fixturePackageManager, "install.log");
          const missingStore = scenario === "a pnpm store that setup cannot find";
          if (outsidePnpmfile) yield* fs.writeFileString(outsideConfig, "preserve");
          const hostEnvEntries = Object.entries(process.env);
          const hostPath =
            hostEnvEntries.find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
          const env = {
            ...Object.fromEntries(hostEnvEntries.filter(([name]) => name.toUpperCase() !== "PATH")),
            T3_TEST_CONCURRENT_WORKTREE: race ? worktree : "",
            T3_TEST_NODE: process.execPath,
            T3_TEST_INSTALL_LOG: installLog,
            T3_TEST_OUTSIDE_PNPMFILE: outsidePnpmfile ? outsideConfig : "",
            T3_TEST_STAGE_STREAM: stageStream ? "1" : "",
            T3_TEST_FAIL_STAGE: failStage ? "1" : "",
            T3_TEST_FAIL_FALLBACK: failFallback ? "1" : "",
            T3_TEST_HANG_INSTALL: "",
            T3_TEST_KEEP_RECORD: "",
            T3_TEST_VP: fixturePackageManager,
            T3_TEST_STORE: isWindowsHost ? fixturePackageManager : "",
            T3_TEST_STORE_DIR: missingStore
              ? NodePath.join(fixturePackageManager, "removed-store")
              : fixturePackageManager,
            T3CODE_PROJECT_ROOT: repo,
            PATH: fixturePackageManager + NodePath.delimiter + hostPath,
          };
          const setupCommand =
            (
              JSON.parse(yield* fs.readFileString(NodePath.join(worktree, "t3.json"))) as {
                scripts: Array<{ command: string; runOnWorktreeCreate?: boolean }>;
              }
            ).scripts.find((script) => script.runOnWorktreeCreate)?.command ?? "";
          expect(setupCommand).toBe("node scripts/setup-worktree.ts");
          const attempts = {
            interrupt: "process.env.T3_TEST_SETUP_PID = String(process.pid);",
            late: "const now = performance.now.bind(performance); performance.now = () => now() + 25 * 60_000;",
            // Hangs up right after the store got its last file, before setup waits for anything again.
            hangup: `const fs = process.getBuiltinModule("node:fs");
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (from.includes("worktree-setup-")) process.kill(process.pid, "SIGHUP");
};
process.getBuiltinModule("node:module").syncBuiltinESMExports();`,
            unreadable: `const fs = process.getBuiltinModule("node:fs");
const lstat = fs.lstatSync;
let failed = false;
fs.lstatSync = (path, options) => {
  if (failed || !String(path).endsWith(".modules.yaml")) return lstat(path, options);
  failed = true;
  throw new Error("EIO: i/o error, lstat .modules.yaml");
};
process.getBuiltinModule("node:module").syncBuiltinESMExports();`,
          };
          const runSetup = (repeat = false, cwd = worktree, attempt?: keyof typeof attempts) =>
            Effect.promise(
              () =>
                new Promise<{ success: boolean; output: string }>((resolve) => {
                  NodeChildProcess.execFile(
                    process.execPath,
                    attempt
                      ? [
                          "--input-type=module",
                          "-e",
                          `${attempts[attempt]} await import("./scripts/setup-worktree.ts");`,
                        ]
                      : setupCommand.split(" ").slice(1),
                    {
                      cwd,
                      env: {
                        ...env,
                        T3_TEST_REJECT_INSTALL: repeat ? "1" : "",
                      },
                    },
                    (error, stdout, stderr) =>
                      resolve({ success: !error, output: stdout + stderr }),
                  );
                }),
            );
          if (scenario === "a dead setup owner") {
            const child = yield* Effect.acquireRelease(
              Effect.promise(
                () =>
                  new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
                    const running = NodeChildProcess.spawn(
                      process.execPath,
                      [
                        "-e",
                        `
                  const fs = require("node:fs");
                  fs.mkdirSync(".t3", { recursive: true });
                  fs.mkdirSync(".t3/setup-owner-" + process.pid, { mode: 0o700 });
                  fs.writeFileSync(".t3/setup-running", process.pid + "\\n");
                  console.log("ready");
                  process.stdin.resume();
                `,
                      ],
                      { cwd: worktree, stdio: ["pipe", "pipe", "inherit"] },
                    );
                    running.stdout.once("data", () => resolve(running));
                    running.once("error", reject);
                    running.once("exit", () =>
                      reject(new Error("Setup owner quit before it was ready")),
                    );
                  }),
              ),
              (running) =>
                Effect.sync(() => {
                  running.stdin?.end();
                }),
            );
            const blocked = yield* runSetup();
            expect(blocked.success).toBe(false);
            expect(blocked.output).toContain("Another worktree setup");
            const claim = NodePath.join(worktree, ".t3", `setup-owner-${child.pid}`);
            expect(blocked.output).toContain(claim);
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  child.once("exit", () => resolve());
                  child.kill("SIGKILL");
                }),
            );
            const proof = NodePath.join(claim, "proof");
            const unknown = NodePath.join(claim, "unknown");
            yield* fs.writeFileString(proof, "pending publication");
            yield* fs.writeFileString(unknown, "keep");
            const refused = yield* runSetup();
            expect(refused.success).toBe(false);
            expect(refused.output).toContain(unknown);
            expect(yield* fs.readFileString(proof)).toBe("pending publication");
            expect(yield* fs.readFileString(unknown)).toBe("keep");
            yield* fs.remove(unknown);
          }
          if (scenario === "a reused setup owner pid") {
            // This live process stands for one that took the pid after the dead owner wrote.
            const claim = NodePath.join(worktree, ".t3", `setup-owner-${process.pid}`);
            const running = NodePath.join(worktree, ".t3/setup-running");
            yield* fs.makeDirectory(claim, { recursive: true });
            yield* fs.chmod(claim, 0o700);
            yield* fs.writeFileString(running, `${process.pid}\n`);
            const written = 946_684_800; // 2000-01-01, before this process started
            yield* Effect.promise(async () => {
              await NodeFSP.utimes(claim, written, written);
              await NodeFSP.utimes(running, written, written);
            });
          }
          const done = NodePath.join(worktree, ".t3/setup-done");
          const failed = NodePath.join(worktree, ".t3/setup-failed");
          const proof = (yield* command(worktree, [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "t3-setup-proof-v1",
          ])).stdout.trim();
          const interruptedInstall = scenario === "an interrupted install followed by two reruns";
          const preservedStage = NodePath.join(worktree, ".t3/setup-stage/repo/owner-sentinel.txt");
          const claimStream = NodePath.join(worktree, ".t3/setup-owner-2147483647:private");
          let deadClaim: string | undefined;
          if (interruptedInstall) {
            const interrupted = yield* runSetup(false, worktree, "interrupt");
            expect(interrupted.success).toBe(false);
            expect(yield* fs.readFileString(preservedStage)).toBe("keep");
            expect(yield* fs.exists(done)).toBe(false);
            expect(yield* fs.exists(proof)).toBe(false);
            const pid = (yield* fs.readFileString(
              NodePath.join(worktree, ".t3/setup-running"),
            )).trim();
            deadClaim = NodePath.join(worktree, ".t3", "setup-owner-" + pid);
            expect(yield* fs.exists(deadClaim)).toBe(true);
            yield* fs.makeDirectory(NodePath.join(worktree, ".t3/setup-owner-2147483647"));
            yield* Effect.promise(() => NodeFSP.writeFile(claimStream, "preserve"));
          }
          if (scenario === "a hangup during install") {
            // Its own process group stands for the terminal's foreground job, which closing the
            // terminal hangs up whole, as CodeShip does to a setup it stopped waiting for. The
            // pipe ends a surviving install itself, so cleanup does not need the setup to lead.
            const install = yield* processPipe;
            const running = yield* Effect.acquireRelease(
              Effect.sync(() =>
                NodeChildProcess.spawn(process.execPath, setupCommand.split(" ").slice(1), {
                  cwd: worktree,
                  detached: true,
                  env: { ...env, T3_TEST_HANG_INSTALL: install.path },
                  stdio: ["ignore", "pipe", "pipe"],
                }),
              ),
              // Ends a setup that ignored the hangup while it still leads its group.
              (child) => Effect.sync(() => ownProcessGroup(child, undefined).signal("SIGKILL")),
            );
            let output = "";
            const read = (chunk: Buffer) => (output += chunk.toString("utf8"));
            running.stdout.on("data", read);
            running.stderr.on("data", read);
            const closed = new Promise<number | null>((resolve, reject) => {
              running.once("error", reject);
              running.once("close", resolve);
            });
            yield* Effect.raceFirst(
              install.started,
              Effect.promise(() => closed).pipe(
                Effect.flatMap((code) =>
                  Effect.die(new Error(`Setup exited (${code}) before its install:\n${output}`)),
                ),
              ),
            );
            ownProcessGroup(running, undefined).signal("SIGHUP");
            const code = yield* Effect.promise(() => closed);
            yield* install.ended;
            expect(code, output).not.toBe(0);
            expect(output).toContain("Cancelled by SIGHUP.");
            expect(yield* fs.exists(done)).toBe(false);
          }
          // Installs under umask 077 filled both stores, so pnpm copies their packages into every worktree.
          // The main checkout names the store that this install does not use, and links a file of the other.
          const sharesStore =
            isLinuxHost &&
            (scenario === "standard setup only" ||
              scenario === "a hangup during install" ||
              scenario === "a dirty install input");
          const otherStore = NodePath.join(fixturePackageManager, "other-store");
          const linkedFile = NodePath.join(repo, "node_modules/private");
          // The store names a file by the SHA-512 of its content.
          const storedHash = Buffer.from(
            yield* Effect.promise(() =>
              crypto.subtle.digest("SHA-512", new TextEncoder().encode("package")),
            ),
          ).toString("hex");
          const storeEntries = (store: string) => {
            const files = NodePath.join(store, "files");
            const folder = NodePath.join(files, storedHash.slice(0, 2));
            return [files, folder, NodePath.join(folder, storedHash.slice(2))] as const;
          };
          if (sharesStore) {
            for (const store of [fixturePackageManager, otherStore]) {
              const [files, folder, file] = storeEntries(store);
              yield* fs.makeDirectory(folder, { recursive: true });
              yield* fs.writeFileString(file, "package", { mode: 0o600 });
              yield* fs.chmod(folder, 0o700);
              yield* fs.chmod(files, 0o700);
            }
            yield* fs.makeDirectory(NodePath.join(repo, "node_modules"), { recursive: true });
            yield* fs.writeFileString(
              NodePath.join(repo, "node_modules/.modules.yaml"),
              JSON.stringify({ storeDir: otherStore }),
            );
            yield* fs.link(storeEntries(fixturePackageManager)[2], linkedFile);
          }
          const opensStore = sharesStore && (process.umask() & 0o055) === 0;
          if (opensStore && scenario === "a hangup during install") {
            const stopped = yield* runSetup(false, worktree, "hangup");
            expect(stopped.success, stopped.output).toBe(false);
            expect(stopped.output).toContain("Cancelled by SIGHUP.");
            expect(yield* fs.exists(done)).toBe(false);
          }
          const noProofTime = scenario === "a setup with no time left for its proof";
          const setup = yield* runSetup(false, worktree, noProofTime ? "late" : undefined);
          expect(setup.success, setup.output).toBe(!race && !failFallback && !failStage);
          if (noProofTime) {
            expect(setup.output).toContain("The setup has no time left for this optional step.");
            expect(yield* fs.readFileString(installLog)).toBe("stage\n");
            expect(yield* fs.exists(NodePath.join(worktree, ".t3/setup-stage"))).toBe(false);
          }
          if (outsidePnpmfile)
            expect(setup.output).toContain(
              "The private install cannot be used: pnpm's workspace record names a pnpmfile outside the private copy.",
            );
          if (sharesStore) {
            const modesOf = (paths: readonly string[]) =>
              paths.map((path) => NodeFS.statSync(path).mode & 0o777);
            expect(modesOf(storeEntries(fixturePackageManager))).toEqual(
              opensStore ? [0o755, 0o755, 0o644] : [0o700, 0o700, 0o600],
            );
            expect(modesOf([...storeEntries(otherStore), linkedFile])).toEqual([
              0o700, 0o700, 0o600, 0o600,
            ]);
            if (opensStore && scenario === "standard setup only")
              expect(setup.output).toContain(
                `Let everyone read 3 private files and folders of the pnpm store ${fixturePackageManager}.`,
              );
            if (scenario === "a dirty install input") {
              // Nothing tells that this install used the store, or no time is left for it: setup succeeds.
              const [files] = storeEntries(fixturePackageManager);
              yield* fs.chmod(files, 0o700);
              for (const { attempt, keepRecord, says } of [
                { attempt: undefined, keepRecord: "1", says: "" },
                { attempt: "unreadable", keepRecord: "", says: "could not be checked: EIO" },
                { attempt: "late", keepRecord: "", says: "checked: The setup has no time left" },
              ] as const) {
                env.T3_TEST_KEEP_RECORD = keepRecord;
                const repeated = yield* runSetup(false, worktree, attempt);
                expect(repeated.success, repeated.output).toBe(true);
                if (opensStore) expect(repeated.output).toContain(says);
                expect(modesOf([files])).toEqual([0o700]);
              }
            }
          }
          if (
            scenario === "a build cache added after setup" &&
            isLinuxHost &&
            NodeFS.statfsSync(worktree).type === EXT_FILESYSTEM
          )
            expect(setup.output).toContain("1 of 1 checked packages are copies");
          if (missingStore) expect(setup.output).toContain("The pnpm store could not be checked: ");
          // Named steps come only from the running heartbeat, which keeps quiet steps inside the idle limit.
          if (scenario === "standard setup only")
            for (const step of [
              "Installing dependencies in a private copy",
              "Sealing the installed dependencies",
            ])
              expect(setup.output).toContain(`${step}.\n`);
          const setupStage = NodePath.join(worktree, ".t3/setup-stage");
          const leavePrivateClone = (terminal: string) =>
            Effect.gen(function* () {
              const copy = NodePath.join(setupStage, "repo");
              yield* command(worktree, ["clone", "--quiet", "--shared", "--", worktree, copy]);
              yield* command(copy, ["sparse-checkout", "set", "--no-cone", "/*", "!/.repos/"]);
              yield* command(copy, ["checkout", "--detach", "HEAD"]);
              if (failFallback) {
                const metadata = NodePath.join(copy, ".git");
                for (const name of yield* fs.readDirectory(metadata)) {
                  if (name !== "HEAD" && name !== "config")
                    yield* fs.remove(NodePath.join(metadata, name), { recursive: true });
                }
              }
              const modules = NodePath.join(copy, "node_modules");
              yield* fs.makeDirectory(modules);
              const dependency = NodePath.join(modules, "package.js");
              yield* fs.writeFileString(dependency, "installed");
              yield* fs.writeFileString(sentinel, "keep");
              yield* Effect.promise(() =>
                NodeFSP.symlink(repo, NodePath.join(modules, "outside"), "junction"),
              );
              yield* fs.writeFileString(terminal, yield* fs.readFileString(terminal));
              return dependency;
            });
          if (existingStage || interruptedInstall)
            expect(setup.output).toContain(
              NodePath.join(".t3", "setup-stage") + ". Attempting an in-place install.",
            );
          if (race) expect(setup.output).toContain("setup destinations changed");
          if (stageStream) {
            if (!failStage)
              expect(setup.output).toContain(
                "Windows worktree inspection failed (private-stream at repo/node_modules/.pnpm/example/node_modules/example/index.js)",
              );
            expect(setup.output).not.toContain("-EncodedCommand");
            expect(yield* fs.readFileString(installLog)).toBe(
              failStage ? "stage\n" : "stage\ninstall\n",
            );
            expect(yield* fs.exists(setupStage), setup.output).toBe(false);
            expect(
              yield* fs.readFileString(NodePath.join(fixturePackageManager, "shared.js")),
            ).toBe("shared");
            if (failStage) {
              expect(yield* fs.readFileString(failed)).toContain("failed private install");
              expect(yield* fs.exists(done)).toBe(false);
              return;
            }
            if (failFallback) {
              expect(yield* fs.readFileString(failed)).toContain("failed fallback");
              expect(yield* fs.exists(done)).toBe(false);
              yield* leavePrivateClone(failed);
              yield* command(worktree, ["commit", "--allow-empty", "-m", "Advance before retry"]);
              const retry = yield* runSetup();
              expect(retry.success).toBe(false);
              expect(yield* fs.readFileString(installLog)).toBe("stage\ninstall\nstage\ninstall\n");
              expect(yield* fs.exists(setupStage), retry.output).toBe(false);
              expect(yield* fs.readFileString(sentinel)).toBe("keep");
              return;
            }
          }
          expect(yield* fs.exists(done)).toBe(!race);
          const inPlace =
            existingStage ||
            outsidePnpmfile ||
            stageStream ||
            interruptedInstall ||
            scenario === "two in-place reruns" ||
            scenario === "a real dotenv file" ||
            scenario === "a dirty install input";
          expect(yield* fs.exists(proof)).toBe(
            !race && !noProofTime && (!inPlace || isWindowsHost),
          );
          const expectLocalReceipt = () =>
            Effect.gen(function* () {
              const receipt = JSON.parse(yield* fs.readFileString(proof));
              expect(receipt.inPlace).toBe(true);
              expect(yield* fs.readFileString(done)).toBe(receipt.marker);
              expect(yield* fs.exists(failed)).toBe(false);
            });
          if (isWindowsHost && inPlace) yield* expectLocalReceipt();
          if (!race) {
            const state = JSON.parse(
              yield* fs.readFileString(
                NodePath.join(worktree, "node_modules/.pnpm-workspace-state-v1.json"),
              ),
            );
            expect(Object.keys(state.projects)).toEqual([
              worktree,
              NodePath.join(worktree, "apps/server"),
            ]);
            expect(state.pnpmfiles).toEqual([NodePath.join(worktree, ".pnpmfile.cjs")]);
            const layout = JSON.parse(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/.modules.yaml")),
            );
            expect(layout.virtualStoreDir).toBe(
              isWindowsHost ? NodePath.join(worktree, "node_modules/.pnpm") : ".pnpm",
            );
          }
          if (!race && isWindowsHost) {
            const slashed = worktree.split(NodePath.sep).join("/");
            const mounted = `/mnt/${slashed[0]!.toLowerCase()}${slashed.slice(2)}`;
            for (const folder of ["node_modules/.bin", "apps/server/node_modules/.bin"])
              expect(yield* fs.readFileString(NodePath.join(worktree, folder, "example.ps1"))).toBe(
                [worktree, slashed, mounted].join("\n"),
              );
          }
          if (scenario === "a dirty install input")
            expect(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/seen-input.cjs")),
            ).toBe("use live checkout");
          if (!race && !isWindowsHost)
            expect(yield* fs.readFileString(worktreeEnv)).toBe(
              scenario === "a real dotenv file" ? "local-value" : "example-main-value",
            );
          const dependency = NodePath.join(
            worktree,
            "node_modules/.pnpm/example/node_modules/example",
          );
          const sibling = NodePath.join(NodePath.dirname(worktree), "other");
          const abandonedClaim = NodePath.join(worktree, ".t3/setup-owner-2147483647");
          const privateStream = NodePath.join(
            worktree,
            scenario === "a private directory stream"
              ? "node_modules:private"
              : scenario === "a tracked stream on repeat"
                ? "tracked.txt:Zone.Identifier"
                : "tracked.txt:private",
          );
          const dependencyAcl = (...args: string[]) =>
            Effect.promise(
              () =>
                new Promise<string>((resolve, reject) => {
                  NodeChildProcess.execFile(
                    NodePath.join(process.env.SystemRoot!, "System32", "icacls.exe"),
                    [NodePath.join(dependency, "index.js"), ...args],
                    { windowsHide: true },
                    (error, stdout) => {
                      if (error) reject(new Error(`Fixture ACL command failed (${error.code})`));
                      else resolve(stdout);
                    },
                  );
                }),
            );
          let customAcl: string | undefined;
          let refreshedInputs = false;
          switch (scenario) {
            case "a completed setup with a leftover stage": {
              const locked = yield* leavePrivateClone(done);
              const stopped = yield* withLockedWindowsFile(locked, runSetup(true));
              expect(stopped.success, stopped.output).toBe(true);
              expect(yield* fs.readFileString(locked)).toBe("installed");
              const receipt = NodePath.join(worktree, ".t3/setup-stage-cleanup");
              expect(yield* fs.exists(receipt), stopped.output).toBe(true);
              // Enumeration order is unspecified. Simulate losing the clone metadata first.
              yield* fs.remove(NodePath.join(setupStage, "repo/.git"), {
                recursive: true,
                force: true,
              });
              const late = NodePath.join(setupStage, "repo/new-owner-file.txt");
              yield* fs.writeFileString(late, "keep");
              const held = yield* runSetup(true);
              expect(held.success, held.output).toBe(true);
              expect(held.output).toContain("stage-entry-changed");
              expect(yield* fs.readFileString(late)).toBe("keep");
              yield* fs.remove(late);
              const repeated = yield* withLockedWindowsFile(receipt, runSetup(true));
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(setupStage), repeated.output).toBe(false);
              expect(repeated.output).toContain("Removed dependency stage at");
              expect(repeated.output).not.toContain("Preserving dependency stage at");
              expect(yield* fs.exists(receipt)).toBe(true);
              const finished = yield* runSetup(true);
              expect(finished.success, finished.output).toBe(true);
              expect(yield* fs.exists(receipt), finished.output).toBe(false);
              expect(yield* fs.readFileString(sentinel)).toBe("keep");
              break;
            }
            case "a dirty lock on repeat":
            case "a dirty manifest on repeat":
            case "an ignored override on repeat":
            case "a committed lock change": {
              const [name, contents] =
                scenario === "a dirty manifest on repeat"
                  ? ["pnpm-workspace.yaml", "packages:\n  - apps/*\n\n# update\n"]
                  : scenario === "an ignored override on repeat"
                    ? [".npmrc", "node-linker=isolated\n"]
                    : ["pnpm-lock.yaml", "lockfileVersion: 9\n# update\n"];
              yield* fs.writeFileString(NodePath.join(worktree, name), contents);
              if (scenario === "a committed lock change") {
                yield* command(worktree, ["add", "--", name]);
                yield* command(worktree, ["commit", "-m", "Change the lockfile"]);
                yield* command(repo, ["merge", "--ff-only", "feature"]);
              }
              const repeated = yield* runSetup();
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.readFileString(installLog)).toBe("stage\ninstall\n");
              expect(
                JSON.parse(
                  yield* fs.readFileString(
                    NodePath.join(worktree, "node_modules/seen-inputs.json"),
                  ),
                )[name],
              ).toBe(contents);
              yield* expectLocalReceipt();
              refreshedInputs = true;
              break;
            }
            case "an existing stage junction":
            case "two in-place reruns":
            case "an interrupted install followed by two reruns": {
              const priorInstalls = interruptedInstall ? "stage\ninstall\n" : "install\n";
              const reruns = interruptedInstall || existingStage ? 1 : 2;
              for (let i = 0; i < reruns; i++) {
                const repeated = yield* runSetup();
                expect(repeated.success, repeated.output).toBe(true);
                yield* expectLocalReceipt();
              }
              expect(yield* fs.readFileString(installLog)).toBe(
                priorInstalls + "install\n".repeat(reruns),
              );
              if (deadClaim) expect(yield* fs.exists(deadClaim)).toBe(false);
              if (interruptedInstall) expect(yield* fs.readFileString(preservedStage)).toBe("keep");
              if (interruptedInstall)
                expect(yield* Effect.promise(() => NodeFSP.readFile(claimStream, "utf8"))).toBe(
                  "preserve",
                );
              break;
            }
            case "an unrelated source edit on repeat": {
              yield* fs.writeFileString(NodePath.join(worktree, "tracked.txt"), "preserve\n");
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.readFileString(installLog)).toBe("stage\n");
              expect(yield* fs.readFileString(NodePath.join(worktree, "tracked.txt"))).toBe(
                "preserve\n",
              );
              break;
            }
            case "a tracked stream on repeat": {
              yield* Effect.promise(() => NodeFSP.writeFile(privateStream, "keep"));
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              break;
            }
            case "a crashed setup publication": {
              yield* fs.makeDirectory(abandonedClaim);
              yield* fs.writeFileString(
                NodePath.join(abandonedClaim, "proof"),
                "unrecognized data",
              );
              yield* Effect.promise(() =>
                NodeFSP.link(done, NodePath.join(abandonedClaim, "done")),
              );
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              break;
            }
            case "a custom dependency ACL": {
              const inheritedAcl = yield* dependencyAcl();
              yield* dependencyAcl("/grant", "*S-1-1-0:(RX)");
              customAcl = yield* dependencyAcl();
              expect(customAcl !== inheritedAcl).toBe(true);
              break;
            }
            case "an external junction":
              yield* fs.writeFileString(sentinel, "keep");
              yield* Effect.promise(() =>
                NodeFSP.symlink(
                  repo,
                  NodePath.join(worktree, "node_modules", "external"),
                  "junction",
                ),
              );
              break;
            case "a private file stream":
            case "a private directory stream":
              yield* Effect.promise(() => NodeFSP.writeFile(privateStream, "keep"));
              break;
            case "idle dependencies removed after saving a build cache":
            case "a build cache added after setup": {
              const cache = NodePath.join(worktree, "node_modules/.vite-temp");
              yield* fs.makeDirectory(cache);
              yield* fs.writeFileString(NodePath.join(cache, "bundle.txt"), "built after setup");
              break;
            }
            case "standard setup only":
            case "a hangup during install":
            case "an unpublished success marker": {
              if (isWindowsHost && scenario === "standard setup only") {
                yield* command(repo, ["worktree", "add", "-b", "other", sibling]);
                const second = yield* runSetup(false, sibling);
                expect(second.success, second.output).toBe(true);
                const shared = (checkout: string) =>
                  Effect.promise(() =>
                    NodeFSP.stat(NodePath.join(checkout, "node_modules/shared.js")),
                  );
                const firstFile = yield* shared(worktree);
                expect(firstFile.nlink).toBeGreaterThanOrEqual(3);
                expect((yield* shared(sibling)).ino).toBe(firstFile.ino);
              }
              if (scenario === "an unpublished success marker") yield* fs.remove(done);
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(done)).toBe(true);
              break;
            }
            case "a prior proof without dependencies": {
              for (const name of ["node_modules", "apps/server/node_modules", ".env"])
                yield* fs.remove(NodePath.join(worktree, name), { recursive: true });
              const repeated = yield* runSetup();
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(proof)).toBe(true);
              break;
            }
            case "an unknown proof directory with saved ignored files":
              yield* fs.remove(proof);
              yield* fs.makeDirectory(proof);
              yield* fs.writeFileString(NodePath.join(proof, "owner.txt"), "preserve this");
              break;
            case "an added dependency file": {
              yield* fs.writeFileString(NodePath.join(dependency, "local.js"), "added");
              const repeated = yield* runSetup(true);
              expect(repeated.success).toBe(false);
              expect(repeated.output).toContain("Installed files changed");
              break;
            }
            case "an edited dependency file": {
              const file = NodePath.join(dependency, "index.js");
              const original = yield* fs.stat(file);
              yield* fs.writeFileString(file, "edited");
              if (Option.isSome(original.atime) && Option.isSome(original.mtime))
                yield* fs.utimes(file, original.atime.value, original.mtime.value);
              break;
            }
            case "a replaced done marker":
              yield* fs.remove(done);
              yield* fs.writeFileString(done, "");
              break;
            case "a changed proof":
              yield* fs.writeFileString(proof, "{}");
              break;
            case "a legacy done marker":
              yield* fs.remove(proof);
              break;
            case "a missing dotenv source":
              yield* fs.remove(mainEnv);
              break;
            case "a retargeted dependency symlink": {
              const link = NodePath.join(worktree, "node_modules/example");
              yield* fs.remove(link);
              yield* fs.symlink("missing-target", link);
              break;
            }
          }
          const ignoredDirectories = ["apps/server/node_modules/"];
          if (!race) ignoredDirectories.push("node_modules/");
          for (const directory of ignoredDirectories)
            expect(yield* fs.exists(NodePath.join(worktree, directory))).toBe(true);
          // The release path performs the full status scan itself.
          const { stdout } = yield* command(worktree, [
            "check-ignore",
            "--",
            ...ignoredDirectories,
          ]);
          expect(stdout.trim().split(/\r?\n/)).toEqual(ignoredDirectories);
          const runId = RunId.make("finished-setup");
          const owner = shell({
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(0),
          });
          fixture.setThreads([owner]);
          const queue = queueWorktreeRelease({
            stateDir: fixture.config.stateDir,
            threadId: owner.id,
            runId,
            worktreePath: worktree,
            durableRef: "refs/heads/main",
            ...(scenario === "an unknown proof directory with saved ignored files"
              ? { saveIgnored: true }
              : {}),
          });
          const alias = NodePath.join(worktree, "apps/server/node_modules/hardlinked.txt");
          const linked = inPlace && !isWindowsHost;
          if (linked) {
            const before = yield* fixture.ownershipStore.getWorkspace(worktree);
            const hold = yield* Effect.flip(queue);
            expect(hold.message).toContain(
              'unverified hard links at "apps/server/local-source.txt"',
            );
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toEqual(before);
            expect(yield* fs.readFileString(alias)).toBe("linked package source");
            // Exercise the same setup hold when the installer creates its alias after queueing.
            yield* fs.remove(alias);
          }
          const { savedFiles } = yield* queue;
          if (linked)
            yield* fs.link(NodePath.join(worktree, "apps/server/local-source.txt"), alias);
          const expiredCache = scenario === "idle dependencies removed after saving a build cache";
          if (scenario === "idle dependencies removed after queueing" || expiredCache) {
            const receipt = (yield* fixture.ownershipStore.getWorkspace(worktree))!.requestJson!;
            const request = yield* decodeReleaseRequest(receipt);
            if (expiredCache) {
              expect(request.savedSetupExtras).toBe(true);
              expect(savedFiles).toBeDefined();
            } else {
              expect(request.requiresSetupProof).toBe(true);
              expect(savedFiles).toBeUndefined();
            }
            for (const directory of ignoredDirectories)
              yield* fs.remove(NodePath.join(worktree, directory), { recursive: true });
          }
          if (scenario === "a locked installed file during release") {
            const receipt = (yield* fixture.ownershipStore.getWorkspace(worktree))!.requestJson!;
            expect((yield* decodeReleaseRequest(receipt)).requiresSetupProof).toBe(true);
            const cleanup = fixture.service.runNow;
            const stopped = (yield* cleanup).entries[0];
            expect(
              markerRemoved,
              `Lock must interrupt removal after the setup marker: ${stopped?.reason}`,
            ).toBe(true);
            expect(stopped?.outcome, stopped?.reason).toBe("failed");
            injectLocked = false;
            const remaining = (yield* fs.exists(stage)) ? stage : worktree;
            const late = NodePath.join(remaining, "node_modules", "new-owner-file.txt");
            yield* fs.writeFileString(late, "keep user data");
            yield* cleanup;
            expect(yield* fs.readFileString(late)).toBe("keep user data");
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toMatchObject({
              state: "quarantined",
              releaseStage: "releasing",
              requestJson: receipt,
            });
            yield* fs.remove(late);
            const retried = yield* cleanup;
            expect(
              yield* fs.exists(worktree),
              `Retry must finish the interrupted release: ${retried.entries[0]?.reason}`,
            ).toBe(false);
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toMatchObject({
              state: "released",
              releaseStage: "released",
              requestJson: receipt,
            });
            return;
          }
          const released =
            scenario === "standard setup only" ||
            missingStore ||
            scenario === "a completed setup with a leftover stage" ||
            expiredCache ||
            scenario === "idle dependencies removed after queueing" ||
            scenario === "a dead setup owner" ||
            scenario === "a reused setup owner pid" ||
            scenario === "a build cache added after setup" ||
            scenario === "an unpublished success marker" ||
            scenario === "a hangup during install" ||
            scenario === "a prior proof without dependencies";
          const result = (yield* fixture.service.runNow).entries[0];
          expect(result).toMatchObject(
            released
              ? { outcome: "removed", reason: "Owner released the completed run" }
              : {
                  outcome: "kept",
                  reason:
                    existingStage || interruptedInstall
                      ? "Worktree has a preserved setup stage"
                      : race ||
                          inPlace ||
                          refreshedInputs ||
                          noProofTime ||
                          scenario === "a legacy done marker" ||
                          scenario === "an unrelated source edit on repeat"
                        ? "Worktree contains tracked, untracked or ignored local data"
                        : scenario === "a changed proof" ||
                            scenario === "an unknown proof directory with saved ignored files"
                          ? "Worktree setup metadata requires its owner (Unrecognized setup proof)"
                          : scenario === "a private file stream" ||
                              scenario === "a tracked stream on repeat"
                            ? "Windows worktree contains data or filesystem entries that could not be verified (private-stream at tracked.txt)"
                            : scenario === "a private directory stream"
                              ? "Windows worktree contains data or filesystem entries that could not be verified (private-stream at node_modules)"
                              : scenario === "a custom dependency ACL"
                                ? "Windows worktree contains data or filesystem entries that could not be verified (explicit-ace at node_modules/.pnpm/example/node_modules/example/index.js)"
                                : scenario === "an external junction"
                                  ? "Standard setup output changed or could not be verified (Dependency links outside the worktree)"
                                  : "Standard setup output changed or could not be verified",
                },
          );
          expect(yield* fs.exists(worktree)).toBe(!released);
          expect(
            (yield* fixture.ownershipStore.getWorkspace(worktree))?.releaseStage === "released",
          ).toBe(released);
          const registrations = (yield* command(repo, ["worktree", "list", "--porcelain"])).stdout;
          expect(registrations.includes(worktree.split(NodePath.sep).join("/"))).toBe(!released);
          if (!isWindowsHost && scenario !== "a missing dotenv source") {
            expect(yield* fs.readFileString(mainEnv)).toBe("example-main-value");
          }
          if (scenario === "a build cache added after setup" || expiredCache)
            expect(
              yield* fs.readFileString(
                NodePath.join(savedFiles!, "node_modules/.vite-temp/bundle.txt"),
              ),
            ).toBe("built after setup");
          if (
            scenario === "standard setup only" ||
            expiredCache ||
            scenario === "idle dependencies removed after queueing" ||
            scenario === "a build cache added after setup"
          ) {
            yield* command(repo, ["worktree", "add", worktree, "feature"]);
            const followUp = yield* runSetup();
            expect(followUp.success, followUp.output).toBe(true);
            expect(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/example/index.js")),
            ).toBe("module");
            if (isWindowsHost && scenario === "standard setup only")
              expect(
                yield* fs.readFileString(NodePath.join(sibling, "node_modules/example/index.js")),
              ).toBe("module");
          }
          if (scenario === "an external junction" || existingStage)
            expect(yield* fs.readFileString(sentinel)).toBe("keep");
          if (outsidePnpmfile) expect(yield* fs.readFileString(outsideConfig)).toBe("preserve");
          if (existingStage)
            expect(yield* fs.realPath(NodePath.join(worktree, ".t3/setup-stage"))).toBe(repo);
          if (scenario === "a crashed setup publication") {
            expect(yield* fs.readFileString(NodePath.join(abandonedClaim, "proof"))).toBe(
              "unrecognized data",
            );
            expect(yield* fs.readFileString(NodePath.join(abandonedClaim, "done"))).toBe(
              yield* fs.readFileString(done),
            );
          }
          if (customAcl !== undefined) {
            expect((yield* dependencyAcl()) === customAcl).toBe(true);
            expect(yield* fs.readFileString(NodePath.join(dependency, "index.js"))).toBe("module");
          }
          if (
            scenario === "a private file stream" ||
            scenario === "a private directory stream" ||
            scenario === "a tracked stream on repeat"
          )
            expect(yield* Effect.promise(() => NodeFSP.readFile(privateStream, "utf8"))).toBe(
              "keep",
            );
          if (scenario === "an unknown proof directory with saved ignored files")
            expect(yield* fs.readFileString(NodePath.join(proof, "owner.txt"))).toBe(
              "preserve this",
            );
          if (scenario === "an added dependency file")
            expect(yield* fs.readFileString(NodePath.join(dependency, "local.js"))).toBe("added");
          if (scenario === "an edited dependency file")
            expect(yield* fs.readFileString(NodePath.join(dependency, "index.js"))).toBe("edited");
          if (race)
            expect(
              yield* fs.readFileString(
                NodePath.join(worktree, "apps/server/node_modules/local.js"),
              ),
            ).toBe("added during setup");
        }).pipe(
          Effect.provideServiceEffect(
            GitVcsDriver.GitVcsDriver,
            Effect.map(GitVcsDriver.GitVcsDriver, (git) => ({
              ...git,
              execute: (input) =>
                input.operation === "cleanup-test" &&
                input.args[0] === "status" &&
                input.args.includes("--ignored=matching")
                  ? Effect.die(new Error("The setup fixture ran a redundant ignored-file scan."))
                  : git.execute(input),
            })),
          ),
          Effect.provideService(
            HostProcess.Platform,
            windowsRemoval || scenario === "a locked installed file during release"
              ? "win32"
              : HostProcess.Platform.defaultValue(),
          ),
        ),
      ),
  );
});

const AUTO_MERGE_KINDS = [
  "HEAD tree",
  "different tree",
  "commit",
  "symbolic ref",
  "newline-less tree",
  "symlink",
  "oversized",
  "active merge",
] as const;

const inspectsAutoMerge = (kind: (typeof AUTO_MERGE_KINDS)[number]) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const { fs, repo, worktree, command } = fixture;
      const marker = (yield* command(worktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "AUTO_MERGE",
      ])).stdout.trim();
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      const tree = (yield* command(worktree, ["rev-parse", "HEAD^{tree}"])).stdout.trim();
      if (kind === "active merge") {
        yield* fs.writeFileString(NodePath.join(repo, "merge.txt"), "incoming");
        yield* command(repo, ["add", "merge.txt"]);
        yield* command(repo, ["commit", "-m", "Incoming commit"]);
        yield* command(worktree, ["merge", "--no-ff", "--no-commit", "main"]);
      }
      switch (kind) {
        case "newline-less tree":
          yield* fs.writeFileString(marker, tree);
          break;
        case "symbolic ref":
          yield* fs.writeFileString(marker, "ref: refs/heads/main\n");
          break;
        case "symlink": {
          const target = NodePath.join(repo, ".git", "auto-merge-target");
          yield* fs.writeFileString(target, tree + "\n");
          yield* fs.symlink(target, marker);
          break;
        }
        case "oversized":
          yield* fs.writeFileString(marker, tree.padEnd(66, " "));
          break;
        case "different tree": {
          const other = (yield* command(repo, ["rev-parse", "HEAD~1^{tree}"])).stdout.trim();
          expect(other).not.toBe(tree);
          yield* command(worktree, ["update-ref", "AUTO_MERGE", other]);
          break;
        }
        default:
          yield* command(worktree, ["update-ref", "AUTO_MERGE", kind === "commit" ? head : tree]);
      }
      const runId = RunId.make("finished-integration");
      const owner = shell({
        branch: "feature",
        worktreePath: worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: worktree,
        durableRef: "refs/heads/main",
      });
      const result = (yield* fixture.service.runNow).entries[0];
      if (kind === "HEAD tree") {
        expect(result).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
        return;
      }
      expect(result?.outcome).toBe("kept");
      if (kind === "active merge") {
        expect(result?.reason).toMatch(
          /^Worktree metadata MERGE_(HEAD|MODE|MSG) requires its owner$/,
        );
      } else {
        expect(result?.reason).toBe(
          kind === "symlink" && isWindowsHost
            ? "Worktree metadata requires its owner (reparse-point at AUTO_MERGE)"
            : kind === "symlink" || kind === "oversized"
              ? "Worktree metadata requires its owner"
              : "Worktree has an unpreserved auto-merge tree",
        );
      }
      expect(yield* fs.exists(marker)).toBe(true);
      expect(yield* fs.exists(worktree)).toBe(true);
    }),
  );

it.live.each(AUTO_MERGE_KINDS.filter((kind) => kind !== "symlink"))(
  "inspects a worktree with AUTO_MERGE metadata (%s)",
  inspectsAutoMerge,
);

it.live.skipIf(!symlinksSupported)("inspects a worktree with AUTO_MERGE metadata (symlink)", () =>
  inspectsAutoMerge("symlink"),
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

const seedDelegateResult = (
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

it.effect(
  "replays an owner-qualified delegated checkout release after its parent receives the result",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const runId = RunId.make("delegate-run");
        const parentId = ThreadId.make("parent");
        const thread = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledAt: at(-DAY_MS),
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([thread]);
        const recordParentRead = yield* seedDelegateResult(sql, {
          childId: thread.id,
          childRunId: runId,
          parentId,
          observerRunId: RunId.make("reader"),
        });
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: thread.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Parent has not received this delegate's result",
        );
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        yield* recordParentRead;
        yield* fixture.activate(Stream.empty);
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report?.counts.removed === 1),
          Stream.take(1),
          Stream.runDrain,
        );
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect("requires the approved child's result and a completed parent run that received it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const taskId = NodeId.make("node:delegated-task:command:fixture");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        rootThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
    });
    const run = RunId.make("child-run");
    const consumed = () => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    const now = DateTime.formatIso(at(0));
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${run}, 'child', 1, 'test', 'completed', ${now}, ${now}, '{}'),
        ('spawner', 'parent', 1, 'test', 'completed', ${now}, ${now}, '{}'),
        ('reader', 'parent', 2, 'test', 'completed', ${now}, ${now}, '{"userMessageId":"wake"}'),
        ('stranger', 'elsewhere', 1, 'test', 'completed', ${now}, ${now}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId},'parent','spawner','root','test','child','app_owned','completed',${now},${now},
        '{"result":"Done","completionDelivery":{"state":"acknowledged","observedByRunId":"reader"}}','acknowledged')`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
      VALUES ('transfer','child','parent','spawner','subagent_result','consumed',${now},'{"sourcePoint":{"runId":"previous"}}')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers
      SET payload_json = json_set(payload_json, '$.sourcePoint.runId', ${run})`;
    // A later write can carry an observer that acknowledged the task before it published its result.
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation', json(${JSON.stringify({ runId: "reader", at: now, verified: true })}))`;
    expect(yield* consumed()).toBe(false);
    const historical = {
      id: taskId,
      status: "completed",
      result: "Done",
      updatedAt: now,
      completionDelivery: { state: "acknowledged", observedByRunId: "reader" },
    };
    yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,
      command_id,actor_kind,payload_json,metadata_json,application_event_version)
      VALUES ('observation','thread','parent',1,'subagent.updated',${now},'read-result','server',${JSON.stringify(historical)},'{}',2)`;
    yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,
      accepted_at,result_sequence,status) VALUES ('read-result','thread','parent',
        'delegated_task.completion-delivery.acknowledge',${now},1,'accepted')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_command_receipts SET command_type='delegated_task.completion-delivery.observe-disposed' WHERE command_id='read-result'`;
    yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.completionDelivery.state','disposed','$.result','Old result') WHERE event_id='observation'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.result','Done') WHERE event_id='observation'`;
    expect(yield* consumed()).toBe(true);
    yield* sql`DELETE FROM orchestration_events WHERE event_id='observation'`;

    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(payload_json, '$.terminalResultObservation')`;
    const later = DateTime.formatIso(at(DAY_MS));
    yield* sql`UPDATE orchestration_v2_projection_subagents SET updated_at = ${later}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.observedAt', ${now})`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.resultFingerprint', ${resultFingerprint("Done")})`;
    expect(yield* consumed()).toBe(true);
    for (const status of ["failed", "cancelled", "interrupted"]) {
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status} WHERE run_id = ${run}`;
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = ${status}`;
      expect(yield* consumed(), status).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_context_transfers SET status = 'pending'`;
      expect(yield* consumed(), `${status}, not handed over`).toBe(false);
      yield* sql`UPDATE orchestration_v2_projection_context_transfers SET status = 'consumed'`;
    }
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = ${run}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${run}`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed'`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at = ${later}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at = ${now}, updated_at = ${now}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"delegatedTaskId":"other-task"}' WHERE run_id = ${run}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.delegatedTaskId', ${taskId}) WHERE run_id = ${run}`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.observedByRunId', 'stranger')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state = 'delivered'`;
    const member = {
      id: taskId,
      childThreadId: child.id,
      status: "completed",
      title: null,
      result: "Done",
    };
    const fullText = Orchestrator.delegatedCompletionWakeDetail([taskId], [member]);
    const wake = {
      createdBy: "agent",
      creationSource: "server",
      text: fullText,
      delegatedCompletion: { parentRunId: "spawner", taskIds: [taskId] },
    };
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('wake','parent','reader','user',0,${now},${now},${JSON.stringify(wake)})`;
    const setWake = (message: typeof wake) =>
      sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify(message)} WHERE message_id = 'wake'`;
    const review = {
      part: 1,
      round: 1,
      subject: { head: "a".repeat(40) },
      unrecorded: { reason: "woken", cause: "unknown" },
    } as const;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.review', json(${JSON.stringify(review)})) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed()).toBe(false);
    yield* setWake({
      ...wake,
      text: Orchestrator.delegatedCompletionWakeDetail([taskId], [{ ...member, review }]),
    });
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_remove(payload_json, '$.review.unrecorded') WHERE subagent_id = ${taskId}`;
    yield* setWake(wake);
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_remove(payload_json, '$.review') WHERE subagent_id = ${taskId}`;
    for (const other of [
      { ...member, childThreadId: ThreadId.make("different-child") },
      { ...member, result: "A different result" },
    ]) {
      yield* setWake({
        ...wake,
        text: Orchestrator.delegatedCompletionWakeDetail([taskId], [other]),
      });
      expect(yield* consumed()).toBe(false);
    }
    // The pre-child-label formatter could also send an ID that migration 091 left unchanged.
    const oldWake = { ...wake, text: `Delegated task ${taskId} [completed]:\nDone` };
    yield* setWake(oldWake);
    expect(yield* consumed()).toBe(true);
    yield* setWake({ ...oldWake, text: oldWake.text + " later" });
    expect(yield* consumed()).toBe(false);
    yield* setWake(wake);
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', payload_json = '{"userMessageId":"started-earlier"}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(true);
    yield* setWake(oldWake);
    expect(yield* consumed()).toBe(true);
    yield* setWake(wake);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET target_thread_id = 'elsewhere'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET target_thread_id = 'parent'`;
    // Older notifications can retain a display ID from before the structured task was remapped.
    const historicText =
      "Delegated task node:delegated-task:command%253Afixture (Build) [completed]:\nDone";
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json, '$.title', 'Build') WHERE subagent_id = ${taskId}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"userMessageId":"wake"}' WHERE run_id = 'reader'`;
    for (const changed of [
      { ...wake, text: historicText.replace("command%253Afixture", "command%253Aother") },
      { ...wake, text: historicText.replace("(Build)", "(Different task)") },
      { ...wake, text: historicText + " later" },
      { ...wake, text: historicText.slice(0, -1) },
      { ...wake, text: historicText, creationSource: "client" },
      {
        ...wake,
        text: historicText,
        delegatedCompletion: { parentRunId: "spawner", taskIds: [NodeId.make("other")] },
      },
      {
        ...wake,
        text: historicText,
        delegatedCompletion: { parentRunId: "other", taskIds: [taskId] },
      },
    ]) {
      yield* setWake(changed);
      expect(yield* consumed()).toBe(false);
    }
    yield* setWake({ ...wake, text: historicText });
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"userMessageId":"wake"}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(true);
    const oversizedResult = "é".repeat(8_000);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json, '$.result', ${oversizedResult}) WHERE subagent_id = ${taskId}`;
    yield* setWake({ ...wake, text: historicText.replace("Done", oversizedResult) });
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(json_set(payload_json, '$.result', 'Done'), '$.title') WHERE subagent_id = ${taskId}`;
    // A sibling can quote the full result even when the budget omitted this task's own report.
    const sibling = fullText.padStart(15_970, "x");
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES ('s','parent','spawner','root','test','app_owned','completed',${now},${JSON.stringify({ result: sibling })})`;
    const siblingId = NodeId.make("s");
    const members = [member, { ...member, id: siblingId, childThreadId: null, result: sibling }];
    const batch = (taskIds: NodeId[]) =>
      setWake({
        ...wake,
        delegatedCompletion: { parentRunId: "spawner", taskIds },
        text: Orchestrator.delegatedCompletionWakeDetail(taskIds, members),
      });
    yield* batch([taskId, siblingId]);
    expect(yield* consumed()).toBe(true);
    yield* batch([siblingId, taskId]);
    expect(yield* consumed()).toBe(false);
    const unlabelled = members.map((row) => ({ ...row, childThreadId: null }));
    const olderBatch = (taskIds: NodeId[]) =>
      setWake({
        ...wake,
        delegatedCompletion: { parentRunId: "spawner", taskIds },
        text: Orchestrator.delegatedCompletionWakeDetail(taskIds, unlabelled),
      });
    yield* olderBatch([taskId, siblingId]);
    expect(yield* consumed()).toBe(true);
    yield* olderBatch([siblingId, taskId]);
    expect(yield* consumed()).toBe(false);
    yield* batch([siblingId, taskId]);
    // A Stop closes the spawning run's delivery, which ends a wake already delivered.
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json,
      '$.delegatedCompletion', json('{"disposition":"stopped","nextGeneration":2,"delivery":null}'))
      WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state = 'disposed',
      payload_json = json_set(payload_json, '$.completionDelivery', json('{"state":"disposed","observedByRunId":null}'))
      WHERE subagent_id = ${taskId}`;
    expect(yield* consumed()).toBe(true);
    // A result whose spawning run is gone was dropped without anyone deciding to.
    yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = 'gone' WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("binds explicit reads and inline wakes to the saved child's published result", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parent = ThreadId.make("parent");
    const task = NodeId.make("node:delegated-task:release-result");
    const original = RunId.make("original");
    const continuation = RunId.make("continuation");
    const reader = RunId.make("reader");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
      forkedFrom: { type: "node", nodeId: task },
    });
    const consumed = (run: RunId) => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    const parentConsumed = () => StorageCleanup.ownerTaskResultsConsumed(sql, parent);
    const first = DateTime.formatIso(at(-2 * DAY_MS));
    const published = DateTime.formatIso(at(-DAY_MS - 1000));
    const observed = DateTime.formatIso(at(-DAY_MS));
    const recordRead = yield* seedDelegateResult(sql, {
      childId: child.id,
      childRunId: original,
      parentId: parent,
      observerRunId: reader,
    });
    yield* recordRead;
    // The older transfer lacks timestamps. There is only one possible publisher.
    expect(yield* consumed(original)).toBe(true);
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${continuation},${child.id},2,'codex','completed',${first},${published},'{}')`;
    expect(yield* consumed(original)).toBe(false);

    const result = "A different result from the continuation.";
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at=${published},
      payload_json=json_set(payload_json,'$.completedAt',${published},'$.result',${result},
        '$.completionDelivery.resultFingerprint',${resultFingerprint(result)}) WHERE subagent_id=${task}`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id,source_thread_id,target_thread_id,target_run_id,type,status,updated_at,payload_json)
      VALUES ('publication',${child.id},${parent},'spawner','subagent_result','consumed',${published},
        ${JSON.stringify({ sourcePoint: { threadId: child.id, runId: continuation }, createdAt: published, consumedAt: published })})`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(true);

    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='delivered',
      payload_json=json_set(payload_json,'$.completionDelivery',json('{"state":"delivered","observedByRunId":null}'))
      WHERE subagent_id=${task}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json='{"userMessageId":"wake"}' WHERE run_id=${reader}`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES ('wake',${parent},${reader},'user',0,${first},${first},${JSON.stringify({
        createdBy: "agent",
        creationSource: "server",
        text: Orchestrator.delegatedCompletionWakeDetail(
          [task],
          [{ id: task, childThreadId: child.id, title: null, status: "completed", result }],
        ),
        delegatedCompletion: { parentRunId: "spawner", taskIds: [task] },
      })})`;
    expect(yield* consumed(continuation)).toBe(false);
    // The parent's own release must not count a wake sent before the result was published either.
    expect(yield* parentConsumed()).toBe(false);
    // A result that completes while the wake run is queued is appended to that wake.
    const readerStarted = (startedAt: string) =>
      sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.startedAt',${startedAt}) WHERE run_id=${reader}`;
    yield* readerStarted(observed);
    expect(yield* consumed(continuation)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_messages SET updated_at=${observed} WHERE message_id='wake'`;
    expect(yield* consumed(continuation)).toBe(true);
    expect(yield* parentConsumed()).toBe(true);
    yield* readerStarted(published);
    expect(yield* consumed(continuation)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_remove(payload_json,'$.startedAt') WHERE run_id=${reader}`;
    expect(yield* consumed(continuation)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_messages SET created_at=${observed}, updated_at=${observed} WHERE message_id='wake'`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(true);
    // An independent read cannot identify either publisher when both transfers claim the same instant.
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET payload_json=json_set(payload_json,
      '$.sourcePoint.threadId',${child.id},'$.createdAt',${published},'$.consumedAt',${published}) WHERE context_transfer_id='transfer'`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("requires the native delegate response for the exact approved child run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const taskId = NodeId.make("node:delegated-task:command:native-read");
    const approved = RunId.make("approved-child-run");
    const previous = RunId.make("previous-child-run");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        rootThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
      latestRunId: approved,
      status: "completed",
      settledAt: at(5000),
    });
    const summary = "Finished reviewing the checkout.\nThe files are recoverable.";
    const started = DateTime.formatIso(at(0));
    const earlier = DateTime.formatIso(at(1000));
    const reported = DateTime.formatIso(at(2000));
    const acknowledged = DateTime.formatIso(at(3000));
    const returned = DateTime.formatIso(at(4000));
    const completed = DateTime.formatIso(at(5000));
    const task: OrchestrationV2Subagent = {
      id: taskId,
      threadId: ThreadId.make("parent"),
      origin: "app_owned",
      runId: RunId.make("spawner"),
      parentNodeId: NodeId.make("root"),
      createdBy: "agent",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: null,
      childThreadId: child.id,
      nativeTaskRef: null,
      prompt: "Review the checkout",
      title: null,
      model: null,
      status: "completed",
      startedAt: at(0),
      completedAt: at(2000),
      result: summary,
      updatedAt: at(3000),
      completionDelivery: { state: "acknowledged", observedByRunId: RunId.make("spawner") },
    };

    // Historical child runs can identify their task only through the child thread's original fork.
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${child.id}, 'project', 'Child', 'claudeAgent', 'full-access', 'default', ${started}, ${completed}, ${JSON.stringify(child)})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
      VALUES ('spawner','parent',1,'claudeAgent','provider-thread','completed',${started},${completed},'{}'),
        (${previous},${child.id},1,'claudeAgent','child-provider','completed',${started},${earlier},'{}'),
        (${approved},${child.id},2,'claudeAgent','child-provider','completed',${reported},${reported},'{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId},'parent','spawner','root','claudeAgent',${child.id},'app_owned',
        'completed',${reported},${acknowledged},${JSON.stringify(task)},'acknowledged')`;
    for (const run of [previous, approved]) {
      const published = run === previous ? earlier : reported;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
        VALUES (${"transfer-" + run},${child.id},'parent','spawner','subagent_result','consumed',${published},
          ${JSON.stringify({ sourcePoint: { threadId: child.id, runId: run }, createdAt: published, consumedAt: published })})`;
    }
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json)
      VALUES ('attempt','parent','spawner',1,'root','claudeAgent','provider-thread','turn','completed',
        ${JSON.stringify({ startedAt: started, completedAt: completed })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
      VALUES ('turn','parent','provider-thread','root','attempt',1,'completed',${started},${completed},'{}')`;
    yield* sql`INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      command_id, actor_kind, payload_json, metadata_json, application_event_version)
      VALUES ('ack','thread','parent',1,'subagent.updated',${acknowledged},'read-result','server',${JSON.stringify(task)},'{}',2)`;
    yield* sql`INSERT INTO orchestration_command_receipts(command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status)
      VALUES ('read-result','thread','parent','delegated_task.completion-delivery.acknowledge',${acknowledged},1,'accepted')`;
    const consumed = (run: RunId) => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    expect(yield* consumed(approved)).toBe(false);

    // readTask returns the original run and its transfer even after a continuation publishes
    // the same summary. The latest terminal fields identify the continuation's publication.
    const responseFor = (
      latestTerminalRunId: RunId | undefined,
      transferIds?: {
        resultContextTransferId?: string | null;
        latestTerminalResultContextTransferId?: string | null;
      },
    ) => {
      const response = {
        taskId,
        childThreadId: child.id,
        childRunId: previous,
        childNodeId: taskId,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
        options: [],
        summary,
        latestTerminalRunId,
        latestTerminalStatus: latestTerminalRunId === undefined ? undefined : "completed",
        latestTerminalSummary: latestTerminalRunId === undefined ? undefined : null,
        latestTerminalResultContextTransferId: latestTerminalRunId === undefined ? undefined : null,
        hasPendingQuestion: false,
        pendingApproval: null,
        waitTimedOut: false,
        ...transferIds,
      };
      return JSON.stringify({
        nativeItemRef: { driver: "claudeAgent", nativeId: "toolu_delegate", strength: "strong" },
        toolName: "mcp__t3-code__delegate_task",
        input: { task: "Review the checkout", mode: "wait" },
        startedAt: started,
        completedAt: returned,
        output: { structuredContent: response, content: JSON.stringify(response) },
      });
    };
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('call','parent','spawner','root','provider-thread','turn',1,'dynamic_tool','completed',${returned},${responseFor(approved)})`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    const transfers = {
      resultContextTransferId: "transfer-" + previous,
      latestTerminalResultContextTransferId: "transfer-" + approved,
    };
    const updateResponse = (payload: string) =>
      sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload} WHERE turn_item_id = 'call'`;
    yield* updateResponse(responseFor(previous));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(previous, { resultContextTransferId: null }));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(undefined));
    expect(yield* consumed(approved)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = ${previous}`;
    expect(yield* consumed(approved)).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${previous}`;
    yield* updateResponse(
      responseFor(approved, {
        resultContextTransferId: null,
        latestTerminalResultContextTransferId: "unrelated",
      }),
    );
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, { ...transfers, resultContextTransferId: null }));
    expect(yield* consumed(approved)).toBe(true);
    yield* updateResponse(responseFor(previous, transfers));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(
      responseFor(approved, { ...transfers, latestTerminalResultContextTransferId: "unrelated" }),
    );
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, transfers));
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    // Migration 091 rewrote the structured result while its embedded JSON text retained the original IDs.
    const migratedCall = compactLegacyIdsInJson(
      responseFor(approved, transfers).replaceAll(
        taskId,
        "node:delegated-task:command%253Anative-read",
      ),
    );
    yield* updateResponse(migratedCall);
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    const store = yield* ProjectionStore.ProjectionStoreV2;
    const historical = yield* store.firstProvenTaskResultRead(task);
    expect(historical).toMatchObject({
      runId: "spawner",
      at: at(4000),
      sourceChildRunId: approved,
      proofVersion: 2,
    });
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation', json(${JSON.stringify({ ...historical, resultFingerprint: resultFingerprint(summary) })}))
      WHERE subagent_id = ${taskId}`;
    // Prove the versioned projected read alone still identifies which child's identical summary was returned.
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_remove(payload_json, '$.output') WHERE turn_item_id = 'call'`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    // An unversioned cached inferred observation (from the parent revision's looser SQL) must not
    // authorize release once raw tool output is gone.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(payload_json,
      '$.terminalResultObservation.proofVersion') WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation.proofVersion', 2) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(approved)).toBe(true);

    // A projected observation inherited from the old original-run inference must not
    // release that earlier checkout, including after the original tool output was pruned.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation.sourceChildRunId', ${previous}) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, transfers));
    expect(yield* consumed(approved)).toBe(true);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect(
  "only the launching peer's exact confirmed result releases a remote delegate's checkout",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const run = RunId.make("remote-run");
        const atEnd = DateTime.formatIso(at(-DAY_MS));
        const origin = {
          environmentId: EnvironmentId.make("laptop"),
          threadId: ThreadId.make("parent"),
          title: "Parent",
        };
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: run,
          latestRunCompletedAt: at(-DAY_MS),
          delegatedFrom: origin,
          linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" },
        });
        fixture.setThreads([owner]);
        const text = "Delivered the revision.";
        const fingerprint = resultFingerprint(
          JSON.stringify([origin.environmentId, origin.threadId, owner.id, run, text]),
        );
        yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${owner.id},${owner.projectId},'Delegate','codex','full-access','default',${atEnd},${atEnd},${JSON.stringify(owner)})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES (${run},${owner.id},1,'codex','completed',${atEnd},${atEnd},'{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,run_id,node_id,provider_thread_id,provider_turn_id,ordinal,type,status,updated_at,payload_json)
        VALUES ('answer',${owner.id},${run},'root','provider-thread','turn',1,'assistant_message','completed',${atEnd},${JSON.stringify({ text })})`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: run,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const held = Effect.gen(function* () {
          const entry = (yield* fixture.service.runNow).entries.find(
            (row) => row.threadId === owner.id,
          );
          expect(entry?.outcome).toBe("kept");
          expect(entry?.reason).toMatch(/peer/i);
          expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        });
        yield* held;
        yield* sql`INSERT INTO delegate_result_receipts
        (thread_id,run_id,project_id,worktree_path,branch,session_id,parent_environment_id,parent_thread_id,fingerprint)
        VALUES (${owner.id},${run},${owner.projectId},${fixture.worktree},'feature','link','other','parent',${fingerprint})`;
        yield* held;
        yield* sql`DELETE FROM delegate_result_receipts WHERE thread_id=${owner.id}`;
        const confirm = (sessionId: string) =>
          recordDelegateReceipt(
            sql,
            {
              environmentId: EnvironmentId.make("box"),
              requestNamespace: "client:" + sessionId,
              thread: undefined,
              client: {
                sessionId,
                label: "Laptop",
                access: "full-access",
                linked: true,
                linkedFrom: origin.environmentId,
                senderThread: origin,
                delegateReceipt: fingerprint,
              },
              capabilities: new Set(["orchestration", "worktree"]),
              issuedAt: 0,
            },
            owner,
          );
        yield* confirm("other-link");
        yield* held;
        yield* confirm("link");
        yield* sql`UPDATE delegate_result_receipts SET worktree_path=worktree_path || '-other'`;
        yield* held;
        yield* sql`UPDATE delegate_result_receipts SET worktree_path=${fixture.worktree}`;
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{"text":"Different reply"}' WHERE turn_item_id='answer'`;
        yield* held;
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${JSON.stringify({ text })} WHERE turn_item_id='answer'`;
        const entry = (yield* fixture.service.runNow).entries.find(
          (row) => row.threadId === owner.id,
        );
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

const resultConsumerCheckouts = [
  "private delegate",
  "delegate via wake",
  "parent via wake",
  "background command",
  "foreign background command",
] as const;
it.effect.each(resultConsumerCheckouts)(
  "requires a completed result consumer to release the %s checkout",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const spans = yield* countSpans;
        const fixture = yield* cleanupFixture(undefined, true, sql).pipe(spans.trace);
        for (let row = 0; row < PER_ROW_PROBE; row++) {
          yield* sql`INSERT INTO command_runs
            (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES (${`unrelated-${row}`}, 'unrelated-thread', 'unrelated-run', 'echo hi',
              ${NodePath.join(fixture.config.stateDir, `unrelated-${row}`)}, ${fixture.config.stateDir},
              'exited', 0, ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(DAY_MS))},
              ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(0))})`;
        }
        fixture.disable();
        const child = kind === "private delegate" || kind === "delegate via wake";
        const foreign = kind === "foreign background command";
        const ownerId = ThreadId.make("thread-1");
        const childThreadId = child
          ? ownerId
          : kind === "parent via wake"
            ? ThreadId.make("delegate")
            : null;
        const parentId = child
          ? ThreadId.make("parent")
          : foreign
            ? ThreadId.make("foreign")
            : ownerId;
        const taskId = NodeId.make("node:delegated-task:result-consumer");
        const childRun = RunId.make("child-run");
        const laterRun = RunId.make("later-run");
        const ownerRun = child ? childRun : foreign ? RunId.make("owner-finished") : laterRun;
        const result = "Final task result";
        const cwd = foreign
          ? NodePath.join(fixture.config.stateDir, "command-alias")
          : fixture.worktree;
        if (foreign) {
          yield* Effect.promise(() =>
            NodeFSP.symlink(fixture.worktree, cwd, isWindowsHost ? "junction" : "dir"),
          );
        }
        const command = {
          command: "echo result",
          cwd,
          logPath: "command.log",
          timeoutMinutes: 1,
        };
        const reportedAt = DateTime.formatIso(at(-3 * DAY_MS));
        const failedAt = DateTime.formatIso(at(-2 * DAY_MS));
        const laterAt = DateTime.formatIso(at(-DAY_MS));
        // Only work recorded after the checkout's Git pointer was written can concern it.
        const checkoutBorn = DateTime.formatIso(
          DateTime.makeUnsafe(
            Number(
              (yield* Effect.promise(() =>
                NodeFSP.stat(NodePath.join(fixture.worktree, ".git"), { bigint: true }),
              )).birthtimeNs / 1_000_000n,
            ),
          ),
        );
        const insertCommandRun = () => sql`INSERT INTO command_runs
          (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
          VALUES (${taskId}, ${parentId}, 'spawner', ${command.command}, ${cwd},
            ${fixture.config.stateDir}, 'exited', 0, ${reportedAt}, ${failedAt}, ${reportedAt}, ${reportedAt})`;
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRun,
          latestRunCompletedAt: child ? at(-3 * DAY_MS) : at(-DAY_MS),
          ...(child && {
            forkedFrom: { type: "node" as const, nodeId: taskId },
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent" as const,
            },
          }),
        });
        fixture.setThreads([owner]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${parentId}, 1, 'test', 'completed', ${reportedAt}, ${reportedAt}, '{}'),
            ('failed-reader', ${parentId}, 2, 'test', 'failed', ${reportedAt}, ${failedAt}, '{"userMessageId":"wake"}'),
            (${laterRun}, ${parentId}, 3, 'test', 'completed', ${failedAt}, ${laterAt}, '{"userMessageId":"unrelated"}'),
            ('foreign-reader', 'another-parent', 1, 'test', 'completed', ${failedAt}, ${laterAt}, '{}')`;
        if (childThreadId !== null) {
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES (${childRun}, ${childThreadId}, 1, 'test', 'completed', ${reportedAt}, ${reportedAt},
              ${JSON.stringify({ delegatedTaskId: taskId })})`;
          yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
            (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
            VALUES ('transfer', ${childThreadId}, ${parentId}, 'spawner', 'subagent_result', 'consumed', ${reportedAt},
              ${JSON.stringify({ sourcePoint: { runId: childRun } })})`;
        } else {
          if (foreign) {
            yield* sql`INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
              VALUES (${ownerRun}, ${ownerId}, 1, 'test', 'completed', ${failedAt}, ${laterAt}, '{}')`;
          }
          yield* insertCommandRun();
        }
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${parentId}, 'spawner', 'root', 'test', ${childThreadId},
            'app_owned', 'completed', ${reportedAt}, ${foreign ? checkoutBorn : reportedAt},
            ${JSON.stringify({ result, ...(childThreadId === null ? { command } : {}), completionDelivery: { state: "delivered", observedByRunId: null } })}, 'delivered')`;
        const wake = {
          createdBy: "agent",
          creationSource: "server",
          text: Orchestrator.delegatedCompletionWakeDetail(
            [taskId],
            [
              {
                id: taskId,
                childThreadId,
                title: null,
                status: "completed",
                result,
                command: childThreadId === null ? command : null,
              },
            ],
          ),
          delegatedCompletion: { parentRunId: "spawner", generation: 1, taskIds: [taskId] },
        };
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('wake', ${parentId}, 'failed-reader', 'user', 0, ${reportedAt}, ${reportedAt}, ${JSON.stringify(wake)}),
            ('unrelated', ${parentId}, ${laterRun}, 'user', 0, ${failedAt}, ${failedAt}, '{"text":"Unrelated work"}')`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const receipt = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const expectKept = (evidence: string) =>
          Effect.gen(function* () {
            const entry = (yield* fixture.service.runNow).entries.find(
              (row) => row.threadId === ownerId,
            );
            expect(entry?.outcome, `${evidence}: ${entry?.reason}`).toBe("kept");
            expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
              state: "active",
              releaseStage: "queued",
              requestJson: receipt,
            });
            expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          });
        const recordDelivery = (
          state: "acknowledged" | "disposed" | "delivered",
          observedByRunId: string | null,
        ) => sql`
          UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = ${state},
            payload_json = json_set(payload_json, '$.completionDelivery',
              json(${JSON.stringify({ state, observedByRunId })}))
          WHERE subagent_id = ${taskId}`;

        yield* expectKept("failed wake followed by an unrelated completed run");
        if (foreign) {
          yield* sql`DELETE FROM command_runs WHERE task_id = ${taskId}`;
          yield* expectKept("foreign unread command in an aliased cwd after command-run pruning");
          yield* insertCommandRun();
        }
        yield* recordDelivery("acknowledged", null);
        yield* expectKept("acknowledgement without an observer");
        yield* recordDelivery("acknowledged", "failed-reader");
        yield* expectKept("acknowledgement from a failed observer");
        // Only a result whose spawning run is gone still needs a reader once its delivery is disposed.
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = 'gone' WHERE run_id = 'spawner'`;
        yield* recordDelivery("disposed", null);
        yield* expectKept("completion delivery disposed without being read");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'failed-reader'`;
        yield* expectKept("disposed result in an otherwise valid wake");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'failed-reader'`;
        yield* recordDelivery("acknowledged", laterRun);
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = 'disposed' WHERE subagent_id = ${taskId}`;
        yield* expectKept("disposed delivery column without a matching payload state");
        yield* recordDelivery("disposed", "foreign-reader");
        yield* expectKept("disposed result with an observer on another thread");
        yield* recordDelivery("disposed", "failed-reader");
        yield* expectKept("disposed result with a failed observer");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL WHERE run_id = ${laterRun}`;
        yield* recordDelivery("disposed", laterRun);
        yield* expectKept("disposed result read by a parent run that is still running");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${laterAt} WHERE run_id = ${laterRun}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = ${parentId} WHERE run_id = 'spawner'`;
        if (childThreadId === null) {
          yield* sql`UPDATE command_runs SET run_id = 'wrong-spawner' WHERE task_id = ${taskId}`;
          yield* expectKept("command belongs to a different run than its projected task");
          yield* sql`UPDATE command_runs SET run_id = 'spawner' WHERE task_id = ${taskId}`;
        }
        if (foreign) {
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET payload_json = json_set(payload_json, '$.command.cwd', ${fixture.repo})
            WHERE subagent_id = ${taskId}`;
          yield* expectKept("command cwd disagrees with its projected task");
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET payload_json = json_set(payload_json, '$.command.cwd', ${cwd})
            WHERE subagent_id = ${taskId}`;
          yield* sql`DELETE FROM command_runs WHERE task_id = ${taskId}`;
          yield* sql`INSERT INTO orchestration_v2_projection_subagents
            (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
             completed_at, updated_at, payload_json, completion_delivery_state)
            VALUES ('node:delegated-task:earlier-checkout', ${parentId}, 'earlier-spawner', 'root', 'test',
              NULL, 'app_owned', 'completed', ${reportedAt}, ${reportedAt},
              ${JSON.stringify({ result, command, completionDelivery: { state: "delivered", observedByRunId: null } })}, 'delivered')`;
        }
        if (kind === "delegate via wake" || kind === "parent via wake") {
          yield* recordDelivery("delivered", null);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'failed-reader'`;
        }
        const entry = (yield* fixture.service.runNow.pipe(spans.trace)).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        // A span per command row once filled the whole server trace ring.
        expect(spans.repeated(PER_ROW_PROBE)).toEqual([]);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(
  (["command", "delegate"] as const).flatMap((kind) =>
    (
      [
        ["cancelled", "Cancelled.", "disposed", "disposed", "open", "removed"],
        ["cancelled", null, "disposed", "disposed", "open", "removed"],
        ["completed", "Final output", "disposed", "disposed", "open", "removed"],
        ["failed", "Exited with 1", "disposed", "disposed", "open", "removed"],
        ["interrupted", "Stopped with its parent.", "disposed", "disposed", "stopped", "removed"],
        ["completed", "Final output", "disposed", "disposed", "archived", "removed"],
        ["completed", "Final output", "delivered", "delivered", "stopped", "removed"],
        ["completed", "Final output", "delivered", "delivered", "open", "kept"],
        ["cancelled", "Cancelled.", "disposed", "delivered", "open", "kept"],
        ["completed", "Final output", "disposed", "disposed", "missing", "kept"],
        ["interrupted", "Stopped with its parent.", "disposed", "disposed", "missing", "kept"],
      ] as const
    ).map(([status, result, delivery, payloadState, spawner, outcome]) => ({
      kind,
      status,
      result,
      delivery,
      payloadState,
      spawner,
      outcome,
    })),
  ),
)(
  "a $status $kind result with delivery $delivery ($payloadState in its payload) whose spawning run is $spawner leaves its owner $outcome",
  ({ kind, status, result, delivery, payloadState, spawner, outcome }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerId = ThreadId.make("thread-1");
        const ownerRun = RunId.make("owner-run");
        const taskId = NodeId.make("node:delegated-task:disposed");
        const stoppedAt = DateTime.formatIso(at(-2 * DAY_MS));
        const finishedAt = DateTime.formatIso(at(-DAY_MS));
        const command = {
          command: "sleep 600",
          cwd: fixture.worktree,
          logPath: "command.log",
          timeoutMinutes: 10,
        };
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            status: "completed",
            latestRunId: ownerRun,
            latestRunCompletedAt: at(-DAY_MS),
          }),
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${spawner === "missing" ? "gone" : ownerId}, 1, 'test', 'cancelled',
              ${stoppedAt}, ${stoppedAt}, ${JSON.stringify(
                spawner === "stopped" || spawner === "archived"
                  ? {
                      delegatedCompletion: {
                        disposition: spawner === "stopped" ? "stopped" : "disposed",
                        nextGeneration: 2,
                        delivery: null,
                      },
                    }
                  : {},
              )}),
            (${ownerRun}, ${ownerId}, 2, 'test', 'completed', ${stoppedAt}, ${finishedAt}, '{}')`;
        if (kind === "command") {
          yield* sql`INSERT INTO command_runs
            (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES (${taskId}, ${ownerId}, 'spawner', ${command.command}, ${command.cwd},
              ${fixture.config.stateDir}, 'stopped', NULL, ${stoppedAt}, ${finishedAt}, ${stoppedAt}, ${stoppedAt})`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${ownerId}, 'spawner', 'root', 'test',
            ${kind === "delegate" ? "child-thread" : null}, 'app_owned', ${status}, ${stoppedAt}, ${stoppedAt},
            ${JSON.stringify({
              ...(result === null ? {} : { result }),
              ...(kind === "command" ? { command } : {}),
              completionDelivery: { state: payloadState, observedByRunId: null },
            })}, ${delivery})`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const entry = (yield* fixture.service.runNow).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe(outcome);
        if (outcome === "kept") {
          expect(entry?.reason).toContain("has no verified consumer in a completed run");
        }
        expect(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage ===
            "released",
        ).toBe(outcome === "removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(outcome === "kept");
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(
  (
    [
      ["failed", "removed"],
      ["pending", "kept"],
      ["running", "kept"],
    ] as const
  ).map(([status, outcome]) => ({ status, outcome })),
)(
  "a $status durable effect of a finished owner leaves its worktree $outcome",
  ({ status, outcome }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerId = ThreadId.make("thread-1");
        const ownerRun = RunId.make("owner-run");
        const finishedAt = DateTime.formatIso(at(-DAY_MS));
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            status: "completed",
            latestRunId: ownerRun,
            latestRunCompletedAt: at(-DAY_MS),
          }),
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${ownerRun}, ${ownerId}, 1, 'test', 'completed', ${finishedAt}, ${finishedAt}, '{}')`;
        // A failed effect is terminal: the outbox never retries it, so it cannot hold a release.
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "steer",
          command_id: "steer",
          thread_id: ownerId,
          effect_type: "provider-turn.steer",
          payload_json: "{}",
          status,
          available_at: finishedAt,
          created_at: finishedAt,
          updated_at: finishedAt,
        })}`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const entry = (yield* fixture.service.runNow).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe(outcome);
        if (outcome === "kept") {
          expect(entry?.reason).toContain("durable effect is pending");
        }
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(outcome === "kept");
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(["helper", "own command", "command of another chat"] as const)(
  "a result whose holding chat settled after it finished no longer holds the checkout (%s)",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerId = ThreadId.make("thread-1");
        const holderId = kind === "own command" ? ownerId : ThreadId.make("holder");
        const ownerRun = RunId.make("owner-run");
        const taskId = NodeId.make("node:delegated-task:settled-holder");
        const beforeResult = DateTime.formatIso(at(-4 * DAY_MS));
        const reportedAt = DateTime.formatIso(at(-3 * DAY_MS));
        const cutAt = DateTime.formatIso(at(-2 * DAY_MS));
        const settledAt = DateTime.formatIso(at(-DAY_MS));
        const command = {
          command: "echo result",
          cwd: fixture.worktree,
          logPath: "command.log",
          timeoutMinutes: 1,
        };
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            status: "completed",
            latestRunId: ownerRun,
            latestRunCompletedAt: at(-3 * DAY_MS),
            ...(kind === "helper" && {
              forkedFrom: { type: "node" as const, nodeId: taskId },
              lineage: {
                rootThreadId: holderId,
                parentThreadId: holderId,
                relationshipToParent: "subagent" as const,
              },
            }),
          }),
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${holderId}, 1, 'test', 'completed', ${beforeResult}, ${reportedAt}, '{}'),
            ('cut-reader', ${holderId}, 2, 'test', 'interrupted', ${reportedAt}, ${cutAt}, '{}'),
            (${ownerRun}, ${ownerId}, 3, 'test', 'completed', ${beforeResult}, ${reportedAt},
              ${JSON.stringify(kind === "helper" ? { delegatedTaskId: taskId } : {})})`;
        if (kind === "helper") {
          yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
            (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
            VALUES ('transfer', ${ownerId}, ${holderId}, 'spawner', 'subagent_result', 'consumed', ${reportedAt},
              ${JSON.stringify({ sourcePoint: { runId: ownerRun } })})`;
        }
        // The checkout is created at the real time, and only later work can concern it.
        const updatedAt = "2999-01-01T00:00:00.000Z";
        const result = "Final task result";
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${holderId}, 'spawner', 'root', 'test', ${kind === "helper" ? ownerId : null},
            'app_owned', 'completed', ${reportedAt}, ${updatedAt},
            ${JSON.stringify({
              result,
              ...(kind === "helper" ? {} : { command }),
              completionDelivery: {
                state: "acknowledged",
                observedByRunId: "cut-reader",
                observedAt: cutAt,
                resultFingerprint: resultFingerprint(result),
              },
            })}, 'acknowledged')`;
        const taskRow = sql`SELECT * FROM orchestration_v2_projection_subagents WHERE subagent_id = ${taskId}`;
        const recorded = yield* taskRow;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const release = fixture.service.runNow.pipe(
          Effect.map((report) => report.entries.find((row) => row.threadId === ownerId)),
        );
        const expectKept = (holder: string) =>
          Effect.gen(function* () {
            const entry = yield* release;
            expect(entry?.outcome, `${holder}: ${entry?.reason}`).toBe("kept");
            expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          });
        const settled = { settledOverride: "settled", settledReason: "agent", settledAt };
        const recordHolder = (thread: object) => sql`
          INSERT OR REPLACE INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${holderId}, 'project-1', 'Holder', 'test', 'full-access', 'default', ${beforeResult}, ${settledAt},
            ${JSON.stringify(thread)})`;

        yield* expectKept("no record of the holder");
        yield* recordHolder({ settledOverride: null, settledAt: null });
        yield* expectKept("open");
        yield* recordHolder({ ...settled, settledOverride: "active" });
        yield* expectKept("reopened");
        yield* recordHolder({ ...settled, settledReason: "parked" });
        yield* expectKept("parked, so it resumes");
        yield* recordHolder({ ...settled, settledAt: beforeResult });
        yield* expectKept("settled before the result finished");
        yield* recordHolder({ ...settled, settledAt: null });
        yield* expectKept("settled at an unknown time");

        yield* recordHolder(settled);
        for (const state of ["pending", "claimed", null]) {
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET completion_delivery_state = ${state} WHERE subagent_id = ${taskId}`;
          yield* expectKept(`settled with a delivery that is ${state}`);
        }
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = 'acknowledged' WHERE subagent_id = ${taskId}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'queued' WHERE run_id = 'cut-reader'`;
        yield* expectKept("settled with a queued run");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted' WHERE run_id = 'cut-reader'`;
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "resume",
          command_id: "resume",
          thread_id: holderId,
          effect_type: "provider-runtime.continue",
          payload_json: "{}",
          status: "pending",
          available_at: cutAt,
          created_at: cutAt,
          updated_at: cutAt,
        })}`;
        yield* expectKept("settled with a pending effect");
        yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = 'resume'`;
        for (const [sibling, payload] of [
          ["helper", {}],
          ["command", { command: { ...command, cwd: "/elsewhere" } }],
        ] as const)
          for (const [status, delivery] of [
            ["completed", "pending"],
            ["failed", "claimed"],
            ["running", null],
          ] as const) {
            yield* sql`INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, completed_at, updated_at,
               payload_json, completion_delivery_state)
              VALUES ('sibling', ${holderId}, 'spawner', 'root', 'test', 'app_owned', ${status},
                ${status === "running" ? null : cutAt}, ${cutAt}, ${JSON.stringify(payload)}, ${delivery})`;
            yield* expectKept(`settled with another ${sibling} ${status}, delivery ${delivery}`);
            yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'sibling'`;
          }

        const entry = yield* release;
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        // A chat that reopens still finds the result and who read it.
        expect(yield* taskRow).toEqual(recorded);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(["failed", "cancelled", "interrupted"] as const)(
  "a last run that ended %s releases its checkout only once its chat was settled after it",
  (status) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const runId = RunId.make("cut-run");
        const settled = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status,
          latestRunId: runId,
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledOverride: "settled",
          settledReason: "agent",
          settledAt: at(-DAY_MS),
        });
        const endedAt = DateTime.formatIso(at(-2 * DAY_MS));
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES (${runId}, ${settled.id}, 1, 'test', ${status}, ${endedAt}, ${endedAt}, '{}')`;
        fixture.setThreads([settled]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: settled.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const release = fixture.service.runNow.pipe(
          Effect.map((report) => report.entries.find((row) => row.threadId === settled.id)),
        );
        const open = { settledOverride: null, settledReason: null, settledAt: null } as const;
        const kept: ReadonlyArray<readonly [string, Partial<OrchestrationV2ThreadShell>]> = [
          ["open", open],
          ["reopened", { ...open, settledOverride: "active", unsettledAt: at(-DAY_MS) }],
          ["settled before the run ended", { settledAt: at(-3 * DAY_MS) }],
          ["parked, so it resumes", { settledReason: "parked" }],
          ["pinned", { pinnedAt: at(-DAY_MS) }],
          ["holding a queued message", { queueHeld: true }],
          ["waiting for another chat", { blockedOnThreadWait: true }],
          ["asked again after the run", { latestUserMessageAt: at(-DAY_MS) }],
          [
            "open with a usage-limit retry ahead",
            {
              ...open,
              status: "failed",
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            },
          ],
        ];
        for (const [reason, change] of kept) {
          fixture.setThreads([{ ...settled, ...change }]);
          const entry = yield* release;
          expect(entry?.outcome, `${reason}: ${entry?.reason}`).toBe("kept");
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }
        fixture.setThreads([{ ...settled, ...open }]);
        expect((yield* release)?.reason).toBe(
          `Last run ended ${status} and its thread was not settled as finished after it`,
        );

        fixture.setThreads([settled]);
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "restart",
          command_id: "restart",
          thread_id: settled.id,
          effect_type: "provider-runtime.continue",
          payload_json: "{}",
          status: "pending",
          available_at: endedAt,
          created_at: endedAt,
          updated_at: endedAt,
        })}`;
        expect((yield* release)?.reason).toContain("durable effect is pending");
        yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = 'restart'`;

        const entry = yield* release;
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(["fork", "subagent"] as const)(
  "a settled chat does not finish the cut-off run of a chat that shares its checkout (%s)",
  (relationshipToParent) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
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
          settledOverride: "settled",
          settledReason: "agent",
          settledAt: at(-DAY_MS),
        });
        const child = {
          ...owner,
          id: ThreadId.make("child"),
          latestRunId: childRunId,
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledOverride: null,
          settledReason: null,
          settledAt: null,
          lineage: {
            ...owner.lineage,
            parentThreadId: owner.id,
            relationshipToParent,
            sideChat: relationshipToParent === "fork",
          },
        };
        const recordParentRead = yield* seedDelegateResult(sql, {
          childId: child.id,
          childRunId,
          parentId: owner.id,
          observerRunId: ownerRunId,
        });
        yield* recordParentRead;
        fixture.setThreads([child, owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: ownerRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const queued = yield* decodeReleaseRequest(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
        );
        yield* fixture.ownershipStore.queueRelease({
          request: {
            ...queued,
            family: [child, owner].map((member) => ({
              threadId: member.id,
              runId: member.latestRunId!,
              projectId: member.projectId,
              lineage: member.lineage,
            })),
          },
        });
        for (const status of ["failed", "cancelled", "interrupted"] as const) {
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status} WHERE run_id = ${childRunId}`;
          yield* sql`UPDATE orchestration_v2_projection_subagents SET status = ${status}`;
          // A usage limit with no reset time and no work done moves to another account by itself.
          const limited = { lastErrorClass: "usage_limit", latestRunWorkDone: false } as const;
          fixture.setThreads([{ ...child, status, ...(status === "failed" && limited) }, owner]);
          expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: `Last run ended ${status} and its thread was not settled as finished after it`,
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }
        const settledAt = { settledOverride: "settled", settledAt: at(-DAY_MS) } as const;
        fixture.setThreads([{ ...child, status: "interrupted", ...settledAt }, owner]);
        const entry = (yield* fixture.service.runNow).entries[0];
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect("a cut-off helper of a linked machine waits for the launcher's own decision", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("cut-run");
      const helper = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "cancelled",
        latestRunId: runId,
        latestRunCompletedAt: at(-2 * DAY_MS),
        settledOverride: "settled",
        settledReason: "agent",
        settledAt: at(-DAY_MS),
        delegatedFrom: {
          environmentId: EnvironmentId.make("launcher"),
          threadId: ThreadId.make("launcher-thread"),
          title: "Launcher",
        },
      });
      fixture.setThreads([helper]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: helper.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("launching peer has not confirmed"),
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }),
  ),
);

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

it.live.each(["worktree", "repository", "uppercase", "bare"] as const)(
  "keeps an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const nested = `${worktree}/dist/nested`;
        if (kind === "worktree" || kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live("keeps a worktree whose ignored folder holds a gitfile pointing nowhere", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      // Packages such as conda-forge's `referencing` ship a test suite's dangling gitlink.
      yield* fs.makeDirectory(`${worktree}/dist/suite`, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: ../.git/modules/x\n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry?.reason).not.toBe("Contains a nested Git repository");
      expect(entry).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("ignored files"),
      });
      expect(yield* fs.exists(worktree)).toBe(true);
    }),
  ),
);

it.live("keeps a worktree whose gitfile target exists only with its trailing space", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      yield* fs.makeDirectory(`${worktree}/dist/suite/git `, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: git \n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry).toMatchObject({ outcome: "kept", reason: "Contains a nested Git repository" });
    }),
  ),
);

const submoduleCleanupFixture = (objectFormat: "sha1" | "sha256" = "sha1") =>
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

it.live("keeps edits that Git does not show because it reads another folder", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command } = yield* cleanupFixture();
      const tracked = NodePath.join(worktree, "tracked.txt");
      yield* fs.writeFileString(tracked, "uncommitted work\n");
      yield* command(repo, ["config", "extensions.worktreeConfig", "true"]);
      yield* command(worktree, ["config", "--worktree", "core.worktree", repo]);
      expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");

      const { entries } = yield* service.runNow;

      expect(entries).toEqual([
        expect.objectContaining({
          path: worktree,
          outcome: "kept",
          reason: expect.stringMatching(/^Git reads another folder in its place/),
        }),
      ]);
      expect(yield* fs.readFileString(tracked)).toBe("uncommitted work\n");
    }),
  ),
);

it.live.skipIf(isWindowsHost)(
  "keeps the registration of a worktree that a copy of it points at",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const original = NodePath.join(
          yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-original-" })),
          "feature",
        );
        yield* command(repo, ["worktree", "move", worktree, original]);
        yield* fs.copy(original, worktree);
        yield* fs.remove(NodePath.join(worktree, ".git"));
        yield* fs.symlink(NodePath.join(original, ".git"), NodePath.join(worktree, ".git"));

        const { entries } = yield* service.runNow;

        expect(entries).toEqual([
          expect.objectContaining({
            path: worktree,
            outcome: "kept",
            reason: "Git does not list this folder as a worktree",
          }),
        ]);
        expect((yield* command(original, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* command(repo, ["worktree", "list", "--porcelain"])).stdout).toContain(
          `worktree ${original}\n`,
        );
      }),
    ),
);

it.live.each(["repository", "worktree"] as const)(
  "inspects a %s in a pnpm store excluded from reclaimed bytes",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-store-" });
        const nested = `${worktree}/node_modules/.pnpm/nested`;
        yield* command(
          repo,
          kind === "worktree"
            ? ["worktree", "add", "-b", "nested", nested]
            : ["clone", "--no-hardlinks", repo, nested],
        );
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
        );
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
      }),
    ),
);

describe.skipIf(!isDarwinHost)("automatic cleanup on macOS", () => {
  it.live.each(["checkout", "nested submodule"] as const)(
    "keeps a tracked resource fork in the %s",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          let lateWrite: { child: string; fork: string } | undefined;
          const fixture = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                git.execute(input).pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      if (input.operation !== "StorageCleanup.localChanges") return;
                      if (input.cwd !== lateWrite?.child) return;
                      const { fork } = lateWrite;
                      yield* Effect.promise(() => NodeFSP.writeFile(fork, "owner data"));
                      lateWrite = undefined;
                    }),
                  ),
                ),
            }),
          );
          const cwd = location === "checkout" ? fixture.worktree : fixture.child;
          const fork = `${cwd}/tracked.txt/..namedfork/rsrc`;
          lateWrite = { child: fixture.child, fork };
          yield* fixture.fs.writeFileString(`${fixture.worktree}/.env`, "keep while held");
          expect((yield* fixture.command(cwd, ["status", "--porcelain"])).stdout).toBe("");
          const report = yield* fixture.service.runNow;
          const entry = report.entries.find((item) => item.path === fixture.worktree);
          expect(entry?.outcome, entry?.reason).toBe("kept");
          expect(entry?.reason).toMatch(/tracked POSIX metadata/i);
          expect(yield* fixture.fs.readFileString(fork)).toBe("owner data");
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/.env`)).toBe(
            "keep while held",
          );
        }),
      ),
  );
});

it.live("keeps an ignored repository inside a registered submodule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, submodule, command } = yield* submoduleCleanupFixture();
      const nested = `${submodule}/dist/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

const taskFolderFixture = Effect.fnUntraced(function* (
  folders: (repo: string) => ReadonlyArray<{ readonly name: string; readonly path: string }>,
) {
  const fixture = yield* cleanupFixture();
  const { fs, repo, command } = fixture;
  const trackedFolders = folders(repo);
  for (const { path } of trackedFolders) {
    yield* fs.makeDirectory(path, { recursive: true });
    yield* command(path, ["init", "-b", "main"]);
    yield* command(path, ["config", "user.email", "cleanup@example.test"]);
    yield* command(path, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(NodePath.join(path, "tracked.txt"), "original\n");
    yield* command(path, ["add", "."]);
    yield* command(path, ["commit", "-m", "initial"]);
  }
  const context = yield* Layer.build(
    layerTaskFoldersWithGit({ workspaceRoot: repo, trackedFolders, thread: null }).pipe(
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const taskFolders = Context.get(context, TaskFolders.TaskFolders);
  const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
  const { taskFolder } = yield* taskFolders.create({
    plan: plan!,
    branch: "task",
    projectStart: { refName: "main", baseRefName: "main" },
    startFromOrigin: false,
    projectCommands: "permitted",
  });
  fixture.setTaskFolders(taskFolders);
  return { ...fixture, taskFolders, taskFolder };
});
const nestedRepositories =
  (...names: ReadonlyArray<string>) =>
  (repo: string) =>
    names.map((name) => ({ name, path: NodePath.join(repo, "dist", name) }));

it.live("keeps a task folder while a process is starting in a checkout beside its project", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, setThreads, taskFolder } = yield* taskFolderFixture((repo) => [
        { name: "web", path: `${repo}-web` },
      ]);
      const sibling = taskFolder.repositories[0]!.worktreePath;
      expect(sibling.startsWith(`${taskFolder.projectPath}${NodePath.sep}`)).toBe(false);
      setThreads([shell({ branch: "task", worktreePath: taskFolder.projectPath })]);

      yield* withWorkspaceProcessStart(service.runNow, [sibling]);

      expect(yield* fs.exists(sibling)).toBe(true);
      expect(yield* fs.exists(taskFolder.projectPath)).toBe(true);
    }),
  ),
);

it.live("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
      const { service, fs, repo, command, taskFolders, taskFolder } = fixture;
      const { root } = taskFolder;
      const api = NodePath.join(root, "dist", "api");
      const web = NodePath.join(root, "dist", "web");
      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(NodePath.join(api, "tracked.txt"), "uncommitted\n");
      fixture.setThreads([shell({ branch: "task", worktreePath: root })]);

      const late = NodePath.join(web, "tracked.txt");
      fixture.writeDuringRemoval(late, () => NodeFSP.writeFile(late, "late edit\n"));
      const stopped = yield* service.runNow;
      expect(stopped.entries.find((entry) => entry.path === web)).toMatchObject({
        outcome: "kept",
        reason: "Files changed during removal (tracked.txt)",
      });
      expect(yield* fs.readFileString(late)).toBe("late edit\n");
      yield* command(web, ["checkout", "--", "tracked.txt"]);

      const report = yield* service.runNow;

      expect(
        report.entries
          .filter((entry) => entry.path?.startsWith(root))
          .map(({ path, outcome, reason }) => ({ path, outcome, reason }))
          .toSorted((left, right) => left.path!.localeCompare(right.path!)),
      ).toEqual([
        { path: root, outcome: "kept", reason: "Holds a repository that was kept" },
        { path: api, outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        { path: web, outcome: "removed", reason: expect.any(String) },
      ]);
      expect(report.entries.find((entry) => entry.path === web)?.bytes).toBeGreaterThan(0);
      expect(yield* fs.readFileString(NodePath.join(api, "tracked.txt"))).toBe("uncommitted\n");
      expect(yield* fs.exists(web)).toBe(false);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      yield* command(api, ["checkout", "--", "tracked.txt"]);
      yield* service.runNow;

      expect(yield* fs.exists(root)).toBe(false);
      expect(yield* fs.readFileString(NodePath.join(repo, "dist", "api", "tracked.txt"))).toBe(
        "original\n",
      );
    }),
  ),
);

it.live("keeps a task folder's checkout that left its branch during the checks", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let leaving: string | undefined;
      const fixture = yield* taskFolderFixture(nestedRepositories("api", "web")).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            git.execute(input).pipe(
              Effect.tap(() => {
                if (input.operation !== "StorageCleanup.localChanges" || input.cwd !== leaving)
                  return Effect.void;
                const cwd = leaving;
                leaving = undefined;
                const run = (args: ReadonlyArray<string>) =>
                  git.execute({ operation: "test.commit", cwd, args });
                return run(["checkout", "--detach"]).pipe(
                  Effect.andThen(run(["commit", "--allow-empty", "-m", "only copy"])),
                );
              }),
            ),
        }),
      );
      const { service, fs, command, taskFolder } = fixture;
      const api = NodePath.join(taskFolder.root, "dist", "api");
      fixture.setThreads([shell({ branch: "task", worktreePath: taskFolder.root })]);
      leaving = api;

      const { entries } = yield* service.runNow;

      expect(leaving).toBeUndefined();
      expect(entries.find(({ path }) => path === api)).toMatchObject({
        outcome: "kept",
        reason: "Repository or branch changed since check",
      });
      expect((yield* command(api, ["log", "-1", "--format=%s"])).stdout.trim()).toBe("only copy");
      expect(yield* fs.exists(NodePath.join(taskFolder.root, "dist", "web"))).toBe(false);
    }),
  ),
);

it.live.skipIf(isWindowsHost)(
  "keeps a task folder's checkout with file metadata that Git does not track",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
        const { service, fs, taskFolder } = fixture;
        const { root } = taskFolder;
        fixture.setThreads([shell({ branch: "task", worktreePath: root })]);
        const tracked = NodePath.join(root, "dist", "api", "tracked.txt");
        if (isDarwinHost) yield* fs.writeFileString(`${tracked}/..namedfork/rsrc`, "owner data");
        else
          NodeChildProcess.execFileSync("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; os.setxattr(sys.argv[1], 'user.codeship', b'owner data')",
            tracked,
          ]);

        const { entries } = yield* service.runNow;

        expect(
          entries.find(({ path }) => path === NodePath.join(root, "dist", "api")),
        ).toMatchObject({
          outcome: "kept",
          reason: expect.stringMatching(/tracked POSIX metadata/i),
        });
        expect(yield* fs.exists(tracked)).toBe(true);
        expect(yield* fs.exists(NodePath.join(root, "dist", "web"))).toBe(false);
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "reports the git metadata that a task folder's checkout left behind",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* taskFolderFixture(nestedRepositories("api"));
        const { service, fs, taskFolder } = fixture;
        const checkout = NodePath.join(taskFolder.root, "dist", "api");
        fixture.setThreads([shell({ branch: "task", worktreePath: taskFolder.root })]);
        const { leftovers } = yield* addUndeletableMetadata(fixture, checkout);

        const report = yield* service.runNow;

        const [leftover] = yield* leftovers;
        expect(yield* fs.exists(taskFolder.root)).toBe(false);
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            path: leftover,
            outcome: "kept",
            reason: "Holds files that changed during the removal or could not be deleted",
          }),
        );
      }),
    ),
);

it.live("keeps a submodule repository that another worktree uses", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, command } = yield* submoduleCleanupFixture();
      const second = NodePath.join(
        yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "second-" })),
        "second",
      );
      yield* command(submodule, ["worktree", "add", "--detach", second, "HEAD"]);
      yield* fs.writeFileString(`${second}/tracked.txt`, "staged only\n");
      yield* command(second, ["add", "tracked.txt"]);
      yield* command(second, ["restore", "--source=HEAD", "--worktree", "tracked.txt"]);

      const entry = (yield* service.runNow).entries.find(({ path }) => path === worktree);

      expect(entry).toMatchObject({
        outcome: "kept",
        reason: "Submodule repository is in use by another worktree",
      });
      expect((yield* command(second, ["show", ":tracked.txt"])).stdout).toBe("staged only\n");
    }),
  ),
);

it.live("keeps a submodule repository with a tag, ref or setting that no clone would have", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let isOffline = true;
      const { service, fs, repo, worktree, submodule, command } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            executeRemote: (input) =>
              git.executeRemote(
                isOffline && input.args[0] === "ls-remote"
                  ? { ...input, args: ["ls-remote", "--", "file:///unreachable"] }
                  : input,
              ),
          }),
        );
      const outcomeOf = Effect.map(service.runNow, ({ entries }) => {
        const entry = entries.find(({ path }) => path === worktree);
        return entry?.outcome === "kept" ? entry.reason : entry?.outcome;
      });
      yield* command(repo, ["tag", "-a", "v1", "-m", "release"]);
      yield* command(submodule, ["fetch", "--tags"]);
      expect(yield* outcomeOf).toBe("Submodule tags could not be compared with the remote");

      isOffline = false;
      const elsewhere = "https://example.test/private.git";
      for (const [what, arrange, undo] of [
        ["tag (refs/tags/note)", ["tag", "-a", "note", "-m", "only copy"], ["tag", "-d", "note"]],
        ["tag (refs/tags/draft)", ["tag", "draft", "HEAD:tracked.txt"], ["tag", "-d", "draft"]],
        ["tag (refs/tags/v1)", ["tag", "-f", "v1", "HEAD"], ["fetch", "--tags", "--force"]],
        [
          "ref (refs/private/draft)",
          ["update-ref", "refs/private/draft", "HEAD:tracked.txt"],
          ["update-ref", "-d", "refs/private/draft"],
        ],
        [
          "configuration (user.email)",
          ["config", "user.email", "work@example.test"],
          ["config", "--unset", "user.email"],
        ],
        [
          "configuration (remote.private.url)",
          ["remote", "add", "private", elsewhere],
          ["remote", "remove", "private"],
        ],
        [
          "configuration (remote.origin.url)",
          ["remote", "set-url", "origin", elsewhere],
          ["remote", "set-url", "origin", repo],
        ],
        [
          "configuration (submodule.child.url)",
          ["config", "submodule.child.url", elsewhere],
          ["config", "submodule.child.url", repo],
        ],
      ] as const) {
        yield* command(submodule, [...arrange]);
        expect(yield* outcomeOf).toBe(`Submodule repository has local ${what}`);
        yield* command(submodule, [...undo]);
      }
      expect(yield* outcomeOf).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
    }),
  ),
);

describe("proving what a fresh submodule clone would restore", () => {
  type Fixture = Effect.Success<ReturnType<typeof submoduleCleanupFixture>>;
  const inSubmodule =
    (...args: string[]) =>
    ({ command, submodule }: Fixture) =>
      command(submodule, args);
  const adminOf = ({ command, submodule }: Fixture) =>
    Effect.map(command(submodule, ["rev-parse", "--absolute-git-dir"]), ({ stdout }) =>
      stdout.trim(),
    );
  /** A second submodule of the same worktree, cloned from another URL or with other settings. */
  const addSubmodule = Effect.fnUntraced(function* (
    { command, worktree }: Fixture,
    url: string,
    name: string,
    ...options: string[]
  ) {
    const allowed = ["-c", "protocol.file.allow=always", ...options];
    yield* command(worktree, [...allowed, "submodule", "add", url, name]);
    yield* command(worktree, ["commit", "-m", `record ${name}`]);
    return `${worktree}/${name}`;
  });
  const outcomeOf = ({ service, worktree }: Fixture) =>
    Effect.map(service.runNow, ({ entries }) => {
      const entry = entries.find(({ path }) => path === worktree);
      return entry?.outcome === "kept" ? `kept: ${entry.reason}` : entry?.outcome;
    });

  it.live.each(["sha1", "sha256"] as const)(
    "removes a checkout whose submodules are plain %s clones",
    (objectFormat) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture(objectFormat);
          expect(
            (yield* inSubmodule("rev-parse", "--show-object-format")(fixture)).stdout.trim(),
          ).toBe(objectFormat);
          yield* addSubmodule(fixture, fixture.repo, "second");
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );

  it.live.each(["shallow", "deepened", "shared URL"] as const)(
    "removes an ordinary clone made by submodule update (%s)",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture();
          const { command, repo, worktree } = fixture;
          const url = NodeURL.pathToFileURL(repo).href;
          const link = (yield* command(repo, ["rev-parse", "main"])).stdout.trim();
          const declare = (key: string, value: string) =>
            command(worktree, ["config", "-f", ".gitmodules", "submodule.named." + key, value]);
          yield* declare("path", "second");
          yield* declare("url", kind === "shared URL" ? url + "-old" : url);
          if (kind !== "shared URL") yield* declare("shallow", "true");
          else {
            yield* command(repo, ["config", "submodule.named.url", url]);
            yield* command(repo, ["tag", "published", link]);
          }
          yield* command(worktree, ["add", ".gitmodules"]);
          yield* command(worktree, [
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${link},second`,
          ]);
          yield* command(worktree, ["commit", "-m", "declare a named submodule"]);
          yield* command(worktree, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
            "second",
          ]);
          const second = NodePath.join(worktree, "second");
          expect((yield* command(second, ["config", "remote.origin.url"])).stdout.trim()).toBe(url);
          if (kind !== "shared URL") {
            expect(
              (yield* command(second, ["rev-parse", "--is-shallow-repository"])).stdout.trim(),
            ).toBe("true");
            const fetch = (yield* command(second, ["config", "remote.origin.fetch"])).stdout.trim();
            expect(fetch).toBe("+refs/heads/main:refs/remotes/origin/main");
            if (kind === "deepened") {
              yield* command(second, ["-c", "protocol.file.allow=always", "fetch", "--unshallow"]);
              expect(
                (yield* command(second, ["rev-parse", "--is-shallow-repository"])).stdout.trim(),
              ).toBe("false");
            } else {
              yield* command(second, [
                "config",
                "remote.origin.fetch",
                "+refs/heads/other:refs/remotes/origin/other",
              ]);
              expect(yield* outcomeOf(fixture)).toContain(
                "local configuration (remote.origin.fetch)",
              );
              yield* command(second, ["config", "remote.origin.fetch", fetch]);
            }
          } else {
            expect((yield* command(second, ["tag", "--list"])).stdout.trim()).toBe("published");
          }
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );

  it.live.each(["origin", "upstream"] as const)(
    "matches Git's SSH-relative URL after deinit using the parent branch remote %s",
    (remote) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture();
          const { command, worktree, submodule } = fixture;
          yield* command(worktree, ["remote", "add", remote, "git@example.test:Org/project.git"]);
          yield* command(worktree, ["config", "branch.feature.remote", remote]);
          yield* command(worktree, [
            "config",
            "-f",
            ".gitmodules",
            "submodule.module.url",
            "../../Other/module.git",
          ]);
          yield* command(worktree, ["commit", "-am", "set relative URL"]);
          yield* command(worktree, ["config", "--unset", "submodule.module.url"]);
          yield* command(worktree, ["submodule", "init", "module"]);
          const url = (yield* command(worktree, ["config", "submodule.module.url"])).stdout.trim();
          expect(url).toBe("git@example.test:Other/module.git");
          yield* command(submodule, ["remote", "set-url", "origin", url]);
          yield* command(worktree, ["submodule", "deinit", "--force", "module"]);
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );

  const onlyCopies: ReadonlyArray<
    readonly [
      string,
      (fixture: Fixture) => Effect.Effect<unknown, GitCommandError | PlatformError, Scope.Scope>,
    ]
  > = [
    ["core.logallrefupdates=always", inSubmodule("config", "core.logallrefupdates", "always")],
    [
      "a changed filemode setting",
      Effect.fnUntraced(function* (fixture: Fixture) {
        // The test runner overrides core.filemode for every command. Inspect the clone's own file.
        const read = inSubmodule("config", "--local", "--bool", "core.filemode")(fixture);
        const original = (yield* read).stdout.trim();
        const changed = original === "true" ? "false" : "true";
        yield* inSubmodule("config", "--local", "core.filemode", changed)(fixture);
        expect((yield* read).stdout.trim()).toBe(changed);
      }),
    ],
    [
      "a repeated origin URL",
      (fixture) => inSubmodule("config", "--add", "remote.origin.url", fixture.repo)(fixture),
    ],
    ["a local nested update strategy", inSubmodule("config", "submodule.child.update", "rebase")],
    ["a nested URL override", inSubmodule("config", "submodule.child.url", "file:///private")],
    [
      "a custom fetch mapping",
      inSubmodule("config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/other"),
    ],
    [
      "an origin superseded by the parent's shared URL",
      ({ command, repo }) => command(repo, ["config", "submodule.module.url", "file:///another"]),
    ],
    [
      "a remote URL that only a sibling submodule declares",
      Effect.fnUntraced(function* (fixture: Fixture) {
        const other = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "sibling-" });
        yield* fixture.command(fixture.repo, ["clone", "--bare", "--quiet", ".", other]);
        yield* addSubmodule(fixture, other, "second");
        yield* inSubmodule("remote", "set-url", "origin", other)(fixture);
      }),
    ],
    [
      "a draft blob under refs/remotes/origin",
      Effect.fnUntraced(function* (fixture: Fixture) {
        const draft = `${fixture.submodule}/draft.txt`;
        yield* fixture.fs.writeFileString(draft, "only copy\n");
        const { stdout } = yield* inSubmodule("hash-object", "-w", "draft.txt")(fixture);
        yield* fixture.fs.remove(draft);
        yield* inSubmodule("update-ref", "refs/remotes/origin/draft", stdout.trim())(fixture);
      }),
    ],
    [
      "a note in the fsmonitor folder",
      Effect.fnUntraced(function* (fixture: Fixture) {
        const folder = `${yield* adminOf(fixture)}/fsmonitor--daemon`;
        yield* fixture.fs.makeDirectory(folder);
        yield* fixture.fs.writeFileString(`${folder}/notes.txt`, "only copy\n");
      }),
    ],
  ];
  it.live.each(onlyCopies)("keeps a submodule repository with %s", ([, arrange]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* submoduleCleanupFixture();
        yield* arrange(fixture);
        expect(yield* outcomeOf(fixture)).toMatch(/^kept: Submodule repository has local /);
      }),
    ),
  );

  it.live("removes a nested submodule whose .gitmodules sets update = checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* submoduleCleanupFixture();
        const { command, submodule, recordSubmodules } = fixture;
        yield* command(submodule, [
          "config",
          "--file",
          ".gitmodules",
          "submodule.child.update",
          "checkout",
        ]);
        yield* recordSubmodules();
        yield* command(submodule, ["submodule", "deinit", "--force", "child"]);
        yield* command(submodule, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "update",
          "--init",
        ]);
        expect(
          (yield* command(submodule, ["config", "submodule.child.update"])).stdout.trim(),
        ).toBe("checkout");
        expect(yield* outcomeOf(fixture)).toBe("removed");
      }),
    ),
  );

  it.live.skipIf(!gitHasReftable)(
    "checks private refs before removing a submodule with refs in a table",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture();
          const table = yield* addSubmodule(
            fixture,
            fixture.repo,
            "table",
            "-c",
            "init.defaultRefFormat=reftable",
          );
          expect(
            (yield* fixture.command(table, ["rev-parse", "--show-ref-format"])).stdout.trim(),
          ).toBe("reftable");
          yield* fixture.command(table, ["update-ref", "refs/worktree/draft", "HEAD"]);
          expect(yield* outcomeOf(fixture)).toContain("refs/worktree/draft");
          yield* fixture.command(table, ["update-ref", "-d", "refs/worktree/draft"]);
          yield* fixture.command(table, ["update-ref", "MERGE_AUTOSTASH", "HEAD"]);
          expect(yield* outcomeOf(fixture)).toContain("unfinished merge");
          yield* fixture.command(table, ["update-ref", "-d", "MERGE_AUTOSTASH"]);
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );
});

it.live("keeps a task folder's checkout with Git data that only it holds", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
      const { service, fs, command, taskFolder } = fixture;
      const api = NodePath.join(taskFolder.root, "dist", "api");
      const admin = (yield* command(api, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const patch = NodePath.join(admin, "lint-staged/1/unstaged.patch");
      yield* fs.makeDirectory(NodePath.dirname(patch), { recursive: true });
      yield* fs.writeFileString(patch, "only copy\n");
      fixture.setThreads([shell({ branch: "task", worktreePath: taskFolder.root })]);

      const { entries } = yield* service.runNow;

      expect(entries.find(({ path }) => path === api)).toMatchObject({
        outcome: "kept",
        reason: "Has Git data that only this checkout holds (lint-staged/1/unstaged.patch)",
      });
      expect(yield* fs.readFileString(patch)).toBe("only copy\n");
      expect(yield* fs.exists(NodePath.join(taskFolder.root, "dist", "web"))).toBe(false);
    }),
  ),
);

it.live("removes clean submodules recursively, including deinitialized repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const { service, repo, worktree, submodule, command, recordSubmodules } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.tap(() => {
                  if (input.args[0] !== "clean") return Effect.void;
                  editedDuringClean = true;
                  return fs.writeFileString(`${input.cwd}/tracked.txt`, "late edit\n");
                }),
              ),
          }),
        );
      yield* command(submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        `../${NodePath.basename(repo)}`,
        "stored",
      ]);
      const legacy = `${worktree}/legacy`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
      yield* command(worktree, ["submodule", "add", repo, "legacy"]);
      expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "child",
      ]);
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      yield* command(legacy, [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=cleanup@example.test",
        "commit",
        "-am",
        "record legacy children",
      ]);
      yield* command(legacy, ["push", "origin", "HEAD:legacy"]);
      yield* command(legacy, ["submodule", "deinit", "stored"]);
      yield* recordSubmodules();
      yield* command(submodule, ["submodule", "deinit", "stored"]);
      const checkpoint = (yield* command(submodule, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "checkpoint",
      ])).stdout.trim();
      yield* command(submodule, [
        "update-ref",
        "refs/t3/orchestration-v2/checkpoints/test",
        checkpoint,
      ]);
      const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const report = yield* service.runNow;
      expect(editedDuringClean).toBe(false);
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.exists(admin)).toBe(false);
    }),
  ),
);

it.live("keeps an ignored file that appears in a submodule while the removal is prepared", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let late: string | undefined;
      const { service, fs, worktree, child } = yield* submoduleCleanupFixture().pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            Effect.gen(function* () {
              const file = late;
              // The removal reads the submodule's index with this command.
              if (
                file !== undefined &&
                input.args.join(" ") === "ls-files --stage -z" &&
                NodePath.basename(input.cwd) === "child"
              ) {
                late = undefined;
                yield* Effect.promise(() => NodeFSP.writeFile(file, "only copy\n"));
              }
              return yield* git.execute(input);
            }),
        }),
      );
      const secret = `${child}/.env`;
      late = secret;

      const report = yield* service.runNow;

      expect(late).toBeUndefined();
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
      });
      expect(yield* fs.readFileString(secret)).toBe("only copy\n");
    }),
  ),
);

it.live("keeps a submodule with a Git folder of its own when a file appears in it", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* submoduleCleanupFixture();
      const { service, fs, worktree, child, command } = fixture;
      const admin = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const own = NodePath.join(child, ".git");
      yield* command(child, ["config", "--unset", "core.worktree"]);
      yield* fs.remove(own);
      yield* fs.rename(admin, own);
      const head = (yield* command(child, ["rev-parse", "HEAD"])).stdout;
      const late = NodePath.join(own, "late-file");
      fixture.writeDuringRemoval(late, () => NodeFSP.writeFile(late, "late\n"));

      const report = yield* service.runNow;

      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Files changed during removal (module/child/.git/late-file)",
      });
      expect((yield* command(child, ["rev-parse", "HEAD"])).stdout).toBe(head);
      expect(yield* fs.readFileString(late)).toBe("late\n");
    }),
  ),
);

it.live.each(["with", "without"] as const)(
  "keeps a file in the folder of a submodule that was never initialized, %s .gitmodules",
  (modules) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        if (modules === "with") {
          yield* fs.writeFileString(
            `${worktree}/.gitmodules`,
            '[submodule "module"]\n\tpath = module\n\turl = /unused\n',
          );
          yield* command(worktree, ["add", ".gitmodules"]);
        }
        yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
        yield* command(worktree, ["commit", "-m", "record uninitialized module"]);
        yield* fs.makeDirectory(`${worktree}/module`);
        yield* fs.writeFileString(`${worktree}/module/private.txt`, "only copy\n");

        const report = yield* service.runNow;

        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Has a file that is neither committed nor backed up (module/private.txt)",
        });
        expect(yield* fs.readFileString(`${worktree}/module/private.txt`)).toBe("only copy\n");
      }),
    ),
);

it.live("keeps edited, ignored and untracked files in nested submodules", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command } = yield* submoduleCleanupFixture();
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      yield* fs.writeFileString(`${child}/.env`, "local secret\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

      yield* fs.remove(`${child}/.env`);
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
      const report = yield* service.runNow;
      expect({
        outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/.env`))
          ? yield* fs.readFileString(`${child}/.env`)
          : null,
      }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });

      yield* fs.remove(`${child}/.env`);
      yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
      const untrackedReport = yield* service.runNow;
      expect({
        outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/notes.txt`))
          ? yield* fs.readFileString(`${child}/notes.txt`)
          : null,
      }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
    }),
  ),
);

it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, recordSubmodules } =
        yield* submoduleCleanupFixture();
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, [
          "--git-dir",
          childGit,
          "rev-parse",
          "refs/heads/local-only",
        ])).stdout.trim(),
      ).toBe(local);
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
          .stdout,
      ).toBe("unpublished work\n");
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished work\n");
    }),
  ),
);

it.live.each(["exclude rules", "configuration", "hook"] as const)(
  "keeps an old-form submodule whose embedded repository has local %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const legacy = `${worktree}/legacy`;
        yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
        yield* command(worktree, ["submodule", "add", repo, "legacy"]);
        yield* command(worktree, ["commit", "-am", "record legacy"]);
        expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
        const local =
          kind === "exclude rules"
            ? `${legacy}/.git/info/exclude`
            : kind === "hook"
              ? `${legacy}/.git/hooks/pre-commit`
              : `${legacy}/.git/config`;
        if (kind === "configuration") yield* command(legacy, ["config", "local.only", "keep me"]);
        else yield* fs.writeFileString(local, "# local\nlocal-only.txt\n");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("local"),
        });
        expect(yield* fs.exists(local)).toBe(true);
      }),
    ),
);

it.live("keeps submodules when stored repository metadata is malformed", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command } = yield* submoduleCleanupFixture();
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${childGit}/HEAD`, "not a ref\n");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "keep while the worktree stays\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("inspected") });
      expect(yield* fs.exists(worktree)).toBe(true);
      expect(yield* fs.readFileString(`${childGit}/HEAD`)).toBe("not a ref\n");
      expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe(
        "keep while the worktree stays\n",
      );
    }),
  ),
);

it.live("preserves late tracked edits when submodules were never initialized", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture();
      const { service, fs, worktree, command } = fixture;
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      yield* fs.writeFileString(
        `${worktree}/.gitmodules`,
        '[submodule "module"]\n\tpath = module\n\turl = /unused\n',
      );
      yield* command(worktree, ["add", ".gitmodules"]);
      yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
      yield* command(worktree, ["commit", "-m", "record uninitialized module"]);
      yield* fs.makeDirectory(`${worktree}/module`);
      const tracked = NodePath.join(worktree, "tracked.txt");
      fixture.writeDuringRemoval(tracked, () => NodeFSP.writeFile(tracked, "late edit\n"));
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Files changed during removal (tracked.txt)",
      });
      expect(yield* fs.readDirectory(`${worktree}/module`)).toEqual([]);
      expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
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

describe("orphan worktree reports", () => {
  it.live("keeps orphan results visible when thread results fill the report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads(
          Array.from({ length: 205 }, (_, index) =>
            shell({
              id: ThreadId.make(`busy-${index}`),
              branch: "busy",
              worktreePath: underWorktrees(fixture, `busy-${index}`),
              status: "running",
            }),
          ),
        );
        for (let index = 0; index < 205; index++) {
          yield* fixture.fs.makeDirectory(underWorktrees(fixture, `busy-${index}`));
        }
        const orphans = ["one", "two"].map((name) => underWorktrees(fixture, `repository/${name}`));
        for (const orphan of orphans) {
          yield* fixture.fs.makeDirectory(orphan, { recursive: true });
          yield* fixture.fs.utimes(orphan, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(
          report.entries
            .slice(0, 2)
            .map((entry) => entry.path)
            .sort(),
        ).toEqual(orphans);
        expect(report.counts).toEqual({ removed: 0, kept: 207, failed: 0 });
        expect(report.omittedCount).toBe(7);
      }),
    ),
  );

  it.live.each(["canonical", "win32", "linux"] as const)(
    "skips an ancestor of a referenced thread worktree (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform === "win32" ? "win32" : "linux"),
          );
          fixture.setThreads([]);
          const ancestor = underWorktrees(fixture, `repository/stack`);
          const worktree = `${ancestor}/feature`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
          const alias = `${fixture.repo}/alias`;
          if (platform === "canonical") yield* linkDirectory(worktree, alias);
          fixture.setStoredWorktreePaths([
            platform === "canonical"
              ? alias
              : platform === "win32"
                ? worktree.toUpperCase()
                : worktree,
          ]);
          yield* fixture.fs.utimes(ancestor, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktree)).toBe(true);
        }),
      ),
  );

  it.live("continues reporting when a project root cannot be probed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const loop = `${fixture.repo}/loop`;
        yield* linkDirectory(loop, loop);
        fixture.setProjectRoots([fixture.repo, loop]);
        const orphan = underWorktrees(fixture, `repository/orphan`);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 0 }),
        ]);
      }),
    ),
  );

  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = underWorktrees(
            fixture,
            `${location === "nested" ? "repository/" : ""}orphan`,
          );
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* linkDirectory(outside, `${orphan}/linked-directory`);
          yield* linkDirectory(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live.each(["active", "outside-active-snapshot"] as const)(
    "does not report a folder referenced by a thread (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const worktreePath = underWorktrees(fixture, `repository/referenced`);
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "referenced",
            worktreePath,
          ]);
          fixture.setThreads(
            location === "active"
              ? [shell({ branch: "referenced", worktreePath, status: "running" })]
              : [],
          );
          if (location !== "active")
            fixture.setStoredWorktreePaths([fixture.worktree, worktreePath]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries.filter((entry) => entry.threadId === null)).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "nested", "symlink"] as const)(
    "does not report a folder containing a project checkout (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const worktreePath = underWorktrees(fixture, `repository/project-checkout`);
          yield* fixture.fs.makeDirectory(`${worktreePath}/nested`, { recursive: true });
          const alias = `${fixture.repo}/alias`;
          if (location === "symlink") yield* linkDirectory(`${worktreePath}/nested`, alias);
          fixture.setProjectRoots([
            fixture.repo,
            location === "exact"
              ? worktreePath
              : location === "nested"
                ? `${worktreePath}/nested`
                : alias,
          ]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "contains", "symlink"] as const)(
    "does not report project internals under a custom managed root (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const source = `${fixture.repo}/src`;
          yield* fixture.fs.makeDirectory(`${source}/nested/deep`, { recursive: true });
          const alias = underWorktrees(fixture, `project-alias`);
          if (location === "symlink") {
            yield* linkDirectory(fixture.repo, alias);
            fixture.setProjectRoots([alias]);
          }
          if (location === "contains") fixture.setProjectRoots([fixture.repo, `${source}/nested`]);
          fixture.setSettings({
            worktreesDirectory: location === "contains" ? source : fixture.repo,
          });
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(`${source}/nested/deep`)).toBe(true);
        }),
      ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, customFolderOutcome: "removed" },
    { home: "a git worktree's dev", worktreeHome: true, customFolderOutcome: "kept" },
  ] as const)(
    "on $home home, a custom worktrees folder ends $customFolderOutcome",
    ({ worktreeHome, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? `${checkout}/.t3` : config.baseDir;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: `${baseDir}/worktrees`,
            }),
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree = NodePath.join(customFolder, "seeded");
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );

  it.live("skips symbolic links at both directory levels and disabled cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const outside = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.fs.makeDirectory(NodePath.join(outside, "checkout"));
        const projectDirectory = underWorktrees(fixture, `repository`);
        yield* fixture.fs.makeDirectory(projectDirectory);
        yield* linkDirectory(outside, underWorktrees(fixture, `linked-project`));
        yield* linkDirectory(
          NodePath.join(outside, "checkout"),
          NodePath.join(projectDirectory, "linked-checkout"),
        );
        yield* linkDirectory(
          NodePath.join(outside, "missing"),
          NodePath.join(projectDirectory, "dangling-link"),
        );
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        const orphan = NodePath.join(projectDirectory, "orphan");
        yield* fixture.fs.makeDirectory(orphan);
        fixture.disable();
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("reports ordinary folders with an honest reason and keeps their files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const folder = underWorktrees(fixture, `repository/leftover`);
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(NodePath.join(folder, "payload"), "leftover data");
        yield* fixture.fs.utimes(folder, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: folder,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, NodePath.join(folder, "payload")),
            reason: "No thread uses this folder, and it isn't a git worktree",
          }),
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fixture.fs.readFileString(NodePath.join(folder, "payload"))).toBe(
          "leftover data",
        );
      }),
    ),
  );

  it.live("reports linked worktrees nested deeper inside a plain folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = NodePath.join(fixture.config.worktreesDir, "repository", "replay");
        const deep = NodePath.join(fixture.config.worktreesDir, "repository", "deep");
        const worktrees = [NodePath.join(deep, "a", "b"), NodePath.join(replay, "1376")];
        for (const [index, worktree] of worktrees.entries()) {
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            `nested-${index}`,
            worktree,
          ]);
        }
        for (const folder of [...worktrees, NodePath.join(deep, "a"), deep, replay]) {
          yield* fixture.fs.utimes(folder, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(
          report.entries
            .map((entry) => ({ path: entry.path, reason: entry.reason }))
            .sort((left, right) => String(left.path).localeCompare(String(right.path))),
        ).toEqual(worktrees.map((path) => ({ path, reason: "No thread uses this worktree" })));
      }),
    ),
  );

  it.live("still reports a plain folder whose nested worktree registration is stale", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = NodePath.join(fixture.config.worktreesDir, "repository", "replay");
        const worktree = NodePath.join(replay, "1376");
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "locked", worktree]);
        yield* fixture.command(fixture.repo, ["worktree", "lock", worktree]);
        yield* fixture.fs.rename(worktree, NodePath.join(replay, "moved"));
        yield* fixture.fs.makeDirectory(worktree);
        yield* fixture.fs.utimes(replay, 1, 1);
        expect((yield* fixture.service.runNow).entries.map((entry) => entry.path)).toEqual([
          replay,
        ]);
      }),
    ),
  );

  it.live("does not report nested worktrees inside a project checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const project = NodePath.join(
          fixture.config.worktreesDir,
          "repository",
          "replay",
          "project",
        );
        const worktree = NodePath.join(project, "nested");
        yield* fixture.fs.makeDirectory(project, { recursive: true });
        fixture.setProjectRoots([fixture.repo, project]);
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
        for (const folder of [worktree, project]) yield* fixture.fs.utimes(folder, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
      }),
    ),
  );

  it.effect(
    "measures new orphans first and rotates cached refreshes when the budget runs out, not counting discovery",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const clock = yield* Clock.Clock;
          let now = NOW_MS;
          let parent: string | undefined;
          let slowDirectory: string | undefined;
          let slowDiscovery: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              currentTimeMillis: Effect.sync(() => now),
            }),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                fs.readDirectory(directory, options).pipe(
                  Effect.map((names) => {
                    if (directory === slowDirectory || directory === slowDiscovery) now += 30_000;
                    return directory === parent ? names.sort() : names;
                  }),
                ),
            }),
          );
          fixture.setThreads([]);
          parent = NodePath.join(fixture.config.worktreesDir, "repository");
          const cached = NodePath.join(parent, "a-cached");
          const later = NodePath.join(parent, "b-cached");
          const discovered = NodePath.join(parent, "c-discovered");
          for (const directory of [cached, later]) {
            yield* fs.makeDirectory(NodePath.join(directory, "build"), { recursive: true });
            yield* fs.utimes(directory, 1, 1);
          }
          const bundle = NodePath.join(later, "build", "bundle.js");
          yield* fs.writeFileString(bundle, "x".repeat(64 * 1024));
          const size = yield* allocatedBytes(fs, bundle);
          const first = yield* fixture.service.runNow;
          expect(first.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDirectory = NodePath.join(cached, "build");
          yield* fs.remove(bundle);
          yield* fs.makeDirectory(discovered);
          yield* fs.utimes(discovered, 1, 1);
          const second = yield* fixture.service.runNow;
          expect(second.entries.find((entry) => entry.path === discovered)?.bytes).toBe(0);
          expect(second.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDiscovery = parent;
          const third = yield* fixture.service.runNow;
          expect(third.entries.find((entry) => entry.path === later)?.bytes).toBe(0);
        }),
      ),
  );

  it.live("retains the last orphan size on a failed refresh and can refresh it later", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let unreadable: string | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              fs.readDirectory(
                directory === unreadable
                  ? NodePath.join(directory, "missing-directory")
                  : directory,
                options,
              ),
          }),
        );
        fixture.setThreads([]);
        const orphan = NodePath.join(fixture.config.worktreesDir, "repository", "orphan");
        const build = NodePath.join(orphan, "build");
        const bundle = NodePath.join(build, "bundle.js");
        yield* fs.makeDirectory(build, { recursive: true });
        yield* fs.writeFileString(bundle, "build output");
        yield* fs.utimes(orphan, 1, 1);
        const size = yield* allocatedBytes(fs, bundle);
        const orphanBytes = Effect.map(
          fixture.service.runNow,
          (report) => report.entries.find((entry) => entry.path === orphan)?.bytes,
        );
        expect(yield* orphanBytes).toBe(size);
        yield* fs.remove(bundle);
        unreadable = build;
        expect(yield* orphanBytes).toBe(size);
        unreadable = undefined;
        expect(yield* orphanBytes).toBe(0);
      }),
    ),
  );

  it.live("continues after an inaccessible directory's git probe", (context) =>
    runCleanupTest(
      Effect.gen(function* () {
        if ((yield* HostProcess.isWindows) || (yield* HostProcess.UserId) === 0)
          return context.skip();
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const blocked = underWorktrees(fixture, `a-inaccessible`);
        const orphan = underWorktrees(fixture, `z-repository/orphan`);
        yield* fixture.fs.makeDirectory(blocked);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.writeFileString(NodePath.join(orphan, "file"), "x");
        yield* fixture.fs.chmod(blocked, 0);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow.pipe(
          Effect.ensuring(fixture.fs.chmod(blocked, 0o700).pipe(Effect.orDie)),
        );
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: orphan,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, NodePath.join(orphan, "file")),
          }),
        ]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live.each(["win32", "linux"] as const)(
    "compares thread paths with host casing rules and excludes existing projects (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          fixture.setThreads([]);
          const parent = underWorktrees(fixture, `repository`);
          const referenced = NodePath.join(parent, "Referenced");
          const project = `${parent}/Project`;
          const nested = `${parent}/Nested`;
          for (const folder of [referenced, project, nested]) {
            yield* fixture.fs.makeDirectory(`${folder}/child`, { recursive: true });
            yield* fixture.fs.utimes(folder, 1, 1);
          }
          caseVariant = NodePath.join(parent, "REFERENCED");
          fixture.setStoredWorktreePaths([fixture.worktree, caseVariant]);
          fixture.setProjectRoots([fixture.repo, project, `${nested}/child`]);
          const report = yield* fixture.service.runNow;
          expect(report.entries.map((entry) => entry.path).sort()).toEqual(
            platform === "win32" ? [] : [referenced],
          );
        }),
      ),
  );

  it.live.each([
    ["win32", "cwd"],
    ["win32", "worktreePath"],
    ["linux", "cwd"],
    ["linux", "worktreePath"],
  ] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          caseVariant = NodePath.join(NodePath.dirname(fixture.worktree), "FEATURE");
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: caseVariant, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: caseVariant },
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live.each(["win32", "linux"] as const)(
    "matches a provider session at the worktree root with host casing rules (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          caseVariant = NodePath.join(NodePath.dirname(fixture.worktree), "FEATURE");
          fixture.setOpenSessionCwd(caseVariant);
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Provider session is still open" }
              : { outcome: "removed" },
          );
        }),
      ),
  );
});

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

describe("storage cleanup reports and local file policies", () => {
  it.effect.each([true, false])(
    "sweeps on runtime retirement rather than live error metadata, worktreeOnDelete=%s",
    (worktreeOnDelete) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 8,
            worktreeOnDelete,
          });
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, deletedAt: at(0) }),
          ]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
          const events = yield* Queue.unbounded<{
            readonly event: OrchestrationV2DomainEvent;
            readonly processed: Deferred.Deferred<void>;
          }>();
          yield* fixture.activate(
            Stream.fromQueue(events).pipe(
              Stream.flatMap(({ event, processed }) =>
                Stream.succeed(event).pipe(
                  Stream.concat(
                    // The next pull acknowledges that the listener handled this event.
                    Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain),
                  ),
                ),
              ),
            ),
          );
          yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* fixture.service.drain;
          const startupReads = fixture.snapshotReads();
          const publish = Effect.fn("StorageCleanupTest.publish")(function* (
            event: OrchestrationV2DomainEvent,
          ) {
            const processed = yield* Deferred.make<void>();
            yield* Queue.offer(events, { event, processed });
            yield* Deferred.await(processed);
            yield* fixture.service.drain;
          });
          const sessionUpdated = (
            status: "ready" | "error" | "stopped",
            text: string,
          ): OrchestrationV2DomainEvent => ({
            id: EventId.make(`event:session:${status}:${text}`),
            type: "provider-session.updated",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: {
              id: ProviderSessionId.make("session-1"),
              driver: ProviderDriverKind.make("pi"),
              providerInstanceId: ProviderInstanceId.make("pi"),
              status,
              cwd: fixture.worktree,
              model: null,
              capabilities: CodexProviderCapabilitiesV2,
              extensionStatuses: text === "" ? [] : [{ key: "watch", text }],
              createdAt: at(-DAY_MS),
              updatedAt: at(0),
              lastError: status === "error" ? "Rate limited" : null,
            },
          });
          yield* publish(sessionUpdated("ready", "Watching"));
          expect(fixture.snapshotReads()).toBe(startupReads);
          expect(fixture.sessionLiveChecks()).toBe(0);
          for (let index = 0; index < 5; index++) {
            yield* publish(sessionUpdated("error", `Watching ${index} files`));
            expect(fixture.snapshotReads()).toBe(startupReads);
          }
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 5 : 0);

          // Release removes the live entry before publishing its final error update.
          fixture.setSessionLive(false);
          yield* publish(sessionUpdated("error", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          yield* publish(sessionUpdated("stopped", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          fixture.setSessionLive(true);
          yield* publish({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: { ...shell({ deletedAt: at(0) }), lastVisitedAt: null },
          });
          // Deletion always sweeps so the deleted thread's checkpoint refs are pruned.
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete) + 1);
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);
        }),
      ),
  );
  it.effect("keeps an archived checkout without a completed run even after its age threshold", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestRunId: RunId.make("run-1"),
            status: "failed",
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 0, failed: 0 },
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        const page = yield* fixture.service.worktreeQueue({});
        expect(page.entries[0]).toMatchObject({
          action: null,
          hold: "The most recent run has not completed.",
        });
      }),
    ),
  );
  it.effect.each([
    { found: "is empty", file: null, outcome: "removed", reason: "Inactive for 30 days" },
    { found: "has files", file: "notes.md", outcome: "kept", reason: "Has local files (notes.md)" },
  ] as const)(
    "removes an idle No project thread's scratch folder past the retention only when it is empty ($found)",
    ({ file, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = NodePath.join(fixture.config.baseDir, "scratch");
          const folder = NodePath.join(scratchRoot, "quiet-otter");
          yield* fixture.fs.makeDirectory(folder, { recursive: true });
          if (file !== null)
            yield* fixture.fs.writeFileString(NodePath.join(folder, file), "scratch\n");
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({ path: folder, outcome, reason }),
          ]);
          expect(yield* fixture.fs.exists(folder)).toBe(file !== null);
        }),
      ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    {
      name: "a Git repository of its own",
      repository: ".git",
      reason: "Contains a nested Git repository",
    },
    {
      name: "a scheduled task",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      repository,
      scheduled,
      reason,
    }: {
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = NodePath.join(fixture.config.baseDir, "scratch");
          const folder = NodePath.join(scratchRoot, "quiet-otter");
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(NodePath.join(folder, "notes.md"), "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = NodePath.join(scratchRoot, "leftover");
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(NodePath.join(folder, "notes.md"))).toBe(true);
        }),
      ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(NodePath.join(fixture.worktree, ".git"));
        yield* fixture.fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules"));
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(NodePath.join(fixture.worktree, "node_modules"))).toBe(
          true,
        );
      }),
    ),
  );
  it.live.skipIf(isWindowsHost)(
    "keeps reporting git metadata that could not be deleted until its owner removes it",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const { service, fs, worktree } = fixture;
          const { leftovers } = yield* addUndeletableMetadata(fixture, worktree);

          const report = yield* service.runNow;

          const [leftover] = yield* leftovers;
          expect(report.entries.map(({ path, outcome }) => ({ path, outcome }))).toEqual([
            { path: worktree, outcome: "removed" },
            { path: leftover, outcome: "kept" },
          ]);
          expect(yield* fs.exists(worktree)).toBe(false);
          fixture.undeletable.clear();
          const later = yield* service.runNow;
          expect(later.entries).toEqual([
            expect.objectContaining({
              path: leftover,
              outcome: "kept",
              reason: "Holds files that changed during the removal or could not be deleted",
            }),
          ]);
          expect((yield* service.runNow).entries).toEqual(later.entries);
          expect(yield* fs.readFileString(NodePath.join(leftover!, "FETCH_HEAD"))).toBe("x\n");
          yield* fs.remove(leftover!, { recursive: true });
          expect((yield* service.runNow).entries).toEqual([]);
        }),
      ),
  );
  it.live.runIf(isWindowsHost)(
    "leaves a worktree whole while another program holds a file in its git metadata",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          const index = (yield* command(worktree, [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "index",
          ])).stdout.trim();

          const report = yield* withLockedWindowsFile(index, service.runNow);

          expect(report.entries).toEqual([
            expect.objectContaining({ path: worktree, outcome: "failed" }),
          ]);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* service.runNow).entries).toEqual([
            expect.objectContaining({ path: worktree, outcome: "removed" }),
          ]);
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live("keeps a record of leftover git metadata that it cannot read", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config } = yield* cleanupFixture();
        const record = NodePath.join(config.stateDir, "storage-cleanup-leftovers.json");
        yield* fs.writeFileString(record, "{");

        const report = yield* service.runNow;

        expect(report.entries).toContainEqual(
          expect.objectContaining({ path: record, outcome: "failed" }),
        );
        expect(yield* fs.readFileString(record)).toBe("{");
      }),
    ),
  );
  it.live("does not report recorded git metadata that a worktree uses again", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, worktree, command } = yield* cleanupFixture();
        yield* fs.writeFileString(NodePath.join(worktree, ".env"), "secret\n");
        const adminDir = (yield* command(worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const entry: StorageCleanupReportEntry = {
          kind: "worktree",
          outcome: "failed",
          reason: "earlier removal",
          path: worktree,
          projectPath: null,
          threadId: null,
          threadTitle: null,
          bytes: null,
          files: null,
        };
        yield* fs.writeFileString(
          NodePath.join(config.stateDir, "storage-cleanup-leftovers.json"),
          JSON.stringify([{ adminDir, entry }]),
        );

        const report = yield* service.runNow;

        expect(report.entries).toEqual([
          expect.objectContaining({ path: worktree, reason: "Has ignored files (.env)" }),
        ]);
      }),
    ),
  );
  it.live("skips a stored worktree path whose parent is a regular file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const legacyRoot = underWorktrees(fixture, `legacy-root`);
        yield* fixture.fs.writeFileString(legacyRoot, "");
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: `${legacyRoot}/stored-workspace` }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([]);
        expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
      }),
    ),
  );
  it.live.each([
    "replaced parent",
    "registration remains",
    "branch moved",
    "removed by Git",
    "empty sibling owned outside cleanup",
    "missing parent",
    "withdrawn before receipt read",
    "withdrawn before receipt rename",
  ] as const)("reconciles a claimed release after interruption (%s)", (state) =>
    runCleanupTest(
      Effect.gen(function* () {
        const ownershipStore = yield* WorktreeOwnershipStore;
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            completeRelease: (input) =>
              state === "withdrawn before receipt rename"
                ? ownershipStore
                    .setReleaseStage({
                      worktreePath: input.worktreePath,
                      claimToken: input.claimToken,
                      state: "active",
                      releaseStage: null,
                      requestJson: null,
                      holdReason: null,
                    })
                    .pipe(Effect.andThen(ownershipStore.completeRelease(input)))
                : ownershipStore.completeRelease(input),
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
          settledAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const contents = (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
        yield* ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        const parent = NodePath.dirname(fixture.worktree);
        const moved = NodePath.join(fixture.repo, "original-checkout");
        const stage = windowsRemovalStage(fixture.worktree);
        if (state === "replaced parent") {
          yield* fixture.fs.rename(parent, NodePath.join(fixture.repo, "original-checkout-parent"));
          yield* fixture.fs.writeFileString(parent, "replacement");
        } else if (state === "registration remains") {
          yield* fixture.fs.rename(fixture.worktree, moved);
        } else if (state === "branch moved") {
          yield* fixture.command(fixture.repo, ["worktree", "move", "--", fixture.worktree, moved]);
        } else {
          yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
          if (state === "missing parent") yield* Effect.promise(() => NodeFSP.rmdir(parent));
          if (state === "empty sibling owned outside cleanup")
            yield* fixture.fs.makeDirectory(stage);
        }
        if (state === "withdrawn before receipt read")
          fixture.setBeforeRemoval(
            Effect.gen(function* () {
              const current = yield* ownershipStore.getWorkspace(fixture.worktree);
              expect(
                yield* ownershipStore.setReleaseStage({
                  worktreePath: fixture.worktree,
                  claimToken: current?.releaseClaimToken,
                  state: "active",
                  releaseStage: null,
                  requestJson: null,
                  holdReason: null,
                }),
              ).toBe(true);
            }).pipe(Effect.orDie),
          );

        const emptySibling = state === "empty sibling owned outside cleanup";
        const report = yield* emptySibling
          ? fixture.service.runNow.pipe(Effect.provideService(HostProcess.Platform, "win32"))
          : fixture.service.runNow;
        if (state === "removed by Git" || state === "missing parent" || emptySibling) {
          if (emptySibling) expect(yield* fixture.fs.readDirectory(stage)).toEqual([]);
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "released",
            releaseStage: "released",
            requestJson: contents,
          });
          expect(report.entries).toEqual([]);
          expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
          return;
        }
        if (
          state === "withdrawn before receipt read" ||
          state === "withdrawn before receipt rename"
        ) {
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: null,
          });
          expect(report.entries).toMatchObject([
            {
              outcome: "kept",
              reason: "Owner withdrew or replaced the release request",
            },
          ]);
          return;
        }
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "quarantined",
          releaseStage: "releasing",
          requestJson: contents,
        });
        if (state === "replaced parent")
          expect(yield* fixture.fs.readFileString(parent)).toBe("replacement");
        if (state === "branch moved") {
          expect((yield* fixture.command(moved, ["branch", "--show-current"])).stdout.trim()).toBe(
            "feature",
          );
          expect(yield* fixture.fs.readFileString(NodePath.join(moved, "tracked.txt"))).toBe(
            "original\n",
          );
        }
        expect(report.entries).toMatchObject([
          {
            threadId: owner.id,
            outcome: "kept",
            reason:
              state === "replaced parent"
                ? "Cannot resolve checkout for release request"
                : state === "branch moved"
                  ? "Git lists the requested branch under a different path spelling. Check git worktree list --porcelain for a moved checkout or path alias"
                  : "Git still lists the missing checkout path. Inspect its registration with git worktree list --porcelain",
          },
        ]);
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  it.live.skipIf(!symlinksSupported)(
    "reports allocated bytes of single-link files without following symlinks",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree } = yield* cleanupFixture();
          yield* fs.writeFileString(`${worktree}/notes.txt`, "unsaved");
          const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
            allocatedBytes(fs, `${worktree}/${name}`),
          );
          const outside = yield* fs.makeTempDirectoryScoped();
          yield* fs.writeFileString(`${outside}/external`, "must not count");
          yield* fs.writeFileString(`${outside}/store-file`, "shared ".repeat(10_000));
          yield* fs.makeDirectory(`${worktree}/node_modules/nested`, { recursive: true });
          yield* fs.writeFileString(`${worktree}/node_modules/nested/file`, "count me");
          sizes.push(yield* allocatedBytes(fs, `${worktree}/node_modules/nested/file`));
          yield* fs.link(`${outside}/store-file`, `${worktree}/node_modules/hardlinked`);
          yield* linkDirectory(outside, `${worktree}/node_modules/directory-link`);
          yield* fs.symlink(`${outside}/external`, `${worktree}/node_modules/file-link`);
          yield* fs.symlink(`${outside}/missing`, `${worktree}/node_modules/dangling-link`);
          const report = yield* service.runNow;
          const bytes = sizes.reduce((sum, size) => sum + size, 0);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            retainedBytes: bytes,
            files: null,
          });
          expect(report.bytesFreed).toBe(0);
          expect(yield* fs.readFileString(`${outside}/external`)).toBe("must not count");
          expect(yield* fs.readFileString(`${outside}/store-file`)).toBe("shared ".repeat(10_000));
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live.each(["same-device", "other-device", "no-manifest"] as const)(
    "counts the pnpm virtual store only when its store forces copies (%s)",
    (store) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "pnpm-store-" });
          const statted: string[] = [];
          const { service, worktree } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              lstat: (target) => {
                statted.push(target);
                return fs.lstat(target);
              },
              stat: (target) =>
                fs
                  .stat(target)
                  .pipe(
                    Effect.map((info) =>
                      store === "other-device" && target === storeDir
                        ? { ...info, dev: info.dev + 1n }
                        : info,
                    ),
                  ),
            }),
          );
          const nodeModules = NodePath.join(worktree, "node_modules");
          yield* fs.writeFileString(`${worktree}/notes.txt`, "unsaved");
          yield* fs.makeDirectory(`${nodeModules}/.pnpm/pkg@1.0.0`, { recursive: true });
          yield* fs.makeDirectory(`${nodeModules}/.vite`);
          yield* fs.writeFileString(
            `${nodeModules}/.pnpm/pkg@1.0.0/index.js`,
            "clone ".repeat(10_000),
          );
          yield* fs.writeFileString(`${nodeModules}/.vite/deps.js`, "cache");
          if (store !== "no-manifest")
            yield* fs.writeFileString(
              `${nodeModules}/.modules.yaml`,
              JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
            );
          const counted = [
            ...(yield* fs.readDirectory(worktree)).flatMap((name) =>
              name === "node_modules" ? [] : [`${worktree}/${name}`],
            ),
            `${nodeModules}/.vite/deps.js`,
            ...(store === "no-manifest" ? [] : [`${nodeModules}/.modules.yaml`]),
            ...(store === "same-device" ? [] : [`${nodeModules}/.pnpm/pkg@1.0.0/index.js`]),
          ];
          const bytes = (yield* Effect.forEach(counted, (file) => allocatedBytes(fs, file))).reduce(
            (sum, size) => sum + size,
            0,
          );
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "kept", retainedBytes: bytes });
          expect(
            statted.includes(NodePath.join(nodeModules, ".pnpm", "pkg@1.0.0", "index.js")),
          ).toBe(store !== "same-device");
        }),
      ),
  );
  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        yield* fs.writeFileString(`${worktree}/notes.txt`, "unsaved");
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitInspections()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withWorkspaceLease(
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("removes a worktree whose .git file git-annex replaced with a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { service, worktree, fs } = fixture;
        yield* annexWorktree(fixture, worktree);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.effect.each(["progressing", "stalled"] as const)(
    "bounds a %s inspection by its filesystem progress",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const entered = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
          const resume = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
          const directories: string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                Effect.gen(function* () {
                  const index = directories.indexOf(directory);
                  if (index >= 0) {
                    yield* Deferred.succeed(entered[index]!, undefined);
                    yield* Deferred.await(resume[index]!);
                  }
                  return yield* fs.readDirectory(directory, options);
                }),
            }),
          );
          directories.push(fixture.worktree, NodePath.join(fixture.worktree, "nested"));
          yield* fs.makeDirectory(directories[1]!);
          yield* TestClock.setTime(NOW_MS);
          const sweep = yield* fixture.service.runNow.pipe(Effect.forkChild);
          for (const index of [0, 1]) {
            yield* Deferred.await(entered[index]!);
            yield* TestClock.adjust(
              index === 1 && scenario === "stalled" ? "31 seconds" : "18 seconds",
            );
            yield* Deferred.succeed(resume[index]!, undefined);
          }
          expect((yield* Fiber.join(sweep)).entries[0]?.outcome).toBe(
            scenario === "stalled" ? "kept" : "removed",
          );
        }),
      ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect("removes a worktree whose packages take over 30 seconds to walk", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const entered = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
        const slowPaths: string[] = [];
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files:
        // total walk exceeds 30 seconds while each filesystem step finishes within the stall bound.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                const index = slowPaths.indexOf(target);
                if (index >= 0 && (yield* Deferred.succeed(entered[index]!, undefined))) {
                  yield* Effect.sleep("18 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules", "pkg"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          NodePath.join(fixture.worktree, "node_modules", "pkg", "index.js"),
          "export {};\n",
        );
        const realWorktree = yield* fs.realPath(fixture.worktree);
        slowPaths.push(
          NodePath.join(realWorktree, "node_modules"),
          NodePath.join(realWorktree, "node_modules", "pkg"),
        );
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        for (const index of [0, 1]) {
          yield* Deferred.await(entered[index]!);
          yield* TestClock.adjust("18 seconds");
        }
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect("removes a worktree owned by a repository other than the project root", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const { fs, command, config } = fixture;
        const oldRepo = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-old-repo-" }),
        );
        yield* command(oldRepo, ["init", "-b", "main"]);
        yield* command(oldRepo, ["config", "user.email", "cleanup@example.test"]);
        yield* command(oldRepo, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(NodePath.join(oldRepo, "tracked.txt"), "original\n");
        yield* command(oldRepo, ["add", "."]);
        yield* command(oldRepo, ["commit", "-m", "initial"]);
        yield* fs.makeDirectory(NodePath.join(config.worktreesDir, "old-repo"), {
          recursive: true,
        });
        const oldWorktree = NodePath.join(config.worktreesDir, "old-repo", "feature");
        yield* command(oldRepo, ["worktree", "add", "-b", "feature", oldWorktree]);
        fixture.setThreads([shell({ branch: "feature", worktreePath: oldWorktree })]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === oldWorktree)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(oldWorktree)).toBe(false);
        expect((yield* command(oldRepo, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
          toGitMetadataPath(oldWorktree),
        );
      }),
    ),
  );
  it.effect.each([
    [
      "its owner's branch is cleared",
      (worktree: string) => [shell({ branch: null, worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its owner's branch changes",
      (worktree: string) => [shell({ branch: "other", worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its thread starts",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree, status: "running" }),
      ],
    ],
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
    [
      "an archived thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({
          id: ThreadId.make("thread-2"),
          branch: "feature",
          worktreePath: worktree,
          archivedAt: at(-DAY_MS),
        }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("keeps a worktree for a live session in a missing folder under its stored alias", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
        yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
        fixture.setThreads([shell({ branch: "feature", worktreePath: `${linkedParent}/feature` })]);
        fixture.setOpenSessionCwd(`${linkedParent}/feature/removed-folder`);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("waits out the server's own index refresh before calling the index locked", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command, setOnIndexRefreshWait } = yield* cleanupFixture();
        const adminDir = NodePath.resolve(
          (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim(),
        );
        const lock = NodePath.join(adminDir, "index.lock");
        // A new checkout's background refresh swaps its index in under index.lock.
        yield* fs.writeFileString(lock, "");
        const waited: string[] = [];
        setOnIndexRefreshWait((gitDir) =>
          Effect.gen(function* () {
            // The wait takes any spelling of the folder; Git for Windows prints forward slashes.
            waited.push(NodePath.resolve(gitDir));
            const refreshing = yield* fs.exists(lock);
            if (refreshing) yield* fs.remove(lock);
            return refreshing;
          }).pipe(Effect.orDie),
        );

        const report = yield* service.runNow;

        expect(report.entries[0]).toMatchObject({ path: worktree, outcome: "removed" });
        expect(new Set(waited)).toEqual(new Set([adminDir]));
      }),
    ),
  );
  it.live("compares the checked-out branch without a full status", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, fullStatusCalls, threadBranches } =
          yield* cleanupFixture();
        const changed = { outcome: "kept", reason: "Repository or branch changed" };
        yield* command(worktree, ["switch", "--orphan", "other"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* command(worktree, ["tag", "feature", "feature"]);
        // Newer Git refuses to create a tag named HEAD, but still reads one.
        yield* command(worktree, ["update-ref", "refs/tags/HEAD", "refs/heads/feature"]);
        yield* command(worktree, ["switch", "feature"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["feature"]);
        const index = (yield* command(worktree, ["rev-parse", "--git-path", "index"])).stdout;
        yield* fs.writeFileString(`${index.trim()}.lock`, "");
        const locked = (yield* service.runNow).entries[0];
        expect(locked).toMatchObject({
          outcome: "failed",
          projectPath: repo,
          path: worktree,
          threadId: "thread-1",
          threadTitle: "Thread",
        });
        expect(locked?.reason).toContain("Git index is locked");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        yield* fs.remove(`${index.trim()}.lock`);
        const gitFile = yield* fs.readFileString(`${worktree}/.git`);
        yield* overwriteGitFile(fs, `${worktree}/.git`, "gitdir: /missing-git-directory\n");
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* overwriteGitFile(fs, `${worktree}/.git`, gitFile);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(fullStatusCalls()).toBe(0);
      }),
    ),
  );
  it.live.each(["inactive", "deleted"] as const)(
    "keeps the edits that a merge stashed (%s chat)",
    (chat) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setDeletedThreads, setThreads } =
            yield* cleanupFixture();
          if (chat === "deleted") {
            setDeletedThreads([
              shell({ branch: "feature", worktreePath: worktree, deletedAt: at(-DAY_MS) }),
            ]);
            setThreads([]);
          }
          yield* command(worktree, ["branch", "topic", "main"]);
          yield* command(worktree, ["checkout", "topic"]);
          yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
          yield* command(worktree, ["checkout", "feature"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
          yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* command(worktree, ["stash", "list"])).stdout).toBe("");

          const entry = (yield* service.runNow).entries[0];

          expect(entry).toMatchObject({ outcome: "kept", reason: "Has an unfinished merge" });
          yield* command(worktree, ["merge", "--abort"]);
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        }),
      ),
  );
  it.live("removes a worktree once its cherry-pick and git am are over", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const patches = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-patches-" });
        yield* command(repo, ["format-patch", "--root", "-1", "-o", patches, "main"]);
        const [patch] = yield* fs.readDirectory(patches);
        const stopsAt = (args: string[]) =>
          Effect.gen(function* () {
            expect((yield* Effect.result(command(worktree, args)))._tag).toBe("Failure");
            expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
            return (yield* service.runNow).entries[0];
          });

        const picked = yield* stopsAt(["cherry-pick", "main"]);
        yield* command(worktree, ["cherry-pick", "--abort"]);
        const applied = yield* stopsAt(["am", NodePath.join(patches, patch!)]);
        yield* command(worktree, ["am", "--abort"]);

        expect(picked).toMatchObject({
          outcome: "kept",
          reason: "Has an unfinished cherry-pick",
        });
        expect(applied).toMatchObject({
          outcome: "kept",
          reason: "Has an unfinished rebase or git am",
        });
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "--root"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([".env", "notes.txt", "tracked.txt"] as const)(
    "protects local file %s during manual cleanup",
    (file) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree } = yield* cleanupFixture();
          expect(yield* service.latestReport).toBeNull();
          yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
          const report = yield* service.runNow;
          yield* service.drain;
          expect(report.trigger).toBe("manual");
          expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
            {
              outcome: "kept",
              path: worktree,
              threadId: "thread-1",
              threadTitle: "Thread",
              bytes: null,
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fs.exists(worktree)).toBe(true);
          expect(yield* service.latestReport).toEqual(report);
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
        }),
      ),
  );
  it.effect.each([
    ["unchanged", "removed", "No commits beyond the project branch"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["Unicode project branch", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        const projectBranch = state === "Unicode project branch" ? "main\u00a0" : "trunk";
        yield* command(repo, ["branch", "-m", "main", projectBranch]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged" || state === "Unicode project branch") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
          if (state === "Unicode project branch")
            yield* command(repo, ["branch", "main", "feature"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (outcome === "kept") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the project branch",
        });
      }),
    ),
  );
  it.live(
    "discovers trunk without a remote HEAD or tracking ref and removes an integrated worktree",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* command(repo, ["update-ref", "-d", "refs/remotes/origin/trunk"]);
          expect((yield* command(repo, ["for-each-ref", "refs/remotes/origin"])).stdout).toBe("");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "removed",
            reason: "Its changes are on the default branch",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live.each([
    ["cherry-picked", "removed", "Its changes are on the default branch"],
    ["cherry-picked with an extra commit", "kept", "Has commits beyond the default branch"],
    // Its slot is free and its chat may settle, but deleting needs the change on the branch now.
    ["cherry-picked and then overlapped", "kept", "Has commits beyond the default branch"],
  ] as const)(
    "a worktree whose commit reached the default branch by %s is %s",
    ([state, outcome, reason]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "shipped work\n");
          yield* command(worktree, ["commit", "-am", "shipped work"]);
          const shipped = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
          // -x changes the message: a pick in the same second as its commit would get the same SHA.
          yield* command(repo, ["cherry-pick", "-x", shipped]);
          expect((yield* command(repo, ["rev-parse", "main"])).stdout.trim()).not.toBe(shipped);
          if (state === "cherry-picked and then overlapped") {
            yield* fs.writeFileString(`${repo}/tracked.txt`, "later work\n");
            yield* command(repo, ["commit", "-am", "later work"]);
          }
          yield* command(repo, ["push", "origin", "main:main"]);
          yield* command(repo, ["fetch", "origin"]);
          yield* command(repo, ["remote", "set-head", "origin", "main"]);
          if (state === "cherry-picked with an extra commit") {
            yield* fs.writeFileString(`${worktree}/extra.txt`, "extra\n");
            yield* command(worktree, ["add", "extra.txt"]);
            yield* command(worktree, ["commit", "-m", "extra"]);
          }

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome, reason });
          expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live(
    "keeps worktree commits present on nondefault main but absent from advertised trunk",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
          yield* command(repo, ["push", "origin", "feature:main"]);
          expect(
            (yield* command(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]).pipe(Effect.exit))
              ._tag,
          ).toBe("Failure");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Has commits beyond the default branch",
          });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("unmerged work\n");
        }),
      ),
  );
  it.live("keeps the worktree when the remote default is unavailable even if main exists", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "trunk"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        // The remote HEAD names an unborn trunk; main exists but is not its default.
        yield* command(repo, ["push", "origin", "main"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Default branch is unavailable",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live("keeps the worktree and reports the failure when the unmerged-commit count fails", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        const { service, fs, repo, worktree, command, setThreads } = fixture;
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "shipped work\n");
        yield* command(worktree, ["commit", "-am", "shipped work"]);
        yield* command(repo, ["push", "origin", "main:main"]);
        yield* command(repo, ["fetch", "origin"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);
        fixture.failUnmergedCount(true);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("branch is unreadable");
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );

  it.live("fetches a failing default branch once per sweep and names the broken local ref", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const {
          service,
          fs,
          repo,
          worktree,
          command,
          setThreads,
          setStoredWorktreePaths,
          trackingBranchFetches,
        } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        const second = `${worktree}-2`;
        yield* command(repo, ["worktree", "add", "-b", "feature-2", second]);
        setStoredWorktreePaths([worktree, second]);
        setThreads([
          shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          shell({
            id: ThreadId.make("thread-2"),
            branch: "feature-2",
            worktreePath: second,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);
        yield* command(repo, ["commit", "--allow-empty", "-m", "remote only"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["reset", "--hard", "HEAD~1"]);
        yield* command(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        const trackingRef = yield* fs.readFileString(`${repo}/.git/refs/remotes/origin/main`);
        yield* fs.writeFileString(`${repo}/.git/refs/remotes/origin/main 2`, trackingRef);
        const report = yield* service.runNow;
        expect(trackingBranchFetches()).toBe(1);
        expect(report.entries).toHaveLength(2);
        for (const entry of report.entries) {
          expect(entry.outcome).not.toBe("removed");
          expect(entry.reason).toContain("broken local ref");
        }
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.exists(second)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["a tracked file", "tracked.txt", " M tracked.txt\n"],
    ["a private file", ".env", ""],
  ] as const)("keeps %s written after the last inspection", ([, name, status]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, fs, command, writeDuringRemoval } = yield* cleanupFixture();
        const late = NodePath.join(worktree, name);
        writeDuringRemoval(NodePath.join(worktree, "tracked.txt"), () =>
          NodeFSP.writeFile(late, "late edit\n"),
        );

        const report = yield* service.runNow;

        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: expect.stringMatching(/^Files changed during removal /),
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.readFileString(late)).toBe("late edit\n");
        expect(yield* fs.exists(NodePath.join(worktree, "tracked.txt"))).toBe(true);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe(status);
      }),
    ),
  );
  it.live("caps entries while preserving totals and prioritizing removals", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture();
        const threads = [];
        for (let i = 0; i < 205; i++) {
          const worktreePath = `${worktree}-${i}`;
          yield* fs.makeDirectory(worktreePath);
          threads.push(
            shell({
              id: ThreadId.make(`thread-${i + 2}`),
              branch: "feature",
              worktreePath,
              status: "running",
            }),
          );
        }
        threads.push(shell({ branch: "feature", worktreePath: worktree }));
        setThreads(threads);
        const report = yield* service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(report.omittedCount).toBe(6);
        expect(report.counts).toEqual({ removed: 1, kept: 205, failed: 0 });
        expect(report.entries[0]?.outcome).toBe("removed");
        expect(report.entries[0]?.bytes).toBeGreaterThan(0);
        expect(report.bytesFreed).toBe(report.entries[0]?.bytes);
      }),
    ),
  );
  it.live("keeps staged edits", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  // macOS and Windows file systems reject names that are not valid UTF-8.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps hidden edits to files whose names are not valid UTF-8",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          const git = yield* GitVcsDriver.GitVcsDriver;
          // Git unquotes C-quoted paths on stdin, which reaches a name a JS string cannot.
          const quoted = '"bad-\\377.txt"';
          const stdin = (args: string[], input: string) =>
            git.execute({ operation: "cleanup-test", cwd: worktree, args, stdin: input });
          const blob = (content: string) =>
            stdin(["hash-object", "-w", "--stdin"], content).pipe(
              Effect.map((result) => result.stdout.trim()),
            );
          const original = yield* blob("original\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${original}\t${quoted}\n`);
          yield* stdin(["checkout-index", "--stdin"], `${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "bad name"]);
          // The committed content moves on while the file on disk keeps the other version.
          const edited = yield* blob("edited\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${edited}\t${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "edit"]);
          yield* stdin(["update-index", "--assume-unchanged", "--stdin"], `${quoted}\n`);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect((yield* fs.readDirectory(worktree)).some((name) => name.startsWith("bad-"))).toBe(
            true,
          );
        }),
      ),
  );
  it.live("removes worktrees whose flagged files are unchanged or outside a sparse checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["update-index", "--skip-worktree", "tracked.txt"]);
        yield* fs.remove(`${worktree}/tracked.txt`);
        yield* command(worktree, ["update-index", "--assume-unchanged", ".gitignore"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([
    ["missing", "symlink"],
    ["tracked.txt", "symlink"],
    ["missing", "file"],
    ["tracked.txt", "file"],
  ] as const)("compares flagged tracked symlinks by target (%s as a %s)", ([target, kind]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const link = NodePath.join(worktree, "link");
        const usesJunction = isWindowsHost && kind === "symlink";
        const targetRoot = usesJunction ? yield* fs.makeTempDirectoryScoped() : null;
        const expectedTarget = targetRoot === null ? "tracked.txt" : yield* fs.realPath(targetRoot);
        const actualTarget =
          target === "tracked.txt"
            ? expectedTarget
            : targetRoot === null
              ? target
              : NodePath.join(expectedTarget, target);
        // Seed the index directly so this also exercises Git's plain-file link checkout.
        const { stdout } = yield* git.execute({
          operation: "cleanup-test.hash-link-target",
          cwd: worktree,
          args: ["hash-object", "-w", "--stdin"],
          stdin: expectedTarget,
        });
        yield* command(worktree, [
          "update-index",
          "--add",
          "--cacheinfo",
          `120000,${stdout.trim()},link`,
        ]);
        yield* command(worktree, ["commit", "-m", "link"]);
        yield* command(worktree, ["update-index", "--assume-unchanged", "link"]);
        // Without core.symlinks, Git checks a link out as a regular file holding its target.
        if (kind === "file") {
          yield* command(worktree, ["config", "core.symlinks", "false"]);
          yield* fs.writeFileString(link, actualTarget);
        } else if (usesJunction) {
          yield* linkDirectory(actualTarget, link);
        } else {
          yield* fs.symlink(actualTarget, link);
        }
        expect((yield* service.runNow).entries[0]).toMatchObject(
          target === "missing"
            ? { outcome: "kept", reason: expect.stringContaining("(link)") }
            : { outcome: "removed" },
        );
      }),
    ),
  );
  it.live.each([
    ["untracked", "Local changes exceed the inspection limit"],
    ["ignored", "Ignored files exceed the inspection limit"],
  ] as const)(
    "keeps a worktree when its %s file listing exceeds the inspection limit",
    ([kind, reason]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree } = yield* cleanupFixture();
          const files = Array.from({ length: 3000 }, (_, i) =>
            kind === "untracked"
              ? `${worktree}/many/untracked-file-with-a-long-name-${i}.txt`
              : `${worktree}/many/ignored-directory-with-a-long-name-${i}/.env`,
          );
          yield* fs.makeDirectory(`${worktree}/many`);
          yield* Effect.forEach(
            files,
            (file) =>
              Effect.gen(function* () {
                if (kind === "ignored") yield* fs.makeDirectory(file.slice(0, -"/.env".length));
                yield* fs.writeFileString(file, "local\n");
              }),
            { concurrency: 64, discard: true },
          );
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept", reason });
          expect(yield* fs.exists(files[0]!)).toBe(true);
        }),
      ),
  );
  it.live("serializes concurrent requests and returns each run's report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service } = yield* cleanupFixture();
        const reports = yield* Effect.all([service.runNow, service.runNow], {
          concurrency: "unbounded",
        });
        yield* service.drain;
        expect(
          reports.flatMap((report) => report.entries).filter((entry) => entry.kind === "worktree"),
        ).toMatchObject([{ outcome: "removed" }]);
        expect(yield* service.latestReport).toEqual(reports[1]);
      }),
    ),
  );
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        for (const name of ["one.png", "two.webm"]) {
          const file = config.browserArtifactsDir + "/" + name;
          yield* fs.writeFileString(file, "capture");
          yield* fs.utimes(file, 1, 1);
        }
        for (const name of ["server.log.1", "server.log.2", "server.log"]) {
          const file = config.logsDir + "/" + name;
          yield* fs.writeFileString(file, "log");
          yield* fs.utimes(file, 1, 1);
        }
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: 14,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: 6,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(20);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.exists(config.logsDir + "/server.log")).toBe(true);
        expect(yield* fs.exists(config.logsDir + "/server.log.1")).toBe(false);
        expect(yield* fs.exists(config.logsDir + "/server.log.2")).toBe(false);
      }),
    ),
  );
  it.live.each([
    { kind: "logs", name: "server.log.1", label: "rotated logs" },
    { kind: "browser-artifacts", name: "capture.png", label: "browser artifacts" },
  ] as const)("skips dangling symlinks during $kind cleanup", ({ kind, name, label }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        const directory = kind === "logs" ? `${config.logsDir}/nested` : config.browserArtifactsDir;
        yield* fs.makeDirectory(directory, { recursive: true });
        const expired = `${directory}/${name}`;
        const dangling = `${directory}/00-dangling-${name}`;
        const linked = `${directory}/01-linked-${name}`;
        yield* linkDirectory(NodePath.join(directory, "missing"), dangling);
        yield* linkDirectory(directory, linked);
        yield* fs.writeFileString(expired, "expired");
        yield* fs.utimes(expired, 1, 1);

        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind === kind)).toMatchObject([
          { outcome: "removed", reason: `Removed 1 ${label}`, files: 1, bytes: 7 },
        ]);
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual([
          `00-dangling-${name}`,
          `01-linked-${name}`,
        ]);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated logs" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* linkDirectory(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* linkDirectory(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              logsDir: `${disk}/home/logs`,
            }),
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("keeps external rotated logs when a scanned directory is replaced by a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const nested = `${yield* fs.realPath(config.logsDir)}/nested`;
        const outside = yield* fs.makeTempDirectoryScoped();
        const expired = `${outside}/server.log.1`;
        yield* fs.makeDirectory(nested);
        yield* fs.writeFileString(expired, "external log");
        yield* fs.utimes(expired, 1, 1);

        const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              Effect.gen(function* () {
                if (directory === nested) {
                  yield* fs.rename(nested, `${nested}-original`);
                  yield* fs.symlink(outside, nested);
                }
                return yield* fs.readDirectory(directory, options);
              }),
          }),
        );
        disable();
        enableFiles();
        const report = yield* service.runNow;
        expect(yield* fs.exists(expired)).toBe(true);
        expect(report.entries.find((entry) => entry.kind === "logs")).toMatchObject({
          outcome: "kept",
          reason: "No expired files",
        });
      }),
    ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, enableFiles } = yield* cleanupFixture();
        enableFiles();
        yield* fs.writeFileString(
          NodePath.join(repo, ".git", "worktrees", "feature", "index"),
          "not an index",
        );
        const { entries } = yield* service.runNow;
        expect(entries).toEqual([
          expect.objectContaining({
            kind: "worktree",
            outcome: "failed",
            reason: "git: Git command exited with a non-zero status.",
          }),
          expect.objectContaining({ kind: "browser-artifacts" }),
          expect.objectContaining({ kind: "logs" }),
        ]);
      }),
    ),
  );
  it.live("keeps a worktree that its owner locked, and says why", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["worktree", "lock", "--reason", "on a stick", worktree]);
        const { entries } = yield* service.runNow;
        expect(entries).toEqual([
          expect.objectContaining({
            outcome: "kept",
            reason: "The worktree is locked: on a stick",
          }),
        ]);
        expect(yield* fs.exists(NodePath.join(worktree, "tracked.txt"))).toBe(true);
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

/** A real repository with a backlog of held releases, and a cleanup host tests can stop and start on the same files. */
const lifecycleFixture = Effect.fn("test.lifecycleFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-lifecycle-acceptance-" }),
  );
  yield* fs.makeDirectory(config.stateDir, { recursive: true });
  const checkouts = NodePath.join(config.worktreesDir, "project");
  yield* fs.makeDirectory(checkouts, { recursive: true });
  const repo = NodePath.join(root, "repo");
  yield* fs.makeDirectory(repo);
  const command = (cwd: string, args: string[], env?: Record<string, string>) =>
    git
      .execute({ operation: "lifecycle-fixture", cwd, args, ...(env === undefined ? {} : { env }) })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* command(repo, ["init", "-b", "main"], { GIT_DEFAULT_REF_FORMAT: "files" });
  yield* command(repo, ["config", "user.email", "lifecycle@example.test"]);
  yield* command(repo, ["config", "user.name", "Lifecycle Fixture"]);
  yield* fs.writeFileString(NodePath.join(repo, "tracked.txt"), "base\n");
  yield* fs.writeFileString(NodePath.join(repo, ".gitignore"), ".env\n.t3/\nnode_modules/\n");
  yield* command(repo, ["add", "."]);
  yield* command(repo, ["commit", "-m", "initial"]);
  const baseHead = yield* command(repo, ["rev-parse", "HEAD"]);

  const addCheckout = Effect.fnUntraced(function* (
    name: string,
    kind: "committed" | "untouched" | "detached" = "committed",
  ) {
    const checkout = NodePath.join(checkouts, name);
    const branch = kind === "detached" ? null : `feat/${name}`;
    const target = branch === null ? ["--detach"] : ["-b", branch];
    yield* command(repo, ["worktree", "add", "-q", ...target, checkout, baseHead]);
    if (kind !== "untouched") {
      yield* fs.writeFileString(NodePath.join(checkout, "tracked.txt"), `work-${name}\n`);
      yield* command(checkout, ["commit", "-am", `commit ${name}`]);
    }
    const head = yield* command(checkout, ["rev-parse", "HEAD"]);
    return { worktreePath: yield* fs.realPath(checkout), branch, head };
  });
  type Checkout = Effect.Success<ReturnType<typeof addCheckout>>;

  const owner = (
    name: string,
    checkout: Checkout,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) => {
    const id = ThreadId.make(name);
    return shell({
      id,
      title: name,
      branch: checkout.branch,
      worktreePath: checkout.worktreePath,
      status: "completed",
      latestRunId: RunId.make(`run-${name}`),
      latestRunCompletedAt: at(0),
      settledOverride: null,
      settledReason: null,
      settledAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      ...overrides,
    });
  };

  let threads: ReadonlyArray<OrchestrationV2ThreadShell> = [];
  let terminal: OrchestrationV2ThreadShell | null = null;
  const pageSizes: Array<number> = [];
  let unboundedListCalls = 0;

  const openDatabase = Layer.build(
    worktreeOwnershipStoreLayer.pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(config.dbPath)),
    ),
  ).pipe(
    Effect.map((database) => ({
      sql: Context.get(database, SqlClient.SqlClient),
      store: Context.get(database, WorktreeOwnershipStore),
    })),
  );
  const seededAt = "2026-12-21T00:00:00.000Z";
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { sql, store } = yield* openDatabase;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES (
          ${ProjectId.make("project-1")}, 'Lifecycle', ${repo}, '[]', ${seededAt}, ${seededAt}
        )
      `;
      // One automatic page holds eight rows, so ten make the sweep wrap its cursor.
      for (let i = 0; i < 10; i++) {
        const worktreePath = NodePath.join(checkouts, `backlog-held-${i}`);
        yield* store.queueRelease({
          request: {
            threadId: ThreadId.make(`backlog-thread-${i}`),
            runId: RunId.make(`backlog-run-${i}`),
            worktreePath,
            branch: `feat/backlog-${i}`,
            durableRef: "refs/heads/main",
            head: baseHead,
            identity: "v2/1/2/3/4/5",
          },
        });
        yield* store.setReleaseStage({
          worktreePath,
          state: "quarantined",
          releaseStage: "releasing",
          holdReason: "Held pending backlog item",
        });
      }
    }),
  );

  const bootHost = () =>
    Effect.gen(function* () {
      const { sql, store: baseStore } = yield* openDatabase;
      const trackedStore: typeof baseStore = {
        ...baseStore,
        listPendingReleases: () =>
          Effect.sync(() => {
            unboundedListCalls += 1;
          }).pipe(Effect.andThen(baseStore.listPendingReleases())),
        listPendingReleasesPage: (input) =>
          baseStore.listPendingReleasesPage(input).pipe(
            Effect.tap((page) =>
              Effect.sync(() => {
                pageSizes.push(page.rows.length);
              }),
            ),
          ),
      };
      let terminalListener:
        | ((event: TerminalMetadataStreamEvent) => Effect.Effect<void>)
        | undefined;
      const activated = yield* Deferred.make<void>();
      const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const cleanupContext = yield* Layer.build(
        Layer.merge(StorageCleanup.layer, ThreadCommandExecutor.layer),
      ).pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(GitVcsDriver.GitVcsDriver, git),
        Effect.provideService(WorktreeOwnershipStore, trackedStore),
        Effect.provideService(Settings.ServerSettingsService, {
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          subscribeChanges: Effect.succeed(Stream.empty),
        } as unknown as Settings.ServerSettingsService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          list: () => Effect.succeed([{ workspaceRoot: repo }]),
          listShells: () =>
            Effect.succeed([
              {
                id: ProjectId.make("project-1"),
                title: "Lifecycle",
                workspaceRoot: repo,
              },
            ]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          getShellSnapshot: (input?: { location?: string }) =>
            Effect.sync(() => {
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
          getThreadShell: (id: ThreadId) =>
            Effect.sync(() => threads.find((t) => t.id === id) ?? null),
          getThreadWorktreeBaseRef: () => Effect.succeed(null),
          getThreadWorktreePaths: () =>
            Effect.sync(() =>
              threads.flatMap((t) =>
                t.worktreePath ? [{ threadId: t.id, worktreePath: t.worktreePath }] : [],
              ),
            ),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
            Effect.sync(() => ({
              threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
              archivedThreads: [],
            })),
          dispatch: () => Effect.succeed({ sequence: 0, storedEvents: [] }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(Orchestrator.OrchestratorV2, {
          streamDomainEvents: Stream.fromQueue(eventQueue),
          delegatedTaskResultPending: () => Effect.succeed(false),
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
          occupiedWorkspaces: Effect.succeed([]),
          isLive: () => Effect.succeed(false),
        } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
        Effect.provideService(TerminalManager.TerminalManager, {
          activeWorkspaces: Effect.sync(() => (terminal === null ? [] : [terminal.worktreePath!])),
          subscribeMetadata: (
            listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
          ) =>
            Effect.sync(() => {
              terminalListener = listener;
              return () => {
                terminalListener = undefined;
              };
            }).pipe(
              Effect.tap(() =>
                listener({
                  type: "snapshot",
                  terminals: terminal
                    ? [
                        {
                          threadId: terminal.id,
                          terminalId: "term-1",
                          cwd: terminal.worktreePath!,
                          worktreePath: terminal.worktreePath!,
                          status: "running",
                          pid: 4242,
                          exitCode: null,
                          exitSignal: null,
                          label: "zsh",
                          updatedAt: "2026-12-21T00:00:00.000Z",
                          hasRunningSubprocess: false,
                        } satisfies TerminalSummary,
                      ]
                    : [],
                }),
              ),
            ),
        } as unknown as TerminalManager.TerminalManager["Service"]),
        Effect.provideService(TaskFolders.TaskFolders, {
          find: () => Effect.succeed(null),
          remove: () => Effect.succeed({ removed: [], kept: [] }),
        } as unknown as TaskFolders.TaskFolders["Service"]),
        Effect.provideService(GitManager.GitManager, {
          invalidateStatus: () => Effect.void,
          branchPullRequest: () => Effect.succeed(null),
        } as unknown as GitManager.GitManager["Service"]),
        Effect.provideService(GitWorkflowService.GitWorkflowService, {
          currentBranch: (cwd: string) =>
            command(cwd, ["branch", "--show-current"]).pipe(Effect.map((name) => name || null)),
        } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
        Effect.provideService(ServerActivation, Deferred.await(activated)),
      );
      const service = Context.get(cleanupContext, StorageCleanup.StorageCleanup);
      const start = Effect.gen(function* () {
        yield* Deferred.succeed(activated, undefined);
        yield* service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* service.drain;
      });
      const closeTerminal = Effect.suspend(() => {
        const threadId = terminal!.id;
        terminal = null;
        return (
          terminalListener?.({
            type: "remove",
            threadId,
            terminalId: "term-1",
          }) ?? Effect.void
        );
      });
      const sweep = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const previous = yield* service.latestReport;
          yield* Queue.offer(eventQueue, {
            type: "run.updated",
            threadId,
            payload: { status: "completed" },
          } as unknown as OrchestrationV2DomainEvent);
          yield* service.reports.pipe(
            Stream.filter((report) => report !== null && report !== previous),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* service.drain;
        });
      return { sql, store: baseStore, service, start, closeTerminal, sweep };
    });

  /** Runs the host for one test step, then checks that it read the backlog in bounded pages. */
  const boot = <A, E, R>(
    use: (host: Effect.Success<ReturnType<typeof bootHost>>) => Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        pageSizes.length = 0;
        const host = yield* bootHost();
        for (const thread of threads) {
          yield* host.sql`
            INSERT OR REPLACE INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            ) VALUES (
              ${thread.id}, ${thread.projectId}, ${thread.title}, 'codex', 'full-access', 'default',
              ${seededAt}, ${seededAt}, ${JSON.stringify(thread)}
            )
          `;
          if (thread.latestRunCompletedAt !== null)
            yield* host.sql`
              INSERT OR REPLACE INTO orchestration_v2_projection_runs (
                run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
              ) VALUES (
                ${thread.latestRunId}, ${thread.id}, 1, 'codex', 'completed', ${seededAt},
                ${seededAt}, '{}'
              )
            `;
        }
        const result = yield* use(host);
        expect(unboundedListCalls).toBe(0);
        expect(pageSizes.length).toBeGreaterThan(0);
        expect(Math.max(...pageSizes)).toBeLessThanOrEqual(8);
        expect(yield* fs.exists(NodePath.join(config.stateDir, "worktree-pending-cursor"))).toBe(
          true,
        );
        return result;
      }),
    );

  /** Restores a released checkout the way the chat's next message does, then retires its recovery pin. */
  const wake = Effect.fnUntraced(function* (
    store: WorktreeOwnershipStore["Service"],
    thread: OrchestrationV2ThreadShell,
    checkout: Checkout,
  ) {
    const { worktreePath, head } = checkout;
    const guard = yield* WorkspaceGuard.WorkspaceGuard.pipe(
      Effect.provide(workspaceGuardLayer(repo)),
      Effect.provideService(WorktreeOwnershipStore, store),
    );
    const requestJson = (yield* store.getWorkspace(worktreePath))!.requestJson!;
    const request = yield* decodeReleaseRequest(requestJson);
    yield* guard.ensure(thread, { entryPoint: "send" });
    expect(yield* command(worktreePath, ["rev-parse", "HEAD"])).toBe(head);
    expect(yield* command(worktreePath, ["branch", "--show-current"])).toBe(checkout.branch ?? "");
    // The pin retires only against the head the restore recorded.
    expect((yield* store.getWorkspace(worktreePath))?.lastKnownHeadSha).toBe(head);
    expect(
      yield* store.setReleaseStage({
        worktreePath,
        state: "active",
        releaseStage: null,
        lastKnownHeadSha: head,
        requestJson: null,
        holdReason: null,
        expectedReleaseStage: "setup",
        expectedRequestJson: requestJson,
      }),
    ).toBe(true);
    expect(
      yield* retireSavedWorkPin(request, repo, config.stateDir).pipe(
        Effect.provideService(WorktreeOwnershipStore, store),
      ),
    ).toBe(true);
    expect(yield* command(repo, ["for-each-ref", "--format=%(refname)", request.durableRef])).toBe(
      "",
    );
  });

  return {
    fs,
    repo,
    command,
    addCheckout,
    owner,
    /** A side chat that shares its parent's checkout. */
    sideChat: (
      parent: OrchestrationV2ThreadShell,
      name: string,
      checkout: Checkout,
      overrides: Partial<OrchestrationV2ThreadShell> = {},
    ) =>
      owner(name, checkout, {
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "fork",
          rootThreadId: parent.id,
          sideChat: true,
        },
        ...overrides,
      }),
    setThreads: (next: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      threads = next;
    },
    openTerminal: (thread: OrchestrationV2ThreadShell) => {
      terminal = thread;
    },
    boot,
    wake,
  };
});

const lifecycleTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-lifecycle-" })),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerLiftedProcessDeadlines),
  ),
);

const neverRun = {
  status: "idle",
  latestRunId: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
} as const;

it.live.each([
  "finished",
  "never run",
  "never-run root of a finished side chat",
  "detached",
] as const)(
  "releases work once, keeps it released over a restart and restores it with the next message (%s)",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* lifecycleFixture();
      const { fs } = fixture;
      const checkout = yield* fixture.addCheckout(
        "work",
        kind === "never run" ? "untouched" : kind === "detached" ? "detached" : "committed",
      );
      const { worktreePath } = checkout;
      const owner = fixture.owner("owner", checkout, kind.startsWith("never") ? neverRun : {});
      fixture.setThreads(
        kind === "never-run root of a finished side chat"
          ? [owner, fixture.sideChat(owner, "side-chat", checkout)]
          : [owner],
      );
      const released = yield* fixture.boot(({ service, store, start, sweep }) =>
        Effect.gen(function* () {
          yield* start;
          yield* sweep(owner.id);
          expect(yield* fs.exists(worktreePath)).toBe(false);
          if (kind === "detached")
            expect((yield* service.worktreeQueue({})).entries).toContainEqual(
              expect.objectContaining({ threadId: owner.id, branch: "(detached)" }),
            );
          return yield* store.getWorkspace(worktreePath);
        }),
      );
      expect(released).toMatchObject({ state: "released", requestJson: expect.any(String) });
      yield* fixture.boot(({ store, start, sweep }) =>
        Effect.gen(function* () {
          yield* start;
          yield* sweep(owner.id);
          expect((yield* store.getWorkspace(worktreePath))?.requestJson).toBe(
            released!.requestJson,
          );
          yield* fixture.wake(store, owner, checkout);
        }),
      );
    }).pipe(Effect.provide(lifecycleTestLayer), Effect.scoped),
);

it.live.each(["running side chat", "undelivered result", "edited file", "open terminal"] as const)(
  "holds a checkout with its reason until that changes after a restart, then releases and restores it (%s)",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* lifecycleFixture();
      const { fs } = fixture;
      const checkout = yield* fixture.addCheckout("work");
      const { worktreePath, branch } = checkout;
      const parent = {
        environmentId: EnvironmentId.make("env-remote-parent"),
        threadId: ThreadId.make("thread-remote-parent"),
      };
      const sessionId = "link-session-1";
      const owner = fixture.owner(
        "owner",
        checkout,
        kind === "undelivered result"
          ? {
              delegatedFrom: { ...parent, title: "Parent" },
              linkOrigin: { sessionId, label: "Remote peer" },
            }
          : {},
      );
      const sideChats = (overrides: Partial<OrchestrationV2ThreadShell>) =>
        fixture.setThreads([
          owner,
          fixture.sideChat(owner, "side-chat", checkout, overrides),
          fixture.sideChat(owner, "never-run-side-chat", checkout, neverRun),
        ]);
      fixture.setThreads([owner]);
      if (kind === "running side chat")
        sideChats({
          status: "running",
          activeRunId: RunId.make("run-side-chat"),
          latestRunCompletedAt: null,
        });
      if (kind === "edited file")
        yield* fs.writeFileString(NodePath.join(worktreePath, "tracked.txt"), "dirty edit\n");
      if (kind === "open terminal") fixture.openTerminal(owner);
      yield* fixture.boot(({ sql, store, start, sweep }) =>
        Effect.gen(function* () {
          if (kind === "undelivered result")
            yield* sql`
              INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
              ) VALUES (
                'item-1', ${owner.id}, ${owner.latestRunId}, 1, 'assistant_message', 'completed',
                '2026-12-21T00:00:00.000Z', ${JSON.stringify({ text: "Delegated task complete." })}
              )
            `;
          yield* start;
          yield* sweep(owner.id);
          expect(yield* fs.exists(worktreePath)).toBe(true);
          const holdReason = (yield* store.getWorkspace(worktreePath))?.holdReason;
          expect(holdReason).toBeTruthy();
          if (kind === "undelivered result")
            expect(holdReason).toContain(peerResultHold.slice(0, 30));
        }),
      );

      if (kind === "running side chat") sideChats({});
      if (kind === "edited file")
        yield* fixture.command(worktreePath, ["checkout", "--", "tracked.txt"]);
      yield* fixture.boot(({ sql, store, start, closeTerminal, sweep }) =>
        Effect.gen(function* () {
          if (kind === "undelivered result")
            yield* sql`
              INSERT INTO delegate_result_receipts (
                thread_id, run_id, project_id, worktree_path, branch, session_id,
                parent_environment_id, parent_thread_id, fingerprint
              ) VALUES (
                ${owner.id}, ${owner.latestRunId}, ${owner.projectId}, ${worktreePath}, ${branch},
                ${sessionId}, ${parent.environmentId}, ${parent.threadId},
                ${delegateResultReceipt(
                  parent.environmentId,
                  parent.threadId,
                  owner.id,
                  owner.latestRunId!,
                  "Delegated task complete.",
                )}
              )
            `;
          yield* start;
          if (kind === "open terminal") {
            expect(yield* fs.exists(worktreePath)).toBe(true);
            yield* closeTerminal;
          }
          yield* sweep(owner.id);
          expect(yield* fs.exists(worktreePath)).toBe(false);
          expect((yield* store.getWorkspace(worktreePath))?.state).toBe("released");
          yield* fixture.wake(store, owner, checkout);
        }),
      );
    }).pipe(Effect.provide(lifecycleTestLayer), Effect.scoped),
);

it.live("keeps shared, private and damaged checkouts with their reasons over a restart", () =>
  Effect.gen(function* () {
    const fixture = yield* lifecycleFixture();
    const { fs, repo, command } = fixture;
    const shared = yield* fixture.addCheckout("shared");
    const secret = yield* fixture.addCheckout("private");
    const damaged = yield* fixture.addCheckout("damaged");
    const owners = [
      fixture.owner("shared-a", shared),
      fixture.owner("shared-b", shared),
      fixture.owner("private", secret),
      fixture.owner("damaged", damaged),
    ];
    fixture.setThreads(owners);
    yield* fs.writeFileString(NodePath.join(secret.worktreePath, ".env"), "SECRET=1\n");
    const blob = yield* command(damaged.worktreePath, ["rev-parse", "HEAD:tracked.txt"]);
    yield* fs.remove(NodePath.join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    for (let run = 0; run < 2; run++)
      yield* fixture.boot(({ store, start, sweep }) =>
        Effect.gen(function* () {
          yield* start;
          for (const { id } of owners) yield* sweep(id);
          for (const { worktreePath } of [shared, secret, damaged]) {
            expect(yield* fs.exists(worktreePath)).toBe(true);
            expect((yield* store.getWorkspace(worktreePath))?.holdReason).toBeTruthy();
          }
          expect((yield* store.getWorkspace(shared.worktreePath))?.holdReason).toContain(
            "Multiple independent threads",
          );
        }),
      );
    expect(yield* fs.readFileString(NodePath.join(secret.worktreePath, ".env"))).toBe("SECRET=1\n");
  }).pipe(Effect.provide(lifecycleTestLayer), Effect.scoped),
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
