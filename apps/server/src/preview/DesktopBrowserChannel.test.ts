import { it } from "@effect/vitest";
import type { DesktopBrowserCommand, DesktopBrowserEvent } from "@t3tools/contracts/desktopBrowser";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { DesktopBrowserChannel, layerFromPipes } from "./DesktopBrowserChannel.ts";

const tab = (tabId: string) => ({ threadId: "thread-1", tabId });

const connect = (options: { readonly writesWaitFor?: Deferred.Deferred<void> } = {}) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const written = yield* Queue.unbounded<DesktopBrowserCommand>();
    const context = yield* Layer.build(
      layerFromPipes({
        events: Stream.fromQueue(events),
        write: (line) =>
          (options.writesWaitFor ? Deferred.await(options.writesWaitFor) : Effect.void).pipe(
            Effect.andThen(Queue.offer(written, JSON.parse(line) as DesktopBrowserCommand)),
          ),
      }),
    );
    const channel = Context.get(context, DesktopBrowserChannel);
    return {
      channel,
      // Started at once, so the wait has subscribed and armed its deadline when this returns.
      startWait: (tabId: string) =>
        Effect.forkChild(channel.awaitAttached(tab(tabId), "60 seconds"), {
          startImmediately: true,
        }),
      send: (event: DesktopBrowserEvent) =>
        Queue.offer(events, new TextEncoder().encode(`${JSON.stringify(event)}\n`)),
      closePipe: Queue.end(events),
      takeWrites: (count: number) =>
        Effect.gen(function* () {
          const writes: DesktopBrowserCommand[] = [];
          for (let index = 0; index < count; index++) writes.push(yield* Queue.take(written));
          return writes;
        }),
      written,
    };
  });

const awaitingWrites = (writes: ReadonlyArray<DesktopBrowserCommand>, tabId: string) =>
  writes.filter((write) => write.type === "awaiting" && write.tabId === tabId);

const heldThenReleased = (tabId: string) => [
  { type: "awaiting", ...tab(tabId), active: true },
  { type: "awaiting", ...tab(tabId), active: false },
];

describe("DesktopBrowserChannel", () => {
  it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
    Effect.gen(function* () {
      const { channel, send } = yield* connect();
      const key = tab("tab-1");

      expect(channel.isShown(key)).toBe(true);
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
    }),
  );

  it.live("closes a tab's relay connection when the desktop detaches the tab", () =>
    Effect.gen(function* () {
      const { channel, send } = yield* connect();
      const key = tab("tab-1");

      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      const url = yield* channel.endpoint(key);
      const socket = new WebSocket(url);
      yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
      const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve()),
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => socket.addEventListener("open", () => resolve())),
      );

      // Playwright waits on this socket for CDP replies; it must learn the tab is gone.
      yield* send({ type: "detached", ...key });
      yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
    }),
  );

  it.effect("tells the desktop who acts on a tab's page, in order", () =>
    Effect.gen(function* () {
      const { channel, takeWrites } = yield* connect();
      const key = tab("tab-1");

      yield* channel.agentStep(key, true);
      yield* channel.acted(key, "viewer");
      yield* channel.agentStep(key, false);

      expect(yield* takeWrites(3)).toEqual([
        { type: "agentStep", ...key, active: true },
        { type: "acted", ...key, by: "viewer" },
        { type: "agentStep", ...key, active: false },
      ]);
    }),
  );

  it.effect("knows while the person at the desktop answers in a tab, attached or not", () =>
    Effect.gen(function* () {
      const { channel, startWait, send, closePipe } = yield* connect();
      const key = tab("tab-1");
      let sentinels = 0;
      /** What the channel says once it has taken this event in. */
      const after = (event: DesktopBrowserEvent) =>
        Effect.gen(function* () {
          yield* send(event);
          const sentinel = `sentinel-${++sentinels}`;
          const seen = yield* startWait(sentinel);
          yield* send({ type: "attached", ...tab(sentinel) });
          yield* Fiber.join(seen);
          return channel.personAnswers(key);
        });
      const persons = { type: "personAnswers", ...key, active: true } as const;

      expect(yield* after({ type: "attached", ...key })).toBe(false);
      expect(yield* after({ ...persons, ...tab("tab-2") })).toBe(false);
      expect(yield* after(persons)).toBe(true);
      // DevTools take the tab's connection, not the question.
      expect(yield* after({ type: "detached", ...key })).toBe(true);
      expect(yield* after({ ...persons, active: false })).toBe(false);

      expect(yield* after(persons)).toBe(true);
      const pending = yield* startWait("pending");
      yield* closePipe;
      expect(yield* Fiber.join(pending)).toBe("declined");
      expect(channel.personAnswers(key)).toBe(false);
    }),
  );

  it.effect("a closed event pipe declines waits and detaches its tabs", () =>
    Effect.gen(function* () {
      const { channel, startWait, send, closePipe, takeWrites, written } = yield* connect();
      const shown = yield* startWait("shown");
      yield* send({ type: "attached", ...tab("shown") });
      expect(yield* Fiber.join(shown)).toBe("attached");
      const pending = yield* startWait("pending");

      yield* closePipe;

      expect(yield* Fiber.join(pending)).toBe("declined");
      expect(yield* channel.isAttached(tab("shown"))).toBe(false);
      expect(yield* channel.awaitAttached(tab("later"), "60 seconds")).toBe("declined");
      const writes = yield* takeWrites(4);
      expect(awaitingWrites(writes, "shown")).toEqual(heldThenReleased("shown"));
      expect(awaitingWrites(writes, "pending")).toEqual(heldThenReleased("pending"));
      expect(yield* Queue.size(written)).toBe(0);
    }),
  );

  it.effect("a stalled control pipe neither delays a wait nor reorders its awaiting writes", () =>
    Effect.gen(function* () {
      const pipeDrains = yield* Deferred.make<void>();
      const { startWait, send, takeWrites } = yield* connect({ writesWaitFor: pipeDrains });

      const unanswered = yield* startWait("unanswered");
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(unanswered)).toBe("timedOut");
      const answered = yield* startWait("answered");
      yield* send({ type: "attached", ...tab("answered") });
      expect(yield* Fiber.join(answered)).toBe("attached");

      yield* Deferred.succeed(pipeDrains, undefined);
      const writes = yield* takeWrites(4);
      expect(awaitingWrites(writes, "unanswered")).toEqual(heldThenReleased("unanswered"));
      expect(awaitingWrites(writes, "answered")).toEqual(heldThenReleased("answered"));
    }),
  );
});
