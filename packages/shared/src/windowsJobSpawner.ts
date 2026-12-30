import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "./HostProcess.ts";
import { addChildFinalizer, launchInOwnScope, processStart } from "./processDeadline.ts";
import { sleepOutsideStarts } from "./processStartTurns.ts";
import {
  attachWindowsJob,
  parseWindowsProcessIdentity,
  WindowsJobHost,
  windowsHostSpawnError,
  windowsJobName,
  type WindowsJob,
} from "./windowsJob.ts";

type Spawner = ChildProcessSpawner.ChildProcessSpawner["Service"];
const owned = new WeakSet<Spawner>();

/** Awake time a job host has to create its job and report the suspended child. */
export const WINDOWS_JOB_START_TIMEOUT_SECONDS = 30;

/**
 * The job host start limit, read at each launch. Live tests lift it to `Duration.infinity`: Windows
 * servicing can hold every process start for more than 30 s, and that must not change their answer.
 */
export const WindowsJobStartTimeout = Context.Reference<Duration.Duration>(
  "@t3tools/shared/WindowsJobStartTimeout",
  { defaultValue: () => Duration.seconds(WINDOWS_JOB_START_TIMEOUT_SECONDS) },
);

/** Why a launch failed whose job host did not report its child within `limit`. */
export const windowsJobStartTimeoutMessage = (limit: Duration.Duration) =>
  `The Windows job host did not start the command within ${Duration.toSeconds(limit)} s of awake time and was stopped.`;

/** A host exits within milliseconds once its job is stopped or its control channel closes. */
const HOST_EXIT_LIMIT = Duration.seconds(5);
const HOST_EXIT_POLL = Duration.millis(10);
const STOP_TIMEOUT = Duration.seconds(30);
const STDERR_TAIL_CHARS = 4_096;

/** Empties the job of `child` with a second host, which waits until it is empty. */
const emptyWindowsJob = Effect.fnUntraced(function* (
  spawner: Spawner,
  job: WindowsJob,
  child: NonNullable<WindowsJob["child"]>,
) {
  const failed = (tag: PlatformError.SystemErrorTag, why: string) =>
    PlatformError.systemError({
      _tag: tag,
      module: "ChildProcess",
      method: "kill",
      pathOrDescriptor: child.pid,
      description: `Could not stop the process tree of ${child.pid}: ${why}`,
    });
  // Outside the limit below: the start can wait for others on Windows, and ends by itself. Some
  // spawners give the helper a job of its own, and the close of a scope knows of no host for that.
  const stop = yield* Effect.provideService(
    spawner.spawn(
      ChildProcess.make(job.host, ["stop", job.name, String(child.pid), String(child.created)], {
        stdin: "ignore",
        stdout: "ignore",
        forceKillAfter: "1 second",
      }),
    ),
    WindowsJobHost,
    Effect.succeed(job.host),
  );
  const [stderr, exitCode] = yield* Effect.all(
    [
      stop.stderr.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (tail, chunk: string) => (tail + chunk).slice(-STDERR_TAIL_CHARS),
        ),
      ),
      stop.exitCode,
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.raceFirst(
      Effect.andThen(
        sleepOutsideStarts(STOP_TIMEOUT),
        Effect.fail(failed("TimedOut", "The stop helper did not finish within 30 s")),
      ),
    ),
  );
  if (exitCode !== 0) {
    return yield* failed("Unknown", `Stop helper exited ${exitCode}: ${stderr.trim()}`);
  }
}, Effect.scoped);

/**
 * Empties `job` with `empty`, once: a stop that comes while another runs shares its outcome, and an
 * emptied job needs none. It goes on when its callers leave. After a failure the next caller's runs.
 */
export const emptyWindowsJobOnce = (
  job: WindowsJob,
  empty: Effect.Effect<void, PlatformError.PlatformError>,
): Effect.Effect<void, PlatformError.PlatformError> =>
  // Looks and begins in one step, so that no two callers begin one each.
  Effect.contextWith((context: Context.Context<never>) => {
    if (job.stopped) return Effect.void;
    if (job.emptying === undefined || job.emptying.pollUnsafe() !== undefined) {
      job.emptying = Effect.runForkWith(context)(
        Effect.tap(empty, () =>
          Effect.sync(() => {
            job.stopped = true;
          }),
        ),
      );
    }
    return Fiber.join(job.emptying);
  });

/**
 * The one way to end the job of `child`. Ends once the job is empty and the exit of its host is
 * reported.
 */
export const stopWindowsJob = Effect.fnUntraced(function* (
  spawner: Spawner,
  job: WindowsJob,
  child: NonNullable<WindowsJob["child"]>,
) {
  yield* emptyWindowsJobOnce(job, emptyWindowsJob(spawner, job, child));
  yield* job.hostEnd ?? Effect.void;
});

/** Native spawners retain the same ownership protocol without another enclosing job. */
export const markWindowsJobSpawner = (spawner: Spawner): Spawner => {
  owned.add(spawner);
  return spawner;
};

/** Each job's control descriptors outlive startup and stay outside the process family. */
export const owningWindowsJobs = (spawner: Spawner, platform: NodeJS.Platform): Spawner => {
  if (platform !== "win32" || owned.has(spawner)) return spawner;
  return markWindowsJobSpawner(
    ChildProcessSpawner.make(
      Effect.fnUntraced(
        function* (command) {
          if (command._tag !== "StandardCommand")
            return yield* PlatformError.badArgument({
              module: "ChildProcess",
              method: "spawn",
              description: "Spawn each pipeline stage in its own Windows job.",
            });
          const failed = (description: string, tag: PlatformError.SystemErrorTag = "Unknown") =>
            PlatformError.systemError({
              _tag: tag,
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: command.command,
              description,
            });
          const host = yield* (yield* WindowsJobHost).pipe(
            Effect.mapError((error) => failed(error.message)),
          );
          const nonce = yield* Effect.flatMap(SecureRandom.SecureRandom, (random) =>
            random.uuidV4(),
          ).pipe(
            Effect.provide(NodeCrypto.layer),
            Effect.mapError((cause) => failed(String(cause))),
          );
          const job: WindowsJob = { host, name: windowsJobName(nonce) };
          const fd =
            Math.max(
              2,
              ...Object.keys(command.options.additionalFds ?? {}).map((key) =>
                Number(key.slice(2)),
              ),
            ) + 1;
          const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
          const started = yield* Deferred.make<
            NonNullable<WindowsJob["child"]>,
            PlatformError.PlatformError
          >();
          const references: Array<Deferred.Deferred<void, PlatformError.PlatformError>> = [];
          const env = yield* HostProcess.Environment;
          let target = command.command;
          let args = command.args;
          let raw = false;
          if (command.options.shell) {
            target =
              typeof command.options.shell === "string"
                ? command.options.shell
                : (env.ComSpec ?? env.COMSPEC ?? "cmd.exe");
            const content = [command.command, ...command.args].join(" ");
            raw = /cmd(?:\.exe)?$/i.test(target);
            args = raw ? ["/d", "/s", "/c", `"${content}"`] : ["-c", content];
          }
          const hostCommand = ChildProcess.make(
            host,
            [raw ? "owned-raw" : "owned", job.name, String(fd), target, ...args],
            {
              ...command.options,
              shell: false,
              additionalFds: {
                ...command.options.additionalFds,
                [`fd${fd}`]: { type: "input", stream: Stream.fromQueue(input) },
                [`fd${fd + 1}`]: { type: "output" },
              },
            },
          );
          // Tells the launcher of the host when nothing is left to end.
          attachWindowsJob(hostCommand, job);
          const child = yield* spawner.spawn(hostCommand).pipe(
            Effect.mapError((error) => {
              if (error.reason._tag === "BadArgument") return error;
              const diagnostic = windowsHostSpawnError(host, error.reason.cause ?? error);
              return PlatformError.systemError({
                ...error.reason,
                pathOrDescriptor: host,
                description: diagnostic.message,
                cause: diagnostic,
              });
            }),
          );
          const failPending = (error: PlatformError.PlatformError) =>
            Effect.sync(() => {
              Deferred.doneUnsafe(started, Effect.fail(error));
              for (const pending of references.splice(0))
                Deferred.doneUnsafe(pending, Effect.fail(error));
            });
          // The time of other starts counts: a launcher inside one reports no exit until this kill
          // has it give the host up. That ends the job too, by its kill-on-close limit.
          const hostEnd = child.exitCode.pipe(
            Effect.exit,
            // A failed input of the command ends that wait while the host still runs.
            Effect.andThen(
              Effect.repeat(child.isRunning, {
                while: (running) => running,
                schedule: Schedule.spaced(HOST_EXIT_POLL),
              }),
            ),
            Effect.timeoutOrElse({ duration: HOST_EXIT_LIMIT, orElse: () => child.kill() }),
            Effect.ignore({ log: "Error" }),
          );
          job.hostEnd = hostEnd;
          let closed = false;
          let referenced = true;
          yield* addChildFinalizer(() =>
            Effect.gen(function* () {
              closed = true;
              if (!referenced) return;
              yield* Queue.end(input);
              yield* hostEnd;
            }),
          );
          yield* child.getOutputFd(fd + 1).pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) =>
              Effect.gen(function* () {
                if (line === "W") {
                  yield* Queue.offer(input, new Uint8Array([82]));
                  return;
                }
                if (line === "R" || line === "U") {
                  const pending = references.shift();
                  if (pending !== undefined) yield* Deferred.succeed(pending, undefined);
                  return;
                }
                const [kind, value, detail] = line.split(" ");
                const identity = parseWindowsProcessIdentity(detail);
                if (
                  kind === "S" &&
                  Number.isSafeInteger(Number(value)) &&
                  Number(value) > 0 &&
                  identity !== undefined
                ) {
                  job.child = { pid: Number(value), created: identity };
                  yield* Deferred.succeed(started, job.child);
                } else if (kind === "E") {
                  return yield* failed(
                    Buffer.from(detail ?? "", "base64").toString(),
                    value === "2" || value === "3"
                      ? "NotFound"
                      : value === "5"
                        ? "PermissionDenied"
                        : "Unknown",
                  );
                } else return yield* failed("Invalid Windows ownership reply.");
              }),
            ),
            Effect.catch(failPending),
            Effect.ensuring(failPending(failed("The Windows ownership channel closed."))),
            Effect.forkScoped,
          );
          const startLimit = yield* WindowsJobStartTimeout;
          const inTime = <A>(reply: Deferred.Deferred<A, PlatformError.PlatformError>) =>
            Effect.raceFirst(
              Effect.asSome(Deferred.await(reply)),
              Effect.as(sleepOutsideStarts(startLimit), Option.none<A>()),
            );
          const reported = yield* inTime(started);
          if (Option.isNone(reported)) {
            // Ending the host closes its job, whose kill-on-close limit ends a child it already made.
            yield* child.kill().pipe(Effect.ignore({ log: "Error" }));
            return yield* failed(windowsJobStartTimeoutMessage(startLimit), "TimedOut");
          }
          const identity = reported.value;
          const reference = Effect.fn("WindowsJobSpawner.reference")(function* (
            referenced: boolean,
          ) {
            if (!(yield* child.isRunning)) return;
            if (closed)
              return yield* failed("The Windows ownership scope is closed.", "BadResource");
            const acknowledged = yield* Deferred.make<void, PlatformError.PlatformError>();
            references.push(acknowledged);
            yield* Queue.offer(input, new Uint8Array([referenced ? 82 : 85]));
            if (Option.isNone(yield* inTime(acknowledged))) {
              return yield* failed("The Windows job host did not answer.", "TimedOut");
            }
          });
          const handle = ChildProcessSpawner.makeHandle({
            ...child,
            pid: ChildProcessSpawner.ProcessId(identity.pid),
            kill: () => stopWindowsJob(spawner, job, identity),
            unref: Effect.gen(function* () {
              yield* reference(false);
              const reref = yield* child.unref;
              referenced = false;
              return Effect.gen(function* () {
                yield* reference(true);
                yield* reref;
                referenced = true;
              });
            }),
          });
          attachWindowsJob(handle, job);
          return handle;
        },
        (launch) => launchInOwnScope(processStart(launch)),
      ),
    ),
  );
};
