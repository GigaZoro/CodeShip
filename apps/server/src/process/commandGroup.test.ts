// @test-input ../../../../patches/@effect__platform-node-shared@*.patch
// @effect-diagnostics nodeBuiltinImport:off -- the command is an event emitter of Node's.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import { describe, expect, it, vi } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeEvents from "node:events";

/** No process has it: Linux gives out none above 2 ** 22, and macOS none above 99,999. */
const PID = 2 ** 22 + 1;

const noSuchProcess = () => Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });

/**
 * A command that is no process, so that a test says what happens between two steps of the spawner. It
 * ignores every signal but SIGKILL.
 */
class FakeCommand
  extends NodeEvents.EventEmitter
  implements NodeChildProcessSpawner.SpawnedChildProcess
{
  readonly pid = PID;
  readonly stdin = null;
  readonly stdout = null;
  readonly stderr = null;
  readonly stdio = [];
  signalCode: NodeJS.Signals | null = null;
  leftGroup = false;
  leadsGroup = true;
  /** Others are in the group with its number. */
  hasOthers = false;
  isRunning = true;
  /** Runs when the spawner finds that it is still there, or those are whom it left behind. */
  onLook = () => {};
  /** Runs when a signal to its group finds nobody. */
  onMiss = () => {};
  looks = 0;
  /** What reached it or its group. */
  readonly signals: Array<NodeJS.Signals> = [];
  /** What was sent to its number, or asked of it, when that could be another's. */
  readonly strays: Array<NodeJS.Signals | 0> = [];
  #exitCode: number | null = null;
  #hasExited = false;
  #isFree = false;

  get exitCode() {
    if (!this.#hasExited) this.onLook();
    return this.#exitCode;
  }

  ref() {}
  unref() {}

  kill(signal: NodeJS.Signals) {
    if (this.#hasExited) this.strays.push(signal);
    if (!this.isRunning) return false;
    this.#receive(signal);
    return true;
  }

  /** What the kernel makes of a look for the process with its number. */
  find(): true {
    if (this.#hasExited) this.strays.push(0);
    if (this.isRunning) return true;
    throw noSuchProcess();
  }

  /** What the kernel makes of a signal to the group with its number, or of a look for that. */
  signalGroup(signal: NodeJS.Signals | 0): true {
    if (signal === "SIGBREAK") throw new Error("Unknown signal: SIGBREAK");
    this.looks++;
    if (this.#isFree) this.strays.push(signal);
    if (this.hasOthers || (this.leadsGroup && this.isRunning)) {
      if (signal === 0) this.onLook();
      else {
        if (signal === "SIGKILL") this.hasOthers = false;
        this.#receive(signal);
      }
      return true;
    }
    if (this.#hasExited) {
      // A look may find that they have ended. A signal follows one at once, so it finds them.
      if (signal !== 0 && !this.#isFree) this.strays.push(signal);
      this.#isFree = true;
    }
    if (signal !== 0) this.onMiss();
    throw noSuchProcess();
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    if (this.#hasExited) return;
    this.isRunning = false;
    this.#hasExited = true;
    this.#exitCode = code;
    this.signalCode = signal;
    this.leftGroup = this.hasOthers;
    this.#isFree = !this.hasOthers;
    this.emit("exit", code, signal);
  }

  #receive(signal: NodeJS.Signals) {
    this.signals.push(signal);
    if (signal === "SIGKILL") process.nextTick(() => this.exit(null, signal));
  }
}

/** Spawns a command in a scope of its own, which `close` closes. `onStart` is how it starts. */
const start = Effect.fnUntraced(function* (
  onStart: (command: FakeCommand) => void = (command) => command.emit("spawn"),
  options: ChildProcess.KillOptions = {},
) {
  const command = new FakeCommand();
  const kill = process.kill.bind(process);
  const [started, stopped] = yield* Effect.acquireRelease(
    Effect.sync(() => {
      vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === -PID) return command.signalGroup(signal as NodeJS.Signals | 0);
        return pid === PID ? command.find() : kill(pid, signal);
      });
      return [vi.spyOn(globalThis, "setInterval"), vi.spyOn(globalThis, "clearInterval")] as const;
    }),
    () => Effect.sync(() => vi.restoreAllMocks()),
  );
  const spawner = yield* Layer.build(
    NodeChildProcessSpawner.layerWithSpawn(() => {
      process.nextTick(onStart, command);
      return command;
    }),
  );
  const caller = yield* Scope.fork(yield* Effect.scope);
  // A failed test must not wait for its end.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      command.hasOthers = false;
      command.exit(0);
    }),
  );
  const handle = yield* Context.get(spawner, ChildProcessSpawner.ChildProcessSpawner)
    .spawn(
      ChildProcess.make("fake", {
        ...options,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(Scope.provide(caller));
  return {
    command,
    handle,
    close: Scope.close(caller, Exit.void),
    /** Whether the spawner looks for those left behind when its interval comes round. */
    isWatched: () => {
      const { looks } = command;
      started.mock.calls.forEach(([look], index) => {
        const timer = started.mock.results[index]?.value;
        if (!stopped.mock.calls.some(([other]) => other === timer)) look();
      });
      return command.looks > looks;
    },
  };
});

/** Ends a command that leaves others behind. */
const leaveBehind = (command: FakeCommand, code = 0) => {
  command.hasOthers = true;
  command.exit(code);
};

/** Has the spawner give way to everything else of this process before each of its steps. */
const inSmallSteps = Effect.provideService(Scheduler.MaxOpsBeforeYield, 1);

describe.skipIf(isWindowsHost)("the process group of a command", () => {
  it.live.each([
    { whom: "a command", isLeft: false, signal: "SIGTERM" },
    { whom: "a command", isLeft: false, signal: "SIGKILL" },
    { whom: "those a command left behind", isLeft: true, signal: "SIGTERM" },
    { whom: "those a command left behind", isLeft: true, signal: "SIGKILL" },
  ] as const)(
    "gets $signal in one step with the look for $whom, who can end right after it",
    ({ isLeft, signal }) =>
      Effect.gen(function* () {
        const { command, handle } = yield* start();
        if (isLeft) leaveBehind(command);
        command.onLook = () =>
          process.nextTick(() => {
            if (isLeft) command.hasOthers = false;
            else command.exit(0);
          });

        yield* handle.kill({ killSignal: signal });

        expect(command.signals).toContain(signal);
        expect(command.strays).toEqual([]);
      }).pipe(inSmallSteps, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { answer: "that it signalled the command", isSent: true },
    { answer: "that the command was gone", isSent: false },
  ])(
    "gets no signal once a kill has told of the end of the command, whether it answers $answer",
    ({ isSent }) =>
      Effect.gen(function* () {
        const { command, handle } = yield* start();
        vi.spyOn(command, "kill").mockImplementation(() => {
          command.exit(null, "SIGKILL");
          return isSent;
        });

        yield* handle.kill({ killSignal: "SIGKILL" });

        expect(command.strays).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("is signalled and watched when a command fails in the turn in which it starts", () =>
    Effect.gen(function* () {
      const { command, handle, isWatched } = yield* start((starting) => {
        starting.emit("spawn");
        leaveBehind(starting, 1);
      });

      expect(yield* handle.exitCode).toBe(1);

      expect(command.signals).toEqual(["SIGTERM"]);
      expect(isWatched()).toBe(true);
    }).pipe(inSmallSteps, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("loses those too who come into it just as a kill has found nobody", () =>
    Effect.gen(function* () {
      const { command, handle } = yield* start();
      command.leadsGroup = false;
      command.onMiss = () => void (command.hasOthers = true);

      yield* handle.kill({ killSignal: "SIGKILL" });

      expect(command.hasOthers).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("of a command that its caller leaves running", () => {
    it.live("is watched from the end of the command until the scope closes", () =>
      Effect.gen(function* () {
        const { close, command, handle, isWatched } = yield* start();
        yield* Effect.asVoid(handle.unref);
        leaveBehind(command);
        expect(isWatched()).toBe(true);

        yield* close;

        expect(isWatched()).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live("is not watched when the command ends after that", () =>
      Effect.gen(function* () {
        const { close, command, handle, isWatched } = yield* start();
        yield* Effect.asVoid(handle.unref);
        yield* close;

        leaveBehind(command);

        expect(isWatched()).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live.each([
      { how: "at its limit", options: { forceKillAfter: 0 }, signals: ["SIGTERM", "SIGKILL"] },
      {
        how: "at once if the system does not have its signal",
        options: { killSignal: "SIGBREAK" },
        signals: ["SIGKILL"],
      },
    ] as const)(
      "is ended by force $how when the command fails after that",
      ({ options, signals }) =>
        Effect.gen(function* () {
          const { close, command, handle, isWatched } = yield* start(undefined, options);
          yield* Effect.asVoid(handle.unref);
          yield* close;

          leaveBehind(command, 1);

          expect(command.signals).toEqual(signals);
          expect(isWatched()).toBe(false);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live("is watched after that for as long as a kill is under way", () =>
      Effect.gen(function* () {
        const { close, command, handle, isWatched } = yield* start();
        yield* Effect.asVoid(handle.unref);
        const killing = yield* Effect.forkScoped(handle.kill({ forceKillAfter: "1 hour" }), {
          startImmediately: true,
        });
        yield* close;
        leaveBehind(command);
        expect(isWatched()).toBe(true);

        yield* Fiber.interrupt(killing);

        expect(isWatched()).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });
});

describe.skipIf(isWindowsHost)("a command that cannot be signalled", () => {
  it.live("counts as ended if it is gone and Node is about to tell of that", () =>
    Effect.gen(function* () {
      const { command, handle } = yield* start();
      command.isRunning = false;
      command.onMiss = () => process.nextTick(() => command.exit(0));

      yield* handle.kill();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails the kill if it is still there", () =>
    Effect.gen(function* () {
      const { command, handle } = yield* start();
      command.leadsGroup = false;
      vi.spyOn(command, "kill").mockReturnValue(false);

      const failure = yield* Effect.flip(handle.kill());

      expect(failure.cause).toMatchObject({ message: "Failed to kill child process" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
