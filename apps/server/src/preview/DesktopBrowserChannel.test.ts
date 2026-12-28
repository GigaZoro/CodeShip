import { it } from "@effect/vitest";
import type { DesktopBrowserCommand, DesktopBrowserEvent } from "@t3tools/contracts/desktopBrowser";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, vi } from "vite-plus/test";

import { DesktopBrowserChannel, layerFromPipes } from "./DesktopBrowserChannel.ts";

const tab = (tabId: string) => ({ threadId: "thread-1", tabId });
/** The page the desktop has for a tab, by default its first. */
const pageOf = (tabId: string, attachment = 1) => ({ ...tab(tabId), attachment });

const connect = (
  options: {
    /** Runs as each write starts, which holds up the pipe. */
    readonly beforeWrite?: (type: DesktopBrowserCommand["type"]) => Effect.Effect<void>;
    /** Commands that cannot be written. */
    readonly refuse?: DesktopBrowserCommand["type"];
  } = {},
) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const written = yield* Queue.unbounded<DesktopBrowserCommand>();
    const context = yield* Layer.build(
      layerFromPipes({
        events: Stream.fromQueue(events),
        write: (line) =>
          Effect.gen(function* () {
            const command = JSON.parse(line) as DesktopBrowserCommand;
            if (options.beforeWrite) yield* options.beforeWrite(command.type);
            if (command.type === options.refuse) return yield* new Cause.UnknownError("EPIPE");
            yield* Queue.offer(written, command);
          }),
      }),
    );
    const channel = Context.get(context, DesktopBrowserChannel);
    const send = (event: DesktopBrowserEvent) =>
      Queue.offer(events, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
    let sentinels = 0;
    return {
      channel,
      // Started at once, so the wait has subscribed and armed its deadline when this returns.
      startWait: (tabId: string) =>
        Effect.forkChild(channel.awaitAttached(tab(tabId), "60 seconds"), {
          startImmediately: true,
        }),
      send,
      /** Sends these and gives once the channel has taken them in, which writes nothing. */
      takeIn: (...said: ReadonlyArray<DesktopBrowserEvent>) =>
        Effect.gen(function* () {
          const sentinel = pageOf(`sentinel-${++sentinels}`);
          const seen = yield* channel.attached.pipe(
            Stream.filter(({ tabId }) => tabId === sentinel.tabId),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Effect.forEach([...said, { type: "attached", ...sentinel } as const], send);
          yield* Fiber.join(seen);
        }),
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
      yield* send({ type: "attached", ...pageOf("tab-1") });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "attached", ...pageOf("sentinel-1") });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", ...pageOf("sentinel-3") });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
    }),
  );

  it.live("closes a tab's relay connection when the desktop detaches the tab", () =>
    Effect.gen(function* () {
      const { channel, send } = yield* connect();
      const key = tab("tab-1");

      yield* send({ type: "attached", ...pageOf("tab-1") });
      yield* channel.awaitAttached(key, "5 seconds");
      const { url, page } = yield* channel.endpoint(key);
      expect(page).toEqual(pageOf("tab-1"));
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
      const { channel, startWait, send, takeWrites } = yield* connect();
      const key = tab("tab-1");
      const attached = yield* startWait("tab-1");
      yield* send({ type: "attached", ...pageOf("tab-1") });
      yield* Fiber.join(attached);
      yield* takeWrites(2);

      const page = pageOf("tab-1");
      yield* channel.agentStep(page, true);
      const acted = yield* Effect.forkChild(channel.acted(page, "viewer"), {
        startImmediately: true,
      });
      yield* channel.agentStep(page, false);

      expect(yield* takeWrites(3)).toEqual([
        { type: "agentStep", ...page, active: true },
        { type: "acted", ...page, by: "viewer", id: 1 },
        { type: "agentStep", ...page, active: false },
      ]);
      yield* send({ type: "heard", ...key, id: 1 });
      expect(yield* Fiber.join(acted)).toBe(true);
    }),
  );

  it.effect("sends a page nothing any more once another replaced it, or none did", () =>
    Effect.gen(function* () {
      const drains = yield* Deferred.make<void>();
      const { channel, takeIn, takeWrites, written } = yield* connect({
        beforeWrite: (type) => (type === "turn" ? Deferred.await(drains) : Effect.void),
      });
      const [first, second] = [pageOf("tab-1"), pageOf("tab-1", 2)];
      const connection = yield* Scope.make();
      yield* takeIn({ type: "attached", ...first });
      const { page } = yield* channel.endpoint(first).pipe(Scope.provide(connection));
      expect(yield* channel.agentStep(page, true)).toBe(true);
      expect(yield* takeWrites(1)).toEqual([{ type: "agentStep", ...first, active: true }]);

      // One still waits for the pipe as its page goes.
      yield* Effect.forkChild(channel.turn("thread-1", true), { startImmediately: true });
      const waiting = yield* Effect.forkChild(channel.agentStep(page, false), {
        startImmediately: true,
      });
      yield* takeIn({ type: "detached", ...tab("tab-1") });
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(drains, undefined);
      expect(yield* Fiber.join(waiting)).toBe(false);
      expect((yield* takeWrites(1))[0]!.type).toBe("turn");

      const late = Effect.gen(function* () {
        expect(yield* channel.agentStep(page, true)).toBe(false);
        expect(yield* channel.agentStep(page, false)).toBe(false);
        expect(yield* channel.acted(page, "agent")).toBe(false);
        yield* channel.pointer(page, { phase: "click", x: 0, y: 0 });
        expect(yield* Queue.size(written)).toBe(0);
      });
      yield* late;
      yield* takeIn({ type: "attached", ...second });
      yield* late;
      yield* Scope.close(connection, Exit.void);
      expect(yield* Queue.size(written)).toBe(0);
      expect(yield* channel.agentStep(second, true)).toBe(true);
    }),
  );

  describe("the start of an agent's step whose caller waits two seconds", () => {
    const page = pageOf("tab-1");
    const start = (beforeWrite: Effect.Effect<void>) =>
      Effect.gen(function* () {
        const clock = vi.spyOn(performance, "now").mockReturnValue(0);
        yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
        const connection = yield* connect({
          beforeWrite: (type) => (type === "agentStep" ? beforeWrite : Effect.void),
        });
        yield* connection.takeIn({ type: "attached", ...page });
        const starting = yield* Effect.forkChild(connection.channel.agentStep(page, true, 2_000), {
          startImmediately: true,
        });
        return { ...connection, starting, clock };
      });

    it.effect("tells whether the desktop knows of it", () =>
      Effect.gen(function* () {
        const { channel, starting, clock, takeWrites, written } = yield* start(Effect.void);
        expect(yield* Fiber.join(starting)).toBe(true);
        expect(yield* takeWrites(1)).toEqual([{ type: "agentStep", ...page, active: true }]);
        clock.mockReturnValue(2_000);
        expect(yield* channel.agentStep(page, true, 2_000)).toBe(false);
        expect(yield* Queue.size(written)).toBe(0);

        const broken = yield* connect({ refuse: "agentStep" });
        yield* broken.takeIn({ type: "attached", ...page });
        expect(yield* broken.channel.agentStep(page, true, 9_000)).toBe(false);
      }),
    );

    it.effect("is taken back before anything else when its own way outlasts that caller", () =>
      Effect.gen(function* () {
        const drains = yield* Deferred.make<void>();
        const { channel, starting, clock, takeWrites } = yield* start(Deferred.await(drains));
        // The desktop would count this, such as the read of a title, as the agent's.
        const pointer = { phase: "move", x: 0, y: 0 } as const;
        const reading = yield* Effect.forkChild(channel.pointer(page, pointer), {
          startImmediately: true,
        });
        clock.mockReturnValue(2_000);
        yield* Deferred.succeed(drains, undefined);
        expect(yield* Fiber.join(starting)).toBe(false);
        yield* Fiber.join(reading);
        expect(yield* takeWrites(3)).toEqual([
          { type: "agentStep", ...page, active: true },
          { type: "agentStep", ...page, active: false },
          { type: "pointer", ...page, ...pointer },
        ]);
      }),
    );
  });

  describe("the word that someone acts on a page", () => {
    const CALLER_WAIT_MS = 2_000;
    /** Tells the desktop so for a tab it has, and what it wrote of that. `clock` starts at 0. */
    const tell = (options: Parameters<typeof connect>[0] = {}) =>
      Effect.gen(function* () {
        const clock = vi.spyOn(performance, "now").mockReturnValue(0);
        yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
        const connection = yield* connect(options);
        const { channel, startWait, send, written } = connection;
        const attached = yield* startWait("tab-1");
        yield* send({ type: "attached", ...pageOf("tab-1") });
        yield* Fiber.join(attached);
        const say = (untilMs?: number) =>
          Effect.forkChild(channel.acted(pageOf("tab-1"), "agent", untilMs), {
            startImmediately: true,
          });
        /** The number the desktop answers with. */
        const next = Effect.gen(function* () {
          let command = yield* Queue.take(written);
          while (command.type !== "acted") command = yield* Queue.take(written);
          return command.id;
        });
        return { ...connection, say, next, clock };
      });

    it.effect("holds until the desktop says that it heard that one", () =>
      Effect.gen(function* () {
        const { say, next, send } = yield* tell();
        const first = yield* say();
        const second = yield* say();
        const [one, two] = [yield* next, yield* next];
        expect(one).not.toBe(two);

        yield* send({ type: "heard", ...tab("tab-1"), id: two });
        expect(yield* Fiber.join(second)).toBe(true);
        expect(first.pollUnsafe()).toBeUndefined();
        yield* send({ type: "heard", ...tab("tab-1"), id: one });
        expect(yield* Fiber.join(first)).toBe(true);
      }),
    );

    it.effect("fails when the desktop does not have the tab, or lets go of it meanwhile", () =>
      Effect.gen(function* () {
        const { channel, say, next, send, written } = yield* tell();
        expect(yield* channel.acted(pageOf("other"), "agent")).toBe(false);

        const left = yield* say();
        yield* next;
        yield* send({ type: "detached", ...tab("tab-1") });
        expect(yield* Fiber.join(left)).toBe(false);
        expect(yield* channel.acted(pageOf("tab-1"), "agent")).toBe(false);
        expect(yield* Queue.size(written)).toBe(0);
      }),
    );

    it.effect("fails when the desktop is gone, or cannot be told", () =>
      Effect.gen(function* () {
        const { say, next, closePipe } = yield* tell();
        const waiting = yield* say();
        yield* next;
        yield* closePipe;
        expect(yield* Fiber.join(waiting)).toBe(false);

        const broken = yield* tell({ refuse: "acted" });
        expect(yield* Fiber.join(yield* broken.say())).toBe(false);
      }),
    );

    it.effect("fails when the desktop does not answer in time", () =>
      Effect.gen(function* () {
        const { say, next, send } = yield* tell();
        const slow = yield* say();
        const id = yield* next;
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(slow)).toBe(false);
        // Late, and of no use to the next one.
        yield* send({ type: "heard", ...tab("tab-1"), id });
        const again = yield* say();
        yield* next;
        yield* TestClock.adjust("4 seconds");
        expect(again.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(again)).toBe(false);
      }),
    );

    it.effect("fails once its caller's time is over, whatever the desktop answers then", () =>
      Effect.gen(function* () {
        const { say, next, send, startWait, clock } = yield* tell();
        const waiting = yield* say(CALLER_WAIT_MS);
        const id = yield* next;
        // No timer has noticed yet.
        clock.mockReturnValue(CALLER_WAIT_MS);
        yield* send({ type: "heard", ...tab("tab-1"), id });
        // The channel took that answer once it took this one.
        const after = yield* startWait("tab-2");
        yield* send({ type: "attached", ...pageOf("tab-2") });
        yield* Fiber.join(after);
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(CALLER_WAIT_MS);
        expect(yield* Fiber.join(waiting)).toBe(false);
      }),
    );

    it.effect.each([
      "runs out of time",
      "outlasts its caller",
      "is given up",
      "loses its tab",
    ] as const)("never reaches the desktop once its wait %s behind a full pipe", (how) =>
      Effect.gen(function* () {
        const drains = yield* Deferred.make<void>();
        const { channel, say, send, startWait, written, clock } = yield* tell({
          beforeWrite: () => Deferred.await(drains),
        });
        yield* Effect.forkChild(channel.turn("thread-1", true), {
          startImmediately: true,
        });
        const waiting = yield* say(how === "outlasts its caller" ? CALLER_WAIT_MS : undefined);
        if (how === "is given up") yield* Fiber.interrupt(waiting);
        // No timer has noticed yet.
        else if (how === "outlasts its caller") clock.mockReturnValue(CALLER_WAIT_MS);
        else {
          if (how === "runs out of time") yield* TestClock.adjust("5 seconds");
          else yield* send({ type: "detached", ...tab("tab-1") });
          expect(yield* Fiber.join(waiting)).toBe(false);
        }
        // The desktop has the tab, still or again: it would credit the agent with its page.
        const again = yield* startWait("tab-1");
        yield* send({ type: "attached", ...pageOf("tab-1") });
        yield* Fiber.join(again);

        yield* Deferred.succeed(drains, undefined);
        yield* channel.turn("thread-1", false);
        let command = yield* Queue.take(written);
        const types = [command.type];
        while (command.type !== "turn" || command.active) {
          command = yield* Queue.take(written);
          types.push(command.type);
        }
        expect(types).not.toContain("acted");
      }),
    );

    it.effect("arrives whole when its wait ends while it is written", () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const drains = yield* Deferred.make<void>();
        const { say, next } = yield* tell({
          beforeWrite: (type) =>
            type === "acted"
              ? Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(drains))
              : Effect.void,
        });
        const waiting = yield* say();
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(waiting)).toBe(false);
        yield* Deferred.succeed(drains, undefined);
        yield* next;
      }),
    );
  });

  it.effect("knows while the person at the desktop answers in a tab, attached or not", () =>
    Effect.gen(function* () {
      const { channel, startWait, takeIn, closePipe } = yield* connect();
      const key = tab("tab-1");
      /** What the channel says once it has taken this event in. */
      const after = (event: DesktopBrowserEvent) =>
        Effect.map(takeIn(event), () => channel.personAnswers(key));
      const persons = { type: "personAnswers", ...key, active: true } as const;

      expect(yield* after({ type: "attached", ...pageOf("tab-1") })).toBe(false);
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
      yield* send({ type: "attached", ...pageOf("shown") });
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
      const { startWait, send, takeWrites } = yield* connect({
        beforeWrite: () => Deferred.await(pipeDrains),
      });

      const unanswered = yield* startWait("unanswered");
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(unanswered)).toBe("timedOut");
      const answered = yield* startWait("answered");
      yield* send({ type: "attached", ...pageOf("answered") });
      expect(yield* Fiber.join(answered)).toBe("attached");

      yield* Deferred.succeed(pipeDrains, undefined);
      const writes = yield* takeWrites(4);
      expect(awaitingWrites(writes, "unanswered")).toEqual(heldThenReleased("unanswered"));
      expect(awaitingWrites(writes, "answered")).toEqual(heldThenReleased("answered"));
    }),
  );
});
