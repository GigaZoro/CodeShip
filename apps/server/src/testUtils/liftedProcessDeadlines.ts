import { WindowsJobStartTimeout } from "@t3tools/shared/windowsJobSpawner";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { DiskMetadataTimeout } from "../worktreesDirectory.ts";

/**
 * For live tests that run real processes: Windows servicing (Defender updates, shadow copies) can
 * hold every process start on the machine for more than 30 s, so Git's default deadline, the job
 * host's start limit and the disk check's metadata lookup would otherwise decide the answer those
 * tests assert.
 */
export const layerLiftedProcessDeadlines = Layer.mergeAll(
  Layer.succeed(GitVcsDriver.DefaultCommandTimeout, Duration.infinity),
  Layer.succeed(WindowsJobStartTimeout, Duration.infinity),
  Layer.succeed(DiskMetadataTimeout, Duration.infinity),
);
