import * as HostProcess from "@t3tools/shared/HostProcess";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

// On Windows a kill, or a scope that closes while the command runs, ends what it started too,
// through the job its host owns; a `.cmd` launcher's own kill ends only the launcher.
export const layerChildProcessSpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return endingWindowsTrees(spawner, yield* HostProcess.Platform);
  }),
);
