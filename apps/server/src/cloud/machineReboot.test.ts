import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/serverUpdate";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as MachineReboot from "./machineReboot.ts";

type HelperAnswer = number | "spawn" | "hang";

/** The launcher's answer to a start of the installed version once it made that version active. */
const committed: ServerSelfUpdateOutcome = {
  id: "update-1",
  fromVersion: "0.0.1",
  targetVersion: packageJson.version,
  status: "committed",
};

interface HarnessOptions {
  readonly platform?: NodeJS.Platform;
  readonly helper?: boolean;
  readonly flag?: boolean;
  /**
   * The helper's answer to each run in turn, the last one repeating: its exit code, `"spawn"`
   * when sudo cannot start, or `"hang"` for a run that never answers, as when the launcher stops
   * the server that runs it.
   */
  readonly exit?: HelperAnswer | ReadonlyArray<HelperAnswer>;
  /** This boot's id; `null` when it cannot be read. */
  readonly bootId?: string | null;
}

const makeHarness = Effect.fn("test.make_machine_reboot_harness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const paths = {
    helper: path.join(dir, "helper"),
    flag: path.join(dir, "reboot-required"),
    bootId: path.join(dir, "boot_id"),
  };
  const bootId = options.bootId === undefined ? "boot-1" : options.bootId;
  if (bootId !== null) yield* fs.writeFileString(paths.bootId, `${bootId}\n`);
  if (options.helper ?? true) yield* fs.writeFileString(paths.helper, "#!/bin/sh\n");
  if (options.flag ?? true)
    yield* fs.writeFileString(paths.flag, "*** System restart required ***\n");
  const calls: Array<ReadonlyArray<string>> = [];
  const lines: Array<ReadonlyArray<unknown>> = [];
  const helperStarted = yield* Deferred.make<void>();
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        calls.push([input.command, ...input.args]);
        yield* Deferred.succeed(helperStarted, undefined);
        const answers = Array.isArray(options.exit) ? options.exit : [options.exit ?? 0];
        const exit = answers[Math.min(calls.length, answers.length) - 1];
        if (exit === "hang") return yield* Effect.never;
        if (exit === "spawn") {
          return yield* new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: input.args.length,
            cause: new Error("sudo: not found"),
          });
        }
        return {
          stdout: "",
          stderr: exit === 1 ? "sudo: a password is required\n" : "",
          code: exit as ChildProcessSpawner.ExitCode,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  /** Another server process on the same machine, as the launcher starts after a handoff. */
  const startServer = () =>
    MachineReboot.make(paths).pipe(
      Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(ServerConfig.layerTest(dir, dir)),
    );
  const reboot = yield* startServer();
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
  const setBootId = (id: string) => fs.writeFileString(paths.bootId, `${id}\n`);
  const writeRequest = (request: unknown) =>
    fs
      .makeDirectory(path.dirname(requestPath), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(requestPath, JSON.stringify(request))));
  return {
    reboot,
    startServer,
    helperStarted,
    calls,
    lines,
    logged,
    requestPath,
    fs,
    setBootId,
    writeRequest,
  };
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
            { exitCode: 1, stderrLength: "sudo: a password is required\n".length },
          ],
        ]);
      }),
    );

    it.effect("remembers when it ran the helper, for the server that replaces this one", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        expect(yield* h.reboot.lastHelperRun).toBeUndefined();
        yield* TestClock.setTime(1_000);
        yield* h.reboot.rebootIfRequired;
        const next = yield* h.startServer();
        expect(yield* next.lastHelperRun).toBe(1_000);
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
    it.effect("reboots the installed version before it activates, once per boot", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        expect(yield* h.reboot.rebootPending).toBe(true);
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBe(true);
        expect(h.calls).toHaveLength(1);

        yield* h.setBootId("boot-2");
        expect(yield* h.reboot.rebootPending).toBe(false);
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBe(false);
        expect(h.calls).toHaveLength(1);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
      }),
    );

    const H = MachineReboot.REBOOT_HELPER_EXIT;
    it.effect.each([
      {
        name: "waits for the reboot the first run issued",
        second: H.rebootedRecently,
        waits: true,
      },
      { name: "waits for the reboot it issues itself", second: H.rebooting, waits: true },
      { name: "activates when the helper declines", second: H.ciJobRunning, waits: false },
      { name: "activates when the helper fails", second: 1, waits: false },
    ])("a server that replaces one stopped before the helper answered $name", ({ second, waits }) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: ["hang", second] });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        const trial = yield* Effect.forkChild(h.reboot.rebootAfterInstall(committed));
        yield* Deferred.await(h.helperStarted);
        // The launcher stops the trial server before the helper answers and starts another.
        yield* Fiber.interrupt(trial);
        const next = yield* h.startServer();
        expect(yield* next.rebootPending).toBe(true);
        expect(yield* next.rebootAfterInstall(committed)).toBe(waits);
        // It asks the helper again, which waits for the first run's lock.
        expect(h.calls).toHaveLength(2);
        expect(yield* h.fs.exists(h.requestPath)).toBe(waits);
      }),
    );

    it.effect(
      "a server that replaces the trial before it ran the helper does not wait on an earlier reboot",
      () =>
        Effect.gen(function* () {
          // The machine rebooted less than 20 hours ago, so the helper declines.
          const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebootedRecently });
          // What the trial left when the launcher stopped it before it started the helper.
          yield* h.writeRequest({ targetVersion: packageJson.version, bootId: "boot-1" });
          const next = yield* h.startServer();
          expect(yield* next.rebootAfterInstall(committed)).toBe(false);
          expect(h.calls).toHaveLength(1);
          expect(yield* h.fs.exists(h.requestPath)).toBe(false);
        }),
    );

    it.effect.each([
      { name: "a start the launcher did not manage", outcome: undefined },
      {
        name: "a start whose install rolled back",
        outcome: { ...committed, status: "rolled-back" as const },
      },
      {
        name: "a start that committed another version",
        outcome: { ...committed, targetVersion: "0.0.2" },
      },
    ])("drops the request and keeps the boot for $name", ({ outcome }) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        const next = yield* h.startServer();
        expect(yield* next.rebootAfterInstall(outcome)).toBe(false);
        expect(h.calls).toEqual([]);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
      }),
    );

    it.effect(
      "a server started after the helper issued the reboot waits without asking again",
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
          yield* h.reboot.rebootAfterUpdate(packageJson.version);
          expect(yield* h.reboot.rebootAfterInstall(committed)).toBe(true);
          const next = yield* h.startServer();
          expect(yield* next.rebootAfterInstall(committed)).toBe(true);
          expect(h.calls).toHaveLength(1);
        }),
    );

    it.effect("drops a request the machine rebooted after, before the new version started", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        yield* h.setBootId("boot-2");
        const next = yield* h.startServer();
        expect(yield* next.rebootPending).toBe(false);
        expect(yield* next.rebootAfterInstall(committed)).toBe(false);
        expect(h.calls).toEqual([]);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
      }),
    );

    it.effect.each([
      { name: "the helper does not reboot", exit: MachineReboot.REBOOT_HELPER_EXIT.ciJobRunning },
      {
        name: "the machine rebooted recently",
        exit: MachineReboot.REBOOT_HELPER_EXIT.rebootedRecently,
      },
      { name: "the boot id is unreadable", exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting },
    ])("drops the request once $name", ({ name, exit }) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          exit,
          bootId: name === "the boot id is unreadable" ? null : "boot-1",
        });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        yield* h.reboot.rebootAfterInstall(committed);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
        expect(yield* h.reboot.rebootPending).toBe(false);
      }),
    );

    it.effect("drops an unreadable request", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        yield* h.fs.writeFileString(h.requestPath, "{");
        expect(yield* h.logged(h.reboot.rebootPending)).toBe(false);
        expect(h.lines.map(([level, message]) => [level, message])).toEqual([
          ["Warn", "Ignoring an unreadable automatic update reboot request."],
        ]);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBe(false);
        expect(h.calls).toEqual([]);
      }),
    );

    it.effect("leaves a rolled-back version alone and drops the request", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate("999.0.0");
        expect(yield* h.reboot.rebootPending).toBe(false);
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBe(false);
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
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBe(false);
        expect(h.calls).toEqual([]);
      }),
    );

    it.effect("starts as usual when nothing asked for a reboot", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBe(false);
        expect(h.calls).toEqual([]);
      }),
    );
  });
});
