import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";

import { sleepAwake } from "./AwakeTime.ts";

/** A start this long hangs. No start waits longer than this for the one in progress. */
const START_LIMIT: Duration.Input = "1 minute";

/**
 * Lets the answers that arrived while this thread was busy, which its timers run ahead of, in first:
 * between a timer and an immediate it sets runs a whole poll.
 */
const deliverMessages = Effect.callback<void>((resume) => {
  const handle = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(handle));
});

/**
 * Has a worker start a process. Answers what to do if the worker does not come back from the start,
 * or undefined if there is nothing to start after all. It must not throw.
 */
export type BeginStart = () => (() => void) | undefined;

/**
 * Lets worker threads start `atOnce` processes at a time, in the order they ask. A worker blocks
 * inside a start, so the thread that asks hands out the turns and holds the one clock that tells
 * whether a worker hangs. A turn ends with `end`, once its worker is out of the start.
 */
export class StartTurns {
  readonly #waiting = new Set<BeginStart>();
  readonly #underWay = new Map<BeginStart, Fiber.Fiber<void> | undefined>();
  readonly #atOnce: number;
  #begun = 0;

  constructor(atOnce: number) {
    this.#atOnce = atOnce;
  }

  /** Whether no worker is inside a start, which would keep it from its running children. */
  get idle(): boolean {
    return this.#underWay.size === 0;
  }

  /** How many starts have begun so far. */
  get begun(): number {
    return this.#begun;
  }

  take(begin: BeginStart): void {
    this.#waiting.add(begin);
    this.#next();
  }

  /** Gives up a turn that has not begun. Answers whether it had not. */
  cancel(begin: BeginStart): boolean {
    return this.#waiting.delete(begin);
  }

  end(begin: BeginStart): void {
    this.#underWay.get(begin)?.interruptUnsafe();
    if (this.#underWay.delete(begin)) this.#next();
  }

  #next(): void {
    for (const begin of this.#waiting) {
      if (this.#underWay.size >= this.#atOnce) return;
      this.#waiting.delete(begin);
      this.#underWay.set(begin, undefined);
      this.#begun++;
      const hang = begin();
      if (hang === undefined) {
        this.#underWay.delete(begin);
        continue;
      }
      const hung = sleepAwake(START_LIMIT).pipe(
        Effect.andThen(deliverMessages),
        Effect.andThen(
          Effect.sync(() => {
            hang();
            this.end(begin);
          }),
        ),
      );
      this.#underWay.set(begin, Effect.runFork(hung));
    }
  }
}

/**
 * Windows makes a child's stdio pipes inheritable for the length of its CreateProcess, so a child
 * another thread launches meanwhile inherits them and holds the first child's output open. Every
 * worker thread takes these turns; the server's own thread takes no part yet (AB#18304).
 */
export const windowsStartTurns = new StartTurns(1);

// Short enough that some pass between starts that follow each other, long enough for a worker that
// comes out of a start to relay what it held back.
const TICK_MS = 100;

/**
 * Waits until a child of a worker had `limit` to answer. While a process starts, the worker that
 * relays the answer may be inside that start, so only ticks that no start touched count. A tick
 * counts as one however late it ends, so time asleep or blocked does not count either.
 */
export const sleepOutsideStarts = Effect.fnUntraced(function* (limit: Duration.Duration) {
  for (let leftMs = Duration.toMillis(limit); leftMs > 0;) {
    const { begun, idle } = windowsStartTurns;
    yield* Effect.sleep(TICK_MS);
    if (idle && windowsStartTurns.begun === begun) leftMs -= TICK_MS;
  }
  yield* deliverMessages;
});
