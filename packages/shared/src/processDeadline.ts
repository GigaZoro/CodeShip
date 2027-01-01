import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { identity } from "effect/Function";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

// libuv runs expired timers before the poll that delivers child exits and pipe reads, so a
// deadline timer that fires late, after the event loop was blocked, runs ahead of an exit that
// came first. A late deadline counts only once a settle window has ended on time.
const SETTLE_WINDOW_MS = 50;
const ON_TIME_MS = 5;
// Bounds the wait while the loop keeps stalling.
const MAX_SETTLE_WINDOWS = 20;

/**
 * Whether a process that runs past its time limit is given up. The server's test setup lifts the
 * limits of every test on the real clock, where a busy machine would otherwise decide its answer;
 * a test about such a limit provides `Effect.succeed(true)`.
 */
export const ProcessLimitsApply = Context.Reference<Effect.Effect<boolean>>(
  "@t3tools/shared/processDeadline/ProcessLimitsApply",
  { defaultValue: () => Effect.succeed(true) },
);

/** Awake time a Windows job host has to create its job and report the suspended child. */
export const WINDOWS_JOB_START_TIMEOUT_SECONDS = 30;

/**
 * The job host start limit, read at each launch. Live tests lift it to `Duration.infinity`: Windows
 * servicing can hold every process start for more than 30 s, and that must not change their answer.
 */
export const WindowsJobStartTimeout = Context.Reference<Duration.Duration>(
  "@t3tools/shared/processDeadline/WindowsJobStartTimeout",
  { defaultValue: () => Duration.seconds(WINDOWS_JOB_START_TIMEOUT_SECONDS) },
);

/**
 * The least time a probe of Git's traces gets. Live tests lift it to `Duration.infinity`, so that a
 * stalled host cannot change their answer.
 */
export const GitTraceProbeTimeoutFloor = Context.Reference<Duration.Duration>(
  "@t3tools/shared/processDeadline/GitTraceProbeTimeoutFloor",
  { defaultValue: () => Duration.zero },
);

/** Has a worker tell all it knows of its children. Ends once it has. */
type HearWorker = Effect.Effect<void>;

/** Its clock stops while a process start is under way, waiting for its turn or in progress. */
class Deadline {
  readonly noStart = Latch.makeUnsafe(true);
  /** One for each wait of its work for what a worker tells. */
  readonly waits = new Set<{ readonly hear: HearWorker }>();
  #starts = 0;
  #stoppedAt = 0n;
  #stopped = 0n;

  startBegins(now: bigint): void {
    if (this.#starts++ > 0) return;
    this.#stoppedAt = now;
    this.noStart.closeUnsafe();
  }

  startEnds(now: bigint): void {
    if (--this.#starts > 0) return;
    this.#stopped += now - this.#stoppedAt;
    this.noStart.openUnsafe();
  }

  /** `now` less the time this clock stood still. */
  read(now: bigint): bigint {
    return (this.#starts > 0 ? this.#stoppedAt : now) - this.#stopped;
  }
}

/** The deadlines around the work that reads this. */
const Deadlines = Context.Reference<ReadonlyArray<Deadline>>(
  "@t3tools/shared/processDeadline/Deadlines",
  { defaultValue: () => [] },
);

/**
 * Stops the clock of every process deadline around this until the function that the returned one
 * answers with is called.
 */
const processStartMarker = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const deadlines = yield* Deadlines;
  return () => {
    const begunAt = clock.monotonicTimeNanosUnsafe();
    for (const deadline of deadlines) deadline.startBegins(begunAt);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const endedAt = clock.monotonicTimeNanosUnsafe();
      for (const deadline of deadlines) deadline.startEnds(endedAt);
    };
  };
});

/** Marks a process start, which no process deadline around it counts. A start ends by itself. */
export const processStart = <A, E, R>(start: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(processStartMarker, (begin) =>
    Effect.acquireUseRelease(
      Effect.sync(begin),
      () => start,
      (end) => Effect.sync(end),
    ),
  );

/**
 * Marks a wait, until the scope ends, for what a worker tells of its children. A worker that starts
 * a process holds that back, so a process deadline around the wait runs `hear` before it expires.
 */
export const waitForWorker = (hear: HearWorker) =>
  Effect.flatMap(Deadlines, (deadlines) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const wait = { hear };
        for (const deadline of deadlines) deadline.waits.add(wait);
        return wait;
      }),
      (wait) =>
        Effect.sync(() => {
          for (const deadline of deadlines) deadline.waits.delete(wait);
        }),
    ),
  );

/** For work that waits for what a worker tells, as `waitForWorker` does. */
export const whileHearing = <A, E, R>(hear: HearWorker, work: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(waitForWorker(hear), work));

/**
 * Adds a finalizer that a process deadline around the close of the scope is around too. Effect's own
 * run with the context they were added in, so with the deadlines around the start of a child.
 */
export const addChildFinalizer = (
  finalizer: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>,
) => Effect.flatMap(Effect.scope, (scope) => Scope.addFinalizerExit(scope, finalizer));

/**
 * Launches a child in a scope of its own, which the caller's scope closes once the launch succeeded.
 * One that fails or is cancelled has ended all it began when it returns, and leaves the caller
 * nothing. `closing` runs each close.
 */
export const launchInOwnScope = Effect.fnUntraced(function* <A, E, R>(
  launch: Effect.Effect<A, E, R>,
  closing: (close: Effect.Effect<void>) => Effect.Effect<void> = identity,
) {
  const scope = yield* Scope.make();
  const close = (exit: Exit.Exit<unknown, unknown>) => closing(Scope.close(scope, exit));
  return yield* Effect.uninterruptibleMask((restore) =>
    restore(Scope.provide(launch, scope)).pipe(
      Effect.onError((cause) => close(Exit.failCause(cause))),
      Effect.tap(() => addChildFinalizer(close)),
    ),
  );
});

/** A child process, with `hear` when a worker started it. */
export interface LaunchedChild {
  once(event: "spawn" | "error", listener: () => void): unknown;
  readonly hear?: HearWorker;
}

/**
 * For children that no Effect starts. `launch` makes the call that starts one, and marks its start
 * for the process deadlines around this. `hear` serves `waitForWorker` for all of them.
 */
export const processLaunches = Effect.map(processStartMarker, (begin) => {
  const children: Array<LaunchedChild> = [];
  return {
    launch: <Child extends LaunchedChild>(start: () => Child): Child => {
      // Begins before the call, in which the server can stall with a worker inside the start.
      const end = begin();
      try {
        const child = start();
        child.once("spawn", end);
        child.once("error", end);
        children.push(child);
        return child;
      } catch (error) {
        end();
        throw error;
      }
    },
    hear: Effect.suspend(() =>
      Effect.forEach(children, ({ hear }) => hear ?? Effect.void, {
        concurrency: "unbounded",
        discard: true,
      }),
    ),
  };
});

// Untraced: a timing step of the deadline below.
const elapsedMs = Effect.fnUntraced(function* (self: Effect.Effect<unknown>) {
  const startedAt = yield* Clock.monotonicTimeNanos;
  yield* self;
  return Number((yield* Clock.monotonicTimeNanos) - startedAt) / 1_000_000;
});

/** Ends once `ms` have passed without a process start of the work under way, with how late it is. */
const expired = Effect.fnUntraced(function* (deadline: Deadline, ms: number) {
  const startedAt = deadline.read(yield* Clock.monotonicTimeNanos);
  while (true) {
    yield* deadline.noStart.await;
    const passed = deadline.read(yield* Clock.monotonicTimeNanos) - startedAt;
    const leftMs = ms - Number(passed) / 1_000_000;
    if (leftMs <= 0) return -leftMs;
    yield* Effect.sleep(leftMs);
  }
});

const confirmExpired = Effect.fn("ProcessDeadline.expire")(function* (
  deadline: Deadline,
  lateMs: number,
) {
  const workers = new Set(Array.from(deadline.waits, ({ hear }) => hear));
  const heard = yield* elapsedMs(
    Effect.forEach(workers, (hear) => hear, { concurrency: "unbounded", discard: true }),
  );
  if (lateMs <= 0 && heard <= ON_TIME_MS) return;
  for (let window = 0; window < MAX_SETTLE_WINDOWS; window++) {
    if ((yield* elapsedMs(Effect.sleep(SETTLE_WINDOW_MS))) - SETTLE_WINDOW_MS <= ON_TIME_MS) return;
  }
});

/**
 * `Effect.timeoutOption` for work that waits on a child process. A process that exited before the
 * deadline returns its result even when the event loop, or the worker that started the process,
 * was blocked past the deadline. The time that a process start of this work takes, its wait for
 * other starts included, does not count.
 */
export const timeoutProcessOption =
  (duration: Duration.Input) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
    Effect.gen(function* () {
      if (!(yield* yield* ProcessLimitsApply)) return yield* Effect.asSome(self);
      const outer = yield* Deadlines;
      const deadline = new Deadline();
      const ms = Duration.toMillis(Duration.fromInputUnsafe(duration));
      // Untraced until the deadline passes: the race interrupts the deadline of every process that
      // exits first, and a span for it would record each such command as a failure.
      return yield* Effect.raceFirst(
        Effect.asSome(Effect.provideService(self, Deadlines, [...outer, deadline])),
        Effect.as(
          Effect.flatMap(expired(deadline, ms), (lateMs) => confirmExpired(deadline, lateMs)),
          Option.none<A>(),
        ),
      );
    });

/** `Effect.timeoutOrElse` for the same work: `orElse` runs once the process has been stopped. */
export const timeoutProcessOrElse =
  <A2, E2, R2>(options: {
    readonly duration: Duration.Input;
    readonly orElse: () => Effect.Effect<A2, E2, R2>;
  }) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | A2, E | E2, R | R2> =>
    Effect.flatMap(
      timeoutProcessOption(options.duration)(self),
      (answer): Effect.Effect<A | A2, E2, R2> =>
        Option.isSome(answer) ? Effect.succeed(answer.value) : options.orElse(),
    );

/** `Effect.timeout` for the same work: it fails with a `TimeoutError` at the deadline. */
export const timeoutProcess = (duration: Duration.Input) =>
  timeoutProcessOrElse({
    duration,
    orElse: () =>
      Effect.fail(
        new Cause.TimeoutError(
          `Operation timed out after '${Duration.format(Duration.fromInputUnsafe(duration))}'`,
        ),
      ),
  });
