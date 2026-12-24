import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/serverUpdate";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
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
   * when sudo cannot start, or `"hang"` for a run that never answers before its time limit, as when
   * the launcher kills the server that runs it.
   */
  readonly exit?: HelperAnswer | ReadonlyArray<HelperAnswer>;
  /** The helper answers only once the test completes `helperMayAnswer`. */
  readonly holdHelper?: boolean;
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
  const helperMayAnswer = yield* Deferred.make<void>();
  /** How each run ended: the runner kills the helper of an interrupted one. */
  const helperEnds: Array<"answered" | "killed"> = [];
  const requestPath = path.join(dir, "runtime", "automatic-update-reboot.json");
  /**
   * Set to make one later write of the reboot request fail, as on a full disk: `after` is how
   * many writes succeed before it.
   */
  const failRequestWrite: { after: number | undefined } = { after: undefined };
  const serverFs = FileSystem.FileSystem.of({
    ...fs,
    rename: (fromPath, toPath) => {
      if (failRequestWrite.after === undefined || toPath !== requestPath) {
        return fs.rename(fromPath, toPath);
      }
      if (failRequestWrite.after > 0) {
        failRequestWrite.after -= 1;
        return fs.rename(fromPath, toPath);
      }
      failRequestWrite.after = undefined;
      return Effect.fail(
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "rename",
          description: "Forced reboot request write failure.",
        }),
      );
    },
  });
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        calls.push([input.command, ...input.args]);
        yield* Deferred.succeed(helperStarted, undefined);
        const answers = Array.isArray(options.exit) ? options.exit : [options.exit ?? 0];
        const exit = answers[Math.min(calls.length, answers.length) - 1];
        if (exit === "hang") {
          yield* Effect.never.pipe(Effect.timeoutOption(input.timeout ?? Duration.infinity));
          return yield* new ProcessRunner.ProcessTimeoutError({
            command: input.command,
            argumentCount: input.args.length,
            timeoutMs: Duration.toMillis(input.timeout ?? Duration.infinity),
          });
        }
        if (options.holdHelper) yield* Deferred.await(helperMayAnswer);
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
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            helperEnds.push(Exit.hasInterrupts(exit) ? "killed" : "answered");
          }),
        ),
      ),
  });
  /** Another server process on the same machine, as the launcher starts after a handoff. */
  const startServer = () =>
    MachineReboot.make(paths).pipe(
      Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(FileSystem.FileSystem, serverFs),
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
  const setBootId = (id: string) => fs.writeFileString(paths.bootId, `${id}\n`);
  const writeRequest = (request: unknown) =>
    fs
      .makeDirectory(path.dirname(requestPath), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(requestPath, JSON.stringify(request))));
  const readRequest = fs
    .readFileString(requestPath)
    .pipe(Effect.map((contents): unknown => JSON.parse(contents)));
  return {
    reboot,
    startServer,
    helperStarted,
    helperMayAnswer,
    helperEnds,
    calls,
    lines,
    logged,
    requestPath,
    fs,
    setBootId,
    writeRequest,
    readRequest,
    failRequestWrite,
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

    it.effect("a server stopped while the helper runs waits for its answer", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: 10, holdHelper: true });
        const running = yield* Effect.forkChild(h.reboot.rebootIfRequired);
        yield* Deferred.await(h.helperStarted);
        const stopping = yield* Effect.forkChild(Fiber.interrupt(running), {
          startImmediately: true,
        });
        yield* Deferred.succeed(h.helperMayAnswer, undefined);
        yield* Fiber.join(stopping);
        expect(h.helperEnds).toEqual(["answered"]);
      }),
    );

    it.effect("a helper that never answers holds a stopping server only until its time limit", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: "hang" });
        const running = yield* Effect.forkChild(h.logged(h.reboot.rebootIfRequired));
        yield* Deferred.await(h.helperStarted);
        const stopping = yield* Effect.forkChild(Fiber.interrupt(running), {
          startImmediately: true,
        });
        yield* TestClock.adjust(Duration.minutes(10));
        yield* Fiber.join(stopping);
        expect(h.lines).toEqual([
          [
            "Warn",
            "Automatic update could not run the reboot helper.",
            { reason: expect.stringContaining("timed out") },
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
    it.effect("reboots the installed version before it activates, once per boot", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        expect(yield* h.reboot.rebootPending).toBe(true);
        expect(yield* h.reboot.rebootAfterInstall(committed)).toEqual(
          MachineReboot.REBOOT_STOP_LIMIT,
        );
        expect(h.calls).toHaveLength(1);

        yield* h.setBootId("boot-2");
        expect(yield* h.reboot.rebootPending).toBe(false);
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBeUndefined();
        expect(h.calls).toHaveLength(1);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
      }),
    );

    const H = MachineReboot.REBOOT_HELPER_EXIT;
    it.effect.each([
      { name: "activates at once when it left the reboot", exit: H.ciJobRunning, wait: undefined },
      {
        name: "waits for the reboot it issued",
        exit: H.rebooting,
        wait: MachineReboot.REBOOT_STOP_LIMIT,
      },
    ])(
      "the helper outlives the trial server the launcher stops, and the next server $name",
      ({ exit, wait }) =>
        Effect.gen(function* () {
          const h = yield* makeHarness({ exit, holdHelper: true });
          yield* TestClock.setTime(1_000_000);
          yield* h.reboot.rebootAfterUpdate(packageJson.version);
          const trial = yield* Effect.forkChild(h.reboot.rebootAfterInstall(committed));
          yield* Deferred.await(h.helperStarted);
          // The launcher stops the trial server moments after the commit and waits for its exit.
          const stopping = yield* Effect.forkChild(Fiber.interrupt(trial), {
            startImmediately: true,
          });
          yield* Deferred.succeed(h.helperMayAnswer, undefined);
          yield* Fiber.join(stopping);
          expect(h.helperEnds).toEqual(["answered"]);
          const next = yield* h.startServer();
          expect(yield* next.rebootAfterInstall(committed)).toEqual(wait);
          expect(h.calls).toHaveLength(1);
        }),
    );

    it.effect(
      "a server that replaces one killed before the helper answered waits out its wait without asking again",
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness({ exit: ["hang", H.rebooting] });
          yield* TestClock.setTime(1_000_000);
          yield* h.reboot.rebootAfterUpdate(packageJson.version);
          // Detached and never interrupted: a killed server runs no more of its own code.
          yield* Effect.forkDetach(h.reboot.rebootAfterInstall(committed));
          yield* Deferred.await(h.helperStarted);
          yield* TestClock.adjust(Duration.minutes(1));
          const next = yield* h.startServer();
          expect(yield* next.rebootPending).toBe(true);
          expect(yield* next.rebootAfterInstall(committed)).toEqual(Duration.minutes(4));
          yield* TestClock.adjust(Duration.minutes(4));
          const last = yield* h.startServer();
          expect(yield* last.rebootAfterInstall(committed)).toBeUndefined();
          expect(h.calls).toHaveLength(1);
          expect(yield* h.fs.exists(h.requestPath)).toBe(false);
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
          expect(yield* next.rebootAfterInstall(committed)).toBeUndefined();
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
        expect(yield* next.rebootAfterInstall(outcome)).toBeUndefined();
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
          expect(yield* h.reboot.rebootAfterInstall(committed)).toEqual(
            MachineReboot.REBOOT_STOP_LIMIT,
          );
          const next = yield* h.startServer();
          expect(yield* next.rebootAfterInstall(committed)).toEqual(
            MachineReboot.REBOOT_STOP_LIMIT,
          );
          expect(h.calls).toHaveLength(1);
        }),
    );

    it.effect(
      "servers replacing the one that waits share its wait instead of starting another",
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
          yield* TestClock.setTime(1_000_000);
          yield* h.reboot.rebootAfterUpdate(packageJson.version);
          expect(yield* h.reboot.rebootAfterInstall(committed)).toEqual(
            MachineReboot.REBOOT_STOP_LIMIT,
          );
          // The launcher replaces the waiting server two minutes in.
          yield* TestClock.adjust(Duration.minutes(2));
          const next = yield* h.startServer();
          expect(yield* next.rebootAfterInstall(committed)).toEqual(Duration.minutes(3));
          // And replaces that one when the first wait is over: it activates at the first deadline.
          yield* TestClock.adjust(Duration.minutes(3));
          const last = yield* h.startServer();
          expect(yield* last.rebootAfterInstall(committed)).toBeUndefined();
          expect(h.calls).toHaveLength(1);
          expect(yield* h.fs.exists(h.requestPath)).toBe(false);
        }),
    );

    it.effect(
      "servers keep the wait recorded before the helper ran when recording the reboot fails",
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness({ exit: H.rebooting });
          yield* TestClock.setTime(1_000_000);
          yield* h.reboot.rebootAfterUpdate(packageJson.version);
          // Recording the run succeeds; recording that the helper issued the reboot fails.
          h.failRequestWrite.after = 1;
          expect(yield* h.reboot.rebootAfterInstall(committed)).toEqual(
            MachineReboot.REBOOT_STOP_LIMIT,
          );
          yield* TestClock.adjust(Duration.minutes(4));
          const next = yield* h.startServer();
          expect(yield* next.rebootAfterInstall(committed)).toEqual(Duration.minutes(1));
          expect(h.calls).toHaveLength(1);
        }),
    );

    it.effect.each([
      { name: "is over", waitUntilMillis: 1_000_000 - 1 },
      {
        name: "is further off than the whole limit, as after the clock went back",
        waitUntilMillis: 1_000_000 + Duration.toMillis(MachineReboot.REBOOT_STOP_LIMIT) + 1,
      },
    ])(
      "a server activates at once when the wait an earlier start began $name",
      ({ waitUntilMillis }) =>
        Effect.gen(function* () {
          const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
          yield* TestClock.setTime(1_000_000);
          yield* h.writeRequest({
            targetVersion: packageJson.version,
            bootId: "boot-1",
            helper: "rebooting",
            waitUntilMillis,
          });
          expect(yield* h.logged(h.reboot.rebootAfterInstall(committed))).toBeUndefined();
          expect(h.lines.map(([level, message]) => [level, message])).toEqual([
            ["Warn", "Automatic update reboot did not stop an earlier start."],
          ]);
          expect(h.calls).toEqual([]);
          expect(yield* h.fs.exists(h.requestPath)).toBe(false);
        }),
    );

    it.effect("starts as usual without running the helper when it cannot record the run", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        h.failRequestWrite.after = 0;
        expect(yield* h.logged(h.reboot.rebootAfterInstall(committed))).toBeUndefined();
        expect(h.lines.map(([level, message]) => [level, message])).toEqual([
          ["Warn", "Automatic update could not record its reboot."],
        ]);
        expect(h.calls).toEqual([]);
        expect(yield* h.fs.exists(h.requestPath)).toBe(false);
      }),
    );

    it.effect("drops a request the machine rebooted after, before the new version started", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate(packageJson.version);
        yield* h.setBootId("boot-2");
        const next = yield* h.startServer();
        expect(yield* next.rebootPending).toBe(false);
        expect(yield* next.rebootAfterInstall(committed)).toBeUndefined();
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
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBeUndefined();
        expect(h.calls).toEqual([]);
      }),
    );

    it.effect("leaves a rolled-back version alone and drops the request", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        yield* h.reboot.rebootAfterUpdate("999.0.0");
        expect(yield* h.reboot.rebootPending).toBe(false);
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBeUndefined();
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
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBeUndefined();
        expect(h.calls).toEqual([]);
      }),
    );

    it.effect("starts as usual when nothing asked for a reboot", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ exit: MachineReboot.REBOOT_HELPER_EXIT.rebooting });
        expect(yield* h.reboot.rebootAfterInstall(committed)).toBeUndefined();
        expect(h.calls).toEqual([]);
      }),
    );
  });
});
