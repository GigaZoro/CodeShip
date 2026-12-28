import { WindowsJobStartTimeout } from "@t3tools/shared/windowsJobSpawner";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { FolderHoldersLookupTimeout } from "../process/windowsFolderHolders.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { SetupProbeTimeout } from "../workspace/setupClaimProof.ts";
import { DiskMetadataTimeout } from "../worktreesDirectory.ts";

/**
 * For live tests that run real processes: Windows servicing (Defender updates, shadow copies) or a
 * loaded Mac can hold every process start on the machine for more than 30 s, so Git's default
 * deadline, the job host's start limit, the disk check's metadata lookup and the limits on asking the
 * system about running processes would otherwise decide the answer those tests assert.
 */
export const layerLiftedProcessDeadlines = Layer.mergeAll(
  Layer.succeed(GitVcsDriver.DefaultCommandTimeout, Duration.infinity),
  Layer.succeed(WindowsJobStartTimeout, Duration.infinity),
  Layer.succeed(DiskMetadataTimeout, Duration.infinity),
  Layer.succeed(SetupProbeTimeout, Duration.infinity),
  Layer.succeed(FolderHoldersLookupTimeout, Duration.infinity),
);

/**
 * The real process runner without the time limits its callers pass. For live tests of code that
 * answers "none" when `ps` or `lsof` runs out of time, which a busy machine can make them do.
 */
export const layerLiftedProcessRunner = Layer.effect(
  ProcessRunner.ProcessRunner,
  Effect.map(ProcessRunner.ProcessRunner, (runner) =>
    ProcessRunner.ProcessRunner.of({
      run: Effect.fn("ProcessRunner.runWithoutLimit")((input: ProcessRunner.ProcessRunInput) =>
        runner.run({ ...input, timeout: Duration.infinity }),
      ),
    }),
  ),
).pipe(Layer.provide(ProcessRunner.layer));
