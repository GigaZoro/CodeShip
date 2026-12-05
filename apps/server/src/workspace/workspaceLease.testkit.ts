import * as Effect from "effect/Effect";

import { withWorkspaceProcessStart } from "./workspaceLease.ts";

/**
 * Admits uses of the filesystem root, which overlaps no checkout below it, one after another. Each
 * resolves its path on disk as an earlier use of a checkout does, so by the time they are done that
 * use has either run or is waiting on the guard. Nothing else observes a waiting admission.
 */
export const letAdmissionsRun = withWorkspaceProcessStart(Effect.void, ["/"]).pipe(
  Effect.repeat({ times: 5 }),
);
