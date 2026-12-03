import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as MachineReboot from "./machineReboot.ts";

interface HarnessOptions {
  readonly platform?: NodeJS.Platform;
  readonly helper?: boolean;
  readonly flag?: boolean;
  /** The helper's exit code, or `"spawn"` when sudo cannot start. */
  readonly exit?: number | "spawn";
}

const makeHarness = Effect.fn("test.make_machine_reboot_harness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const paths = { helper: path.join(dir, "helper"), flag: path.join(dir, "reboot-required") };
  if (options.helper ?? true) yield* fs.writeFileString(paths.helper, "#!/bin/sh\n");
  if (options.flag ?? true)
    yield* fs.writeFileString(paths.flag, "*** System restart required ***\n");
  const calls: Array<ReadonlyArray<string>> = [];
  const lines: Array<ReadonlyArray<unknown>> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        calls.push([input.command, ...input.args]);
        if (options.exit === "spawn") {
          return yield* new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: input.args.length,
            cause: new Error("sudo: not found"),
          });
        }
        return {
          stdout: "",
          stderr: options.exit === 1 ? "sudo: a password is required\n" : "",
          code: (options.exit ?? 0) as ChildProcessSpawner.ExitCode,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  const reboot = yield* MachineReboot.make(paths).pipe(
    Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provide(ServerConfig.layerTest(dir, dir)),
  );
  const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message, logLevel }) => {
            if (Array.isArray(message)) lines.push([logLevel, ...message]);
          }),
        ]),
      ),
    );
  const requestPath = path.join(dir, "runtime", "automatic-update-reboot.json");
  return { reboot, calls, lines, logged, requestPath, fs };
});

it.layer(NodeServices.layer)("machine reboot", (it) => {
  describe("rebootIfRequired", () => {
    it.effect("runs the helper through sudo without a password or arguments", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.reboot.rebootIfRequired;
        expect(h.calls).toEqual([["sudo", "-n", expect.stringMatching(/helper$/)]]);
      }),
    );

    it.effect.each([
      { name: "on macOS", platform: "darwin" as const, helper: true },
      { name: "on Windows", platform: "win32" as const, helper: true },
      { name: "without the helper", platform: "linux" as const, helper: false },
    ])("does nothing $name", ({ platform, helper }) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ platform, helper });
        expect(yield* h.reboot.rebootIfRequired).toBe(false);
        expect(h.calls).toEqual([]);
      }),
    );

    it.effect("reports the reboot the helper issued", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        expect(yield* h.logged(h.reboot.rebootIfRequired)).toBe(true);
        expect(h.lines).toEqual([["Info", "Automatic update rebooting the machine."]]);
      }),
    );

    it.effect("goes on quietly when no reboot is required", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.notRequired });
        expect(yield* h.logged(h.reboot.rebootIfRequired)).toBe(false);
        expect(h.lines).toEqual([]);
      }),
    );

    it.effect.each([
      { name: "a CI job runs", exit: MachineReboot.REBOOT_HELPER_EXIT.ciJobRunning },
      { name: "it rebooted recently", exit: MachineReboot.REBOOT_HELPER_EXIT.rebootedRecently },
    ])("leaves the reboot for another night when $name", ({ exit }) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit });
        expect(yield* h.logged(h.reboot.rebootIfRequired)).toBe(false);
        expect(h.lines.map(([level, message]) => [level, message])).toEqual([
          ["Info", "Automatic update leaves the reboot for another night."],
        ]);
      }),
    );

    it.effect("warns with the exit code when the helper or its sudo rule fails", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: 1 });
        expect(yield* h.logged(h.reboot.rebootIfRequired)).toBe(false);
        expect(h.lines).toEqual([
          [
            "Warn",
            "Automatic update reboot helper failed.",
            { exitCode: 1, stderr: "sudo: a password is required" },
          ],
        ]);
      }),
    );

    it.effect("warns when sudo cannot start", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: "spawn" });
        expect(yield* h.logged(h.reboot.rebootIfRequired)).toBe(false);
        expect(h.lines.map(([level, message]) => [level, message])).toEqual([
          ["Warn", "Automatic update could not run the reboot helper."],
        ]);
      }),
    );
  });

  describe("required", () => {
    it.effect.each([
      { name: "the OS asks for it", options: {}, required: true },
      { name: "the OS does not ask", options: { flag: false }, required: false },
      { name: "the helper is missing", options: { helper: false }, required: false },
      { name: "it is not Linux", options: { platform: "darwin" as const }, required: false },
    ])("is $required when $name", ({ options, required }) =>
      Effect.gen(function* () {
        const h = yield* makeHarness(options);
        expect(yield* h.reboot.required).toBe(required);
      }),
    );
  });

  describe("reboot after an automatic update", () => {
    it.effect("reboots the installed version before it activates, once", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        expect(yield* h.reboot.rebootAfterInstall).toBe(true);
        expect(yield* h.reboot.rebootAfterInstall).toBe(false);
        expect(h.calls).toHaveLength(1);
      }),
    );

    it.effect("leaves a rolled-back version alone and drops the request", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate("999.0.0");
        expect(yield* h.reboot.rebootAfterInstall).toBe(false);
        expect(h.calls).toEqual([]);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
      }),
    );

    it.effect("asks for nothing when the OS needs no reboot", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ flag: false });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
      }),
    );

    it.effect("withdraws the request of a handoff that failed", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        yield* h.reboot.cancelRebootAfterUpdate;
        expect(yield* h.reboot.rebootAfterInstall).toBe(false);
        expect(h.calls).toEqual([]);
      }),
    );

    it.effect("starts as usual when nothing asked for a reboot", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        expect(yield* h.reboot.rebootAfterInstall).toBe(false);
        expect(h.calls).toEqual([]);
      }),
    );
  });
});
