import * as HostProcess from "@t3tools/shared/HostProcess";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

// On Windows a kill ends only a `.cmd` launcher; what a command left running ends with it
// once something shows it did.
export const layerChildProcessSpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return endingWindowsTrees(spawner, yield* HostProcess.Platform, "leftBehind");
  }),
);
