import { attachWindowsJob } from "@t3tools/shared/windowsJob";
import { markWindowsJobSpawner } from "@t3tools/shared/windowsJobSpawner";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Protocol fakes own synthetic processes; windowsJob.test.ts exercises native membership.
export const makePiProtocolSpawner = (spawn: Parameters<typeof ChildProcessSpawner.make>[0]) =>
  markWindowsJobSpawner(
    ChildProcessSpawner.make((command) =>
      spawn(command).pipe(
        Effect.map((handle) => {
          attachWindowsJob(handle, {
            host: "fake-job-host.exe",
            name: "Global\\CodeShip.Job.pi-test",
            child: { pid: handle.pid, created: "134396649968103675" },
            stop: Effect.void,
          });
          return handle;
        }),
      ),
    ),
  );
