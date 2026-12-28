// @effect-diagnostics nodeBuiltinImport:off -- reads the real working-set limits of a child.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layerLiftedProcessRunner } from "../testUtils/liftedProcessDeadlines.ts";
import { holdWorkingSet, workingSetFloorBytes } from "./serverMemory.ts";

const GiB = 1024 ** 3;

// Prints GetProcessWorkingSetSizeEx's "minimum flags" for a process.
const readLimits = (pid: number) =>
  NodeChildProcess.execFileSync(
    windowsPowerShellPath(process.env),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$k = Add-Type -Name Limits -Namespace T3 -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool GetProcessWorkingSetSizeEx(IntPtr h, out UIntPtr min, out UIntPtr max, out uint flags);'
       $min = [UIntPtr]::Zero; $max = [UIntPtr]::Zero; $flags = [uint32]0
       [void]$k::GetProcessWorkingSetSizeEx((Get-Process -Id ${pid}).Handle, [ref]$min, [ref]$max, [ref]$flags)
       "$min $flags"`,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(" ")
    .map(Number);

describe("workingSetFloorBytes", () => {
  it("holds a thirty-second of the machine's memory, at most 1 GiB", () => {
    expect(workingSetFloorBytes(8 * GiB)).toBe(GiB / 4);
    expect(workingSetFloorBytes(16 * GiB)).toBe(GiB / 2);
    expect(workingSetFloorBytes(128 * GiB)).toBe(GiB);
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")("holdWorkingSet", () => {
  it.live("stops Windows from trimming the process below the floor", () =>
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]),
        ),
        (child) => Effect.sync(() => child.kill()),
      );
      const floorBytes = 64 * 1024 ** 2;
      yield* holdWorkingSet(child.pid!, floorBytes);
      const [minimum, flags] = readLimits(child.pid!);
      expect(minimum).toBe(floorBytes);
      // QUOTA_LIMITS_HARDWS_MIN_ENABLE
      expect(flags! & 1).toBe(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerLiftedProcessRunner.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
});
