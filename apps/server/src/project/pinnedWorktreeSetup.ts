// @effect-diagnostics nodeBuiltinImport:off - the setup marker needs a bounded read with O_NOFOLLOW and O_NONBLOCK.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  SETUP_IDLE_LIMIT_MS,
  SETUP_TOTAL_LIMIT_MS,
} from "../../../../scripts/lib/worktree-setup-progress.ts";
import { setupMarkers } from "../../../../scripts/lib/worktree-setup-proof.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProcessAlive } from "@t3tools/shared/processProbe";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as WorkspaceGuard from "../workspace/WorkspaceGuardService.ts";
import {
  PinnedSetupError,
  runTrackedSetupScript,
  type WorktreeSetupTracker,
} from "./WorktreeSetupTracker.ts";
import type {
  ProjectSetupScriptRunner,
  ProjectSetupScriptRunnerInput,
} from "./ProjectSetupScriptRunner.ts";

export const verifyReviewCheckout = Effect.fn("verifyReviewCheckout")(function* (
  guard: WorkspaceGuard.WorkspaceGuard["Service"],
  root: string,
  worktreePath: string,
  head: string,
) {
  const checkout = yield* guard.isLiveWorktree(worktreePath, root);
  if (checkout?.headSha !== head)
    return yield* new PinnedSetupError({
      message: checkout?.headSha
        ? `The review checkout is at ${checkout.headSha}, but the review requires ${head}.`
        : `Could not verify a checkout of the requested repository at ${head}.`,
    });
});

/** Restoration happens after release, outside the original preparation's cancellation scope. */
export const setupRestoredReview = Effect.fn("setupRestoredReview")(function* (
  tracker: WorktreeSetupTracker["Service"],
  runner: ProjectSetupScriptRunner["Service"],
  guard: WorkspaceGuard.WorkspaceGuard["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly project: NonNullable<ProjectSetupScriptRunnerInput["project"]>;

    readonly worktreePath: string;
    readonly reviewSetupAllowed: Effect.Effect<boolean>;
    readonly head: string;
  },
  path: Path.Path,
  fileSystem: FileSystem.FileSystem,
) {
  const { threadId, worktreePath, project, head, reviewSetupAllowed } = input;
  const verify = verifyReviewCheckout(guard, project.workspaceRoot, worktreePath, head);
  const fiber = yield* Effect.gen(function* () {
    yield* tracker.begin({
      threadId,
      branch: null,
      baseRef: head,
      stages: ["setup-script", "agent"],
      fiber: yield* Effect.fiber,
    });
    yield* tracker.update(threadId, (snapshot) => ({ ...snapshot, worktreePath }));
    yield* verify.pipe(
      // A start that tries again finds this checkout in place and would skip the setup it still needs.
      Effect.catchIf(WorkspaceGuard.isWorkspaceGitUnanswered, () =>
        Effect.fail(
          new PinnedSetupError({
            message:
              "Git could not check the restored review checkout before its setup. Start a fresh review.",
          }),
        ),
      ),
    );
    const script = yield* runTrackedSetupScript(
      tracker,
      runner,
      { ...input, projectId: project.id, projectCwd: project.workspaceRoot },
      true,
    );
    yield* waitForPinnedSetup(script, worktreePath, path, fileSystem, reviewSetupAllowed);
    yield* verify;
    yield* tracker.markUncancellable(threadId);
    yield* tracker.stageStatus(threadId, "agent", "done");
    yield* tracker.finish(threadId, "done");
  }).pipe(
    Effect.onError((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? tracker.finish(threadId, "cancelled")
        : tracker.finish(threadId, "failed", String(Cause.squash(cause))),
    ),
    Effect.forkChild,
  );
  const exit = yield* Fiber.await(fiber);
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause))
      return yield* new PinnedSetupError({ message: "Worktree setup cancelled." });
    return yield* Effect.failCause(exit.cause);
  }
});

const minutes = (ms: number) => `${ms / 60_000} minutes`;

// Only this attempt's output extends the wait. A live PID or a noisy script cannot hold it forever.
const setupDeadline = Effect.fn("pinnedWorktreeSetup.deadline")(function* (
  lastOutputNanos: Effect.Effect<bigint | null>,
) {
  const start = yield* Clock.monotonicTimeNanos;
  const limit = start + Duration.toNanosUnsafe(Duration.millis(SETUP_TOTAL_LIMIT_MS));
  const idle = Duration.toNanosUnsafe(Duration.millis(SETUP_IDLE_LIMIT_MS));
  let remaining = idle;
  while (remaining > 0n) {
    yield* Effect.sleep(Duration.nanos(remaining));
    const now = yield* Clock.monotonicTimeNanos;
    if (now >= limit) return `${minutes(SETUP_TOTAL_LIMIT_MS)} total`;
    const last = (yield* lastOutputNanos) ?? start;
    const deadline = last + idle;
    remaining = (deadline < limit ? deadline : limit) - now;
  }
  return `${minutes(SETUP_IDLE_LIMIT_MS)} without setup output`;
});

// The marker is worktree content. A nonblocking, bounded read keeps a replaced marker from holding startup.
const readSetupPid = async (directory: string, marker: string) => {
  try {
    if (!(await NodeFSP.lstat(directory)).isDirectory()) return null;
    if (!(await NodeFSP.lstat(marker)).isFile()) return null;
    const file = await NodeFSP.open(
      marker,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!(await file.stat()).isFile()) return null;
      const buffer = Buffer.alloc(32);
      const { bytesRead } = await file.read(buffer);
      const text = buffer.toString("utf8", 0, bytesRead);
      const pid = Number(text);
      return /^[1-9]\d*\n?$/.test(text) && pid <= 2_147_483_647 ? pid : null;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
};

export const waitForPinnedSetup = Effect.fn("waitForPinnedSetup")(function* (
  setup: Effect.Success<ReturnType<typeof runTrackedSetupScript>>,
  worktreePath: string,
  path: Path.Path,
  fileSystem: FileSystem.FileSystem,
  reviewSetupAllowed?: Effect.Effect<boolean>,
) {
  const markerDir = path.join(worktreePath, ".t3");
  const running = path.join(markerDir, setupMarkers.running);
  const markerError = (cause: unknown) =>
    new PinnedSetupError({
      message: `Could not check the worktree setup marker: ${String(cause)}`,
    });
  const readPid = Effect.tryPromise({
    try: () => readSetupPid(markerDir, running),
    catch: markerError,
  });
  let observing = setup !== null;
  const expired = yield* Effect.gen(function* () {
    if (setup) {
      if (!setup.completion) {
        yield* setup.cancel ?? Effect.void;
        return yield* new PinnedSetupError({
          message: "Could not observe setup script completion.",
        });
      }
      const { exitCode } = yield* setup.completion;
      observing = false;
      if (exitCode !== 0)
        return yield* new PinnedSetupError({
          message: `Setup script exited with ${exitCode ?? "no exit code"}.`,
        });
    }
    let pid = yield* readPid;
    while (pid !== null && isProcessAlive(pid)) {
      yield* Effect.sleep("250 millis");
      pid = yield* readPid;
    }
    if (
      (yield* fileSystem
        .exists(path.join(markerDir, setupMarkers.failed))
        .pipe(Effect.mapError(markerError))) ||
      (pid !== null &&
        !(yield* fileSystem
          .exists(path.join(markerDir, setupMarkers.done))
          .pipe(Effect.mapError(markerError))))
    )
      return yield* new PinnedSetupError({
        message: "Worktree setup failed. Check Worktree setup before retrying.",
      });
  }).pipe(Effect.raceFirst(setupDeadline(setup?.lastOutputNanos ?? Effect.succeed(null))));
  if (expired !== undefined)
    return yield* new PinnedSetupError({
      message: `Worktree setup timed out after ${expired}${observing ? ", so CodeShip is stopping it" : ". The wait stopped"}. Check Worktree setup before retrying.`,
    });
  if (setup && reviewSetupAllowed && !(yield* reviewSetupAllowed))
    return yield* new PinnedSetupError({
      message: "Project setup is no longer permitted for this review.",
    });
});
