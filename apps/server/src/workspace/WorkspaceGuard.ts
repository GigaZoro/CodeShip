import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import { retireSavedWorkPin } from "./worktreeProvenance.ts";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  idleInstallBytes,
  restoreIdleInstall,
} from "../../../../scripts/lib/install-worktree-dependencies.ts";
import { inspectQueueCheckout, savedRefsHold } from "./worktreeRelease.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { currentParkedWork } from "@t3tools/contracts/orchestrationV2";
import { TerminalCwdStatError, type TerminalCwdNotFoundError } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { TerminalCwdRecovery } from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { reviewCheckoutProblem } from "../vcs/projectWorktree.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import { makeWorktreeRecovery } from "./restoreMissingWorktree.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { recoverSavedWork } from "./savedWorkRecovery.ts";
import {
  decodeReleaseRequest,
  SAVED_WORK_PREFIX,
  WorktreeOwnershipStore,
} from "./WorktreeOwnershipStore.ts";
import { canonicalize, foldedWorkspacePath, withWorkspaceLease } from "./workspaceLease.ts";
import {
  formatWorkspaceRecoveryNotice,
  isWorkspaceDiskFull,
  isWorkspaceGitTimeout,
  isWorktreeRecreateError,
  makeOwnershipReads,
  WorkspaceGuard,
  WorkspaceMissingDiagnostic,
  WorktreeRecreateError,
  type EnsureOptions,
  type RecoveredWorktree,
  type WorkspaceEntryPoint,
  type WorkspaceGuardOutcome,
  type WorkspaceMissingReason,
  type WorktreeRecoveryError,
  type WorktreeThread,
} from "./WorkspaceGuardService.ts";

export {
  formatWorkspaceRecoveryNotice,
  isWorkspaceBreakerTripped,
  layerNoop,
  MANAGED_WORKTREE_LOCK_REASON,
  WorkspaceGuard,
  WorkspaceMissingDiagnostic,
  WorkspaceMissingReason,
  WorktreeRecreateError,
  WorktreeRecreateNoBaseError,
  type EnsureOptions,
  type LiveWorktreeHead,
  type RecoveredWorktree,
  type WorkspaceEntryPoint,
  type WorkspaceGuardOutcome,
  type WorktreeRecoveryError,
  type WorktreeThread,
} from "./WorkspaceGuardService.ts";

const workspaceGuardTotal = Metric.counter("t3_workspace_guard_total", {
  description: "Workspace guard checks by entry point and outcome.",
  incremental: true,
});

const recordOutcome = (entryPoint: WorkspaceEntryPoint, outcome: string) =>
  Metric.update(
    Metric.withAttributes(workspaceGuardTotal, { entry_point: entryPoint, outcome }),
    1,
  );

// Module state so every guard instance (server runtime, terminal launcher) shares one flight per
// checkout; a waiter re-inspects after the flight and finds the checkout the first one recovered.
const flights = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();
const singleflight = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const flight = flights.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    flights.set(key, flight);
    flight.users++;
    return flight.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          flight.users--;
          if (flight.users === 0) flights.delete(key);
        }),
      ),
    );
  });

// Runtimes without the ownership store (focused tests, CLI) keep the breaker for the process.
const memoryBreakers = new Map<string, string>();

const makeWorkspaceGuard = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recovery = yield* makeWorktreeRecovery;
  const diskCheck = yield* HostResources.makeWorkspaceDiskCheck;
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const gitContext = yield* Effect.context<
    GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
  >();
  const { ownershipStore, workspaceRow, isReserved, releaseYields } = yield* makeOwnershipReads;
  const canonicalKey = (worktreePath: string) =>
    canonicalize(fileSystem, path, path.resolve(worktreePath)).pipe(
      Effect.map(foldedWorkspacePath),
    );
  const readBreaker = (worktreePath: string) =>
    ownershipStore === undefined
      ? canonicalKey(worktreePath).pipe(Effect.map((key) => memoryBreakers.get(key) ?? null))
      : ownershipStore.readRecoveryBreaker(worktreePath).pipe(Effect.orElseSucceed(() => null));
  const writeBreaker = (worktreePath: string, value: string | null) =>
    ownershipStore === undefined
      ? canonicalKey(worktreePath).pipe(
          Effect.map((key) => {
            if (value === null) memoryBreakers.delete(key);
            else memoryBreakers.set(key, value);
            return true;
          }),
        )
      : ownershipStore.writeRecoveryBreaker(worktreePath, value).pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            Effect.logWarning("failed to persist the workspace recovery breaker", { cause }).pipe(
              Effect.as(false),
            ),
          ),
        );
  const recordHead = Effect.fn("WorkspaceGuard.recordHead")(function* (
    thread: WorktreeThread,
    worktreePath: string,
    head: { readonly headSha: string | null; readonly headState: "branch" | "detached" },
  ) {
    if (ownershipStore === undefined || head.headSha === null) return;
    const row = yield* workspaceRow(worktreePath);
    if (row !== null && row.lastKnownHeadSha === head.headSha && row.headState === head.headState)
      return;
    yield* ownershipStore
      .upsertWorkspace({
        worktreePath,
        ...(row === null ? { projectId: thread.projectId, branch: thread.branch } : {}),
        lastKnownHeadSha: head.headSha,
        headState: head.headState,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to record the workspace head", { cause }),
        ),
      );
  });

  /** True when the archived dependencies were damaged, so only setup can bring them back. */
  const restoreDependencies = Effect.fn("WorkspaceGuard.restoreDependencies")(function* (
    projectRoot: string,
    worktreePath: string,
    branch: string | null,
  ) {
    const failed = (cause: unknown) => new WorktreeRecreateError({ worktreePath, branch, cause });
    const peakBytes = yield* Effect.tryPromise({
      try: () => idleInstallBytes(projectRoot, worktreePath),
      catch: failed,
    });
    if (peakBytes !== null) {
      const shortage = yield* diskCheck([], worktreePath, { operation: "restore", peakBytes });
      if (shortage)
        return yield* failed(
          new GitCommandError({
            operation: "WorkspaceGuard.restoreDependencies",
            command: "restore",
            cwd: worktreePath,
            reason: "disk_full",
            freeBytes: shortage.freeBytes,
            detail: HostResources.describeDiskShortage(shortage),
          }),
        );
    }
    const restored = yield* Effect.tryPromise({
      try: () => restoreIdleInstall(projectRoot, worktreePath),
      catch: failed,
    }).pipe(Effect.uninterruptible);
    if (restored !== false) return false;
    yield* Effect.logWarning("the archived dependencies were damaged and are gone", {
      worktreePath,
    });
    return true;
  }, HostResources.withWorkspaceDiskReservation);

  const ensureManaged = Effect.fn("WorkspaceGuard.ensureManaged")(function* (
    thread: WorktreeThread,
    worktreePath: string,
    options: EnsureOptions,
  ) {
    const { branch } = thread;
    const fail = (reason: WorkspaceMissingReason, extra?: { expectedSha?: string }) =>
      Effect.fail(new WorkspaceMissingDiagnostic({ reason, worktreePath, branch, ...extra }));
    const findProject = Effect.suspend(() => recovery.findProject(thread.projectId)).pipe(
      Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
    );
    if (yield* isReserved(worktreePath)) {
      const reservation = yield* workspaceRow(worktreePath);
      if (reservation?.releaseStage && reservation.durableRef?.startsWith(SAVED_WORK_PREFIX)) {
        if (options.readOnly) return yield* fail("read_only");
        const contents = reservation.requestJson;
        if (!contents) return yield* fail("release_pending");
        if (!ownershipStore) {
          if (
            reservation.state === "active" &&
            reservation.releaseStage === "setup" &&
            (options.entryPoint === "send" || options.entryPoint === "turn-start")
          )
            return { _tag: "reserved" } as const;
          return yield* fail("release_pending");
        }
        const request = yield* decodeReleaseRequest(contents).pipe(
          Effect.orElseSucceed(() => null),
        );
        const ownsSavedWork =
          request?.threadId === thread.id ||
          request?.family?.some((member) => member.threadId === thread.id) === true;
        const savedBranchMatches =
          request?.savedWork?.detached === true ? branch === null : request?.branch === branch;
        if (
          !request?.savedWork ||
          !ownsSavedWork ||
          !savedBranchMatches ||
          request.savedWork.projectId !== thread.projectId ||
          request.worktreePath !== reservation.canonicalPath ||
          request.durableRef !== reservation.durableRef
        )
          return yield* fail("release_held");
        const project = yield* findProject;
        if (!project) return yield* fail("project_missing");
        const verified = Effect.gen(function* () {
          const live = yield* recovery.inspectWorktree(worktreePath, project.workspaceRoot);
          const expectedHeadState = request.savedWork?.detached ? "detached" : "branch";
          if (!live || live.headSha !== request.head || live.headState !== expectedHeadState)
            return false;
          const checkout = yield* inspectQueueCheckout(
            worktreePath,
            request.savedWork?.detached ? null : request.branch,
          );
          return (
            checkout?.head === request.head &&
            (reservation.releaseStage !== "queued" || checkout.identity === request.identity) &&
            (yield* savedRefsHold(request, project.workspaceRoot)) === null
          );
        }).pipe(
          Effect.provide(gitContext),
          Effect.orElseSucceed(() => false),
        );
        if (reservation.state === "active" && reservation.releaseStage === "queued") {
          if (!(yield* verified)) return yield* fail("diverged", { expectedSha: request.head });
          if (
            !(yield* ownershipStore
              .withdrawRelease({ worktreePath, expectedRequestJson: contents })
              .pipe(Effect.orElseSucceed(() => false)))
          )
            return yield* fail("release_held");
          if (config)
            yield* retireSavedWorkPin(request, project.workspaceRoot, config.stateDir).pipe(
              Effect.provideService(WorktreeOwnershipStore, ownershipStore),
              Effect.provide(gitContext),
            );
          return { _tag: "live" } as const;
        }
        if (
          reservation.state === "released" &&
          (reservation.releaseStage === "released" || reservation.releaseStage === "restoring")
        ) {
          yield* recoverSavedWork(
            ownershipStore,
            request,
            contents,
            project.workspaceRoot,
            reservation.releaseStage === "restoring",
            diskCheck,
          ).pipe(
            Effect.provide(gitContext),
            Effect.mapError((cause) => new WorktreeRecreateError({ worktreePath, branch, cause })),
            Effect.catchIf(
              (cause) => options.entryPoint === "send" && isWorkspaceDiskFull(cause),
              () => Effect.void,
            ),
          );
        } else if (
          reservation.state !== "active" ||
          reservation.releaseStage !== "setup" ||
          (reservation.releaseClaimToken &&
            options.entryPoint !== "turn-start" &&
            options.entryPoint !== "send")
        ) {
          return yield* fail("release_pending");
        }
        if (options.entryPoint !== "turn-start" && options.entryPoint !== "send") {
          if (!(yield* verified)) return yield* fail("diverged", { expectedSha: request.head });
        }
        return { _tag: "reserved" } as const;
      }
      if (options.overrideUnheldRelease) {
        if (!(yield* releaseYields(worktreePath))) return yield* fail("release_held");
      } else if (options.entryPoint === "turn-start" || options.entryPoint === "send") {
        return { _tag: "reserved" } as const;
      } else {
        // Other entry points inherit the checkout as is, so it must pass the full liveness check.
        const project = yield* findProject;
        if (project === undefined) return yield* fail("project_missing");
        const live = yield* recovery.inspectWorktree(worktreePath, project.workspaceRoot);
        if (live === null) return yield* fail("release_pending");
        return { _tag: "reserved" } as const;
      }
    }
    const project = yield* findProject;
    if (project === undefined) return yield* fail("project_missing");
    const live = yield* recovery.inspectWorktree(worktreePath, project.workspaceRoot);
    if (live !== null) {
      let needsSetup = false;
      if (
        !options.readOnly &&
        (options.entryPoint === "turn-start" ||
          options.entryPoint === "terminal" ||
          options.entryPoint === "session")
      ) {
        const restore = restoreDependencies(project.workspaceRoot, worktreePath, branch);
        needsSetup = yield* options.entryPoint === "terminal"
          ? restore.pipe(
              Effect.catch((cause) =>
                Effect.logWarning(
                  "could not restore offline dependencies before opening terminal",
                  {
                    threadId: thread.id,
                    worktreePath,
                    cause,
                  },
                ).pipe(Effect.as(false)),
              ),
            )
          : restore;
      }
      yield* recordHead(thread, worktreePath, live);
      // A checkout repaired by hand at the same commit must not stay behind a tripped breaker.
      if ((yield* readBreaker(worktreePath)) !== null) yield* writeBreaker(worktreePath, null);
      if (needsSetup)
        return { _tag: "recovered", project, worktreePath, notice: undefined } as const;
      return { _tag: "live" } as const;
    }
    if (options.readOnly) return yield* fail("read_only");
    const row = yield* workspaceRow(worktreePath);
    const lastKnownHeadSha = currentParkedWork(thread)?.sha ?? row?.lastKnownHeadSha ?? null;
    const prior = yield* readBreaker(worktreePath);
    const evidence = recovery
      .recoveryEvidence(project.workspaceRoot, worktreePath, branch)
      .pipe(
        Effect.map((value) => `${branch ?? "detached"}@${lastKnownHeadSha ?? "unknown"}:${value}`),
      );
    if (!options.explicitRetry && prior) {
      const split = prior.lastIndexOf(":");
      // oxlint-disable-next-line t3code/no-wall-clock-duration -- The retry time survives a process restart.
      const remaining = Number(prior.slice(split + 1)) - (yield* Clock.currentTimeMillis);
      if (remaining > 0 && remaining <= 60_000 && prior.slice(0, split) === (yield* evidence))
        return yield* fail("circuit_open");
    }
    yield* Effect.logWarning("recreating missing worktree", {
      threadId: thread.id,
      entryPoint: options.entryPoint,
    });
    const recovered = yield* recovery
      .recoverCheckout({
        cwd: project.workspaceRoot,
        worktreePath,
        branch,
        lastKnownHeadSha,
        detached: branch === null || row?.headState === "detached",
        refreshIndexInBackground: options.refreshIndexInBackground ?? true,
      })
      .pipe(
        Effect.catchIf(
          (cause) => !isWorkspaceGitTimeout(cause) && !isWorkspaceDiskFull(cause),
          (cause) =>
            Effect.gen(function* () {
              const fingerprint = yield* evidence;
              const written = yield* writeBreaker(
                worktreePath,
                // oxlint-disable-next-line t3code/no-wall-clock-duration -- This deadline is read on subsequent server boots.
                fingerprint + ":" + ((yield* Clock.currentTimeMillis) + 60_000),
              );
              return yield* written && isWorktreeRecreateError(cause) && !cause.breakerTripped
                ? new WorktreeRecreateError({
                    worktreePath: cause.worktreePath,
                    branch: cause.branch,
                    cause: cause.cause,
                    breakerTripped: true,
                  })
                : cause;
            }),
        ),
      );
    yield* writeBreaker(worktreePath, null);
    if (recovered !== null) {
      yield* recordHead(thread, worktreePath, {
        headSha: recovered,
        headState: branch === null || row?.headState === "detached" ? "detached" : "branch",
      });
    }
    return {
      _tag: "recovered",
      project,
      worktreePath,
      notice:
        lastKnownHeadSha !== null && recovered !== lastKnownHeadSha
          ? formatWorkspaceRecoveryNotice({
              reason: "head_moved",
              branch,
              previousHead: lastKnownHeadSha,
              recoveredHead: recovered,
            })
          : undefined,
    } as const;
  });

  /**
   * Confirms the thread's checkout is live and recreates a managed one that is not. Callers
   * already hold the workspace lease for `thread.worktreePath`.
   */
  const ensure = Effect.fn("WorkspaceGuard.ensure")(function* (
    thread: WorktreeThread,
    options: EnsureOptions,
  ) {
    const { worktreePath, branch } = thread;
    if (worktreePath === null) return { _tag: "unmanaged" } as const;
    const outcome = yield* Effect.gen(function* () {
      const taskFolder = yield* recovery.findTaskFolder(worktreePath);
      if (taskFolder !== null) {
        if (branch !== null && !options.readOnly) {
          yield* recovery.restoreTaskFolder(
            thread,
            taskFolder,
            branch,
            options.refreshIndexInBackground ?? true,
          );
        }
        return { _tag: "unmanaged" } as const;
      }
      if (!(yield* recovery.isManagedWorktreePath(worktreePath))) {
        const exists = yield* fileSystem
          .exists(worktreePath)
          .pipe(Effect.orElseSucceed(() => true));
        if (branch === null && !exists && !options.readOnly) {
          yield* recovery.recreateScratchFolder(thread, worktreePath);
        }
        return { _tag: "unmanaged" } as const;
      }
      const key = yield* canonicalKey(worktreePath);
      return yield* singleflight(key, ensureManaged(thread, worktreePath, options));
    }).pipe(
      Effect.tapError((error: WorktreeRecoveryError) =>
        recordOutcome(
          options.entryPoint,
          error._tag === "WorkspaceMissingDiagnostic"
            ? error.reason
            : isWorkspaceGitTimeout(error)
              ? error.reason
              : "recreate_failed",
        ),
      ),
    );
    yield* recordOutcome(options.entryPoint, outcome._tag);
    return outcome as WorkspaceGuardOutcome;
  });

  /** Read-only liveness for a managed checkout: never recreates, never moves files. */
  const verify = Effect.fn("WorkspaceGuard.verify")(function* (
    thread: WorktreeThread,
    entryPoint: WorkspaceEntryPoint,
  ) {
    const { worktreePath } = thread;
    if (worktreePath === null) return;
    // A task folder holds its repo worktrees in subdirectories and has no top-level .git.
    if ((yield* recovery.findTaskFolder(worktreePath)) !== null) return;
    if (!(yield* recovery.isManagedWorktreePath(worktreePath))) return;
    const project = yield* recovery
      .findProject(thread.projectId)
      .pipe(
        Effect.mapError(
          (cause) => new WorktreeRecreateError({ worktreePath, branch: thread.branch, cause }),
        ),
      );
    const live =
      project === undefined
        ? null
        : yield* recovery.inspectWorktree(worktreePath, project.workspaceRoot);
    if (live !== null) return;
    const reason: WorkspaceMissingReason =
      project === undefined
        ? "project_missing"
        : (yield* fileSystem
              .exists(path.join(worktreePath, ".git"))
              .pipe(Effect.orElseSucceed(() => false)))
          ? "foreign_checkout"
          : "corrupted_zombie_nonempty";
    // A missing folder is reported by the caller's own existence check.
    if (!(yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))) return;
    yield* recordOutcome(entryPoint, reason);
    return yield* new WorkspaceMissingDiagnostic({
      reason,
      worktreePath,
      branch: thread.branch,
    });
  });

  /** A managed checkout a release record owns; its recovery belongs to turn start. */
  const isReservedCheckout = Effect.fn("WorkspaceGuard.isReservedCheckout")(function* (
    worktreePath: string,
  ) {
    return (
      (yield* recovery.isManagedWorktreePath(worktreePath)) && (yield* isReserved(worktreePath))
    );
  });

  return { ensure, verify, isReservedCheckout, isLiveWorktree: recovery.inspectWorktree };
});

export const layer = Layer.effect(
  WorkspaceGuard,
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const guard = yield* makeWorkspaceGuard;
    // Sends restore before dispatch, so turn start finds the checkout present and runs setup.
    const recreated = new Map<ThreadId, RecoveredWorktree>();
    return {
      ...guard,
      reviewCheckoutProblem: Effect.fn("WorkspaceGuard.reviewCheckoutProblem")(
        (target: Parameters<typeof reviewCheckoutProblem>[1]) => reviewCheckoutProblem(git, target),
      ),
      restore: Effect.fn("WorkspaceGuard.restore")(function* (
        thread: WorktreeThread,
        { explicitRetry }: { readonly explicitRetry: boolean },
      ) {
        const worktreePath = thread.worktreePath;
        if (worktreePath === null) return;
        const outcome = yield* withWorkspaceLease(
          path.resolve(worktreePath),
          guard.ensure(thread, { entryPoint: "send", explicitRetry }),
        ).pipe(
          Effect.catchTags({
            WorkspaceLeasePathError: (cause) =>
              Effect.fail(
                new WorktreeRecreateError({ worktreePath, branch: thread.branch, cause }),
              ),
          }),
        );
        if (outcome._tag === "recovered") recreated.set(thread.id, outcome);
      }),
      takeRecreated: Effect.fn("WorkspaceGuard.takeRecreated")((threadId: ThreadId) =>
        Effect.sync(() => {
          const result = recreated.get(threadId);
          recreated.delete(threadId);
          return result;
        }),
      ),
    };
  }),
);

// Worktree setup uses terminals, so recovery stays above TerminalManager. A missing cwd recovers
// inside TerminalManager's lease; a folder left without its checkout recovers here, under its own.
export const makePrepareTerminalLaunch = Effect.fn("WorkspaceGuard.makePrepareTerminalLaunch")(
  function* <LookupError>(
    getThreadShell: (threadId: ThreadId) => Effect.Effect<WorktreeThread | null, LookupError>,
  ) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const guard = yield* makeWorkspaceGuard;
    return Effect.fn("WorkspaceGuard.prepareTerminalLaunch")(function* <
      Input extends {
        readonly threadId: string;
        readonly cwd?: string | undefined;
        readonly worktreePath?: string | null | undefined;
      },
    >(input: Input) {
      const thread = yield* getThreadShell(ThreadId.make(input.threadId)).pipe(
        Effect.orElseSucceed(() => null),
      );
      const worktreePath = thread?.worktreePath ?? null;
      if (
        thread === null ||
        worktreePath === null ||
        !isWithinRoot(path, path.resolve(input.cwd ?? worktreePath), worktreePath)
      ) {
        return { input, recover: TerminalCwdRecovery.defaultValue() };
      }
      const recover = (error: TerminalCwdNotFoundError) =>
        guard.ensure(thread, { entryPoint: "terminal" }).pipe(
          Effect.asVoid,
          Effect.catchIf(
            isWorkspaceGitTimeout,
            (cause) =>
              Effect.logWarning("Git timed out while recovering a missing terminal workspace", {
                threadId: thread.id,
                cause,
              }).pipe(Effect.andThen(Effect.fail(cause))),
            (cause) =>
              Effect.logWarning("failed to recreate missing worktree", {
                threadId: thread.id,
                cause,
              }).pipe(Effect.andThen(Effect.fail(error))),
          ),
        );
      const exists = (target: string) =>
        fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
      const present = yield* exists(worktreePath);
      if (
        (yield* guard.isReservedCheckout(worktreePath)) ||
        (present && (yield* exists(path.join(worktreePath, ".git"))))
      ) {
        yield* withWorkspaceLease(
          path.resolve(worktreePath),
          guard.ensure(thread, { entryPoint: "terminal" }),
        ).pipe(Effect.mapError((cause) => new TerminalCwdStatError({ cwd: worktreePath, cause })));
      } else if (present) {
        // An unregistered leftover can still be inspected if ordinary recovery fails.
        yield* withWorkspaceLease(
          path.resolve(worktreePath),
          guard.ensure(thread, { entryPoint: "terminal" }),
        ).pipe(
          Effect.catchIf(
            isWorkspaceGitTimeout,
            (cause) =>
              Effect.logWarning("Git timed out while recovering an existing terminal workspace", {
                threadId: thread.id,
                cause,
              }),
            (cause) =>
              Effect.logWarning("failed to recover a worktree folder without its checkout", {
                threadId: thread.id,
                cause,
              }),
          ),
        );
      }
      // The lease must cover the worktree root, even when the terminal opens in a subdirectory.
      return { input: { ...input, worktreePath }, recover };
    });
  },
);
