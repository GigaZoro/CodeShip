import { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { restoreSavedWork } from "./worktreeRelease.ts";
import { type ReleaseRequest, type WorktreeOwnershipStoreShape } from "./WorktreeOwnershipStore.ts";

// Callers serialize this under the checkout lease. After a crash only the original
// receipt may adopt the files left by worktree add, and only after re-verification.
export const recoverSavedWork = Effect.fn("SavedWork.recover")(function* (
  store: WorktreeOwnershipStoreShape,
  request: ReleaseRequest,
  contents: string,
  projectRoot: string,
  retry: boolean,
  checkDisk: Effect.Success<typeof HostResources.makeWorkspaceDiskCheck>,
) {
  const worktreePath = request.worktreePath;
  const refuse = (detail: string) =>
    new GitCommandError({
      operation: "SavedWork.recover",
      command: "resume",
      cwd: projectRoot,
      detail,
    });
  yield* store.ensureReady;
  if (!request.savedWork || (yield* store.findCaseVariantWorkspace(worktreePath)))
    return yield* refuse("The saved checkout has a conflicting owner.");
  const expected = { worktreePath, expectedRequestJson: contents };
  yield* restoreSavedWork(
    request,
    projectRoot,
    retry,
    store.setReleaseStage({
      ...expected,
      expectedReleaseStage: retry ? "restoring" : "released",
      state: "released",
      releaseStage: "restoring",
    }),
    checkDisk,
  );
  if (
    !(yield* store.setReleaseStage({
      ...expected,
      expectedReleaseStage: "restoring",
      state: "active",
      releaseStage: "setup",
      lastKnownHeadSha: request.head,
      holdReason: null,
    }))
  )
    return yield* refuse("The saved checkout changed during restoration.");
}, HostResources.withWorkspaceDiskReservation);
