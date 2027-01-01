// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import * as WorkspaceGuard from "./workspace/WorkspaceGuard.ts";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { TerminalMetadataStreamEvent, TerminalSummary } from "@t3tools/contracts/terminal";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "./config.ts";
import { layerLiftedProcessDeadlines } from "./testUtils/liftedProcessDeadlines.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import {
  WorktreeOwnershipStore,
  decodeReleaseRequest,
  layer as worktreeOwnershipStoreLayer,
} from "./workspace/WorktreeOwnershipStore.ts";
import { retireSavedWorkPin } from "./workspace/worktreeProvenance.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { delegateResultReceipt, peerResultHold } from "./peer/DelegateResultReceipt.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { ServerActivation } from "./serverActivation.ts";
import { expect, it } from "@effect/vitest";
import { at, neverRun, shell, workspaceGuardLayer } from "./storageCleanup.testkit.ts";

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
