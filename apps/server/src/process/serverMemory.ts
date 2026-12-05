// @effect-diagnostics nodeBuiltinImport:off -- Effect has no read of the machine's total memory.
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";

const MAX_FLOOR_BYTES = 1024 ** 3;

export const workingSetFloorBytes = (totalMemoryBytes: number) =>
  Math.min(MAX_FLOOR_BYTES, Math.floor(totalMemoryBytes / 32));

class WorkingSetError extends Schema.TaggedError<WorkingSetError>()("WorkingSetError", {
  exitCode: Schema.NullOr(Schema.Number),
  stderr: Schema.String,
}) {
  override get message(): string {
    return `setting the working-set minimum exited with code ${this.exitCode}: ${this.stderr}`;
  }
}

// Flags 9: QUOTA_LIMITS_HARDWS_MIN_ENABLE | QUOTA_LIMITS_HARDWS_MAX_DISABLE.
const script = (pid: number, floorBytes: number, maxBytes: number) =>
  `$k = Add-Type -Name WorkingSet -Namespace T3 -PassThru -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetProcessWorkingSetSizeEx(IntPtr h, UIntPtr min, UIntPtr max, uint flags);'; if (-not $k::SetProcessWorkingSetSizeEx((Get-Process -Id ${pid}).Handle, [UIntPtr][uint64]${floorBytes}, [UIntPtr][uint64]${maxBytes}, 9)) { [Console]::Error.Write("Win32 error $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"); exit 1 }`;

/** Tells Windows not to trim `pid` below `floorBytes`; the processes it starts do not inherit it. */
export const holdWorkingSet = Effect.fn("serverMemory.holdWorkingSet")(function* (
  pid: number,
  floorBytes: number,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const { code, stderr } = yield* runner.run({
    command: windowsPowerShellPath(yield* HostProcess.Environment),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script(pid, floorBytes, Math.max(floorBytes * 2, Math.floor(NodeOS.totalmem() / 2))),
    ],
    // Compiling the declaration takes PowerShell this long on a loaded machine.
    timeout: "2 minutes",
  });
  if (code !== 0) return yield* new WorkingSetError({ exitCode: code, stderr: stderr.trim() });
});

/**
 * Under memory pressure Windows trims the server's pages, and its main thread then reads them
 * back from disk one fault at a time, seconds during which no client is answered. A hard
 * working-set minimum keeps them resident.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "win32") return;
    const floorBytes = workingSetFloorBytes(NodeOS.totalmem());
    yield* forkParked(
      holdWorkingSet(process.pid, floorBytes).pipe(
        Effect.andThen(Effect.logInfo("Holding the server's memory resident", { floorBytes })),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not hold the server's memory resident", { cause }),
        ),
      ),
    );
  }),
);
