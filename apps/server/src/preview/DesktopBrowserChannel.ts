// @effect-diagnostics nodeBuiltinImport:off - Bridges Playwright's WebSocket transport to the desktop's fds.
/** Playwright needs a CDP WebSocket; the secret loopback endpoint relays desktop debugger frames over bootstrap fds. */
import {
  DesktopBrowserCommand,
  type DesktopBrowserCommand as DesktopBrowserCommandType,
  DesktopBrowserEvent,
} from "@t3tools/contracts/desktopBrowser";
import type { PreviewAutomationLoadError } from "@t3tools/contracts/previewAutomation";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as ServerConfig from "../config.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

/** Its main process answers at once unless it hangs. */
const HEARD_WAIT_MS = 5_000;

const decodeEvent = Schema.decodeUnknownEffect(DesktopBrowserEvent);
const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(DesktopBrowserCommand));

export interface DesktopTabKey {
  readonly threadId: string;
  readonly tabId: string;
}

/** The page the desktop has attached for a tab. Another one that replaces it is another key. */
export interface DesktopPageKey extends DesktopTabKey {
  readonly attachment: number;
}

const keyOf = ({ threadId, tabId }: DesktopTabKey) => `${threadId}\u0000${tabId}`;

/** `declined`: no desktop window can show the tab. `timedOut`: a window can, but did not in time. */
export type DesktopAttachOutcome = "attached" | "declined" | "timedOut";

export class DesktopBrowserChannel extends Context.Service<
  DesktopBrowserChannel,
  {
    /**
     * The desktop app started this server, so its window may render server tabs natively.
     * It stays true after the event pipe closes: the window can still be connected then.
     */
    readonly available: boolean;
    /**
     * While it waits, the desktop keeps the window that mounts the tab rendering. Once the
     * event pipe closes, no tab can attach, and every wait is declined.
     */
    readonly awaitAttached: (
      key: DesktopTabKey,
      timeout: Duration.Input,
    ) => Effect.Effect<DesktopAttachOutcome>;
    readonly detached: Stream.Stream<DesktopTabKey>;
    readonly attached: Stream.Stream<DesktopTabKey>;
    readonly isAttached: (key: DesktopTabKey) => Effect.Effect<boolean>;
    /** Whether a desktop window draws the tab on screen, which no streamed viewer counts. */
    readonly isShown: (key: DesktopTabKey) => boolean;
    /** Resolves true once the tab is shown, or false on timeout. */
    readonly awaitShown: (key: DesktopTabKey, timeout: Duration.Input) => Effect.Effect<boolean>;
    /** A load failure the desktop saw, possibly before the server connected to the tab. */
    readonly loadFailure: (key: DesktopTabKey) => PreviewAutomationLoadError | undefined;
    /**
     * Whether the desktop asks the person there about a dialog of the tab's, so no agent may
     * answer it or close the tab. The box outlives the tab's connection, as devtools end that.
     */
    readonly personAnswers: (key: DesktopTabKey) => boolean;
    /**
     * Where Playwright reaches the page the tab has now. What goes to that page by another way than
     * its `url` names `page`. Once the page is gone, nothing for it is sent any more.
     */
    readonly endpoint: (
      key: DesktopTabKey,
    ) => Effect.Effect<{ readonly url: string; readonly page: DesktopPageKey }, never, Scope.Scope>;
    readonly pointer: (
      page: DesktopPageKey,
      pointer: { readonly phase: "move" | "click"; readonly x: number; readonly y: number },
    ) => Effect.Effect<void>;
    /** Never fails. A failed write means a broken channel; the next backend starts with no turns. */
    readonly turn: (threadId: string, active: boolean) => Effect.Effect<void>;
    /**
     * An agent's step on the page starts or ends: what is sent to the page between the two is the
     * agent's, and every other use of the page is the server's own. True once the desktop is told.
     * Past `untilMs` on `performance.now()` no step starts any more: false, with no end to tell.
     */
    readonly agentStep: (
      page: DesktopPageKey,
      active: boolean,
      untilMs?: number,
    ) => Effect.Effect<boolean>;
    /**
     * Says whose the next thing on the page is, where the relayed commands do not. True once the
     * page follows them. False if the tab has another page or none, or the desktop does not answer
     * in time. Once `performance.now()` is past `untilMs`, nothing of it is sent any more.
     */
    readonly acted: (
      page: DesktopPageKey,
      by: "agent" | "viewer",
      untilMs?: number,
    ) => Effect.Effect<boolean>;
  }
>()("t3/preview/DesktopBrowserChannel") {}

/** The two bootstrap fds, as the channel uses them. */
export interface DesktopBrowserPipes {
  /** NDJSON `DesktopBrowserEvent` bytes. It ends when the desktop closes its end. */
  readonly events: Stream.Stream<Uint8Array, Error>;
  /** Writes one newline-terminated `DesktopBrowserCommand` line. */
  readonly write: (line: string) => Effect.Effect<void, Error>;
}

const noDesktop = DesktopBrowserChannel.of({
  available: false,
  awaitAttached: Effect.fn("DesktopBrowserChannel.awaitAttached")(function () {
    return Effect.succeed("declined" as const);
  }),
  detached: Stream.empty,
  attached: Stream.empty,
  isAttached: Effect.fn("DesktopBrowserChannel.isAttached")(function () {
    return Effect.succeed(false);
  }),
  endpoint: Effect.fn("DesktopBrowserChannel.endpoint")(function () {
    return Effect.die("No desktop app is attached to this server.");
  }),
  turn: Effect.fn("DesktopBrowserChannel.turn")(function () {
    return Effect.void;
  }),
  pointer: Effect.fn("DesktopBrowserChannel.pointer")(function () {
    return Effect.void;
  }),
  agentStep: Effect.fn("DesktopBrowserChannel.agentStep")(function () {
    return Effect.succeed(false);
  }),
  acted: Effect.fn("DesktopBrowserChannel.acted")(function () {
    return Effect.succeed(false);
  }),
  isShown: () => false,
  awaitShown: Effect.fn("DesktopBrowserChannel.awaitShown")(function () {
    return Effect.succeed(false);
  }),
  loadFailure: () => undefined,
  personAnswers: () => false,
});

const makeConnected = Effect.fn("DesktopBrowserChannel.makeConnected")(function* (
  pipes: DesktopBrowserPipes,
) {
  const channelScope = yield* Effect.scope;
  const changes = yield* PubSub.unbounded<{
    key: DesktopTabKey;
    change: "attached" | "detached" | "declined";
  }>();
  const attachedTabs = new Map<string, DesktopPageKey>();
  // Missing reports protect desktop tabs until the renderer explicitly marks them hidden.
  const shownTabs = new Map<string, boolean>();
  const shownReports = yield* PubSub.unbounded<string>();
  const loadFailures = new Map<string, PreviewAutomationLoadError>();
  /** Tabs with a dialog that the person at the desktop is asked about. */
  const personTabs = new Set<string>();
  /** What the desktop is told of who acts, by id, while someone still waits for its answer. */
  const unheard = new Map<
    number,
    { readonly tab: string; readonly heard: Deferred.Deferred<boolean>; readonly untilMs: number }
  >();
  /** The notice, while its answer is still of use. A timer can fire late, so ask the clock. */
  const awaited = (id: number) => {
    const notice = unheard.get(id);
    return notice && performance.now() < notice.untilMs ? notice : undefined;
  };
  let lastNotice = 0;
  const inbound = new Map<string, Queue.Queue<string>>();
  const writeLock = yield* Semaphore.make(1);
  const closed = yield* Deferred.make<void>();

  /** Gives whether the line was written: not for a page that is gone. Its caller holds `writeLock`. */
  const writeCommand = (message: DesktopBrowserCommandType) =>
    Effect.suspend(() =>
      "attachment" in message && attachedTabs.get(keyOf(message))?.attachment !== message.attachment
        ? Effect.succeed(false)
        : encodeCommand(message).pipe(
            Effect.flatMap((line) => pipes.write(`${line}\n`)),
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.as(Effect.logWarning("desktop browser command failed", { cause }), false),
            ),
          ),
    );

  const command = (message: DesktopBrowserCommandType) =>
    writeCommand(message).pipe(Effect.asVoid, writeLock.withPermits(1));

  const detach = Effect.fnUntraced(function* (id: string, key: DesktopTabKey) {
    attachedTabs.delete(id);
    shownTabs.delete(id);
    loadFailures.delete(id);
    const queue = inbound.get(id);
    if (queue) yield* Queue.shutdown(queue);
    for (const [notice, { tab, heard }] of unheard) {
      if (tab !== id) continue;
      unheard.delete(notice);
      yield* Deferred.succeed(heard, false);
    }
    yield* PubSub.publish(changes, { key, change: "detached" as const });
  });

  // With the pipe gone no tab can attach or keep relaying, so the server runs them headless.
  const close = Effect.gen(function* () {
    for (const [id, key] of attachedTabs) yield* detach(id, key);
    shownTabs.clear();
    loadFailures.clear();
    personTabs.clear();
    yield* Deferred.succeed(closed, undefined);
    yield* Effect.logWarning("desktop browser channel closed; agent tabs now run headless");
  });

  yield* pipes.events.pipe(
    Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
    Stream.mapEffect((value) => decodeEvent(value).pipe(Effect.option)),
    Stream.runForEach((decoded) => {
      if (Option.isNone(decoded)) return Effect.void;
      const event = decoded.value;
      const key = { threadId: event.threadId, tabId: event.tabId };
      const id = keyOf(key);
      switch (event.type) {
        case "cdp": {
          const queue = inbound.get(id);
          return queue ? Queue.offer(queue, event.message).pipe(Effect.asVoid) : Effect.void;
        }
        case "attached":
          attachedTabs.set(id, { ...key, attachment: event.attachment });
          return PubSub.publish(changes, { key, change: event.type });
        case "loadFailed":
          loadFailures.set(id, {
            url: event.url.slice(0, 2048),
            code: event.code,
            description: event.description,
          });
          return Effect.void;
        case "detached":
          return detach(id, key);
        case "shown":
          shownTabs.set(id, event.shown);
          return event.shown ? PubSub.publish(shownReports, id) : Effect.void;
        case "personAnswers":
          if (event.active) personTabs.add(id);
          else personTabs.delete(id);
          return Effect.void;
        case "heard": {
          const notice = awaited(event.id);
          return notice ? Deferred.succeed(notice.heard, true) : Effect.void;
        }
        case "declined":
          return PubSub.publish(changes, { key, change: event.type });
      }
    }),
    Effect.catchCause((cause) => Effect.logWarning("desktop browser channel stopped", { cause })),
    Effect.andThen(close),
    Effect.forkScoped,
  );

  // The desktop keeps the tab's window rendering between these writes. They run on the channel's
  // scope so a slow pipe never holds up the waiter, and in one fiber so `false` cannot overtake `true`.
  const holdRendering = Effect.fn("DesktopBrowserChannel.holdRendering")(function* (
    key: DesktopTabKey,
  ) {
    const released = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
    yield* command({ type: "awaiting", ...key, active: true }).pipe(
      Effect.andThen(Deferred.await(released)),
      Effect.andThen(command({ type: "awaiting", ...key, active: false })),
      Effect.forkIn(channelScope),
    );
  });

  const endpoint = Effect.fn("DesktopBrowserChannel.endpoint")(function* (key: DesktopTabKey) {
    const id = keyOf(key);
    const secret = NodeCrypto.randomBytes(24).toString("base64url");
    const server = yield* NodeSocketServer.makeWebSocket({
      host: "127.0.0.1",
      port: 0,
      path: `/${secret}`,
    }).pipe(Effect.orDie);
    const queue = yield* Queue.unbounded<string>();
    inbound.set(id, queue);
    // A detach before this registration shut down no queue, so check again.
    const page = attachedTabs.get(id);
    if (!page) {
      inbound.delete(id);
      return yield* Effect.die("The desktop tab detached before the server connected.");
    }
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (inbound.get(id) === queue) inbound.delete(id);
        yield* Queue.shutdown(queue);
        yield* command({ type: "release", ...page });
      }),
    );
    // The relay serves one Playwright connection; a second would see the first's sessions.
    let connected = false;
    yield* server
      .run((socket) =>
        Effect.gen(function* () {
          if (connected) return;
          connected = true;
          const writer = yield* socket.writer;
          const reader = yield* socket.reader;
          // A detach shuts the queue down. Ending here closes the socket, so Playwright's
          // pending commands fail instead of waiting forever for the tab to answer.
          const toPlaywright = Stream.fromQueue(queue).pipe(
            Stream.runForEach((message) => writer.write(message)),
            Effect.exit,
          );
          const decoder = new TextDecoder();
          const toDesktop = reader.pull.pipe(
            Effect.flatMap((frames) =>
              Effect.forEach(
                frames,
                (frame) =>
                  command({
                    type: "cdp",
                    ...page,
                    message: typeof frame === "string" ? frame : decoder.decode(frame),
                  }),
                { discard: true },
              ),
            ),
            Effect.forever,
          );
          return yield* Effect.raceFirst(toPlaywright, toDesktop);
        }).pipe(Effect.scoped, Effect.ignore),
      )
      .pipe(Effect.forkScoped);
    const address = server.address;
    if (address._tag !== "InetAddressV4") return yield* Effect.die("Unexpected relay address.");
    return { url: `ws://127.0.0.1:${address.port}/${secret}`, page };
  });

  const isShown = (key: DesktopTabKey) => shownTabs.get(keyOf(key)) ?? true;

  return DesktopBrowserChannel.of({
    available: true,
    awaitAttached: Effect.fn("DesktopBrowserChannel.awaitAttached")(function (key, timeout) {
      const id = keyOf(key);
      return Effect.gen(function* () {
        // Subscribe before checking so a concurrent attach cannot be missed.
        const subscription = yield* PubSub.subscribe(changes);
        if (attachedTabs.has(id)) return "attached" as const;
        if (yield* Deferred.isDone(closed)) return "declined" as const;
        yield* holdRendering(key);
        return yield* Stream.fromSubscription(subscription).pipe(
          Stream.filter((change) => change.change !== "detached" && keyOf(change.key) === id),
          Stream.runHead,
          Effect.map((found) =>
            Option.isSome(found) && found.value.change === "attached"
              ? ("attached" as const)
              : ("declined" as const),
          ),
          Effect.raceFirst(Deferred.await(closed).pipe(Effect.as("declined" as const))),
        );
      }).pipe(
        Effect.scoped,
        Effect.timeoutOption(timeout),
        Effect.map(Option.getOrElse(() => "timedOut" as const)),
      );
    }),
    detached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => change.change === "detached"),
      Stream.map((change) => change.key),
    ),
    attached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => change.change === "attached"),
      Stream.map((change) => change.key),
    ),
    isAttached: Effect.fn("DesktopBrowserChannel.isAttached")(function (key) {
      return Effect.sync(() => attachedTabs.has(keyOf(key)));
    }),
    isShown,
    awaitShown: Effect.fn("DesktopBrowserChannel.awaitShown")(function (key, timeout) {
      return Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(shownReports);
          if (isShown(key)) return true;
          return yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((id) => id === keyOf(key)),
            Stream.runHead,
            Effect.map(Option.isSome),
            Effect.timeoutOption(timeout),
            Effect.map((result) => Option.getOrElse(result, () => false)),
          );
        }),
      );
    }),
    loadFailure: (key) => loadFailures.get(keyOf(key)),
    personAnswers: (key) => personTabs.has(keyOf(key)),
    endpoint,
    turn: Effect.fn("DesktopBrowserChannel.turn")(function (threadId, active) {
      return command({ type: "turn", threadId, active });
    }),
    pointer: Effect.fn("DesktopBrowserChannel.pointer")(function (page, pointer) {
      return command({ type: "pointer", ...page, ...pointer });
    }),
    agentStep: Effect.fn("DesktopBrowserChannel.agentStep")(function* (
      page,
      active,
      untilMs = Infinity,
    ) {
      // Asked once the pipe is free: what a wait gave up on meanwhile must not reach the desktop.
      if (performance.now() >= untilMs) return false;
      if (!(yield* writeCommand({ type: "agentStep", ...page, active }))) return false;
      if (!active || performance.now() < untilMs) return true;
      // A full pipe held up this very line. Nothing that waits behind it may count as the agent's.
      yield* writeCommand({ type: "agentStep", ...page, active: false });
      return false;
    }, writeLock.withPermits(1)),
    acted: Effect.fn("DesktopBrowserChannel.acted")(function* (page, by, untilMs = Infinity) {
      const id = ++lastNotice;
      const heard = Deferred.makeUnsafe<boolean>();
      unheard.set(id, { tab: keyOf(page), heard, untilMs });
      // On the channel's scope: a wait that ends must not cut a line that is half written.
      return yield* Effect.suspend(() =>
        awaited(id) ? writeCommand({ type: "acted", ...page, by, id }) : Effect.succeed(false),
      ).pipe(
        writeLock.withPermits(1),
        Effect.andThen((sent) => (sent ? Effect.void : Deferred.succeed(heard, false))),
        Effect.forkIn(channelScope, { startImmediately: true }),
        Effect.andThen(Deferred.await(heard)),
        Effect.timeoutOption(Math.min(HEARD_WAIT_MS, Math.max(0, untilMs - performance.now()))),
        Effect.map(Option.getOrElse(() => false)),
        Effect.ensuring(Effect.sync(() => unheard.delete(id))),
      );
    }),
  });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inputFd = config.desktopBrowserFd;
  const controlFd = config.desktopBrowserControlFd;
  if (inputFd === undefined || controlFd === undefined) return noDesktop;

  // Use cancellable socket reads; filesystem pipe reads keep Node alive after scope shutdown.
  const readable = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: inputFd, readable: true, writable: false })),
    (stream) => Effect.sync(() => stream.destroy()),
  );
  return yield* makeConnected({
    events: NodeStream.fromReadable<Uint8Array, Error>({
      evaluate: () => readable,
      closeOnDone: true,
      onError: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    write: (line) => writeAllToFileDescriptor(controlFd, Buffer.from(line)),
  });
});

export const layer = Layer.effect(DesktopBrowserChannel, make);

export const layerFromPipes = (pipes: DesktopBrowserPipes) =>
  Layer.effect(DesktopBrowserChannel, makeConnected(pipes));
