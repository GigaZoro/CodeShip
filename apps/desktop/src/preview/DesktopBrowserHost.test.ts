// @effect-diagnostics nodeBuiltinImport:off - Stands in for an Electron debugger and joins download paths as the host does.
import { describe, expect, it, vi } from "@effect/vitest";
import {
  DESKTOP_BROWSER_ATTACH_WAIT_MS,
  DesktopBrowserEvent,
  type DesktopDialogAnswer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";
import * as Testing from "./DesktopBrowserHost.testing.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCdpReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeCdpError = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.optional(Schema.Struct({ message: Schema.String })) }),
  ),
);
const decodeCdpMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Number),
      method: Schema.optional(Schema.String),
      sessionId: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Struct({ dialogId: Schema.optional(Schema.String) })),
    }),
  ),
);
const key = { threadId: "thread-1", tabId: "tab-1" };
const firstPage = Testing.firstPage(key);
/** The one that comes when the tab attaches again. */
const secondPage = { ...key, attachment: 2 };
const { encodeCommand, settle } = Testing;

/** A host whose client already draws `key` at full detail, so its screenshots go out at once. */
const makeDrawnHost = Effect.tap(DesktopBrowserHost.make, (host) =>
  Effect.sync(() => host.setCaptureDrawn(key, true)),
);
/** Sends a page command whose id the fake debugger records as it receives it. A mouse event is a press. */
const command = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  id: number,
  method: string,
  page = firstPage,
) => {
  const press =
    method === "Input.dispatchMouseEvent"
      ? { type: "mousePressed", x: 1, y: 1, button: "left", clickCount: 1 }
      : {};
  return host.handleCommandLine(
    encodeCommand({
      type: "cdp",
      ...page,
      message: encodeJson({ id, method, params: { id, ...press }, sessionId: "t3-preview-page" }),
    }),
  );
};
/** Sends the page input that the fake debugger holds until it is released. */
const sendInput = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  method: string,
  params: Record<string, unknown>,
  sessionId = "t3-preview-page",
) =>
  host
    .handleCommandLine(
      encodeCommand({
        type: "cdp",
        ...firstPage,
        message: encodeJson({ id: 1, method, params, sessionId }),
      }),
    )
    .pipe(Effect.andThen(settle));
/** Tells the server's client which page it has. */
const attachToPage = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], page = firstPage) =>
  host
    .handleCommandLine(
      encodeCommand({
        type: "cdp",
        ...page,
        message: encodeJson({ id: 0, method: "Target.setAutoAttach", params: {} }),
      }),
    )
    .pipe(Effect.andThen(settle));
/** As Playwright does: the server's client then hears the page's dialogs. */
const listenToPage = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], page = firstPage) =>
  attachToPage(host, page).pipe(
    Effect.andThen(command(host, 0, "Page.getFrameTree", page)),
    Effect.andThen(settle),
  );
const sayAgentStep = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], active: boolean) =>
  Testing.sayAgentStep(host, firstPage, active);
const runScript = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], sessionId?: string) =>
  Testing.runScript(host, firstPage, ANSWERED_SCRIPT, sessionId);
const agentStep = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  active: boolean,
  page = firstPage,
) => Testing.agentStep(host, page, active, ANSWERED_SCRIPT);
/** The server's word that it does something on the page for the agent or for a viewer. */
const acted = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  by: "agent" | "viewer",
  id = 1,
) => host.handleCommandLine(encodeCommand({ type: "acted", ...firstPage, by, id }));
/** An agent's step that sends the page no input. */
const agentActs = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], page = firstPage) =>
  Effect.andThen(agentStep(host, true, page), agentStep(host, false, page));
/** A dialog that records what became of it. */
const pageDialog = () => {
  const answers: Array<"shown" | "cancelled" | "withdrawn"> = [];
  const dialog: DesktopBrowserHost.PageDialog = {
    show: () => void answers.push("shown"),
    dismiss: () => void answers.push("cancelled"),
    withdraw: () => {
      if (answers.at(-1) === "shown") answers.push("withdrawn");
    },
  };
  return { answers, dialog };
};

/** A script the fake debugger answers at once and records nowhere. */
const ANSWERED_SCRIPT = "answered at once";

/** What a relay's end undoes on the page's debugger, as Chrome would for a client that left. */
const RELAY_RESETS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }],
  ["Fetch.disable", {}],
  ["Page.setDownloadBehavior", { behavior: "default" }],
];
const SCREENCAST_RESET = ["Page.stopScreencast", {}] as const;

let nextFrame = 1;
/**
 * One frame of a page, which runs what it is told only once it is done with its input. It has a
 * process of its own, as another site's does, unless it is given one to share.
 */
const makeFrame = (processId = nextFrame) => {
  let token: string | null = `FRAME-${nextFrame++}`;
  const { promise: idle, resolve: finish } = Promise.withResolvers<unknown>();
  return {
    frame: {
      get frameToken() {
        // As Electron does for a frame that crashed or was removed.
        if (token === null) throw new Error("Render frame was disposed");
        return token;
      },
      processId,
      executeJavaScript: () => idle,
    } as unknown as Electron.WebFrameMain,
    finish: () => finish(0),
    crash: () => void (token = null),
    /** Another site's page takes the frame's place, and the old one answers nothing. */
    leave: () => void (token = "NEXT-TOKEN"),
  };
};

/** Finds the mouse over the page's one cross-site frame. */
const FRAME_LOOKUP: Record<string, unknown> = {
  "Page.getLayoutMetrics": { cssLayoutViewport: { pageX: 0, pageY: 0 } },
  "DOM.getNodeForLocation": { backendNodeId: 1 },
  "DOM.describeNode": { node: { frameId: "FRAME" } },
  "DOM.getBoxModel": { model: { content: [0, 0, 100, 0, 100, 100, 0, 100] } },
};

let nextWebContentsId = 1;
const makeDebuggee = (
  options: {
    readonly deferFocus?: boolean;
    /** The guest is still loading its first page. */
    readonly loading?: boolean;
    /** Like a guest of a hidden window: it answers a capture only once Electron captures it. */
    readonly drawsOnlyWhenCaptured?: () => boolean;
    /** Electron's capture of this guest never settles. */
    readonly capturesStall?: () => boolean;
    readonly refuse?: (method: string, sessionId: string | undefined) => boolean;
    /** Answers a command at once with this value, unless it returns undefined. */
    readonly answer?: (method: string, sessionId: string | undefined) => unknown;
    /** Methods a relay sends with a reset's params, held like any other command instead. */
    readonly hold?: ReadonlyArray<string>;
    /** Whether this session, undefined for the page, is slow to hear where its file requests go. */
    readonly holdFileRequests?: (sessionId: string | undefined) => boolean;
    /** The page's own frame, then those in it. */
    readonly frames?: ReadonlyArray<Electron.WebFrameMain>;
  } = {},
) => {
  const emitter = new NodeEvents.EventEmitter();
  const pending: Array<() => void> = [];
  const focusChanges: Array<() => void> = [];
  const fileRequests: Array<readonly [string | undefined, boolean]> = [];
  const fileRequestChanges: Array<() => void> = [];
  const sent: Array<unknown> = [];
  const methods: Array<string> = [];
  const sessionIds: Array<string | undefined> = [];
  const rejects: Array<() => void> = [];
  const resets: Array<readonly [string, unknown]> = [];
  const sendWaiters: Array<() => void> = [];
  const focusEmulation: Array<boolean> = [];
  const screencastCommands: Array<{ method: string; params: unknown }> = [];
  const backgroundThrottling: Array<boolean> = [];
  const dialogAnswers: Array<unknown> = [];
  const emit = (method: string, params: unknown) => emitter.emit("message", {}, method, params, "");
  const debuggee = Object.assign(emitter, {
    sendCommand: (
      method: string,
      params?: { id?: number; enabled?: boolean; expression?: string },
      sessionId?: string,
    ) =>
      new Promise((resolve, reject) => {
        if (options.refuse?.(method, sessionId)) {
          reject(new Error("Refused"));
          return;
        }
        if (method === "Target.getTargetInfo") {
          resolve({ targetInfo: { targetId: "GUEST" } });
          return;
        }
        if (params?.expression === ANSWERED_SCRIPT) {
          resolve({ result: {} });
          return;
        }
        if (method === "Page.getFrameTree") {
          resolve({ frameTree: { frame: { id: "GUEST" } } });
          return;
        }
        if (method === "Page.handleJavaScriptDialog") {
          dialogAnswers.push(params);
          // Chromium closes the dialog, and says so, before this call returns.
          emit("Page.javascriptDialogClosed", { result: true });
          resolve({});
          return;
        }
        if (method === "Emulation.setFocusEmulationEnabled") {
          focusEmulation.push(params?.enabled === true);
          if (options.deferFocus) focusChanges.push(() => resolve({}));
          else resolve({});
          return;
        }
        if (method === "Page.setInterceptFileChooserDialog") {
          fileRequests.push([sessionId, params?.enabled === true]);
          if (options.holdFileRequests?.(sessionId)) fileRequestChanges.push(() => resolve({}));
          else resolve({});
          return;
        }
        if (method === "Page.startScreencast" || method === "Page.stopScreencast") {
          screencastCommands.push({ method, params });
        }
        const answer = options.answer?.(method, sessionId);
        if (answer !== undefined) {
          resolve(answer);
          return;
        }
        if (
          !options.hold?.includes(method) &&
          [...RELAY_RESETS, SCREENCAST_RESET].some(
            ([resetMethod, resetParams]) =>
              resetMethod === method && NodeUtil.isDeepStrictEqual(resetParams, params),
          )
        ) {
          resets.push([method, params]);
          resolve({});
          return;
        }
        sent.push(params?.id);
        methods.push(method);
        sessionIds.push(sessionId);
        rejects.push(() => reject(new Error("Refused")));
        pending.push(() => resolve({ method }));
        sendWaiters.shift()?.();
      }),
  });
  let destroyed = false;
  let nativeCaptures = 0;
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    id: nextWebContentsId++,
    setBackgroundThrottling: (allowed: boolean) => {
      backgroundThrottling.push(allowed);
    },
    capturePage: () => {
      nativeCaptures += 1;
      if (options.capturesStall?.()) return new Promise(() => {});
      if (options.drawsOnlyWhenCaptured?.()) pending.splice(0).forEach((resolve) => resolve());
      return Promise.resolve({});
    },
    getURL: () => "http://localhost/",
    getTitle: () => "Page",
    getUserAgent: () => "Electron",
    isLoadingMainFrame: () => options.loading === true,
    isDestroyed: () => destroyed,
    mainFrame: Object.assign(options.frames?.[0] ?? {}, {
      framesInSubtree: options.frames ?? [],
    }),
  });
  return {
    tab: {
      webContents: webContents as unknown as Electron.WebContents,
      debugger: debuggee as unknown as Electron.Debugger,
    },
    emit,
    /** Each answer to a dialog that Chromium received. */
    dialogAnswers,
    navigate: () => webContents.emit("did-navigate"),
    domReady: () => webContents.emit("dom-ready"),
    destroy: () => {
      destroyed = true;
      webContents.emit("destroyed");
    },
    failLoad: (code: number) =>
      webContents.emit("did-fail-load", {}, code, "Failed", "http://localhost/", true),
    /** Ids of the commands the debugger received, in order, but for the resets below. */
    sent,
    /** Each of the resets above the debugger received, in order, from a relay's end or a stream's. */
    resets,
    /** Methods of the same commands, in order. */
    methods,
    /** Sessions of the same commands, in order; undefined for the page. */
    sessionIds,
    /** Refuses the pending command the debugger received with this id. */
    refuse: (id: unknown) => rejects[sent.indexOf(id)]?.(),
    focusEmulation,
    /** The physical screencast's start and stop commands, in order. */
    screencastCommands,
    /** Each `setBackgroundThrottling` call; false keeps a hidden guest drawing frames. */
    backgroundThrottling,
    nativeCaptures: () => nativeCaptures,
    nextSend: () => new Promise<void>((resolve) => sendWaiters.push(resolve)),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    releaseFirst: () => pending.shift()?.(),
    settleFocus: () => focusChanges.splice(0).forEach((resolve) => resolve()),
    /** Whether each session was told to send its file requests to the server, in order. */
    fileRequests,
    settleFileRequests: () => fileRequestChanges.splice(0).forEach((resolve) => resolve()),
  };
};

/** Ends the session of the viewer below; the server and its other sessions stay. */
const viewerLeaves = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Testing.relay(host, firstPage, {
    id: 1_001,
    method: "Target.detachFromTarget",
    params: { sessionId: Testing.VIEWER_SESSION },
  });

/** A person's viewer, whose picture has yet to start; returns how it sends input. */
const connectViewer = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.map(
    Testing.joinViewer(host, firstPage),
    (send) =>
      (id: number, method: string, type: string, params: Record<string, unknown> = {}) =>
        send({ id, method, params: { id, type, ...params } }),
  );

const takeEvents = (host: DesktopBrowserHost.DesktopBrowserHost["Service"], count: number) =>
  host.events.pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.map((lines) => lines.map((line) => decodeEvent(new TextDecoder().decode(line)))),
  );

/**
 * Ids of the replies the host sends, in order. A screenshot's reply leaves after its turn
 * has passed on, so by then the next waiting screenshot, if any, has been sent. Subscribe
 * before sending commands: a new subscriber releases the tab's relay. Screencast frames
 * go to `frames` by the session they were sent to.
 */
const watchReplies = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  frames: Array<string | undefined> = [],
) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<number>();
    yield* host.events.pipe(
      Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
      Stream.runForEach((event) => {
        if (event.type !== "cdp") return Effect.void;
        const { id, method, sessionId } = decodeCdpMessage(event.message);
        if (id !== undefined) return Queue.offer(replies, id);
        if (method === "Page.screencastFrame") frames.push(sessionId);
        return Effect.void;
      }),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return replies;
  });

/** Whether the client should paint the guest, each time that changes. */
const watchPainting = (host: DesktopBrowserHost.DesktopBrowserHost["Service"]) =>
  Effect.gen(function* () {
    const painting: Array<boolean> = [];
    yield* host.painting.pipe(
      Stream.runForEach(({ active }) => Effect.sync(() => painting.push(active))),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return painting;
  });

const awaiting = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  tabKey: DesktopBrowserHost.DesktopBrowserTabKey,
  active: boolean,
) => host.handleCommandLine(encodeCommand({ type: "awaiting", ...tabKey, active }));

describe("DesktopBrowserHost", () => {
  it.effect("keeps the main window rendering while the server waits for a tab to show", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const window = makeDebuggee();
      const other = { threadId: "thread-1", tabId: "tab-2" };
      yield* awaiting(host, key, true);
      host.setMainWindow(window.tab.webContents);
      expect(window.backgroundThrottling).toEqual([false]);

      yield* awaiting(host, other, true);
      host.attach(key, makeDebuggee().tab);
      expect(window.backgroundThrottling).toEqual([false]);

      yield* awaiting(host, other, false);
      expect(window.backgroundThrottling).toEqual([false, true]);
    }),
  );

  it.effect("tells the server no window can show a tab it waits for", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const window = makeDebuggee();
      const other = { threadId: "thread-1", tabId: "tab-2" };
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      host.setMainWindow(window.tab.webContents);
      yield* awaiting(host, key, true);

      host.setMainWindow(null);
      yield* awaiting(host, other, true);

      expect(yield* Queue.takeN(events, 2)).toEqual([
        { type: "declined", ...key },
        { type: "declined", ...other },
      ]);
      expect(window.backgroundThrottling).toEqual([false, true]);
    }).pipe(Effect.scoped),
  );

  it.effect("lets the main window throttle once the backend that waited for a tab leaves", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const window = makeDebuggee();
      host.setMainWindow(window.tab.webContents);
      const backend = yield* Effect.forkChild(Stream.runDrain(host.events), {
        startImmediately: true,
      });
      yield* awaiting(host, key, true);
      const releaseRecording = host.keepRendering(window.tab.webContents);

      yield* Fiber.interrupt(backend);
      expect(window.backgroundThrottling).toEqual([false]);
      releaseRecording();

      expect(window.backgroundThrottling).toEqual([false, true]);
    }),
  );

  it.effect("lets the main window throttle once the server's longest wait has passed", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const window = makeDebuggee();
      host.setMainWindow(window.tab.webContents);
      yield* awaiting(host, key, true);
      yield* TestClock.adjust(DESKTOP_BROWSER_ATTACH_WAIT_MS * 0.75);
      // A wait that ended and started again gets its own full span.
      yield* awaiting(host, key, false);
      yield* awaiting(host, key, true);
      expect(window.backgroundThrottling).toEqual([false, true, false]);

      yield* TestClock.adjust(DESKTOP_BROWSER_ATTACH_WAIT_MS * 0.5);
      expect(window.backgroundThrottling).toEqual([false, true, false]);

      yield* TestClock.adjust(DESKTOP_BROWSER_ATTACH_WAIT_MS * 0.5);
      expect(window.backgroundThrottling).toEqual([false, true, false, true]);
    }),
  );

  it.effect("lets go of what it kept rendering, focused and streaming when it shuts down", () =>
    Effect.gen(function* () {
      const window = makeDebuggee();
      const debuggee = makeDebuggee();
      yield* Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        host.setMainWindow(window.tab.webContents);
        yield* awaiting(host, { threadId: "thread-2", tabId: "tab-2" }, true);
        host.attach(key, debuggee.tab);
        yield* command(host, 1, "Page.startScreencast");
        yield* settle;
      }).pipe(Effect.scoped);

      expect(window.backgroundThrottling).toEqual([false, true]);
      expect(debuggee.backgroundThrottling).toEqual([false, true]);
      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(debuggee.resets).toEqual([...RELAY_RESETS, SCREENCAST_RESET]);

      // Its wait timers end with it.
      yield* TestClock.adjust(DESKTOP_BROWSER_ATTACH_WAIT_MS);
      expect(window.backgroundThrottling).toEqual([false, true]);
    }),
  );

  it.effect("lets a guest the agent drove go idle once its backend leaves mid-turn", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const backend = yield* Effect.forkChild(Stream.runDrain(host.events), {
        startImmediately: true,
      });
      yield* host.handleCommandLine(
        encodeCommand({ type: "turn", threadId: key.threadId, active: true }),
      );
      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
      expect(debuggee.backgroundThrottling).toEqual([false]);
      expect(debuggee.resets).toEqual([]);

      yield* Fiber.interrupt(backend);
      yield* TestClock.adjust("1 minute");

      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(debuggee.backgroundThrottling).toEqual([false, true]);
      expect(debuggee.resets).toEqual(RELAY_RESETS);
    }),
  );

  it.effect("keeps a tab's wait when the backend before the one waiting leaves late", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const window = makeDebuggee();
      host.setMainWindow(window.tab.webContents);
      const previous = yield* Effect.forkChild(Stream.runDrain(host.events), {
        startImmediately: true,
      });
      yield* Effect.forkChild(Stream.runDrain(host.events), { startImmediately: true });
      yield* awaiting(host, key, true);

      yield* Fiber.interrupt(previous);

      expect(window.backgroundThrottling).toEqual([false]);
    }),
  );

  it.effect("announces tabs already attached to a backend that starts later", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      host.attach(key, makeDebuggee().tab);

      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...firstPage }]);
      expect(yield* takeEvents(host, 1)).toEqual([{ type: "attached", ...firstPage }]);
    }),
  );

  it.effect("announces a guest still loading its first page only once that page is up", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const loading = makeDebuggee({ loading: true });
      const other = { ...key, tabId: "tab-2" };
      const reader = yield* takeEvents(host, 3).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      host.attach(key, loading.tab);
      host.setShown(key, true);
      host.attach(other, makeDebuggee().tab);
      loading.domReady();

      expect(yield* Fiber.join(reader)).toEqual([
        { type: "attached", ...other, attachment: 2 },
        { type: "attached", ...firstPage },
        { type: "shown", ...key, shown: true },
      ]);
    }),
  );

  it.effect(
    "keeps a loading guest unannounced across a replaced navigation and a new backend",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const loading = makeDebuggee({ loading: true });
        const other = { ...key, tabId: "tab-2" };
        host.attach(key, loading.tab);
        loading.failLoad(-3);
        const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.attach(other, makeDebuggee().tab);
        loading.domReady();

        expect(yield* Fiber.join(reader)).toEqual([
          { type: "attached", ...other, attachment: 2 },
          { type: "attached", ...firstPage },
        ]);
      }),
  );

  it.effect(
    "announces a first page that never comes up, but never a tab closed or destroyed first",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const closed = { ...key, tabId: "tab-2" };
        const destroyed = { ...key, tabId: "tab-3" };
        const destroyedGuest = makeDebuggee({ loading: true });
        const reader = yield* takeEvents(host, 1).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        host.attach(closed, makeDebuggee({ loading: true }).tab);
        host.detach(closed);
        host.attach(destroyed, destroyedGuest.tab);
        destroyedGuest.destroy();
        host.attach(key, makeDebuggee({ loading: true }).tab);
        yield* TestClock.adjust("5 seconds");

        expect(yield* Fiber.join(reader)).toEqual([{ type: "attached", ...key, attachment: 3 }]);
      }),
  );

  it.effect("re-sends shown to a backend that starts later and when a tab attaches again", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      host.attach(key, makeDebuggee().tab);
      host.setShown(key, true);
      const reader = yield* takeEvents(host, 5).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      host.detach(key);
      host.attach(key, makeDebuggee().tab);

      expect(yield* Fiber.join(reader)).toEqual([
        { type: "attached", ...firstPage },
        { type: "shown", ...key, shown: true },
        { type: "detached", ...key },
        { type: "attached", ...key, attachment: 2 },
        { type: "shown", ...key, shown: true },
      ]);
    }),
  );

  it.effect("replays an explicit hidden report before announcing another tab", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const other = { ...key, tabId: "tab-2" };
      host.setShown(key, false);
      host.attach(key, makeDebuggee().tab);
      host.setShown(other, true);
      host.attach(other, makeDebuggee().tab);

      expect(yield* takeEvents(host, 3)).toEqual([
        { type: "attached", ...firstPage },
        { type: "shown", ...key, shown: false },
        { type: "attached", ...other, attachment: 2 },
      ]);
    }),
  );

  it.effect("drops replies from a relay the server released", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const reader = yield* takeEvents(host, 2).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      const command = (id: number, method: string) =>
        host.handleCommandLine(
          encodeCommand({
            type: "cdp",
            ...firstPage,
            message: encodeJson({ id, method, sessionId: "t3-preview-page" }),
          }),
        );
      yield* command(1, "Page.captureScreenshot");
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* command(2, "DOM.enable");
      yield* settle;
      debuggee.release();
      const [, reply] = yield* Fiber.join(reader);

      expect(reply).toMatchObject({ type: "cdp" });
      expect(decodeCdpReply((reply as { message: string }).message).id).toBe(2);
    }),
  );

  it.effect("sends a page one screenshot at a time", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "DOM.enable");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 3]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 3, 2]);
    }),
  );

  it.effect(
    "sends a screenshot once the client draws the guest at full detail, or soon after",
    () =>
      Effect.gen(function* () {
        const host = yield* DesktopBrowserHost.make;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const replies = yield* watchReplies(host);

        yield* command(host, 1, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([]);
        host.setCaptureDrawn(key, true);
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        debuggee.releaseFirst();
        expect(yield* Queue.take(replies)).toBe(1);

        // A client that never draws, such as a hidden window, only delays the capture.
        host.setCaptureDrawn(key, false);
        yield* command(host, 2, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(debuggee.sent).toEqual([1, 2]);
      }).pipe(Effect.scoped),
  );

  it.effect("prods a guest its window stopped drawing until what waits on it settles", () =>
    Effect.gen(function* () {
      let drawsWhenCaptured = true;
      let capturesStall = false;
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({
        drawsOnlyWhenCaptured: () => drawsWhenCaptured,
        capturesStall: () => capturesStall,
      });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("250 millis");
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.nativeCaptures()).toBe(1);

      // A wait that settles within a frame is never prodded.
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(3);
      yield* TestClock.adjust("1 second");
      expect(debuggee.nativeCaptures()).toBe(1);

      // A long wait is prodded less often as it goes on, once per tick though it holds focus too.
      drawsWhenCaptured = false;
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      for (const [wait, prods] of [
        ["250 millis", 2],
        ["500 millis", 3],
        ["1 second", 4],
        ["2 seconds", 5],
        ["2 seconds", 6],
      ] as const) {
        yield* TestClock.adjust(wait);
        expect(debuggee.nativeCaptures()).toBe(prods);
      }
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(4);
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(6);

      // A command that outlasts its first prod is painted like a capture, which also unthrottles it.
      // A wait the agent's turn gave up on is no longer prodded.
      yield* command(host, 5, "Runtime.evaluate");
      yield* settle;
      painting.length = 0;
      yield* TestClock.adjust("250 millis");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true]);
      yield* host.handleCommandLine(
        encodeCommand({ type: "turn", threadId: key.threadId, active: false }),
      );
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(7);
      expect(painting).toEqual([true, false]);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(5);

      // Captures Electron never settles pile up no further than two.
      capturesStall = true;
      yield* command(host, 6, "Runtime.evaluate");
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(6);
      // Even across a reattach of the same guest, as when DevTools closes.
      host.detach(key);
      host.attach(key, debuggee.tab);
      const reattached = yield* watchReplies(host);
      yield* command(host, 7, "Runtime.evaluate", secondPage);
      yield* settle;
      yield* TestClock.adjust("10 seconds");
      expect(debuggee.nativeCaptures()).toBe(9);
      debuggee.releaseFirst();
      expect(yield* Queue.take(reattached)).toBe(7);
    }).pipe(Effect.scoped),
  );

  it.effect("stops waiting on a screenshot the page navigated away from", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      expect(debuggee.sent).toEqual([1, 2]);

      // The superseded screenshot answering late must not start a third beside the second.
      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(1);
      expect(debuggee.sent).toEqual([1, 2]);

      debuggee.releaseFirst();
      expect(yield* Queue.take(replies)).toBe(2);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("undoes what a released relay set on the page's debugger", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      const unused = makeDebuggee();
      const unusedKey = { threadId: "thread-2", tabId: "tab-2" };
      host.attach(key, debuggee.tab);
      host.attach(unusedKey, unused.tab);
      yield* command(host, 1, "Page.startScreencast");
      yield* settle;

      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      // With no relay left, nothing is undone twice.
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* host.handleCommandLine(
        encodeCommand({ type: "release", ...unusedKey, attachment: 2 }),
      );

      expect(debuggee.resets).toEqual([...RELAY_RESETS, SCREENCAST_RESET]);
      expect(unused.resets).toEqual([]);
    }),
  );

  it.effect("drops screenshots a released relay left waiting", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* command(host, 3, "Page.captureScreenshot");
      expect(debuggee.sent).toEqual([1]);

      const sent = debuggee.nextSend();
      debuggee.release();
      yield* Effect.promise(() => sent);
      expect(debuggee.sent).toEqual([1, 3]);
    }),
  );

  it.effect("keeps a guest the server drives focused and rendering, then lets it throttle", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true]);
      expect(debuggee.backgroundThrottling).toEqual([false]);
      expect(debuggee.sent).toEqual([1]);
      debuggee.release();
      yield* settle;

      yield* TestClock.adjust("4 seconds");
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("4 seconds");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* TestClock.adjust("10 seconds");
      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(debuggee.backgroundThrottling).toEqual([false, true]);

      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
      expect(debuggee.backgroundThrottling).toEqual([false, true, false]);
      expect(debuggee.sent).toEqual([1, 2, 3]);
    }),
  );

  it.effect("keeps a guest focused while a command it is running is still pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);

      // An evaluation awaiting the page's next frame, which a throttled guest never paints.
      yield* command(host, 1, "Runtime.evaluate");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle once Chromium can no longer answer its pending command", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Runtime.evaluate");
      yield* settle;
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A command the old document never answers.
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      debuggee.navigate();
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true, false]);
    }),
  );

  it.effect("keeps a guest focused for the screenshot a navigation lets start", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      expect(debuggee.sent).toEqual([1, 2]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
    }),
  );

  it.effect("never sends a screenshot a navigation superseded while focus was changing", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      debuggee.settleFocus();
      yield* settle;
      // Two captures in flight would undo the one-at-a-time guard.
      expect(debuggee.sent).toEqual([2]);
    }),
  );

  it.effect("keeps a guest focused when its turn starts after the agent's first command", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeCommand({ type: "turn", threadId: key.threadId, active }));

      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      yield* turn(true);
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle through a turn that only sent it housekeeping", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      yield* host.handleCommandLine(
        encodeCommand({ type: "turn", threadId: key.threadId, active: true }),
      );

      // Playwright re-enabling a domain after a reload is not the agent using the tab.
      yield* command(host, 1, "Runtime.enable");
      yield* settle;
      // The relay resets Runtime before a connection's first enable: answer the disable, then the enable.
      debuggee.release();
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      yield* command(host, 2, "Runtime.evaluate");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
    }),
  );

  it.effect("keeps a guest the agent used focused and rendering through its turn's pauses", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeCommand({ type: "turn", threadId: key.threadId, active }));

      yield* turn(true);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([]);
      expect(debuggee.backgroundThrottling).toEqual([]);

      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      // The model thinks between steps; a focus-sensitive menu must not blur meanwhile, and a
      // page waiting on requestAnimationFrame, in a thread nobody views, must still get frames.
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
      expect(debuggee.backgroundThrottling).toEqual([false]);

      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(debuggee.backgroundThrottling).toEqual([false, true]);
    }),
  );

  it.effect("keeps a guest rendering until the agent and a recording both let go", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      const releaseRecording = host.keepRendering(debuggee.tab.webContents);
      yield* command(host, 1, "Input.dispatchKeyEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      expect(debuggee.backgroundThrottling).toEqual([false]);

      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(debuggee.backgroundThrottling).toEqual([false]);

      yield* command(host, 2, "Input.dispatchKeyEvent");
      yield* settle;
      releaseRecording();
      releaseRecording();
      expect(debuggee.backgroundThrottling).toEqual([false]);

      // A guest the server no longer reaches has no one driving it, though its turn runs.
      yield* host.handleCommandLine(
        encodeCommand({ type: "turn", threadId: key.threadId, active: true }),
      );
      host.detach(key);
      expect(debuggee.backgroundThrottling).toEqual([false, true]);
    }),
  );

  it.effect(
    "ends a command's hold with the turn that sent it, even if Chromium never answers",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        yield* host.handleCommandLine(
          encodeCommand({ type: "turn", threadId: key.threadId, active: true }),
        );

        // A screenshot of a hidden guest the server already gave up on.
        yield* command(host, 1, "Page.captureScreenshot");
        yield* settle;
        expect(debuggee.sent).toEqual([1]);
        yield* host.handleCommandLine(
          encodeCommand({ type: "turn", threadId: key.threadId, active: false }),
        );
        yield* TestClock.adjust("1 minute");
        expect(debuggee.focusEmulation).toEqual([true, false]);
      }),
  );

  it.effect("ends the agent's own session's holds with its turn, but not a viewer's stream", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeCommand({ type: "turn", threadId: key.threadId, active }));

      // The server's own CDP session, evaluating a promise that never settles.
      yield* turn(true);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Runtime.evaluate", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A viewer streaming the guest keeps it focused through a turn's end.
      yield* turn(true);
      yield* raw({ id: 3, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(3);
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      yield* turn(false);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true]);
    }),
  );

  it.effect("paints for a screenshot queued behind one its viewer abandoned mid-capture", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      expect(painting).toEqual([true]);

      // The agent's screenshot waits its turn; painting lets the abandoned one finish first.
      yield* command(host, 4, "Page.captureScreenshot");
      yield* settle;
      expect(painting).toEqual([true]);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(debuggee.sent).toEqual([undefined, 4]);
      expect(painting).toEqual([true]);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(4);
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("stops painting for a queued screenshot once its session detaches", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeCommand({ type: "turn", threadId: key.threadId, active }));

      // The agent's screenshot is abandoned at turn end; a viewer's waits behind it, then leaves.
      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      expect(painting).toEqual([true]);
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(4);

      // The agent's answers late; the viewer's is dropped unsent, so nothing is left to paint.
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      expect(painting).toEqual([true, false]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("never sends a screenshot whose session detached while focus was changing", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      debuggee.settleFocus();
      yield* settle;
      expect(debuggee.sent).toEqual([]);
    }),
  );

  it.effect("holds no focus for a screenshot still queued when the agent's turn ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const painting = yield* watchPainting(host);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeCommand({ type: "turn", threadId: key.threadId, active }));

      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* settle;
      expect(painting).toEqual([true]);

      // The first answers late; the second still goes in turn, painting but holding no focus.
      debuggee.releaseFirst();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
      expect(painting).toEqual([true]);
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle when Chromium refuses a viewer's screencast", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ refuse: (method) => method === "Page.startScreencast" });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(painting).toEqual([true, false]);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect(
    "stops a guest's stream and lets it throttle once the viewer that drove it closed",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);

        yield* host.handleCommandLine(
          encodeCommand({ type: "turn", threadId: key.threadId, active: true }),
        );
        const viewerSends = yield* Testing.joinViewer(host, firstPage);
        yield* viewerSends({ id: 3, method: "Page.startScreencast" });
        yield* viewerSends({ id: 4, method: "Input.dispatchMouseEvent" });
        yield* settle;
        debuggee.release();
        yield* viewerLeaves(host);
        yield* settle;
        // It closed without stopping its screencast, which nothing else watches.
        expect(debuggee.resets).toEqual([SCREENCAST_RESET]);
        yield* TestClock.adjust("1 minute");
        expect(debuggee.focusEmulation).toEqual([true, false]);
      }),
  );

  it.effect("keeps a page's screencast when a child session's screencast is refused", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({
        refuse: (method, sessionId) => method === "Page.startScreencast" && sessionId !== undefined,
      });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* command(host, 1, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "child-frame" });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);
    }),
  );

  it.effect("ignores a screencast that arrives on a session after it detached", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({
        id: 2,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(2);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("lets a guest throttle once the session waiting on its command detaches", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      // A viewer's own CDP session, closed while its still of a hidden guest is pending.
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("never sends a screenshot queued by a session that has since detached", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* command(host, 2, "Page.captureScreenshot");
      yield* raw({ id: 3, method: "Page.captureScreenshot", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 4,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(4);
      // The dropped screenshot's error reply leaves as the first frees its turn.
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([3, 2]);
      yield* settle;
      expect(debuggee.sent).toEqual([2]);

      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("keeps a streamed guest focused until its screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Page.startScreencast");
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* command(host, 2, "Page.stopScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false]);

      // A viewer whose connection went away without stopping its screencast.
      yield* command(host, 3, "Page.startScreencast");
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* TestClock.adjust("1 minute");
      expect(debuggee.focusEmulation).toEqual([true, false, true, false]);
    }),
  );

  it.effect("keeps a guest streaming and focused while any of its screencasts runs", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      // Two viewers, or a viewer and a recording, each on its own session.
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* TestClock.adjust("1 minute");
      // The guest has one screencast; the other session still watches it.
      expect(debuggee.resets).toEqual([]);
      expect(debuggee.focusEmulation).toEqual([true]);

      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      yield* TestClock.adjust("1 minute");
      expect(debuggee.resets).toEqual([SCREENCAST_RESET]);
      expect(debuggee.focusEmulation).toEqual([true, false]);
    }),
  );

  it.effect("finds the frame under the mouse only on a guest the window does not show", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const move = (id: number) =>
        host.handleCommandLine(
          encodeCommand({
            type: "cdp",
            ...firstPage,
            message: encodeJson({
              id,
              method: "Input.dispatchMouseEvent",
              params: { id, type: "mouseMoved", x: 5, y: 5 },
              sessionId: "t3-preview-page",
            }),
          }),
        );

      // No cross-site frame is attached yet.
      yield* move(1);
      yield* settle;
      expect(debuggee.methods).toEqual(["Input.dispatchMouseEvent"]);
      debuggee.release();

      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });
      yield* move(2);
      yield* settle;
      expect(debuggee.methods.at(-1)).toBe("Page.getLayoutMetrics");
      // A lookup that fails leaves the event on the page.
      debuggee.refuse(debuggee.sent.at(-1));
      yield* settle;
      expect(debuggee.methods.at(-1)).toBe("Input.dispatchMouseEvent");
      debuggee.release();

      host.setShown(key, true);
      yield* move(3);
      yield* settle;
      debuggee.release();
      host.setShown(key, false);
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* move(4);
      yield* settle;
      expect(debuggee.methods.slice(-2)).toEqual([
        "Input.dispatchMouseEvent",
        "Input.dispatchMouseEvent",
      ]);
      expect(debuggee.methods.filter((method) => method === "Page.getLayoutMetrics")).toHaveLength(
        1,
      );
    }),
  );

  it.effect("fails mouse input whose frame detaches before taking it, then moves on", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ answer: (method) => FRAME_LOOKUP[method] });
      host.attach(key, debuggee.tab);
      const errors: Array<string> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { error } = decodeCdpError(event.message);
            if (error) errors.push(error.message);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const mouse = (id: number, type: string) =>
        host.handleCommandLine(
          encodeCommand({
            type: "cdp",
            ...firstPage,
            message: encodeJson({
              id,
              method: "Input.dispatchMouseEvent",
              params: { id, type, x: 5, y: 5 },
              sessionId: "t3-preview-page",
            }),
          }),
        );

      debuggee.emit("Target.attachedToTarget", {
        sessionId: "FRAME-SESSION",
        targetInfo: { targetId: "FRAME", type: "iframe" },
      });
      yield* mouse(1, "mousePressed");
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION"]);

      // Chromium never acknowledges input on a frame that detaches first.
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
      yield* settle;
      expect(errors).toEqual([expect.stringContaining("went away before it took this input")]);
      yield* mouse(2, "mouseReleased");
      yield* settle;
      expect(debuggee.sessionIds).toEqual(["FRAME-SESSION", undefined]);
    }),
  );

  it.effect(
    "runs one screencast at the most demanding parameters and routes frames to streamers",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee();
        host.attach(key, debuggee.tab);
        const frameSessions: Array<string> = [];
        yield* host.events.pipe(
          Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type !== "cdp") return;
              const message = JSON.parse(event.message) as { method?: string; sessionId?: string };
              if (message.method === "Page.screencastFrame") frameSessions.push(message.sessionId!);
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        const raw = (message: Record<string, unknown>) =>
          host.handleCommandLine(
            encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
          );
        const viewer = {
          format: "jpeg",
          quality: 40,
          maxWidth: 500,
          maxHeight: 300,
          everyNthFrame: 2,
        };
        const recording = { format: "jpeg", quality: 90, maxWidth: 1000, maxHeight: 600 };

        yield* raw({ id: 1, method: "Target.setAutoAttach" });
        yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
        yield* raw({ id: 3, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
        yield* settle;
        yield* raw({
          id: 4,
          method: "Page.startScreencast",
          params: viewer,
          sessionId: "t3-preview-page-1",
        });
        yield* raw({
          id: 5,
          method: "Page.startScreencast",
          params: recording,
          sessionId: "t3-preview-page-2",
        });
        yield* settle;
        expect(debuggee.screencastCommands.at(-1)).toEqual({
          method: "Page.startScreencast",
          params: { format: "jpeg", quality: 90, maxWidth: 1000, maxHeight: 600, everyNthFrame: 1 },
        });

        debuggee.emit("Page.screencastFrame", { sessionId: 7 });
        yield* settle;
        expect(frameSessions.toSorted()).toEqual(["t3-preview-page-1", "t3-preview-page-2"]);

        frameSessions.length = 0;
        yield* raw({
          id: 6,
          method: "Page.screencastFrameAck",
          params: { sessionId: 7 },
          sessionId: "t3-preview-page-2",
        });
        yield* raw({ id: 7, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
        yield* settle;
        expect(debuggee.screencastCommands.at(-1)).toEqual({
          method: "Page.startScreencast",
          params: { ...recording, everyNthFrame: 1 },
        });
        debuggee.emit("Page.screencastFrame", { sessionId: 8 });
        yield* settle;
        expect(frameSessions).toEqual(["t3-preview-page-2"]);
      }).pipe(Effect.scoped),
  );

  it.effect("paints a hidden guest only while the screenshot it is taking is pending", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const painting = yield* watchPainting(host);

      yield* command(host, 1, "DOM.enable");
      yield* settle;
      expect(painting).toEqual([]);

      yield* command(host, 2, "Page.captureScreenshot");
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      expect(painting).toEqual([true]);

      // The first answers once the guest paints; the queued one then takes its turn.
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3]);
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("stops painting for a screenshot Chromium never answers once its document goes", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const painting = yield* watchPainting(host);
      const turn = (active: boolean) =>
        host.handleCommandLine(encodeCommand({ type: "turn", threadId: key.threadId, active }));

      // The server gave up on it, and the agent's turn ends; Chromium still holds the capture.
      yield* turn(true);
      yield* command(host, 1, "Page.captureScreenshot");
      yield* settle;
      yield* turn(false);
      yield* settle;
      expect(painting).toEqual([true]);

      // The page loads a new document, which also frees the screenshot turn.
      debuggee.navigate();
      expect(painting).toEqual([true, false]);
      yield* command(host, 2, "Page.captureScreenshot");
      yield* settle;
      debuggee.navigate();
      yield* settle;
      expect(painting).toEqual([true, false, true, false]);

      // The server releases the relay; Chromium still holds the capture.
      yield* command(host, 3, "Page.captureScreenshot");
      yield* settle;
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* settle;
      expect(painting).toEqual([true, false, true, false, true]);

      // The guest detaches; a replacement starts with no screenshot pending.
      const replacement = makeDebuggee();
      host.attach(key, replacement.tab);
      expect(painting).toEqual([true, false, true, false, true, false]);
      yield* command(host, 4, "Page.captureScreenshot", secondPage);
      yield* settle;
      host.detach(key);
      yield* settle;
      expect(painting).toEqual([true, false, true, false, true, false, true, false]);
    }),
  );

  it.effect("paints a streamed guest until its last screencast ends", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const painting = yield* watchPainting(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      debuggee.release();
      yield* settle;
      expect(painting).toEqual([true]);

      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      yield* settle;
      expect(painting).toEqual([true, false]);
    }),
  );

  it.effect("keeps a guest's one screencast running until its last streaming session stops", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const frames: Array<string | undefined> = [];
      const replies = yield* watchReplies(host, frames);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );
      const nativeStops = () =>
        debuggee.screencastCommands.filter((command) => command.method === "Page.stopScreencast")
          .length;

      // A viewer and a recording share Chromium's single screencast for the guest.
      yield* raw({ id: 0, method: "Target.setAutoAttach", params: { autoAttach: true } });
      expect(yield* Queue.take(replies)).toBe(0);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      debuggee.release();
      yield* raw({ id: 5, method: "Page.stopScreencast", sessionId: "t3-preview-page-1" });
      yield* settle;
      expect(nativeStops(), "stopped the screencast another session still streams").toBe(0);
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 1 });
      yield* settle;
      expect(frames, "sent a stopped or idle session the screencast's frames").toEqual([
        "t3-preview-page-2",
      ]);

      yield* raw({ id: 6, method: "Page.stopScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      expect(nativeStops()).toBe(1);
    }),
  );

  it.effect("keeps a session's screencast when another of its starts is refused", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const frames: Array<string | undefined> = [];
      const replies = yield* watchReplies(host, frames);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 0, method: "Target.setAutoAttach", params: { autoAttach: true } });
      expect(yield* Queue.take(replies)).toBe(0);
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      yield* raw({
        id: 2,
        method: "Page.startScreencast",
        params: { id: 2 },
        sessionId: "t3-preview-page-1",
      });
      yield* raw({
        id: 3,
        method: "Page.startScreencast",
        params: { id: 3 },
        sessionId: "t3-preview-page-1",
      });
      yield* settle;
      debuggee.refuse(2);
      debuggee.release();
      expect([yield* Queue.take(replies), yield* Queue.take(replies)].toSorted()).toEqual([2, 3]);
      yield* settle;
      expect(debuggee.methods).not.toContain("Page.stopScreencast");
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 1 });
      yield* settle;
      expect(frames).toContain("t3-preview-page-1");

      // A refused replacement leaves the session's running stream, shared with another session.
      yield* raw({ id: 4, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(4);
      yield* raw({
        id: 5,
        method: "Page.startScreencast",
        params: { id: 5 },
        sessionId: "t3-preview-page-2",
      });
      yield* raw({
        id: 6,
        method: "Page.startScreencast",
        params: { id: 6 },
        sessionId: "t3-preview-page-1",
      });
      yield* settle;
      debuggee.refuse(6);
      debuggee.release();
      expect([yield* Queue.take(replies), yield* Queue.take(replies)].toSorted()).toEqual([5, 6]);
      yield* raw({
        id: 7,
        method: "Page.screencastFrameAck",
        params: { sessionId: 1 },
        sessionId: "t3-preview-page-1",
      });
      expect(yield* Queue.take(replies)).toBe(7);
      yield* settle;
      frames.length = 0;
      debuggee.emit("Page.screencastFrame", { data: "frame", sessionId: 2 });
      yield* settle;
      expect(frames).toEqual(["t3-preview-page-1", "t3-preview-page-2"]);
    }),
  );

  it.effect("stops a guest's screencast once its last streaming session detaches", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );
      const nativeStops = () =>
        debuggee.screencastCommands.filter((command) => command.method === "Page.stopScreencast")
          .length;

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* raw({ id: 2, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect([yield* Queue.take(replies), yield* Queue.take(replies)]).toEqual([1, 2]);
      yield* raw({ id: 3, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({ id: 4, method: "Page.startScreencast", sessionId: "t3-preview-page-2" });
      yield* settle;
      debuggee.release();
      // Streamers go without stopping, such as viewers that closed.
      yield* raw({
        id: 5,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      yield* settle;
      expect(nativeStops(), "stopped the screencast another session still streams").toBe(0);
      yield* raw({
        id: 6,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-2" },
      });
      const answered = [];
      for (let reply = 0; reply < 4; reply++) answered.push(yield* Queue.take(replies));
      expect(answered.toSorted()).toEqual([3, 4, 5, 6]);
      yield* settle;
      expect(nativeStops()).toBe(1);
    }),
  );

  it.effect("stops a screencast whose start lands after its session detached", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee({ deferFocus: true });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );

      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      expect(yield* Queue.take(replies)).toBe(1);
      // The start waits on focus emulation while the viewer closes.
      yield* raw({ id: 2, method: "Page.startScreencast", sessionId: "t3-preview-page-1" });
      yield* raw({
        id: 3,
        method: "Target.detachFromTarget",
        params: { sessionId: "t3-preview-page-1" },
      });
      expect(yield* Queue.take(replies)).toBe(3);
      debuggee.settleFocus();
      yield* settle;
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(2);
      yield* settle;
      expect(debuggee.methods.at(-1), "left the late screencast running").toBe(
        "Page.stopScreencast",
      );
    }),
  );

  it.effect("saves a server tab's download under its CDP guid where the server asked", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee({ hold: ["Page.setDownloadBehavior"] });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const paths: Array<string> = [];
      const item = {
        setSavePath: (path: string) => void paths.push(path),
      } as unknown as Electron.DownloadItem;

      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
      const sent = debuggee.nextSend();
      yield* host.handleCommandLine(
        encodeCommand({
          type: "cdp",
          ...firstPage,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
          }),
        }),
      );
      yield* Effect.promise(() => sent);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(makeDebuggee().tab.webContents, item)).toBe(false);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(true);
      expect(paths).toEqual([NodePath.join("/srv/downloads", "guid-1")]);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
    }),
  );

  it.effect("forgets where a server it let go asked downloads to go", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee({ hold: ["Page.setDownloadBehavior"] });
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const paths: Array<string> = [];
      const item = {
        setSavePath: (path: string) => void paths.push(path),
      } as unknown as Electron.DownloadItem;
      const askForDownloads = (id: number) =>
        host.handleCommandLine(
          encodeCommand({
            type: "cdp",
            ...firstPage,
            message: encodeJson({
              id,
              method: "Browser.setDownloadBehavior",
              params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
            }),
          }),
        );
      const release = host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));

      let sent = debuggee.nextSend();
      yield* askForDownloads(1);
      yield* Effect.promise(() => sent);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      yield* release;
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);

      // Chromium answers after the server released the relay that asked.
      sent = debuggee.nextSend();
      yield* askForDownloads(2);
      yield* Effect.promise(() => sent);
      yield* release;
      debuggee.release();
      yield* settle;
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-2", suggestedFilename: "r.csv" });
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
      expect(paths).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("tells a download the person clicked from one the agent's input started", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "DOM.getDocument");
      expect(host.personLedPage(debuggee.tab.webContents)).toBe(true);
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      expect(host.personLedPage(debuggee.tab.webContents)).toBe(false);
    }),
  );

  it.effect("credits the person with a download in an agent's tab only after they act in it", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "agent");
      host.attach(key, debuggee.tab);
      const later = (ms: number) => now.mockReturnValue(performance.now() + ms);

      expect(host.personLedPage(source)).toBe(false);

      // The page echoes the agent's own click as input.
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      debuggee.release();
      yield* settle;
      later(100);
      host.pageInput(source);
      expect(host.personLedPage(source)).toBe(false);

      // A script the agent left running saves its file minutes later.
      later(10 * 60_000);
      expect(host.personLedPage(source)).toBe(false);

      host.pageInput(source);
      later(60_000);
      expect(host.personLedPage(source)).toBe(true);

      yield* agentActs(host);
      later(10 * 60_000);
      expect(host.personLedPage(source)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("credits the agent with its input however late the page takes it", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "agent");
      host.attach(key, debuggee.tab);
      const later = (ms: number) => now.mockReturnValue(performance.now() + ms);

      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);

      // The second press waits its turn, then the page echoes it as input.
      later(60_000);
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      later(100);
      host.pageInput(source);
      expect(host.personLedPage(source)).toBe(false);
      expect(host.agentLedPage(source)).toBe(true);

      // A busy page echoes it long after it was sent, and acts on it before it answers.
      later(60_000);
      host.pageInput(source);
      expect(host.personLedPage(source)).toBe(false);
      expect(host.agentLedPage(source)).toBe(true);
      debuggee.release();
      yield* settle;
      later(100);
      host.pageInput(source);
      expect(host.personLedPage(source)).toBe(false);
      expect(host.agentLedPage(source)).toBe(true);

      // Answered and long past, a press is the person's.
      later(60_000);
      host.pageInput(source);
      expect(host.personLedPage(source)).toBe(true);
      expect(host.agentLedPage(source)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("credits the agent's late input in a person's tab, and what a new page then does", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "person");
      host.attach(key, debuggee.tab);
      const later = (ms: number) => now.mockReturnValue(performance.now() + ms);

      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      later(60_000);
      expect(host.agentLedPage(source)).toBe(true);
      expect(host.personLedPage(source)).toBe(false);

      // The press left the page, which never answers it; the page it opened follows from it.
      debuggee.navigate();
      later(60_000);
      expect(host.agentLedPage(source)).toBe(true);
      expect(host.personLedPage(source)).toBe(false);
      host.windowInput(source);
      expect(host.agentLedPage(source)).toBe(false);
      expect(host.personLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  /** An open page whose server listens for its file requests, as Playwright does. */
  const uploadPage = (
    opener: DesktopBrowserHost.GuestOpener,
    {
      annotating,
      ...options
    }: Parameters<typeof makeDebuggee>[0] & { readonly annotating?: () => boolean } = {},
  ) =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee(options);
      host.claimGuest(debuggee.tab.webContents, opener);
      host.attach(key, { ...debuggee.tab, ...(annotating && { annotating }) });
      const listen = (sessionId: string, enabled = true) =>
        host
          .handleCommandLine(
            encodeCommand({
              type: "cdp",
              ...firstPage,
              message: encodeJson({
                id: 1_000,
                method: "Page.setInterceptFileChooserDialog",
                params: { enabled },
                sessionId,
              }),
            }),
          )
          .pipe(Effect.andThen(settle));
      yield* listen("t3-preview-page");
      const openFrame = (sessionId: string) => {
        debuggee.emit("Target.attachedToTarget", {
          sessionId,
          targetInfo: { targetId: `${sessionId}-target`, type: "iframe" },
        });
        return listen(sessionId);
      };
      return {
        host,
        debuggee,
        source: debuggee.tab.webContents,
        listen,
        openFrame,
        /** Who gets the page's file requests: a session of its server, or the person at this window. */
        asks: (sessionId?: string) =>
          debuggee.fileRequests.findLast(([session]) => session === sessionId)?.[1]
            ? "server"
            : "person",
        /** Lets time pass for the page and for the host's own timers. */
        later: (ms: number) => {
          now.mockReturnValue(performance.now() + ms);
          return Effect.andThen(TestClock.adjust(ms), settle);
        },
      };
    });

  it.effect("sends what an agent's page asks for to its server until a person acts there", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks, later } = yield* uploadPage("agent");
      expect(asks()).toBe("server");

      // The page asks long after the click that led to it returned.
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      debuggee.release();
      yield* later(4_000);
      host.pageInput(source);
      expect(asks()).toBe("server");
      yield* later(60_000);
      expect(asks()).toBe("server");

      // Their own press is on its way to the page, so nothing may wait here.
      host.windowInput(source);
      expect(asks()).toBe("person");
      yield* later(60_000);
      expect(asks()).toBe("person");

      yield* agentActs(host);
      expect(asks()).toBe("server");
      yield* later(1);
      host.personActed(source);
      expect(asks()).toBe("person");
      yield* acted(host, "viewer");
      expect(asks()).toBe("server");
    }).pipe(Effect.scoped),
  );

  it.effect.each(["agent", "viewer"] as const)(
    "keeps the file requests of a person's page from them since the %s used it, until they do",
    (user) =>
      Effect.gen(function* () {
        const { host, source, asks, later } = yield* uploadPage("person");
        expect(asks()).toBe("person");

        yield* user === "agent" ? agentActs(host) : acted(host, "viewer");
        yield* later(60_000);
        expect(asks()).toBe("server");

        host.windowInput(source);
        yield* later(60_000);
        expect(asks()).toBe("person");
      }).pipe(Effect.scoped),
  );

  it.effect("holds relayed input until the page heard where its file requests go", () =>
    Effect.gen(function* () {
      let slow = false;
      const { host, debuggee, source, asks } = yield* uploadPage("person", {
        holdFileRequests: () => slow,
      });
      slow = true;
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      expect(asks()).toBe("server");
      expect(debuggee.sent).toEqual([]);
      debuggee.settleFileRequests();
      yield* settle;
      expect(debuggee.sent).toEqual([1]);

      // The next press waits its turn while the person takes the page over.
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      host.windowInput(source);
      expect(asks()).toBe("person");
      debuggee.release();
      yield* settle;
      expect(asks()).toBe("server");
      expect(debuggee.sent).toEqual([1]);

      // They act again before the page heard of the last change.
      host.windowInput(source);
      expect(asks()).toBe("person");
      debuggee.settleFileRequests();
      yield* settle;
      expect(asks()).toBe("server");
      expect(debuggee.sent).toEqual([1]);
      debuggee.settleFileRequests();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
      debuggee.release();
      yield* settle;

      // Input of a server that left meanwhile has nobody to answer to.
      host.windowInput(source);
      expect(asks()).toBe("person");
      debuggee.settleFileRequests();
      yield* settle;
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* settle;
      expect(asks()).toBe("server");
      expect(debuggee.sent).toEqual([1, 2]);
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      debuggee.settleFileRequests();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);
    }).pipe(Effect.scoped),
  );

  it.effect("switches the file requests of a page's cross-site frames with its own", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, listen, openFrame, asks, later } = yield* uploadPage(
        "person",
        { holdFileRequests: (sessionId) => sessionId === "HUNG" },
      );
      // Playwright asks for each new frame's too, and does not know that the person leads.
      yield* openFrame("FRAME");
      expect(asks("FRAME")).toBe("person");
      yield* agentStep(host, true);
      expect(asks("FRAME")).toBe("server");
      yield* openFrame("LATER");
      expect(asks("LATER")).toBe("server");
      yield* later(1);
      host.personActed(source);
      expect([asks(), asks("FRAME"), asks("LATER")]).toEqual(["person", "person", "person"]);

      // One that left is told nothing, and one that never answers holds nothing up for long.
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME" });
      yield* openFrame("HUNG");
      const told = debuggee.fileRequests.length;
      yield* command(host, 1, "Input.dispatchTouchEvent");
      yield* settle;
      expect(debuggee.fileRequests.slice(told).map(([session]) => session)).toEqual([
        undefined,
        "LATER",
        "HUNG",
      ]);
      expect(debuggee.sent).toEqual([]);
      yield* later(1_000);
      expect(debuggee.sent).toEqual([1]);

      // A server that no longer listens leaves them to this window.
      yield* listen("LATER", false);
      expect(asks("LATER")).toBe("person");
      expect(asks()).toBe("server");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps an agent's page from asking in this window after its server left", () =>
    Effect.gen(function* () {
      const { host, source, asks, later } = yield* uploadPage("agent");
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* later(1_000);
      expect(asks()).toBe("server");
      host.windowInput(source);
      expect(asks()).toBe("person");
    }).pipe(Effect.scoped),
  );

  /** Sends the server's client more than it can take, which ends its connection to the page. */
  const overflowRelay = (debuggee: ReturnType<typeof makeDebuggee>) =>
    Effect.sync(() => {
      debuggee.emit("Runtime.consoleAPICalled", {
        args: Array(2048).fill("x".repeat(40 * 1024)),
      });
    }).pipe(Effect.andThen(settle));

  it.effect("still follows who leads a page that its server lost to an oversized event", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks, later } = yield* uploadPage("person");
      yield* attachToPage(host);
      yield* agentStep(host, true);
      yield* overflowRelay(debuggee);
      // The page can still ask for the file that the agent's last click leads to.
      yield* later(60_000);
      expect(asks()).toBe("server");
      host.windowInput(source);
      expect(asks()).toBe("person");

      // Nothing reaches the page over the old connection, and a new one goes on from there.
      yield* agentStep(host, true);
      expect(asks()).toBe("person");
      host.attach(key, debuggee.tab);
      yield* agentStep(host, true, secondPage);
      expect(asks()).toBe("server");
      host.windowInput(source);
      expect(asks()).toBe("person");
    }).pipe(Effect.scoped),
  );

  it.effect("ends an agent's press that a page without its server never answers", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks, later } = yield* uploadPage("person");
      yield* attachToPage(host);
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      yield* overflowRelay(debuggee);
      yield* later(60_000);
      expect(host.agentLedPage(source)).toBe(true);
      expect(asks()).toBe("server");

      // What the page it led to does follows from it, but a press that page tells of does not.
      debuggee.navigate();
      yield* later(60_000);
      expect(host.agentLedPage(source)).toBe(true);
      expect(asks()).toBe("server");
      host.pageInput(source);
      expect(host.agentLedPage(source)).toBe(false);
      expect(host.personLedPage(source)).toBe(true);
      expect(asks()).toBe("person");
    }).pipe(Effect.scoped),
  );

  it.effect("tells a frame nothing once the page's lost server let go of it", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks, openFrame } = yield* uploadPage("person");
      yield* attachToPage(host);
      yield* openFrame("FRAME");
      yield* agentStep(host, true);
      expect(asks("FRAME")).toBe("server");
      yield* overflowRelay(debuggee);
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME" });
      const told = () => debuggee.fileRequests.filter(([session]) => session === "FRAME");
      const before = told().length;
      host.windowInput(source);
      yield* settle;
      expect(asks()).toBe("person");
      expect(told()).toHaveLength(before);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the pickers of an agent's lost page closed until a person acts there", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks, later } = yield* uploadPage("agent");
      yield* attachToPage(host);
      yield* overflowRelay(debuggee);
      yield* later(60_000);
      expect(asks()).toBe("server");
      host.windowInput(source);
      expect(asks()).toBe("person");

      // A debugger that is gone is told nothing, though its page goes to the person.
      host.attach(key, debuggee.tab);
      yield* agentStep(host, true, secondPage);
      expect(asks()).toBe("server");
      const told = debuggee.fileRequests.length;
      host.detach(key);
      host.windowInput(source);
      expect(host.personLedPage(source)).toBe(true);
      expect(debuggee.fileRequests).toHaveLength(told);
    }).pipe(Effect.scoped),
  );

  it.effect("credits the agent with a press that waited while the page changed", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "person");
      host.attach(key, debuggee.tab);

      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      // The page that left never answers the first press, which the second waits for.
      debuggee.navigate();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2]);

      // The new page takes the second press a minute after it was sent.
      now.mockReturnValue(1_060_000);
      host.pageInput(source);
      expect(host.agentLedPage(source)).toBe(true);
      expect(host.personLedPage(source)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("gives a new page its input after a server left the old one an unanswered press", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, later } = yield* uploadPage("person");
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* later(1_000);
      debuggee.navigate();
      yield* settle;
      expect(debuggee.sent).toEqual([1]);

      // The press that never left the queue cannot be the one that the page tells of.
      yield* later(60_000);
      host.pageInput(source);
      expect(host.agentLedPage(source)).toBe(false);
      expect(host.personLedPage(source)).toBe(true);
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 3]);
      expect(host.agentLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("sends the page nothing for a viewer that left while its input waited", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, later } = yield* uploadPage("person");
      const viewer = yield* connectViewer(host);
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* viewer(3, "Input.dispatchMouseEvent", "mousePressed");
      yield* viewer(4, "Input.dispatchMouseEvent", "mousePressed");
      yield* settle;
      expect(debuggee.sent.at(-1)).toBe(3);
      yield* viewerLeaves(host);

      yield* later(1_000);
      host.personActed(source);
      yield* later(1_000);
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).not.toContain(4);
      expect(host.personLedPage(source)).toBe(true);

      // The server is still there, and its other sessions' input goes on.
      yield* command(host, 6, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent.at(-1)).toBe(6);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { last: "agent", presses: "viewer", stop: "its sender leaves" },
    { last: "agent", presses: "viewer", stop: "the person annotates" },
    { last: "person", presses: "viewer", stop: "its sender leaves" },
    { last: "person", presses: "viewer", stop: "the person annotates" },
    { last: "person", presses: "agent", stop: "its sender leaves" },
    { last: "person", presses: "agent", stop: "the person annotates" },
  ] as const)(
    "leaves a page to the $last when a press of the $presses waits until $stop",
    ({ last, presses, stop }) =>
      Effect.gen(function* () {
        let annotating = false;
        const { host, debuggee, source, asks, later } = yield* uploadPage(last, {
          annotating: () => annotating,
        });
        const viewer = yield* connectViewer(host);
        yield* settle;
        debuggee.release();
        yield* settle;
        yield* command(host, 3, "Input.dispatchMouseEvent");
        yield* settle;
        yield* later(1_000);
        if (last === "person") host.personActed(source);

        // It waits its turn behind the first, and never gets it.
        yield* presses === "viewer"
          ? viewer(4, "Input.dispatchMouseEvent", "mousePressed")
          : command(host, 4, "Input.dispatchMouseEvent");
        yield* settle;
        if (stop === "the person annotates") annotating = true;
        else if (presses === "viewer") yield* viewerLeaves(host);
        else yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
        debuggee.release();
        yield* later(60_000);

        expect(debuggee.sent).not.toContain(4);
        expect(host.agentLedPage(source)).toBe(last === "agent");
        expect(host.personLedPage(source)).toBe(last === "person");
        expect(asks()).toBe(last === "person" ? "person" : "server");
        const { answers, dialog } = pageDialog();
        host.pageDialogOpened(source, dialog);
        expect(answers.includes("shown")).toBe(last === "person");
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { last: "agent", presses: "viewer" },
    { last: "person", presses: "viewer" },
    { last: "person", presses: "agent" },
  ] as const)(
    "leaves a page to the $last when the frame a press of the $presses goes to is gone first",
    ({ last, presses }) =>
      Effect.gen(function* () {
        const { host, debuggee, source, asks, openFrame, later } = yield* uploadPage(last, {
          answer: (method) =>
            method === "DOM.describeNode"
              ? { node: { frameId: "FRAME-target" } }
              : FRAME_LOOKUP[method],
        });
        const viewer = yield* connectViewer(host);
        yield* settle;
        debuggee.release();
        yield* openFrame("FRAME");
        // The press waits here for the app to save which of its own fields has the keyboard.
        const { promise: focusSaved, resolve: saveFocus } = Promise.withResolvers<unknown>();
        const executeJavaScript = vi.fn(() => focusSaved);
        Object.assign(source, { hostWebContents: { isDestroyed: () => false, executeJavaScript } });
        yield* presses === "viewer"
          ? viewer(3, "Input.dispatchMouseEvent", "mousePressed", { x: 1, y: 1 })
          : command(host, 3, "Input.dispatchMouseEvent");
        yield* settle;
        expect(executeJavaScript).toHaveBeenCalledOnce();

        debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME" });
        saveFocus(undefined);
        yield* later(60_000);
        expect(debuggee.sent).not.toContain(3);
        expect(host.agentLedPage(source)).toBe(last === "agent");
        expect(host.personLedPage(source)).toBe(last === "person");
        expect(asks()).toBe(last === "person" ? "person" : "server");
        const { answers, dialog } = pageDialog();
        host.pageDialogOpened(source, dialog);
        expect(answers.includes("shown")).toBe(last === "person");
      }).pipe(Effect.scoped),
  );

  it.effect("credits the agent with a press that the page gets as its frame leaves", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks, openFrame, later } = yield* uploadPage("person", {
        answer: (method, sessionId) =>
          method === "DOM.describeNode"
            ? { node: { frameId: "FRAME-target" } }
            : sessionId === undefined
              ? FRAME_LOOKUP[method]
              : undefined,
      });
      yield* openFrame("FRAME");
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.methods).toEqual(["Page.getLayoutMetrics"]);
      expect(debuggee.sessionIds).toEqual(["FRAME"]);

      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME" });
      debuggee.refuse(debuggee.sent[0]);
      yield* later(60_000);
      expect(debuggee.sent.at(-1)).toBe(3);
      expect(debuggee.sessionIds.at(-1)).toBeUndefined();
      expect(host.personLedPage(source)).toBe(false);
      expect(asks()).toBe("server");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      what: "a dead key",
      method: "Input.dispatchKeyEvent",
      params: { type: "keyDown", key: "Dead" },
    },
    { what: "a composition", method: "Input.imeSetComposition", params: { text: "e" } },
    {
      what: "a press in a frame that is gone",
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed" },
      sessionId: "GONE-FRAME",
    },
  ])("leaves an unfocused page to the person when $what cannot go there", (input) =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks } = yield* uploadPage("person", {
        answer: (method) =>
          method === "Runtime.evaluate" ? { result: { value: true } } : undefined,
      });
      const sendInputEvent = vi.fn();
      Object.assign(source, { sendInputEvent });
      yield* sendInput(host, input.method, input.params, input.sessionId);
      expect(sendInputEvent).not.toHaveBeenCalled();
      expect(debuggee.methods).toEqual([]);
      expect(host.personLedPage(source)).toBe(true);
      expect(asks()).toBe("person");
    }).pipe(Effect.scoped),
  );

  it.effect("credits the agent with a step from the first thing it sends the page", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks, openFrame, later } = yield* uploadPage("person");
      const acts: Array<string> = [];
      yield* host.acts.pipe(
        Stream.runForEach(({ by }) => Effect.sync(() => acts.push(by))),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const persons = () => {
        const { answers, dialog } = pageDialog();
        host.pageDialogOpened(source, dialog);
        host.pageDialogClosed(source);
        return [host.personLedPage(source), asks() === "person", answers.includes("shown")];
      };

      // The server refuses a wrong address, a stale element or a second file by itself.
      yield* sayAgentStep(host, true);
      yield* later(1_000);
      expect(persons()).toEqual([true, true, true]);
      yield* sayAgentStep(host, false);
      expect(persons()).toEqual([true, true, true]);

      // What the server then runs is its own, as is a script for a frame that is gone.
      yield* runScript(host);
      yield* openFrame("FRAME");
      debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME" });
      yield* sayAgentStep(host, true);
      yield* runScript(host, "FRAME");
      expect(persons()).toEqual([true, true, true]);
      expect(acts).toEqual([]);

      // The step still starts at its first script, after the person used the page meanwhile.
      host.personActed(source);
      yield* runScript(host);
      expect(persons()).toEqual([false, false, false]);
      expect(acts).toEqual(["person", "agent"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { opener: "agent", meanwhile: "the page it led there opens and the person uses it" },
    { opener: "person", meanwhile: "the step runs out of time" },
    { opener: "person", meanwhile: "the step runs out of time and the person uses the page" },
    { opener: "person", meanwhile: "a viewer acts" },
  ] as const)(
    "credits the agent with a step's script the page gets only after $meanwhile",
    ({ opener, meanwhile }) =>
      Effect.gen(function* () {
        const { host, debuggee, source, asks } = yield* uploadPage(opener, { deferFocus: true });
        yield* sayAgentStep(host, true);
        // It waits until the page counts as focused.
        yield* command(host, 3, "Runtime.evaluate");
        yield* settle;
        expect(debuggee.sent).toEqual([]);

        if (meanwhile.startsWith("the page")) debuggee.navigate();
        if (meanwhile.startsWith("the step")) yield* sayAgentStep(host, false);
        if (meanwhile === "a viewer acts") yield* acted(host, "viewer");
        if (meanwhile.includes("person")) host.windowInput(source);
        debuggee.settleFocus();
        yield* settle;

        expect(debuggee.sent).toEqual([3]);
        expect(host.agentLedPage(source)).toBe(true);
        expect(asks()).toBe("server");
        const { answers, dialog } = pageDialog();
        host.pageDialogOpened(source, dialog);
        expect(answers).not.toContain("shown");
      }).pipe(Effect.scoped),
  );

  it.effect("leaves a page to the person who takes it over during an agent's step", () =>
    Effect.gen(function* () {
      const { host, source } = yield* uploadPage("person");
      yield* agentStep(host, true);
      host.windowInput(source);
      // Such as Playwright asking again whether a button can be clicked.
      yield* runScript(host);
      yield* agentStep(host, false);
      expect(host.personLedPage(source)).toBe(true);

      yield* agentActs(host);
      expect(host.agentLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a page to the person who takes it over while a step's command waits", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks } = yield* uploadPage("person", { deferFocus: true });
      yield* sayAgentStep(host, true);
      // It waits until the page counts as focused, while the window resizes the page for the step.
      yield* command(host, 3, "Runtime.evaluate");
      yield* acted(host, "agent");
      yield* settle;
      expect(debuggee.sent).toEqual([]);
      expect(host.agentLedPage(source)).toBe(true);

      host.windowInput(source);
      debuggee.settleFocus();
      yield* settle;
      expect(debuggee.sent).toEqual([3]);
      expect(host.personLedPage(source)).toBe(true);
      expect(asks()).toBe("person");
    }).pipe(Effect.scoped),
  );

  it.effect("tells the server once a page follows whom the server said acts there", () =>
    Effect.gen(function* () {
      const { host, source } = yield* uploadPage("person");
      const heard: Array<unknown> = [];
      yield* host.events.pipe(
        Stream.map((line) => JSON.parse(new TextDecoder().decode(line)) as { type: string }),
        Stream.filter((event) => event.type === "heard"),
        Stream.runForEach((event) =>
          Effect.sync(() => heard.push([event, host.agentLedPage(source)])),
        ),
        Effect.forkScoped,
      );
      yield* settle;

      yield* acted(host, "agent", 7);
      yield* settle;
      expect(heard).toEqual([[{ type: "heard", ...key, id: 7 }, true]]);

      // It has no such page to speak of any more.
      host.detach(key);
      yield* acted(host, "agent", 8);
      yield* settle;
      expect(heard).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("does nothing that the server sent the page before this one", () =>
    Effect.gen(function* () {
      const { host, debuggee, source } = yield* uploadPage("person");
      host.detach(key);
      host.attach(key, debuggee.tab);
      debuggee.sent.length = 0;
      debuggee.resets.length = 0;
      const heard: Array<string> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line)).type),
        Stream.filter((type) => type === "heard"),
        Stream.runForEach((type) => Effect.sync(() => heard.push(type))),
        Effect.forkScoped,
      );
      const pointed: Array<unknown> = [];
      yield* host.pointers.pipe(
        Stream.runForEach((pointer) => Effect.sync(() => pointed.push(pointer))),
        Effect.forkScoped,
      );
      yield* settle;

      // Said of the page before, a step begins on none.
      yield* agentStep(host, true);
      expect(host.agentLedPage(source)).toBe(false);
      expect(debuggee.sent).toEqual([]);

      // Nor does what was said of that page end the step that waits to begin on this one.
      yield* attachToPage(host, secondPage);
      yield* Testing.sayAgentStep(host, secondPage, true);
      yield* acted(host, "viewer");
      yield* host.handleCommandLine(
        encodeCommand({ type: "pointer", ...firstPage, phase: "click", x: 1, y: 1 }),
      );
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      yield* agentStep(host, false);
      expect([heard, pointed, debuggee.resets]).toEqual([[], [], []]);
      expect(host.agentLedPage(source)).toBe(false);
      yield* Testing.runScript(host, secondPage, ANSWERED_SCRIPT);
      expect(host.agentLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("credits the agent before its step has the page run anything", () =>
    Effect.gen(function* () {
      const ledAtFocus: Array<boolean> = [];
      const { host, source } = yield* uploadPage("person", {
        refuse: (method) => {
          // A page's own focus handler runs during this, ahead of the command it is for.
          if (method === "Emulation.setFocusEmulationEnabled") {
            ledAtFocus.push(host.agentLedPage(source));
          }
          return false;
        },
      });
      // The colour scheme runs the page's own listeners too, and is no script.
      const darken = sendInput(host, "Emulation.setEmulatedMedia", { features: [] });
      yield* sayAgentStep(host, true);
      yield* darken;
      expect(ledAtFocus).toEqual([true]);
      yield* sayAgentStep(host, false);

      host.personActed(source);
      yield* darken;
      expect(host.personLedPage(source)).toBe(true);
      yield* sayAgentStep(host, true);
      yield* darken;
      expect(host.agentLedPage(source)).toBe(true);

      // A new size runs them as well, and reaches the page through the window.
      host.personActed(source);
      yield* acted(host, "agent");
      expect(host.agentLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["its server leaves", "a viewer acts"] as const)(
    "credits the agent with nothing of a step that sent the page nothing before %s",
    (end) =>
      Effect.gen(function* () {
        const { host, source } = yield* uploadPage("person");
        yield* sayAgentStep(host, true);
        yield* end === "a viewer acts"
          ? acted(host, "viewer")
          : host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
        yield* runScript(host);
        expect(host.agentLedPage(source)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("gives a person's page its file pickers back when the press it waits for is gone", () =>
    Effect.gen(function* () {
      let slow = false;
      const { host, debuggee, source, asks, later } = yield* uploadPage("person", {
        holdFileRequests: () => slow,
      });
      const viewer = yield* connectViewer(host);
      yield* settle;
      debuggee.release();
      yield* settle;

      // The page hears that the server gets its requests now, before the press may reach it.
      slow = true;
      yield* viewer(3, "Input.dispatchMouseEvent", "mousePressed");
      yield* settle;
      expect(asks()).toBe("server");
      expect(host.personLedPage(source)).toBe(true);

      yield* viewerLeaves(host);
      debuggee.settleFileRequests();
      yield* settle;
      debuggee.settleFileRequests();
      yield* later(60_000);
      expect(debuggee.sent).not.toContain(3);
      expect(asks()).toBe("person");
      expect(host.personLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { opener: "person", last: "agent" },
    { opener: "person", last: "viewer" },
    { opener: "agent", last: "person" },
    { opener: "agent", last: "viewer" },
  ] as const)(
    "leaves the $opener's page to the $last who used it last when a new guest takes its place",
    ({ opener, last }) =>
      Effect.gen(function* () {
        const { host, debuggee, source, later } = yield* uploadPage(opener);
        if (last === "agent") yield* agentActs(host);
        else if (last === "person") host.personActed(source);
        else yield* acted(host, "viewer");
        debuggee.destroy();

        yield* later(60_000);
        const next = makeDebuggee().tab.webContents;
        host.claimGuest(next, opener, key, source);
        expect(host.agentLedPage(next)).toBe(last === "agent");
        expect(host.personLedPage(next)).toBe(last === "person");

        // Another tab starts from whoever opened it.
        const other = makeDebuggee().tab.webContents;
        host.claimGuest(other, opener);
        expect(host.agentLedPage(other)).toBe(opener === "agent");
      }).pipe(Effect.scoped),
  );

  it.effect.each(["new page", "late answer"] as const)(
    "leaves the agent the page it uses since a viewer's press, which ends in a %s",
    (ending) =>
      Effect.gen(function* () {
        const { host, debuggee, source, later } = yield* uploadPage("person");
        Object.assign(source, { focusedFrame: {} });
        const viewer = yield* connectViewer(host);
        yield* viewer(3, "Input.dispatchKeyEvent", "keyDown");
        yield* settle;
        expect(debuggee.sent).toContain(3);
        yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));

        yield* later(1_000);
        yield* agentStep(host, true);
        yield* later(1_000);
        if (ending === "new page") debuggee.navigate();
        else debuggee.release();
        yield* settle;
        expect(host.agentLedPage(source)).toBe(true);
        const { answers, dialog } = pageDialog();
        host.pageDialogOpened(source, dialog);
        expect(answers).not.toContain("shown");
      }).pipe(Effect.scoped),
  );

  it.effect("ends the agent's step at a viewer's press that had to wait for the page", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, later } = yield* uploadPage("person");
      const viewer = yield* connectViewer(host);
      yield* settle;
      debuggee.release();
      yield* settle;
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* viewer(4, "Input.dispatchMouseEvent", "mousePressed");
      yield* settle;
      expect(debuggee.sent.at(-1)).toBe(3);

      yield* later(1_000);
      yield* agentStep(host, true);
      expect(host.agentLedPage(source)).toBe(true);
      yield* later(1_000);
      debuggee.release();
      yield* settle;
      expect(debuggee.sent.at(-1)).toBe(4);
      yield* later(1_000);
      yield* agentStep(host, false);
      expect(host.agentLedPage(source)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("takes no late press of the agent's for the person's", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, later } = yield* uploadPage("person");
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      yield* later(10_000);
      host.personActed(source);
      yield* later(1_000);
      yield* agentActs(host);

      // The page tells of the press only as it answers it, once the agent leads again.
      yield* later(60_000);
      debuggee.release();
      yield* settle;
      host.pageInput(source);
      expect(host.agentLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["an agent", "someone on another device"] as const)(
    "takes a page's late word of a press for one that %s sent it, whatever the person did since",
    (sender) =>
      Effect.gen(function* () {
        const { frame } = makeFrame();
        const { host, debuggee, source, later } = yield* uploadPage("person", { frames: [frame] });
        expect(host.mayBeRelayed(source, frame)).toBe(false);
        if (sender === "an agent") {
          yield* command(host, 3, "Input.dispatchMouseEvent");
        } else {
          const viewer = yield* connectViewer(host);
          yield* settle;
          debuggee.release();
          yield* settle;
          yield* viewer(3, "Input.dispatchMouseEvent", "mousePressed");
        }
        yield* settle;
        expect(debuggee.sent.at(-1)).toBe(3);

        // Reloading takes the page over, yet the busy page still holds the press.
        yield* later(60_000);
        host.personActed(source);
        expect(host.personLedPage(source)).toBe(true);
        expect(host.mayBeRelayed(source, frame)).toBe(true);

        // Chromium tells of what the press did just after the page answers it.
        debuggee.release();
        yield* settle;
        yield* later(5_000);
        expect(host.mayBeRelayed(source, frame)).toBe(true);
        yield* later(1);
        expect(host.mayBeRelayed(source, frame)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["lost its answer", "still awaits its answer"] as const)(
    "takes a press for the person's in each document but the busy one while a relayed press %s",
    (state) =>
      Effect.gen(function* () {
        const page = makeFrame();
        const pressed = makeFrame();
        const sibling = makeFrame();
        const { host, debuggee, source, later } = yield* uploadPage("agent", {
          answer: (method) => FRAME_LOOKUP[method],
          frames: [page.frame, pressed.frame, sibling.frame],
        });
        debuggee.emit("Target.attachedToTarget", {
          sessionId: "FRAME-SESSION",
          targetInfo: { targetId: "FRAME", type: "iframe" },
        });
        yield* command(host, 3, "Input.dispatchMouseEvent");
        yield* settle;
        expect(debuggee.sessionIds.at(-1)).toBe("FRAME-SESSION");
        // A sibling that hangs never held the press; the frame that took it may never let it go.
        const [idle, busy] = state === "lost its answer" ? [pressed, sibling] : [sibling, pressed];
        if (state === "lost its answer") debuggee.refuse(3);
        page.finish();
        idle.finish();
        yield* later(1_000);
        // Electron tells of a menu just after a frame is done with the press.
        expect(host.mayBeRelayed(source, page.frame)).toBe(true);

        yield* later(5_001);
        expect(host.mayBeRelayed(source, page.frame)).toBe(false);
        expect(host.mayBeRelayed(source, idle.frame)).toBe(false);
        expect(host.mayBeRelayed(source, busy.frame)).toBe(true);
        // Electron names no frame for a menu whose frame left since.
        expect(host.mayBeRelayed(source, null)).toBe(true);
        // What handles the press can add a frame that takes the rest of it, on the same thread.
        const added = makeFrame(busy.frame.processId);
        expect(host.mayBeRelayed(source, added.frame)).toBe(true);
        expect(host.mayBeRelayed(source, makeFrame().frame)).toBe(false);
        expect(host.personLedPage(source)).toBe(false);
        host.pageInput(source);
        expect(host.personLedPage(source)).toBe(true);

        busy.finish();
        if (state === "still awaits its answer") debuggee.release();
        yield* settle;
        yield* later(5_000);
        expect(host.mayBeRelayed(source, added.frame)).toBe(true);
        yield* later(1);
        expect(host.mayBeRelayed(source, added.frame)).toBe(false);
        expect(host.mayBeRelayed(source, busy.frame)).toBe(false);
        expect(host.mayBeRelayed(source, null)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.each(
    (["its connection", "the page's debugger"] as const).flatMap((lost) =>
      (["finish", "crash", "leave"] as const).map((ending) => [lost, ending] as const),
    ),
  )(
    "holds a press that lost its answer with %s for a relayed one until its frame can %s",
    ([lost, ending]) =>
      Effect.gen(function* () {
        const page = makeFrame();
        const busy = makeFrame();
        const { host, debuggee, source, later } = yield* uploadPage("person", {
          answer: (method) => FRAME_LOOKUP[method],
          frames: [page.frame, busy.frame],
        });
        debuggee.emit("Target.attachedToTarget", {
          sessionId: "FRAME-SESSION",
          targetInfo: { targetId: "FRAME", type: "iframe" },
        });
        yield* command(host, 3, "Input.dispatchMouseEvent");
        yield* settle;
        expect(debuggee.sessionIds.at(-1)).toBe("FRAME-SESSION");

        if (lost === "its connection") {
          yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
          debuggee.emit("Target.detachedFromTarget", { sessionId: "FRAME-SESSION" });
        } else {
          debuggee.refuse(3);
        }
        page.finish();
        yield* settle;

        // What the press does is still the agent's, until someone takes the page over.
        yield* later(60_000);
        expect(host.agentLedPage(source)).toBe(true);
        host.personActed(source);
        expect(host.agentLedPage(source)).toBe(false);
        yield* later(60_000);
        expect(host.mayBeRelayed(source, busy.frame)).toBe(true);

        busy[ending]();
        yield* settle;
        if (ending === "finish") {
          // Electron tells of the menu just after the frame is done with the press.
          expect(host.mayBeRelayed(source, busy.frame)).toBe(true);
          yield* later(5_001);
        }
        expect(host.mayBeRelayed(source, busy.frame)).toBe(false);
        expect(host.personLedPage(source)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect("types past the app's own field when the page loses focus while the text waits", () =>
    Effect.gen(function* () {
      let slow = false;
      const { host, debuggee, source } = yield* uploadPage("person", {
        holdFileRequests: () => slow,
        answer: (method) =>
          method === "Runtime.evaluate" ? { result: { value: true } } : undefined,
      });
      const insertText = vi.fn(async () => {});
      Object.assign(source, { focusedFrame: {}, insertText });
      slow = true;
      yield* sendInput(host, "Input.insertText", { text: "note" });
      expect(insertText).not.toHaveBeenCalled();
      // The person goes to the app's composer; keys sent over the debugger would follow them there.
      Object.assign(source, { focusedFrame: null });
      debuggee.settleFileRequests();
      yield* settle;
      expect(insertText).toHaveBeenCalledExactlyOnceWith("note");
      expect(debuggee.methods).not.toContain("Input.insertText");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the page with the person who took it over while the agent's press waited", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "agent");
      host.attach(key, debuggee.tab);
      const takeOver = Effect.sync(() => {
        now.mockReturnValue(performance.now() + 1_000);
        host.personActed(source);
        now.mockReturnValue(performance.now() + 1_000);
      });

      // Neither the press's late answer nor the page it led to gives the agent the lead again.
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      expect(host.agentLedPage(source)).toBe(true);
      yield* takeOver;
      debuggee.release();
      yield* settle;
      expect(host.agentLedPage(source)).toBe(false);
      expect(host.personLedPage(source)).toBe(true);

      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* settle;
      yield* takeOver;
      debuggee.navigate();
      expect(host.agentLedPage(source)).toBe(false);
      expect(host.personLedPage(source)).toBe(true);

      // A press that reaches the page only after that is the agent acting again.
      debuggee.release();
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* command(host, 4, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3]);
      yield* takeOver;
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([1, 2, 3, 4]);
      expect(host.agentLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("credits whoever acted last with a page that keeps the person's focus", () =>
    Effect.gen(function* () {
      const { host, source, later } = yield* uploadPage("person");
      Object.assign(source, { focusedFrame: {} });
      const asked = () => {
        const { answers, dialog } = pageDialog();
        host.pageDialogOpened(source, dialog);
        host.pageDialogClosed(source);
        return answers;
      };
      host.windowInput(source);
      expect(asked()).toEqual(["shown"]);

      // The agent runs a script in the page they left open.
      yield* later(1_000);
      yield* agentStep(host, true);
      expect(host.agentLedPage(source)).toBe(true);
      expect(host.personLedPage(source)).toBe(false);
      expect(asked()).toEqual(["cancelled"]);

      // They come back to it while the script runs.
      yield* later(1_000);
      host.windowInput(source);
      expect(host.agentLedPage(source)).toBe(false);
      expect(host.personLedPage(source)).toBe(true);
      expect(asked()).toEqual(["shown"]);
    }).pipe(Effect.scoped),
  );

  it.effect("credits the person who uses an agent's tab from its controls at once", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "agent");
      host.attach(key, debuggee.tab);
      yield* agentActs(host);
      expect(host.agentLedPage(source)).toBe(true);

      host.personActed(source);
      expect(host.agentLedPage(source)).toBe(false);
      expect(host.personLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["agent", "person"] as const)(
    "leaves the %s's page with the person who took it over while the server uses it",
    (opener) =>
      Effect.gen(function* () {
        const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee();
        const source = debuggee.tab.webContents;
        host.claimGuest(source, opener);
        host.attach(key, debuggee.tab);
        yield* agentStep(host, true);
        expect(host.agentLedPage(source)).toBe(true);

        now.mockReturnValue(1_001_000);
        host.personActed(source);
        // The server reads titles and sizes and loads pages with these, whoever uses the page.
        for (const method of ["Runtime.evaluate", "Runtime.callFunctionOn", "Page.navigate"]) {
          now.mockReturnValue(performance.now() + 1_000);
          yield* command(host, 1, method);
          expect(host.agentLedPage(source), method).toBe(false);
          expect(host.personLedPage(source), method).toBe(true);
        }
        // The step they interrupted ends only now.
        yield* agentStep(host, false);
        expect(host.agentLedPage(source)).toBe(false);
        expect(host.personLedPage(source)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect("credits the agent with a person's page until someone else uses it", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      const later = (ms: number) => now.mockReturnValue(performance.now() + ms);
      const agents = () => [host.agentLedPage(source), !host.personLedPage(source)];
      host.claimGuest(source, "person");
      host.attach(key, debuggee.tab);

      yield* agentStep(host, true);
      later(60_000);
      expect(agents()).toEqual([true, true]);
      yield* agentStep(host, false);
      later(60_000);
      expect(agents()).toEqual([true, true]);

      // A script gives the page no input, so a press while one runs is the person's.
      yield* agentStep(host, true);
      later(100);
      host.pageInput(source);
      expect(agents()).toEqual([false, false]);
      yield* agentStep(host, false);
      expect(agents()).toEqual([false, false]);

      // What the agent started goes on without its server.
      yield* agentStep(host, true);
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      later(60_000);
      expect(agents()).toEqual([true, true]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["agent", "person"] as const)(
    "credits the viewer who leaves the %s's page, whatever the agent still waits for",
    (opener) =>
      Effect.gen(function* () {
        const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee();
        const source = debuggee.tab.webContents;
        host.claimGuest(source, opener);
        host.attach(key, debuggee.tab);
        yield* agentStep(host, true);
        yield* command(host, 1, "Input.dispatchMouseEvent");
        yield* settle;
        expect(host.agentLedPage(source)).toBe(true);

        now.mockReturnValue(1_010_000);
        yield* acted(host, "viewer");
        expect(host.agentLedPage(source)).toBe(false);
        // The viewer is no person at this window, who could choose where to save it.
        expect(host.personLedPage(source)).toBe(false);
        debuggee.release();
        yield* settle;
        yield* agentStep(host, false);
        expect(host.agentLedPage(source)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("tells a relayed key from the person's only while it is typed", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      let lookups = 0;
      const debuggee = makeDebuggee({
        // The page says where its focus is, then stays busy with the key.
        answer: (method) =>
          method === "Runtime.evaluate" && ++lookups === 1
            ? { result: { value: true } }
            : undefined,
      });
      const heard: Array<boolean> = [];
      const source = Object.assign(debuggee.tab.webContents, {
        focusedFrame: null,
        sendInputEvent: () => void heard.push(host.keyRelayed(source)),
      });
      host.attach(key, debuggee.tab);
      expect(host.keyRelayed(source)).toBe(false);

      yield* sendInput(host, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "r" });
      expect(heard).toEqual([true]);
      expect(debuggee.methods).toEqual(["Runtime.evaluate"]);
      expect(host.keyRelayed(source)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "tells a relayed press or release from the person's once, until the page answers it",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDrawnHost;
        const debuggee = makeDebuggee();
        const source = debuggee.tab.webContents;
        host.attach(key, debuggee.tab);
        const mouse = (params: Record<string, unknown>) =>
          sendInput(host, "Input.dispatchMouseEvent", params);
        const touch = (...fingers: ReadonlyArray<number>) =>
          sendInput(host, "Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: fingers.map((x) => ({ x, y: 1 })),
          });
        const answered = Effect.andThen(
          Effect.sync(() => debuggee.release()),
          settle,
        );
        const relayed = (type: DesktopBrowserHost.HeardInput["type"], button?: string) =>
          host.takeRelayedInput(source, { type, button });
        expect(relayed("mouseDown", "back")).toBe(false);

        yield* mouse({ type: "mousePressed", button: "back" });
        expect(relayed("mouseUp", "back")).toBe(false);
        expect(relayed("mouseDown", "left")).toBe(false);
        expect(relayed("mouseDown", "back")).toBe(true);
        // The person presses it too, while the page is still busy with the agent's press.
        expect(relayed("mouseDown", "back")).toBe(false);
        yield* answered;
        yield* mouse({ type: "mouseReleased", button: "back" });
        expect(relayed("mouseDown", "back")).toBe(false);
        expect(relayed("mouseUp", "back")).toBe(true);
        yield* answered;
        yield* mouse({ type: "mousePressed", button: "left" });
        yield* answered;
        expect(relayed("mouseDown", "left")).toBe(false);

        // Chromium takes a press that names no button for one of none.
        yield* mouse({ type: "mousePressed" });
        expect(relayed("mouseDown", "none")).toBe(true);
        yield* answered;

        // The window hears of each finger.
        yield* touch(1, 2);
        expect([1, 2, 3].map(() => relayed("touchStart"))).toEqual([true, true, false]);
        yield* answered;
        yield* touch(1);
        yield* answered;
        expect(relayed("touchStart")).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("hands a page to the person who presses in it right after the agent did", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, asks } = yield* uploadPage("person");
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([1]);
      expect(host.agentLedPage(source)).toBe(true);

      host.windowInput(source);
      expect(host.personLedPage(source)).toBe(true);
      expect(asks()).toBe("person");
      // The page answers the agent's press only now, which changes nothing.
      debuggee.release();
      yield* settle;
      expect(host.personLedPage(source)).toBe(true);
      expect(asks()).toBe("person");
    }).pipe(Effect.scoped),
  );

  it.effect("shows a page's dialog to the person only when the page follows them", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const agents = makeDebuggee();
      const persons = makeDebuggee();
      host.claimGuest(agents.tab.webContents, "agent");
      host.attach(key, agents.tab);
      host.claimGuest(persons.tab.webContents, "person");
      host.attach({ ...key, tabId: "persons" }, persons.tab);

      const asked = pageDialog();
      host.pageDialogOpened(persons.tab.webContents, asked.dialog);
      expect(asked.answers).toEqual(["shown"]);

      // No agent is connected to answer it.
      const unattended = pageDialog();
      host.pageDialogOpened(agents.tab.webContents, unattended.dialog);
      expect(unattended.answers).toEqual(["cancelled"]);

      // Connected, but not yet far enough to hear of the dialog.
      for (const connects of [command(host, 1, "DOM.getDocument"), attachToPage(host)]) {
        yield* connects;
        agents.emit("Page.javascriptDialogOpening", { type: "alert" });
        const unheard = pageDialog();
        host.pageDialogOpened(agents.tab.webContents, unheard.dialog);
        expect(unheard.answers).toEqual(["cancelled"]);
        agents.emit("Page.javascriptDialogClosed", { result: false });
      }
      yield* listenToPage(host);
      const unreported = pageDialog();
      host.pageDialogOpened(agents.tab.webContents, unreported.dialog);
      expect(unreported.answers).toEqual(["cancelled"]);

      host.personActed(agents.tab.webContents);
      const takenOver = pageDialog();
      host.pageDialogOpened(agents.tab.webContents, takenOver.dialog);
      expect(takenOver.answers).toEqual(["shown"]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a dialog in an agent's page to the agent until it cannot answer", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "agent");
      host.attach(key, debuggee.tab);
      yield* listenToPage(host);
      const open = Effect.gen(function* () {
        now.mockReturnValue(performance.now() + 60_000);
        // The last press is over, so this one gets its turn.
        debuggee.release();
        yield* settle;
        yield* command(host, 1, "Input.dispatchMouseEvent");
        yield* settle;
        debuggee.emit("Page.javascriptDialogOpening", { type: "confirm" });
        const held = pageDialog();
        host.pageDialogOpened(source, held.dialog);
        expect(held.answers).toEqual([]);
        return held.answers;
      });

      // The agent answers it, so nothing is left for anyone else to answer.
      const answered = yield* open;
      debuggee.emit("Page.javascriptDialogClosed", { result: true });
      host.pageDialogClosed(source);
      host.personActed(source);
      expect(answered).toEqual([]);

      // The person presses in the page that the dialog holds.
      const pressed = yield* open;
      host.windowInput(source);
      expect(pressed).toEqual(["shown"]);
      debuggee.emit("Page.javascriptDialogClosed", { result: true });

      // A reload would wait for the answer forever.
      const reloaded = yield* open;
      host.personActed(source);
      expect(reloaded).toEqual(["cancelled"]);
      debuggee.emit("Page.javascriptDialogClosed", { result: false });

      const released = yield* open;
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      expect(released).toEqual(["cancelled"]);
      debuggee.emit("Page.javascriptDialogClosed", { result: false });

      yield* listenToPage(host);
      const detached = yield* open;
      host.detach(key);
      expect(detached).toEqual(["cancelled"]);
    }).pipe(Effect.scoped),
  );

  /** An agent's page whose server hears its dialogs, and what the server is told of them. */
  const dialogsPage = (opener: DesktopBrowserHost.GuestOpener) =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, opener, key);
      host.attach(key, debuggee.tab);
      /** Ids of the dialogs the server heard open. */
      const reported: Array<string | undefined> = [];
      /** What the server was told of whether a person answers in the tab. */
      const persons: Array<boolean> = [];
      let closed = 0;
      const errors = yield* Queue.unbounded<string | undefined>();
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) => {
          if (event.type === "personAnswers") persons.push(event.active);
          if (event.type !== "cdp") return Effect.void;
          const { id, method, params } = decodeCdpMessage(event.message);
          if (method === "Page.javascriptDialogOpening") reported.push(params?.dialogId);
          if (method === "Page.javascriptDialogClosed") closed += 1;
          return id === ANSWER_ID
            ? Queue.offer(errors, decodeCdpError(event.message).error?.message)
            : Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* listenToPage(host);
      const later = (ms: number) => now.mockReturnValue(performance.now() + ms);
      return {
        host,
        debuggee,
        source,
        persons,
        later,
        closed: () => closed,
        /** Opens a dialog long after anything else happened. */
        open: Effect.gen(function* () {
          later(60_000);
          debuggee.emit("Page.javascriptDialogOpening", { type: "confirm" });
          const { answers, dialog } = pageDialog();
          host.pageDialogOpened(source, dialog);
          yield* settle;
          return { answers, id: reported.at(-1)! };
        }),
        /** Answers as the server does; returns why it was refused, if it was. */
        answer: (params: Partial<DesktopDialogAnswer>, page = firstPage) =>
          Effect.andThen(
            host.handleCommandLine(
              encodeCommand({
                type: "cdp",
                ...page,
                message: encodeJson({
                  id: ANSWER_ID,
                  method: "Page.handleJavaScriptDialog",
                  params: { accept: true, ...params },
                  sessionId: "t3-preview-page",
                }),
              }),
            ),
            Queue.take(errors),
          ),
      };
    });
  const ANSWER_ID = 99;

  it.effect("keeps the agent from a dialog a person was asked about until it closes", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, persons, later, open, answer } = yield* dialogsPage("agent");
      const { answers, id } = yield* open;
      expect(persons).toEqual([]);
      host.windowInput(source);
      yield* settle;
      expect(answers).toEqual(["shown"]);
      expect(persons).toEqual([true]);

      // Neither a viewer who came and went nor a press in the held page leaves it to the agent.
      later(1_000);
      yield* acted(host, "viewer");
      host.windowInput(source);
      host.personActed(source);
      for (const agent of [{ dialogId: id, viewer: false }, {}]) {
        expect(yield* answer(agent)).toBe("A person answers this dialog.");
      }
      expect(debuggee.dialogAnswers).toEqual([]);
      expect(answers).toEqual(["shown"]);

      // A viewer still can, however often the agent was refused, and the box here goes away.
      expect(yield* answer({ dialogId: id, viewer: true, promptText: "Alice" })).toBeUndefined();
      expect(debuggee.dialogAnswers).toEqual([{ accept: true, promptText: "Alice" }]);
      expect(answers).toEqual(["shown", "withdrawn"]);
      expect(host.agentLedPage(source)).toBe(false);

      // The next one of the same page is the agent's again once the agent acts there.
      later(1_000);
      yield* agentActs(host);
      const next = yield* open;
      expect(yield* answer({ dialogId: next.id, viewer: false })).toBeUndefined();
      expect(next.answers).toEqual([]);
      expect(persons).toEqual([true, false]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes an answer for the dialog it was meant for only", () =>
    Effect.gen(function* () {
      const { debuggee, open, answer } = yield* dialogsPage("agent");
      const first = yield* open;
      expect(yield* answer({ dialogId: first.id, viewer: false })).toBeUndefined();
      const second = yield* open;
      expect(second.id).not.toBe(first.id);
      for (const late of [{ viewer: true }, { viewer: false }]) {
        const refused = yield* answer({ dialogId: first.id, ...late });
        expect(refused).toBe("This dialog is no longer open.");
      }
      expect(debuggee.dialogAnswers).toHaveLength(1);

      // Playwright dismisses one that nothing listens for, and names none.
      expect(yield* answer({ accept: false })).toBeUndefined();
      expect(debuggee.dialogAnswers.at(-1)).toEqual({ accept: false });
      expect(yield* answer({})).toBe("This dialog is no longer open.");
    }).pipe(Effect.scoped),
  );

  it.effect("asks a person what a viewer's key opened before their picture started", () =>
    Effect.gen(function* () {
      const { host, source, persons, later, open, answer } = yield* dialogsPage("agent");
      Object.assign(source, { focusedFrame: {} });
      const viewer = yield* connectViewer(host);
      yield* viewer(3, "Input.dispatchKeyEvent", "rawKeyDown", { key: "Enter" });
      yield* settle;
      expect(host.agentLedPage(source)).toBe(false);
      const { answers, id } = yield* open;
      expect(answers).toEqual(["shown"]);
      expect(persons).toEqual([true]);
      expect(yield* answer({ dialogId: id, viewer: false })).toBe("A person answers this dialog.");
      expect(yield* answer({ dialogId: id, viewer: true })).toBeUndefined();

      // The same key from the agent leaves the next one to the agent.
      later(1_000);
      yield* command(host, 4, "Input.dispatchKeyEvent");
      yield* settle;
      const next = yield* open;
      expect(next.answers).toEqual([]);
      expect(yield* answer({ dialogId: next.id, viewer: false })).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("credits no agent's step with the picture of a recording", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      const source = debuggee.tab.webContents;
      host.claimGuest(source, "person", key);
      host.attach(key, debuggee.tab);
      yield* Testing.relay(host, firstPage, {
        id: 1,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST" },
      });
      yield* settle;

      // The server asked for the step, and may still refuse it.
      yield* sayAgentStep(host, true);
      for (const method of ["Page.startScreencast", "Page.stopScreencast"]) {
        yield* Testing.relay(host, firstPage, { id: 2, method, sessionId: "t3-preview-page-1" });
        yield* settle;
        expect(host.agentLedPage(source), method).toBe(false);
      }
      expect(debuggee.screencastCommands).toHaveLength(2);
      yield* runScript(host);
      expect(host.agentLedPage(source)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("credits what the page does next to whoever answered its dialog", () =>
    Effect.gen(function* () {
      const { host, source, later, open, answer } = yield* dialogsPage("person");
      const agents = () => [host.agentLedPage(source), !host.personLedPage(source)];
      yield* agentStep(host, true);
      const agent = yield* open;
      yield* acted(host, "viewer");
      expect(host.agentLedPage(source)).toBe(false);
      expect(yield* answer({ dialogId: agent.id, viewer: false })).toBeUndefined();
      expect(agents()).toEqual([true, true]);

      later(1_000);
      yield* agentStep(host, true);
      const viewer = yield* open;
      expect(yield* answer({ dialogId: viewer.id, viewer: true })).toBeUndefined();
      expect(host.agentLedPage(source)).toBe(false);
      yield* agentStep(host, false);
      expect(host.agentLedPage(source)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the box a person reads open when the agent or its server goes", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, open } = yield* dialogsPage("person");
      const { answers } = yield* open;
      expect(answers).toEqual(["shown"]);
      yield* host.handleCommandLine(encodeCommand({ type: "release", ...firstPage }));
      host.detach(key);
      expect(answers).toEqual(["shown"]);

      // DevTools held the debugger meanwhile, so only the page itself says that it closed.
      host.pageDialogClosed(source);
      host.attach(key, debuggee.tab);
      yield* listenToPage(host, secondPage);
      host.windowInput(source);
      expect(answers).toEqual(["shown"]);
    }).pipe(Effect.scoped),
  );

  it.effect("tells the server while a person is asked, whoever holds the page's debugger", () =>
    Effect.gen(function* () {
      const { host, debuggee, source, persons, later, open, answer } = yield* dialogsPage("person");
      /** What the server was told since the last time. */
      const told = Effect.map(settle, () => persons.splice(0));
      const { id } = yield* open;
      expect(yield* told).toEqual([true]);
      // DevTools takes the debugger, and the box stays open.
      host.detach(key);
      expect(yield* told).toEqual([]);
      host.pageDialogAnswered(source, true);
      expect(yield* told).toEqual([false]);

      const ends: ReadonlyArray<() => void> = [
        () => host.pageDialogAnswered(source, true),
        () => host.pageDialogClosed(source),
        debuggee.destroy,
      ];
      for (const end of ends) {
        yield* open;
        expect(yield* told).toEqual([true]);
        end();
        expect(yield* told).toEqual([false]);
      }

      // Electron answers a prompt() itself, while the page still opens it.
      const unboxed = {
        ...pageDialog().dialog,
        show: () => host.pageDialogAnswered(source, false),
      };
      host.pageDialogOpened(source, unboxed);
      expect(yield* told).toEqual([true, false]);

      // A click in the box ends it for a viewer before the debugger says that it closed, and what
      // the page does next follows the person, whatever the agent does meanwhile.
      host.attach(key, debuggee.tab);
      yield* listenToPage(host, secondPage);
      const boxed = yield* open;
      expect(boxed.id).not.toBe(id);
      later(1_000);
      yield* agentStep(host, true, secondPage);
      expect(host.agentLedPage(source)).toBe(true);
      host.pageDialogAnswered(source, true);
      expect(host.agentLedPage(source)).toBe(false);
      expect(yield* answer({ dialogId: boxed.id, viewer: true }, secondPage)).toBe(
        "This dialog is no longer open.",
      );
      expect(debuggee.dialogAnswers).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("tells a server that comes later of a question a person still reads", () =>
    Effect.gen(function* () {
      const { host, source, open } = yield* dialogsPage("person");
      yield* open;
      host.detach(key);
      const heard = Effect.scoped(
        Effect.gen(function* () {
          const events: Array<DesktopBrowserEvent> = [];
          yield* host.events.pipe(
            Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
            Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
            Effect.forkScoped,
          );
          yield* settle;
          return events;
        }),
      );
      expect(yield* heard).toEqual([{ type: "personAnswers", ...key, active: true }]);

      // The tab's new guest asks too, so the end of the old one's question ends nothing.
      const next = makeDebuggee();
      host.claimGuest(next.tab.webContents, "person", key);
      host.pageDialogOpened(next.tab.webContents, pageDialog().dialog);
      host.pageDialogClosed(source);
      expect(yield* heard).toEqual([{ type: "personAnswers", ...key, active: true }]);
    }).pipe(Effect.scoped),
  );

  it.effect("knows which tab a question belongs to that came before the tab claimed its page", () =>
    Effect.gen(function* () {
      const { host, persons } = yield* dialogsPage("person");
      const guest = makeDebuggee().tab.webContents;
      host.pageDialogOpened(guest, pageDialog().dialog);
      yield* settle;
      expect(persons).toEqual([]);
      host.claimGuest(guest, "person", key);
      yield* settle;
      expect(persons).toEqual([true]);
    }).pipe(Effect.scoped),
  );

  it.effect("tells the server that a dialog went with its page, which the debugger does not", () =>
    Effect.gen(function* () {
      const { host, source, closed, open, answer } = yield* dialogsPage("agent");
      const { id } = yield* open;
      host.pageDialogClosed(source);
      yield* settle;
      expect(closed()).toBe(1);
      expect(yield* answer({ dialogId: id, viewer: false })).toBe("This dialog is no longer open.");
      host.pageDialogClosed(source);
      yield* settle;
      expect(closed()).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["agent", "person"] as const)(
    "tells of a new page of the agent's in the %s's tab, however late it comes, and not of others",
    (opener) =>
      Effect.gen(function* () {
        const { host, debuggee, source, later } = yield* uploadPage(opener);
        const acts: Array<string> = [];
        yield* host.acts.pipe(
          Stream.runForEach(({ by, newPage }) =>
            Effect.sync(() => void acts.push(newPage ? `${by}'s new page` : by)),
          ),
          Effect.forkScoped,
        );
        yield* settle;
        yield* agentActs(host);
        yield* later(60_000);
        acts.length = 0;
        // DevTools can take the debugger while the page is on its way.
        host.detach(key);
        debuggee.navigate();
        yield* settle;
        expect(acts).toEqual(["agent's new page"]);
        expect(host.agentLedPage(source)).toBe(true);

        host.personActed(source);
        debuggee.navigate();
        yield* settle;
        expect(acts).toEqual(["agent's new page", "person"]);
        expect(host.personLedPage(source)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["agent", "person"] as const)(
    "remembers who used the %s's guest while its debugger is away",
    (opener) =>
      Effect.gen(function* () {
        const { host, debuggee, source, later } = yield* uploadPage(opener);
        yield* agentStep(host, true);

        // DevTools takes the debugger, so the step's end finds no tab, and the person presses in the
        // page meanwhile.
        host.detach(key);
        yield* agentStep(host, false);
        yield* later(60_000);
        expect(host.agentLedPage(source)).toBe(true);
        expect(host.personLedPage(source)).toBe(false);
        host.pageInput(source);
        expect(host.personLedPage(source)).toBe(true);

        host.attach(key, debuggee.tab);
        expect(host.personLedPage(source)).toBe(true);
        yield* agentActs(host, secondPage);
        expect(host.personLedPage(source)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("credits the agent with what its own tab does until a person acts there", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* makeDrawnHost;
      const agents = makeDebuggee();
      const persons = makeDebuggee();
      host.claimGuest(agents.tab.webContents, "agent");
      host.attach(key, agents.tab);
      host.claimGuest(persons.tab.webContents, "person");
      host.attach({ ...key, tabId: "persons" }, persons.tab);

      expect(host.agentLedPage(agents.tab.webContents)).toBe(true);
      expect(host.agentLedPage(persons.tab.webContents)).toBe(false);
      yield* agentActs(host);
      now.mockReturnValue(1_600_000);
      expect(host.agentLedPage(agents.tab.webContents)).toBe(true);
      host.pageInput(agents.tab.webContents);
      expect(host.agentLedPage(agents.tab.webContents)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("stops crediting the agent once a person acts through a viewer", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      const source = Object.assign(debuggee.tab.webContents, { focusedFrame: {} });
      host.attach(key, debuggee.tab);
      const viewer = yield* connectViewer(host);
      const led = () => host.agentLedPage(source);
      const answered = Effect.andThen(settle, Effect.sync(debuggee.release));

      yield* command(host, 3, "DOM.getDocument");
      yield* answered;
      expect(led()).toBe(false);

      for (const [method, type] of [
        ["Input.dispatchKeyEvent", "rawKeyDown"],
        ["Input.dispatchMouseEvent", "mousePressed"],
        ["Input.dispatchTouchEvent", "touchStart"],
      ] as const) {
        now.mockReturnValue(performance.now() + 1_000);
        yield* agentActs(host);
        expect(led()).toBe(true);
        // The viewer's pointer only passes over the page the agent drives.
        yield* viewer(5, "Input.dispatchMouseEvent", "mouseMoved");
        yield* answered;
        yield* viewer(6, "Input.dispatchMouseEvent", "mouseWheel");
        yield* answered;
        expect(led()).toBe(true);
        yield* viewer(7, method, type);
        yield* answered;
        expect(debuggee.sent.at(-1)).toBe(7);
        expect(led()).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the page with a viewer when it answers a key the agent sent before", () =>
    Effect.gen(function* () {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      const source = Object.assign(debuggee.tab.webContents, { focusedFrame: {} });
      host.claimGuest(source, "agent");
      host.attach(key, debuggee.tab);
      const viewer = yield* connectViewer(host);
      // The stream starts only now; left unanswered, it would take the key's answer below.
      yield* settle;
      debuggee.release();
      yield* settle;

      now.mockReturnValue(1_060_000);
      yield* command(host, 3, "Input.dispatchKeyEvent");
      yield* settle;
      expect(host.agentLedPage(source)).toBe(true);
      now.mockReturnValue(1_061_000);
      yield* viewer(4, "Input.dispatchKeyEvent", "rawKeyDown");
      yield* settle;
      expect(host.agentLedPage(source)).toBe(false);

      now.mockReturnValue(1_062_000);
      expect(debuggee.sent.slice(-2)).toEqual([3, 4]);
      debuggee.releaseFirst();
      yield* settle;
      expect(host.agentLedPage(source)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("relays no input to a guest while the person at its window annotates it", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee();
      let annotating = true;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating });
      const refusals: Array<number> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { id } = decodeCdpMessage(event.message);
            const { error } = decodeCdpError(event.message);
            if (id !== undefined && error?.message.includes("annotat")) refusals.push(id);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const raw = (message: Record<string, unknown>) =>
        host.handleCommandLine(
          encodeCommand({ type: "cdp", ...firstPage, message: encodeJson(message) }),
        );
      yield* raw({ id: 1, method: "Target.attachToTarget", params: { targetId: "GUEST" } });
      yield* settle;

      // A viewer's own session and the page's, as a person and an agent send them.
      yield* raw({
        id: 10,
        method: "Input.dispatchKeyEvent",
        params: { id: 10, type: "rawKeyDown" },
        sessionId: "t3-preview-page-1",
      });
      yield* command(host, 11, "Input.insertText");
      yield* command(host, 12, "Input.dispatchKeyEvent");
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      expect(refusals).toEqual([10, 11, 12]);

      // The page stays readable meanwhile, and input resumes once the annotation ends.
      yield* command(host, 20, "DOM.getDocument");
      yield* settle;
      expect(debuggee.methods).toEqual(["DOM.getDocument"]);
      annotating = false;
      yield* command(host, 21, "Input.insertText");
      yield* settle;
      expect(debuggee.methods).toHaveLength(2);
      expect(refusals).toEqual([10, 11, 12]);
    }).pipe(Effect.scoped),
  );

  it.effect("relays no input that was still waiting when the annotation started", () =>
    Effect.gen(function* () {
      const host = yield* DesktopBrowserHost.make;
      const debuggee = makeDebuggee({ deferFocus: true });
      let annotating = false;
      host.attach(key, { ...debuggee.tab, annotating: () => annotating });
      const refusals: Array<number> = [];
      yield* host.events.pipe(
        Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type !== "cdp") return;
            const { id } = decodeCdpMessage(event.message);
            const { error } = decodeCdpError(event.message);
            if (id !== undefined && error?.message.includes("annotat")) refusals.push(id);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      // Waiting for the guest to take focus.
      yield* command(host, 1, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      annotating = true;
      debuggee.settleFocus();
      yield* settle;
      expect(debuggee.methods).toEqual([]);
      expect(refusals).toEqual([1]);

      // Waiting behind an earlier pointer event the guest has not answered.
      annotating = false;
      yield* command(host, 2, "Input.dispatchMouseEvent");
      yield* command(host, 3, "Input.dispatchMouseEvent");
      yield* settle;
      expect(debuggee.sent).toEqual([2]);
      annotating = true;
      debuggee.release();
      yield* settle;
      expect(debuggee.sent).toEqual([2]);
      expect(refusals).toEqual([1, 3]);
    }).pipe(Effect.scoped),
  );

  it.effect("detaches only the tab whose CDP event is too large to relay", () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const tabs = [makeDebuggee({ deferFocus: true }), makeDebuggee()];
      const send = vi.spyOn(tabs[0]!.tab.debugger, "sendCommand");
      const pages = [firstPage, { threadId: "thread-2", tabId: "tab-2", attachment: 2 }];
      const events = yield* Queue.unbounded<DesktopBrowserEvent>();
      yield* host.events.pipe(
        Stream.runForEach((line) =>
          Queue.offer(events, decodeEvent(new TextDecoder().decode(line))),
        ),
        Effect.forkScoped,
      );
      for (const [index, page] of pages.entries()) {
        host.attach(page, tabs[index]!.tab);
        expect(yield* Queue.take(events)).toEqual({ type: "attached", ...page });
        yield* host.handleCommandLine(
          encodeCommand({
            type: "cdp",
            ...page,
            message: encodeJson({ id: 1, method: "Target.setAutoAttach" }),
          }),
        );
        // The command's reply and the page announcement.
        yield* Queue.takeN(events, 2);
      }

      yield* host.handleCommandLine(
        encodeCommand({
          type: "cdp",
          ...firstPage,
          message: encodeJson({
            id: 2,
            method: "Target.setAutoAttach",
            params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            sessionId: "t3-preview-page",
          }),
        }),
      );
      host.claimGuest(tabs[0]!.tab.webContents, "agent");
      yield* host.handleCommandLine(
        encodeCommand({
          type: "cdp",
          ...firstPage,
          message: encodeJson({
            id: 4,
            method: "Page.setInterceptFileChooserDialog",
            params: { enabled: true },
            sessionId: "t3-preview-page",
          }),
        }),
      );
      expect(yield* Queue.take(events)).toMatchObject({ type: "cdp", ...key });
      expect(tabs[0]!.fileRequests.at(-1)).toEqual([undefined, true]);
      yield* command(host, 3, "Page.startScreencast");
      tabs[0]!.emit("Runtime.consoleAPICalled", {
        args: Array(2048).fill("x".repeat(40 * 1024)),
      });
      tabs[1]!.emit("Page.loadEventFired", { timestamp: 1 });
      const [detached, next] = yield* Queue.takeN(events, 2);

      const { type, threadId, tabId } = detached!;
      expect({ type, threadId, tabId }).toEqual({ type: "detached", ...key });
      expect(tabs[0]!.resets).toEqual([...RELAY_RESETS, SCREENCAST_RESET]);
      expect(tabs[1]!.resets).toEqual([]);
      // The agent's page goes on without its server, and still must not ask in this window.
      expect(tabs[0]!.fileRequests.at(-1)).toEqual([undefined, true]);
      tabs[0]!.settleFocus();
      yield* settle;
      expect(send).not.toHaveBeenCalledWith("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      expect(tabs[0]!.focusEmulation).toEqual([true, false]);
      expect(next).toMatchObject({ type: "cdp", tabId: "tab-2" });
      expect(JSON.parse((next as { message: string }).message)).toMatchObject({
        method: "Page.loadEventFired",
      });
    }),
  );
});
