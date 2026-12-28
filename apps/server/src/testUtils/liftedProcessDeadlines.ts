import { WindowsJobStartTimeout } from "@t3tools/shared/windowsJobSpawner";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { __testing as windowsSpawnLock } from "../process/windowsSpawnLock.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { DiskMetadataTimeout } from "../worktreesDirectory.ts";

/**
 * For live tests that run real processes: Windows servicing (Defender updates, shadow copies) can
 * hold every process start on the machine for more than 30 s, so Git's default deadline, the job
 * host's start limit, the server's wait for another start and the disk check's metadata lookup would
 * otherwise decide the answer those tests assert.
 */
export const layerLiftedProcessDeadlines = Layer.mergeAll(
  Layer.succeed(GitVcsDriver.DefaultCommandTimeout, Duration.infinity),
  Layer.succeed(WindowsJobStartTimeout, Duration.infinity),
  Layer.succeed(DiskMetadataTimeout, Duration.infinity),
  Layer.effectDiscard(windowsSpawnLock.startLimit(Infinity)),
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
