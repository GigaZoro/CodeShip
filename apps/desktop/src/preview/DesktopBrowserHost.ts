import { msg, t } from "@t3tools/shared/i18n";
// @effect-diagnostics nodeBuiltinImport:off - Names download files on the shared disk.
/** The manager owns the single debugger attachment; the relay shares it. */
import {
  DESKTOP_BROWSER_ATTACH_WAIT_MS,
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  type DesktopBrowserEvent as DesktopBrowserEventType,
  type DesktopDialogOpening,
  type PreviewAutomationLoadError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { createCdpRelayConnection, type CdpRelayConnection } from "./CdpRelay.ts";
import {
  type FrameDetachWatch,
  type InputDelivery,
  MODIFIER_BITS,
  type PointerRoute,
  routeMouseToFrame,
  sendPageCommand,
} from "./GuestInput.ts";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(DesktopBrowserEvent));
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopBrowserCommand));
const lineEncoder = new TextEncoder();
/** Relayed commands that use the page, if only to read it. */
const PAGE_USE_METHOD = /^(?:Input\.|Page\.navigate$|Runtime\.(?:evaluate|callFunctionOn)$)/;
const AGENT_INPUT_WINDOW_MS = 5_000;
const FILE_REQUESTS_METHOD = "Page.setInterceptFileChooserDialog";
/** Chromium drops the reply of a frame that leaves, and one that hangs must not hold up the page. */
const FRAME_ANSWER_WAIT = "1 second";
const KEY_PRESS = new Set<unknown>(["keyDown", "rawKeyDown"]);
/** A viewer's pointer travelling over the stream activates nothing on the page. */
const POINTER_TRAVEL = new Set<unknown>(["mouseMoved", "mouseWheel"]);
const ANNOTATING_MESSAGE = msg(
  "This page is being annotated in the desktop app. Input resumes when the annotation ends.",
);
const FOCUS_IDLE = "5 seconds";
/** How long a screenshot waits for the client to draw its guest at full detail. */
const CAPTURE_DRAW_WAIT = "1 second";
/** Most waits settle within a frame or two of this, so a quick one is never prodded. */
const PAINT_NUDGE_FIRST_MS = 250;
/** A long wait, such as a page awaiting a timer, is prodded less often as it goes on. */
const PAINT_NUDGE_LONGEST_MS = 2_000;
/** Electron's capture has no deadline and a cold guest can stall one, so a second may follow. */
const PAINT_NUDGE_IN_FLIGHT = 2;
/** Well inside the server's 10 s DESKTOP_ATTACH_TIMEOUT, for a first page that never reports it is up. */
const FIRST_PAGE_TIMEOUT = "5 seconds";
const ERR_ABORTED = -3;

export interface DesktopBrowserTabKey {
  readonly threadId: string;
  readonly tabId: string;
}

export interface DesktopBrowserTabDebugger {
  readonly webContents: Electron.WebContents;
  readonly debugger: Electron.Debugger;
  /** Runs after the server clears the tab's cookies, so state kept beside them goes too. */
  readonly cookiesCleared?: () => Promise<void>;
  /** Whether the person at this window is annotating the page, whose overlay is theirs alone. */
  readonly annotating?: () => boolean;
}

/** Who opened a guest's tab. */
export type GuestOpener = "agent" | "person";

/** A page's alert(), confirm() or prompt(), which holds the page until it is answered. */
export interface PageDialog {
  /** Asks the person at this window, in Electron's own box. */
  readonly show: () => void;
  /** Answers it as Cancel does, unless the person was asked. */
  readonly dismiss: () => void;
  /** Takes the box away once the dialog was answered elsewhere. */
  readonly withdraw: () => void;
}

/** A key press by what it types and the modifiers it is held with. */
export type Shortcut = Pick<Electron.Input, "key" | (typeof MODIFIER_BITS)[number][1]>;

/** Input a relay sent to the page, from that moment until the page is done with it or replaced. */
interface RelayedInput {
  /** The act it is; null when it is none, as a viewer's pointer that only travels. */
  readonly by: "agentActedAt" | "viewerPressedAt" | null;
  readonly params: Record<string, unknown>;
  readonly sentAt: number;
  /** Whether the window told of its press, which it does once. */
  heard: boolean;
  /** Ends the wait for an answer that a replaced page never gives. */
  readonly pageLeft: () => void;
  /** Whether its answer may still come, which tells that the page is done with it. */
  awaited: boolean;
  /**
   * The frames that have not told that they are done with it, with the document each showed when
   * asked. Undefined until then, while any frame may be busy with it.
   */
  heldBy?: Map<Electron.WebFrameMain, FrameDocument>;
}

/** What one frame shows, and the process that runs it. */
type FrameDocument = Pick<Electron.WebFrameMain, "frameToken" | "processId">;

/** Who opened one guest and who acted in it last. */
interface GuestActivity {
  readonly source: Electron.WebContents;
  opener: GuestOpener;
  /** The server tab it shows, which it stays while devtools hold its debugger. */
  tabKey: DesktopBrowserTabKey | null;
  /** Input the page may still be busy with; until it is not, a press it reports can be this one. */
  readonly relayedInput: Set<RelayedInput>;
  /** Whether a relay hands the page input right now, which the window hears of as it happens. */
  sendingInput: boolean;
  /**
   * How often the person pressed each shortcut that the page may use first, since a relay last did.
   * The page says later that it left one unused, but not whose press that was.
   */
  readonly personShortcuts: Map<string, number>;
  /** Whether a step of the agent's runs that nobody took the page over from. */
  agentStep: boolean;
  /**
   * Where a navigation went that began as the agent acted, and nobody took the page over from.
   * The page or the file it brings can come long after that act, and is the agent's then. Chromium
   * does not say when it brings neither, so waiting for it makes nothing else the agent's.
   */
  agentNavigation: string | null;
  /** The page's open dialog, which waits for the agent until the person at this window is asked. */
  dialog: { readonly page: PageDialog; readonly personAsked: boolean } | null;
  /** When a relay last gave the page input, for the agent or a viewer, or the page answered it. */
  relayedAt: number;
  /** When the page last answered relayed input, also of a sender someone took over from since. */
  answeredAt: number;
  /** When the agent last acted in the page. */
  agentActedAt: number;
  /** When a person last acted in the page through a viewer. */
  viewerPressedAt: number;
  /** When the person at this window last pressed something in the page. */
  personPressedAt: number;
}

/** Who just acted in a guest: the agent, or the person at this window. */
export interface GuestAct {
  readonly source: Electron.WebContents;
  readonly by: GuestOpener;
  /** Whether it put a new page in the guest, so nobody listens to anything there yet. */
  readonly newPage: boolean;
}

/** One name for a shortcut the window hears, the page reports or a relay sends. */
const chordOf = (key: unknown, modifiers: unknown) =>
  `${Number(modifiers ?? 0)} ${String(key).toLowerCase()}`;
const chordOfShortcut = (shortcut: Shortcut) =>
  chordOf(
    shortcut.key,
    MODIFIER_BITS.reduce((bits, [bit, name]) => (shortcut[name] ? bits | bit : bits), 0),
  );

const keyOf = ({ threadId, tabId }: DesktopBrowserTabKey) => `${threadId}\u0000${tabId}`;

const trackFrameSession = (
  tab: {
    readonly frameSessions: Map<string, string>;
    readonly frameDetachListeners: Map<string, Set<() => void>>;
    readonly fileRequests: FileRequests;
  },
  method: string,
  params: unknown,
) => {
  if (method === "Target.attachedToTarget") {
    const { sessionId, targetInfo } = params as {
      readonly sessionId?: string;
      readonly targetInfo?: { readonly targetId?: string; readonly type?: string };
    };
    if (targetInfo?.type === "iframe" && targetInfo.targetId && sessionId) {
      tab.frameSessions.set(targetInfo.targetId, sessionId);
    }
  } else if (method === "Target.detachedFromTarget") {
    const { sessionId } = params as { readonly sessionId?: string };
    for (const [frameId, frameSession] of tab.frameSessions) {
      if (frameSession === sessionId) tab.frameSessions.delete(frameId);
    }
    if (sessionId === undefined) return;
    tab.fileRequests.sessions.delete(sessionId);
    const listeners = tab.frameDetachListeners.get(sessionId);
    tab.frameDetachListeners.delete(sessionId);
    for (const listener of listeners ?? []) listener();
  }
};

const watchFrameDetach =
  (tab: {
    readonly frameSessions: Map<string, string>;
    readonly frameDetachListeners: Map<string, Set<() => void>>;
  }): FrameDetachWatch =>
  (sessionId, listener) => {
    if (![...tab.frameSessions.values()].includes(sessionId)) {
      listener();
      return () => {};
    }
    const listeners = tab.frameDetachListeners.get(sessionId) ?? new Set();
    tab.frameDetachListeners.set(sessionId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && tab.frameDetachListeners.get(sessionId) === listeners) {
        tab.frameDetachListeners.delete(sessionId);
      }
    };
  };

/**
 * Where one page's file requests go. It lasts as long as the page's debugger, not as the server's
 * connection: a page the server lost still does what the agent started.
 */
interface FileRequests {
  readonly debuggee: DesktopBrowserTabDebugger;
  /** Where the server listens for them: its frames' sessions, undefined for the page's own. */
  readonly sessions: Set<string | undefined>;
  /** Whether they go to the server rather than open a picker in this window. */
  taken: boolean;
  /** Set while that changes in the page, which input sent meanwhile could overtake. */
  change: Promise<void> | null;
  /** Whether a timer runs that gives those of a person's page back to them. */
  expiring: boolean;
}

interface AttachedTab {
  readonly key: DesktopBrowserTabKey;
  readonly debuggee: DesktopBrowserTabDebugger;
  relay: CdpRelayConnection | null;
  screenshotTurn: object | null;
  /** Each keeps the guest painting while whoever queued it still waits, and focused while `held`. */
  readonly waitingScreenshots: Array<{
    readonly start: () => void;
    readonly live: () => boolean;
    held: boolean;
  }>;
  downloadDirectory: string | null;
  pendingDownloadGuid: string | null;
  readonly fileRequests: FileRequests;
  /** Names the page's open dialog to the server; null while the debugger reports none. */
  dialogId: string | null;
  driven: boolean;
  /** Ends this tab's `keepRendering` hold, taken while it is driven. */
  releaseRendering: (() => void) | null;
  focusChange: Promise<void> | null;
  focusUses: number;
  /** Each pending command, by the extra session waiting on it; the main connection's have none. */
  readonly focusPending: Map<object, string | undefined>;
  /** Screenshots Chromium was sent and has not answered; each keeps its wake lock until then. */
  readonly capturing: Set<object>;
  /** Each wait on the guest's next frame, as whether it still waits; the guest is prodded until none do. */
  readonly frameWaits: Set<() => boolean>;
  /** Sessions of the guest's cross-site frames that Chromium attached, by frame id. */
  readonly frameSessions: Map<string, string>;
  /** Input sent to a frame session, waiting to learn if the frame detaches first. */
  readonly frameDetachListeners: Map<string, Set<() => void>>;
  nudging: Fiber.Fiber<void> | null;
  /** A wait outlasted its first nudge, so the guest is painted and unthrottled like a capture. */
  frameStalled: boolean;
  /** Whether the client keeps the guest painting, as published on `painting`. */
  painting: boolean;
  /**
   * Driven by the agent since its thread's last turn ended or the guest last throttled. A
   * turn's start can reach us after its first command, so this holds focus once it does.
   */
  agentUsed: boolean;
  focusReleasing: boolean;
  /** Each session sharing the guest's one Chromium screencast; it stops with the last of them. */
  readonly screencasts: Map<
    string | undefined,
    { started: boolean; pending: number; params: Record<string, unknown> }
  >;
  readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: unknown,
    sessionId: string,
  ) => void;
  readonly onNewDocument: () => void;
  /** Stops waiting for the first page; set until the tab is announced. */
  stopWaiting: (() => void) | null;
}

/**
 * Chromium runs one screencast per debugger client, so the sessions sharing it get the most
 * demanding of their parameters: the best quality and the largest frames, as often as any wants.
 */
const mergeScreencastParams = (streams: Iterable<Record<string, unknown>>) => {
  const sessions = [...streams];
  const merged: Record<string, unknown> = {
    format: sessions.some((params) => params["format"] === "png") ? "png" : "jpeg",
    everyNthFrame: Math.min(
      ...sessions.map((params) =>
        typeof params["everyNthFrame"] === "number" ? params["everyNthFrame"] : 1,
      ),
    ),
  };
  for (const key of ["quality", "maxWidth", "maxHeight"] as const) {
    const values = sessions.map((params) => params[key]);
    const numbers = values.filter((value): value is number => typeof value === "number");
    // A session without a size limit wants the guest's full size.
    const unlimited = key !== "quality" && numbers.length < values.length;
    if (numbers.length > 0 && !unlimited) merged[key] = Math.max(...numbers);
  }
  return merged;
};

export class DesktopBrowserHost extends Context.Service<
  DesktopBrowserHost,
  {
    readonly events: Stream.Stream<Uint8Array>;
    readonly handleCommandLine: (line: string) => Effect.Effect<void>;
    readonly attach: (key: DesktopBrowserTabKey, debuggee: DesktopBrowserTabDebugger) => void;
    readonly detach: (key: DesktopBrowserTabKey) => void;
    readonly loadFailed: (key: DesktopBrowserTabKey, failure: PreviewAutomationLoadError) => void;
    readonly setShown: (key: DesktopBrowserTabKey, shown: boolean | undefined) => void;
    /** Whether the client draws the guest at full detail while it is captured. */
    readonly setCaptureDrawn: (key: DesktopBrowserTabKey, drawn: boolean | undefined) => void;
    /** Says who opened a guest, and which server tab it shows, if any. */
    readonly claimGuest: (
      source: Electron.WebContents,
      opener: GuestOpener,
      tabKey?: DesktopBrowserTabKey,
    ) => void;
    /** Undefined for a page that is no browser tab's. */
    readonly guestOpener: (source: Electron.WebContents) => GuestOpener | undefined;
    /** The page took a press or key, perhaps long after the agent's own input caused it. */
    readonly pageInput: (source: Electron.WebContents) => void;
    /**
     * Whether a press that a frame of the page tells of now may be one that a relay sent it,
     * however long ago. Null stands for a frame that left since.
     */
    readonly mayBeRelayed: (
      source: Electron.WebContents,
      frame: Electron.WebFrameMain | null,
    ) => boolean;
    /** The window took a press or key for the page, as it was made or as the relay sent it. */
    readonly windowInput: (source: Electron.WebContents) => void;
    /** The person used the tab's controls or turned to its window, which no agent does. */
    readonly personActed: (source: Electron.WebContents) => void;
    /** Whether the key the window hears of right now came from a relay, not from the person. */
    readonly keyRelayed: (source: Electron.WebContents) => boolean;
    /** Whether the window heard a relay let go of this mouse button; asked once for each. */
    readonly takeRelayedButton: (source: Electron.WebContents, button: string) => boolean;
    /** The person pressed a shortcut that the page may use before the app does. */
    readonly shortcutPressed: (source: Electron.WebContents, shortcut: Shortcut) => void;
    /** The page left a shortcut unused: whether the app may act on it, once for each press of the person's. */
    readonly takeUnusedShortcut: (source: Electron.WebContents, shortcut: Shortcut) => boolean;
    /** Shows a page's dialog to the person, leaves it for the agent, or answers it. */
    readonly pageDialogOpened: (source: Electron.WebContents, page: PageDialog) => void;
    /** The page's dialog was answered in this window, by the person or by Electron for them. */
    readonly pageDialogAnswered: (source: Electron.WebContents, byPerson: boolean) => void;
    /** The page dropped the dialog it had open, if any. */
    readonly pageDialogClosed: (source: Electron.WebContents) => void;
    /** A download began. One the agent's navigation led to is the agent's, however late it came. */
    readonly downloadBegan: (source: Electron.WebContents, item: Electron.DownloadItem) => void;
    /** Whether what the page asks for now follows from the person at this window. */
    readonly personLedPage: (source: Electron.WebContents) => boolean;
    /** Whether what the page does now follows the agent, not a person here or at a viewer. */
    readonly agentLedPage: (source: Electron.WebContents) => boolean;
    readonly placeDownload: (source: Electron.WebContents, item: Electron.DownloadItem) => boolean;
    readonly pointers: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
    }>;
    /** Each act of the agent's and of the person at this window, in the order they came. */
    readonly acts: Stream.Stream<GuestAct>;
    /** Whether a guest needs its frames painted while the panel hides it. */
    readonly painting: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly active: boolean;
    }>;
    /** Keeps a guest drawing frames while hidden, until the returned release runs. */
    readonly keepRendering: (webContents: Electron.WebContents) => () => void;
    /** The window whose renderer shows server tabs; null once it closed. */
    readonly setMainWindow: (webContents: Electron.WebContents | null) => void;
  }
>()("@t3tools/desktop/preview/DesktopBrowserHost") {}

export const make = Effect.gen(function* () {
  const outbox = yield* PubSub.unbounded<DesktopBrowserEventType>();
  const pointers = yield* PubSub.sliding<{
    readonly key: DesktopBrowserTabKey;
    readonly phase: "move" | "click";
    readonly x: number;
    readonly y: number;
  }>(16);
  const painting = yield* PubSub.unbounded<{
    readonly key: DesktopBrowserTabKey;
    readonly active: boolean;
  }>();
  const acts = yield* PubSub.unbounded<GuestAct>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const tabs = new Map<string, AttachedTab>();
  /** By tab key, and kept past the tab when only its server is gone. */
  const fileRequests = new Map<string, FileRequests>();
  /** Counts the dialogs the debuggers reported, for their ids. */
  let dialogs = 0;
  // Kept apart from attachment: a guest acts before its debugger attaches and while DevTools
  // holds it, and a reattached one must not forget who acted.
  const guests = new WeakMap<Electron.WebContents, GuestActivity>();
  /** Tabs whose person is asked about a dialog here, and the guest that asks. */
  const personAnswers = new Map<
    string,
    { readonly key: DesktopBrowserTabKey; readonly source: Electron.WebContents }
  >();
  const activityOf = (source: Electron.WebContents) => {
    const known = guests.get(source);
    if (known) return known;
    const activity: GuestActivity = {
      source,
      opener: "person",
      tabKey: null,
      relayedInput: new Set(),
      sendingInput: false,
      personShortcuts: new Map(),
      agentStep: false,
      agentNavigation: null,
      dialog: null,
      relayedAt: Number.NEGATIVE_INFINITY,
      answeredAt: Number.NEGATIVE_INFINITY,
      agentActedAt: Number.NEGATIVE_INFINITY,
      viewerPressedAt: Number.NEGATIVE_INFINITY,
      personPressedAt: Number.NEGATIVE_INFINITY,
    };
    guests.set(source, activity);
    // Heard on the page itself: DevTools can take the debugger while a navigation runs, and an
    // oversized event can end the server's connection.
    source.on("did-start-navigation", ({ url, isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument)
        activity.agentNavigation = agentActs(activity) ? url : null;
    });
    source.on("did-navigate", () => {
      endAgentNavigation(activity, true);
      // The old page may never answer input that led here, and what the new one does follows it.
      for (const { pageLeft } of activity.relayedInput) pageLeft();
    });
    source.on("destroyed", () => setDialog(source, null));
    return activity;
  };
  /** The document a frame shows; null once the frame crashed or was removed, when Electron throws. */
  const documentOf = (frame: Electron.WebFrameMain): FrameDocument | null => {
    try {
      return { frameToken: frame.frameToken, processId: frame.processId };
    } catch {
      return null;
    }
  };
  /** The documents that may still be busy with input: neither done with it, nor gone. */
  const busyWith = (heldBy: NonNullable<RelayedInput["heldBy"]>) =>
    [...heldBy]
      .filter(([frame, { frameToken }]) => documentOf(frame)?.frameToken === frameToken)
      .map(([, shown]) => shown);
  const letGo = ({ awaited, heldBy }: RelayedInput) =>
    !awaited && heldBy !== undefined && busyWith(heldBy).length === 0;
  /** The input the page may still be busy with. */
  const inputHeld = ({ relayedInput }: GuestActivity) => {
    // Nothing tells of a frame that crashed or left with it.
    for (const input of relayedInput) if (letGo(input)) relayedInput.delete(input);
    return [...relayedInput];
  };
  const lately = (at: number) => performance.now() - at <= AGENT_INPUT_WINDOW_MS;
  const actedElsewhereAt = ({ relayedAt, agentActedAt, viewerPressedAt }: GuestActivity) =>
    Math.max(relayedAt, agentActedAt, viewerPressedAt);
  /** Whether nobody else acted in the page since it was sent this input. */
  const leadsStill = (activity: GuestActivity, { by, sentAt }: RelayedInput) =>
    (["agentActedAt", "viewerPressedAt", "personPressedAt"] as const).every(
      (actor) => actor === by || activity[actor] <= sentAt,
    );
  const agentInputWaits = (activity: GuestActivity) =>
    inputHeld(activity).some((input) => input.by === "agentActedAt" && leadsStill(activity, input));
  /** Whether the agent used the page last, and what it did still runs or only just ended. */
  const agentActs = (activity: GuestActivity) =>
    activity.agentActedAt > Math.max(activity.viewerPressedAt, activity.personPressedAt) &&
    (activity.agentStep || agentInputWaits(activity) || lately(activity.agentActedAt));
  /** Whether what the page asks for now follows from the person at this window. */
  const personCaused = (activity: GuestActivity) => {
    if (activity.personPressedAt > actedElsewhereAt(activity)) return true;
    // A script the agent left running in its tab can start a download minutes after its last command.
    return (
      activity.opener === "person" &&
      !inputHeld(activity).some(({ sentAt }) => sentAt >= activity.personPressedAt) &&
      !activity.agentStep &&
      !lately(actedElsewhereAt(activity))
    );
  };
  /** Every act is told here: who acted last decides where file requests go and what is heard. */
  const actedNow = (
    activity: GuestActivity,
    by: "relayedAt" | "agentActedAt" | "viewerPressedAt" | "personPressedAt",
    newPage = false,
  ) => {
    activity[by] = performance.now();
    syncFileRequests(activity);
    if (by === "agentActedAt" || by === "personPressedAt") {
      const act: GuestAct = {
        source: activity.source,
        by: by === "agentActedAt" ? "agent" : "person",
        newPage,
      };
      runFork(PubSub.publish(acts, act));
    }
  };
  // What the page does next follows these ends. An act somebody took over gives the agent nothing.
  const endAgentStep = (activity: GuestActivity) => {
    if (!activity.agentStep) return;
    activity.agentStep = false;
    actedNow(activity, "agentActedAt");
  };
  /** It ends in a new page, or in a download that leaves the old one. */
  const endAgentNavigation = (activity: GuestActivity, newPage: boolean) => {
    if (activity.agentNavigation === null) return;
    activity.agentNavigation = null;
    actedNow(activity, "agentActedAt", newPage);
  };
  /** What the page does next follows its answer too, and is the sender's unless someone acted since. */
  const inputAnswered = (activity: GuestActivity, input: RelayedInput) => {
    if (!activity.relayedInput.delete(input)) return;
    activity.answeredAt = performance.now();
    if (activity.personPressedAt > input.sentAt) return;
    actedNow(activity, "relayedAt");
    if (input.by !== null && leadsStill(activity, input)) actedNow(activity, input.by);
  };
  /** Has each frame tell when it is done with the input: only then does it run a script. */
  const askFrames = (activity: GuestActivity, input: RelayedInput) => {
    const { source } = activity;
    const heldBy = new Map<Electron.WebFrameMain, FrameDocument>();
    input.heldBy = heldBy;
    if (!source.isDestroyed() && documentOf(source.mainFrame) !== null) {
      for (const frame of source.mainFrame.framesInSubtree) {
        const shown = documentOf(frame);
        if (shown !== null) heldBy.set(frame, shown);
      }
    }
    const settle = () => {
      if (letGo(input)) inputAnswered(activity, input);
    };
    settle();
    for (const frame of heldBy.keys()) {
      const done = () => {
        heldBy.delete(frame);
        if (activity.relayedInput.has(input)) activity.answeredAt = performance.now();
        settle();
      };
      // Refused by a frame that is gone, or that may run no script and so was never busy.
      frame.executeJavaScript("0").then(done, done);
    }
  };
  /**
   * An answer is lost with the session it was awaited on, such as a departed server's, while the
   * page goes on with the input.
   */
  const answerLost = (activity: GuestActivity, input: RelayedInput) => {
    input.awaited = false;
    askFrames(activity, input);
  };
  const takeOver = (activity: GuestActivity) => {
    activity.agentStep = false;
    activity.agentNavigation = null;
  };
  /** Tells the server whether a person is asked in the guest's tab, once it is known to be one. */
  const reportPersonAnswers = (source: Electron.WebContents) => {
    const { tabKey, dialog } = activityOf(source);
    if (tabKey === null) return;
    const id = keyOf(tabKey);
    const active = dialog?.personAsked === true;
    // A guest that another one replaced in the tab no longer speaks for it.
    if (active === (personAnswers.get(id)?.source === source)) return;
    if (active) personAnswers.set(id, { key: tabKey, source });
    else personAnswers.delete(id);
    emit({ type: "personAnswers", ...tabKey, active });
  };
  const setDialog = (source: Electron.WebContents, dialog: GuestActivity["dialog"]) => {
    activityOf(source).dialog = dialog;
    reportPersonAnswers(source);
  };
  /** Cancels a dialog that waits for the agent, which would hold the page forever. */
  const cancelHeldDialog = (source: Electron.WebContents) => {
    const { dialog } = activityOf(source);
    if (!dialog || dialog.personAsked) return;
    setDialog(source, null);
    dialog.page.dismiss();
  };
  /** Threads whose agent turn runs, by the server's account. */
  const agentTurns = new Set<string>();
  /** `keepRendering` holds, by webContents id. */
  const renderingHolds = new Map<number, number>();
  // Kept apart from attachment: the renderer can show a webview before its debugger attaches,
  // and the server forgets `shown` on detach, for example while DevTools holds the debugger.
  const shownTabs = new Map<string, boolean>();
  const drawnTabs = new Set<string>();
  const drawWaiters = new Map<string, Set<() => void>>();
  /** Undefined until the first window opens: tabs awaited before then wait for it. */
  let mainWindow: Electron.WebContents | null | undefined;
  /** Tabs the server waits on to attach, by key; each wait is its own entry. */
  const awaited = new Map<string, { readonly key: DesktopBrowserTabKey }>();
  /** Each wait's lease timer, by key; the host's scope ends any still running. */
  const leases = yield* FiberMap.make<string>();
  const runLease = yield* FiberMap.runtime(leases)<never>();
  let awaitedHold: { readonly window: Electron.WebContents; readonly release: () => void } | null =
    null;
  const emit = (event: DesktopBrowserEventType) => runFork(PubSub.publish(outbox, event));

  const tabOf = (source: Electron.WebContents) =>
    [...tabs.values()].find((tab) => tab.debuggee.webContents === source);
  const elapsed = (duration: Duration.Input) =>
    new Promise<void>((resolve) => {
      runFork(Effect.sleep(duration).pipe(Effect.andThen(Effect.sync(resolve))));
    });
  /** Tells one session where the page's file requests go; settles once it heard. */
  const tellFileRequests = (requests: FileRequests, sessionId: string | undefined) => {
    const told = requests.debuggee.debugger
      .sendCommand(
        FILE_REQUESTS_METHOD,
        { enabled: requests.taken && requests.sessions.has(sessionId) },
        sessionId,
      )
      .then(
        () => undefined,
        (cause: unknown) => {
          // A frame can leave at any time, and asks for nothing then.
          if (sessionId !== undefined) return;
          runFork(Effect.logWarning("A preview page's file requests did not change.", { cause }));
        },
      );
    return sessionId === undefined ? told : Promise.race([told, elapsed(FRAME_ANSWER_WAIT)]);
  };
  /**
   * A page opens a file picker up to seconds after the press that led to it, and only Chromium
   * knows when. So this window shows one only while the person at it leads the page. Otherwise the
   * server takes the request, for the agent or a viewer to answer. One that left answers none, and
   * the page then waits until a person leads it.
   */
  const syncFileRequests = (activity: GuestActivity) => {
    const requests = [...fileRequests.values()].find(
      ({ debuggee }) => debuggee.webContents === activity.source,
    );
    if (!requests || requests.sessions.size === 0) return;
    const taken = !personCaused(activity);
    // Nobody acts when a person's own page counts as theirs again. A step or input that still runs
    // by then is an act as it ends.
    const theirsIn = actedElsewhereAt(activity) + AGENT_INPUT_WINDOW_MS + 1 - performance.now();
    if (taken && activity.opener === "person" && theirsIn > 0 && !requests.expiring) {
      requests.expiring = true;
      void elapsed(theirsIn).then(() => {
        requests.expiring = false;
        syncFileRequests(activity);
      });
    }
    if (taken === requests.taken) return;
    requests.taken = taken;
    const change = Promise.all(
      [...requests.sessions].map((sessionId) => tellFileRequests(requests, sessionId)),
    ).then(() => {
      if (requests.change === change) requests.change = null;
    });
    requests.change = change;
  };
  /** The server listens for one session's file requests, or stops. */
  const listenForFileRequests = (
    requests: FileRequests,
    sessionId: string | undefined,
    enabled: boolean,
  ) => {
    if (enabled) requests.sessions.add(sessionId);
    else requests.sessions.delete(sessionId);
    syncFileRequests(activityOf(requests.debuggee.webContents));
    return tellFileRequests(requests, sessionId).then(() => ({}));
  };

  /** From here on only a person answers it: in this window's box, or at a viewer. */
  const askPerson = (source: Electron.WebContents, page: PageDialog) => {
    setDialog(source, { page, personAsked: true });
    page.show();
  };

  const nextScreenshot = (tab: AttachedTab) => {
    tab.screenshotTurn = null;
    tab.waitingScreenshots.shift()?.start();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /**
   * Chromium below 157 crashes the whole app when a guest's renderer exits with a
   * screenshot copy in flight (crbug.com/567321049). Overlapping screenshots make that
   * far likelier, and one the server gave up on stays pending in Chromium, so each guest
   * gets one at a time. One whose relay or session has since gone is dropped unsent.
   */
  const takeScreenshot = (
    tab: AttachedTab,
    live: () => boolean,
    /** Sends only while `current` holds; holds focus only while `held`. */
    capture: (current: () => boolean, held: boolean) => Promise<unknown>,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      const waiting = {
        start: () => {
          if (!live()) {
            reject(new Error("The preview connection that asked for this screenshot closed."));
            nextScreenshot(tab);
            return;
          }
          const turn = {};
          tab.screenshotTurn = turn;
          capture(() => tab.screenshotTurn === turn && live(), waiting.held)
            .finally(() => {
              if (tab.screenshotTurn === turn) nextScreenshot(tab);
            })
            .then(resolve, reject);
        },
        live,
        held: true,
      };
      if (tab.screenshotTurn === null) waiting.start();
      else {
        // The one ahead may be abandoned mid-capture; it needs frames to finish and free its turn.
        tab.waitingScreenshots.push(waiting);
        setDriven(tab, true);
        syncPainting(tab);
      }
    });

  /**
   * One count per guest, so the host and a recording each keep it rendering until both let go.
   * Throws when Electron refuses the change; a failed release keeps its hold, so it can retry.
   */
  const keepRendering = (webContents: Electron.WebContents) => {
    if (webContents.isDestroyed()) return () => {};
    const id = webContents.id;
    const holds = renderingHolds.get(id) ?? 0;
    if (holds === 0) webContents.setBackgroundThrottling(false);
    renderingHolds.set(id, holds + 1);
    let held = true;
    return () => {
      if (!held) return;
      const remaining = (renderingHolds.get(id) ?? 1) - 1;
      if (remaining === 0 && !webContents.isDestroyed()) {
        webContents.setBackgroundThrottling(true);
      }
      held = false;
      if (remaining === 0) renderingHolds.delete(id);
      else renderingHolds.set(id, remaining);
    };
  };

  /**
   * The main window's renderer mounts the webview that attaches an awaited tab; hidden and
   * throttled, its timers can stall for minutes, long past the server's wait.
   */
  const syncAwaitedRendering = () => {
    const target = awaited.size > 0 ? (mainWindow ?? null) : null;
    if ((awaitedHold?.window ?? null) === target) return;
    try {
      if (awaitedHold !== null) {
        awaitedHold.release();
        awaitedHold = null;
      }
      if (target !== null) awaitedHold = { window: target, release: keepRendering(target) };
    } catch (cause) {
      runFork(
        Effect.logWarning("Preview main window background throttling did not change.", { cause }),
      );
    }
  };

  // Each interrupts the timers running now, never one a later wait for the same tab starts.
  const endWait = (id: string) => {
    if (!awaited.delete(id)) return false;
    const lease = FiberMap.getUnsafe(leases, id);
    if (Option.isSome(lease)) runFork(Fiber.interrupt(lease.value));
    return true;
  };

  const endAllWaits = () => {
    awaited.clear();
    runFork(Fiber.interruptAll([...leases].map(([, lease]) => lease)));
  };

  const syncRendering = (tab: AttachedTab) => {
    const active = tab.driven && tabs.get(keyOf(tab.key)) === tab;
    if (active === (tab.releaseRendering !== null)) return;
    try {
      if (tab.releaseRendering === null) {
        tab.releaseRendering = keepRendering(tab.debuggee.webContents);
      } else {
        tab.releaseRendering();
        tab.releaseRendering = null;
      }
    } catch (cause) {
      runFork(Effect.logWarning("Preview guest background throttling did not change.", { cause }));
    }
  };

  /**
   * Chromium draws no frames for a guest the panel parks offscreen, hidden, or in a hidden
   * window, so its rAF never runs and focus() fires no focus events. A guest the server drives
   * or streams is therefore emulated focused and kept rendering until it goes idle.
   */
  const setDriven = (tab: AttachedTab, enabled: boolean) => {
    if (tab.driven === enabled) return;
    tab.driven = enabled;
    syncRendering(tab);
    // A guest that refuses it, or a debugger already gone, behaves as unfocused.
    const change: Promise<void> = tab.debuggee.debugger
      .sendCommand("Emulation.setFocusEmulationEnabled", { enabled })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (tab.focusChange === change) tab.focusChange = null;
      });
    tab.focusChange = change;
  };

  const waitingHolds = (tab: AttachedTab) =>
    tab.waitingScreenshots.some((waiting) => waiting.held && waiting.live());

  const releaseFocusWhenIdle = (tab: AttachedTab) => {
    if (tab.focusReleasing) return;
    tab.focusReleasing = true;
    runFork(
      Effect.gen(function* () {
        let uses: number;
        do {
          uses = tab.focusUses;
          yield* Effect.sleep(FOCUS_IDLE);
        } while (uses !== tab.focusUses);
        tab.focusReleasing = false;
        // The last pending command to settle starts another idle wait.
        if (tab.focusPending.size > 0 || tab.screencasts.size > 0 || waitingHolds(tab)) {
          return;
        }
        // The agent pauses to think between steps; its tab stays focused until the turn ends.
        if (tab.agentUsed && agentTurns.has(tab.key.threadId)) return;
        tab.agentUsed = false;
        if (tabs.get(keyOf(tab.key)) === tab) setDriven(tab, false);
      }),
    );
  };

  /**
   * Electron composites no offscreen guest, so a screenshot, screencast or stalled command waits for a frame
   * that never comes. The client paints the guest behind the app while one is pending; the
   * capture then finishes on its own, and the guest goes back offscreen once none is.
   */
  const syncPainting = (tab: AttachedTab) => {
    const active =
      tabs.get(keyOf(tab.key)) === tab &&
      (tab.screencasts.size > 0 ||
        tab.capturing.size > 0 ||
        tab.frameStalled ||
        tab.waitingScreenshots.some((waiting) => waiting.live()));
    if (tab.painting === active) return;
    tab.painting = active;
    runFork(PubSub.publish(painting, { key: tab.key, active }));
  };

  /** By guest rather than attachment, since reopening DevTools reattaches the same guest. */
  const nativeCaptures = new WeakMap<Electron.WebContents, number>();
  const startNudging = (tab: AttachedTab) => {
    tab.nudging ??= runFork(nudgePaint(tab, PAINT_NUDGE_FIRST_MS));
  };

  const endNudging = (tab: AttachedTab) => {
    tab.nudging = null;
    if (!tab.frameStalled) return;
    tab.frameStalled = false;
    syncPainting(tab);
  };

  /**
   * A hidden, minimized or covered window (which Electron reports as visible) stops drawing its
   * guest, so a wait on its next frame never ends. Electron's own capture still draws one.
   */
  const nudgePaint = (tab: AttachedTab, delayMs: number): Effect.Effect<void> =>
    Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const { webContents } = tab.debuggee;
          for (const waits of tab.frameWaits) if (!waits()) tab.frameWaits.delete(waits);
          if (
            tab.frameWaits.size === 0 ||
            tabs.get(keyOf(tab.key)) !== tab ||
            webContents.isDestroyed()
          ) {
            endNudging(tab);
            return Effect.void;
          }
          // On Windows a hidden window's throttled guest draws nothing, and capturePage cannot wake it.
          if (!tab.frameStalled) {
            tab.frameStalled = true;
            syncPainting(tab);
          }
          const inFlight = nativeCaptures.get(webContents) ?? 0;
          if (inFlight < PAINT_NUDGE_IN_FLIGHT) {
            nativeCaptures.set(webContents, inFlight + 1);
            const settled = () => {
              nativeCaptures.set(webContents, (nativeCaptures.get(webContents) ?? 1) - 1);
            };
            webContents.capturePage().then(settled, settled);
          }
          return nudgePaint(tab, Math.min(delayMs * 2, PAINT_NUDGE_LONGEST_MS));
        }),
      ),
    );

  /** Prods the guest while `work` is pending and `waits` holds; one loop serves all of a tab's waits. */
  const nudgedUntilSettled = <A>(
    tab: AttachedTab,
    waits: () => boolean,
    work: () => Promise<A>,
  ) => {
    tab.frameWaits.add(waits);
    startNudging(tab);
    return work().finally(() => {
      tab.frameWaits.delete(waits);
      if (tab.frameWaits.size > 0 || tab.nudging === null) return;
      runFork(Fiber.interrupt(tab.nudging));
      endNudging(tab);
    });
  };

  /** A command may wait on the page's next frame, so the guest stays focused until it settles. */
  const holdFocus = <A>(tab: AttachedTab, owner: string | undefined, work: () => Promise<A>) => {
    const pending = {};
    tab.focusPending.set(pending, owner);
    tab.focusUses += 1;
    setDriven(tab, true);
    releaseFocusWhenIdle(tab);
    // Dropping the hold, at a turn's end or a new document, stops the prods too.
    return nudgedUntilSettled(tab, () => tab.focusPending.has(pending), work).finally(() => {
      if (!tab.focusPending.delete(pending)) return;
      tab.focusUses += 1;
      releaseFocusWhenIdle(tab);
    });
  };

  /**
   * A scaled guest rasters at its on-screen size until the client draws it at full detail,
   * and a screenshot taken before that copies the blurred frame. A client that cannot draw
   * (a hidden window, say) only delays the capture.
   */
  const whenDrawn = (tab: AttachedTab) =>
    new Promise<void>((resolve) => {
      const id = keyOf(tab.key);
      const waiters = drawWaiters.get(id) ?? new Set();
      drawWaiters.set(id, waiters);
      const done = () => {
        waiters.delete(done);
        if (waiters.size === 0 && drawWaiters.get(id) === waiters) drawWaiters.delete(id);
        resolve();
      };
      waiters.add(done);
      runFork(Effect.sleep(CAPTURE_DRAW_WAIT).pipe(Effect.andThen(Effect.sync(done))));
    });

  /** Chromium answers a capture, and frees its wake lock, only once the guest paints a frame. */
  const paintUntilAnswered = <A>(tab: AttachedTab, send: () => Promise<A>) => {
    const sent = {};
    tab.capturing.add(sent);
    syncPainting(tab);
    const sendNudged = () => nudgedUntilSettled(tab, () => tab.capturing.has(sent), send);
    // Sent at once when already drawn, so it keeps its place among the commands after it.
    return (drawnTabs.has(keyOf(tab.key)) ? sendNudged() : whenDrawn(tab).then(sendNudged)).finally(
      () => {
        tab.capturing.delete(sent);
        syncPainting(tab);
      },
    );
  };

  /**
   * Chromium can leave a command unanswered, so the screenshot guard's release points
   * also end every focus hold: a released relay has no one waiting, and a new document
   * answers nothing pending from the old one. A released relay's screencast has no viewer.
   */
  const dropFocusHolds = (tab: AttachedTab) => {
    tab.focusPending.clear();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /**
   * Chrome undoes what a client set when it disconnects, but the relay shares the manager's
   * debugger session, so a relay that ends undoes by hand what would stall the page or the
   * person without a client: children paused on start, intercepted requests and its screencast.
   * The page's file requests stay with whoever leads it.
   */
  const resetDebuggee = (tab: AttachedTab, method: string, params: Record<string, unknown>) => {
    tab.debuggee.debugger.sendCommand(method, params).catch((cause: unknown) => {
      runFork(Effect.logWarning("Preview guest debugger was not reset.", { method, cause }));
    });
  };

  const releaseDebuggee = (tab: AttachedTab) => {
    // Disabling auto-attach detaches child sessions and releases their debugger pauses.
    resetDebuggee(tab, "Target.setAutoAttach", {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    const { sessions } = tab.fileRequests;
    for (const sessionId of sessions) if (sessionId !== undefined) sessions.delete(sessionId);
    // Requests paused for interception continue once it ends.
    resetDebuggee(tab, "Fetch.disable", {});
    // A server that denied downloads would otherwise keep the person's downloads blocked.
    resetDebuggee(tab, "Page.setDownloadBehavior", { behavior: "default" });
    if (tab.screencasts.size > 0) resetDebuggee(tab, "Page.stopScreencast", {});
  };

  /** Nobody is left to say that the agent's step ended, or to answer a dialog for it. */
  const dropAgent = (tab: AttachedTab) => {
    const { webContents } = tab.debuggee;
    endAgentStep(activityOf(webContents));
    cancelHeldDialog(webContents);
  };

  const dropRelay = (tab: AttachedTab) => {
    if (tab.relay !== null) releaseDebuggee(tab);
    tab.relay = null;
    tab.screencasts.clear();
    // A person's download then goes where Electron puts it, not where a departed server asked.
    tab.downloadDirectory = null;
    tab.pendingDownloadGuid = null;
    tab.agentUsed = false;
    dropAgent(tab);
    dropFocusHolds(tab);
  };

  /** An owner that leaves without stopping would otherwise keep the screencast running unseen. */
  const leaveScreencast = (tab: AttachedTab, owner: string | undefined) => {
    if (!tab.screencasts.delete(owner)) return;
    if (tab.screencasts.size === 0) {
      resetDebuggee(tab, "Page.stopScreencast", {});
    } else {
      void tab.debuggee.debugger
        .sendCommand(
          "Page.startScreencast",
          mergeScreencastParams([...tab.screencasts.values()].map((entry) => entry.params)),
        )
        .catch(() => {});
    }
  };

  /** A detached session, such as a closed viewer, waits on nothing it sent. */
  const dropSessionHolds = (tab: AttachedTab, owner: string) => {
    leaveScreencast(tab, owner);
    for (const [pending, holder] of tab.focusPending) {
      if (holder === owner) tab.focusPending.delete(pending);
    }
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /**
   * A command the server stopped waiting on, such as a timed-out screenshot or evaluation,
   * may never settle; the turn's end ends every focus hold. The agent also sends on its own extra
   * session, so this cannot spare other sessions; a viewer's screencast still holds.
   */
  const endAgentTurn = (threadId: string) => {
    agentTurns.delete(threadId);
    for (const tab of tabs.values()) {
      if (tab.key.threadId !== threadId) continue;
      tab.agentUsed = false;
      // Still sent in turn, so the queue keeps moving, but no longer kept focused.
      for (const waiting of tab.waitingScreenshots) waiting.held = false;
      dropFocusHolds(tab);
    }
  };

  /**
   * The one place where a dialog of the page's is answered over the relay. Chromium closes it
   * within this call, so nobody can be asked about it, or answer it, in between.
   */
  const answerDialog = (
    tab: AttachedTab,
    { dialogId, viewer, ...answer }: Record<string, unknown>,
    sessionId: string | undefined,
  ) => {
    // Playwright dismisses a dialog that nothing listens for yet, and knows no id for it.
    if (tab.dialogId === null || (dialogId !== undefined && dialogId !== tab.dialogId)) {
      return Promise.reject(new Error("This dialog is no longer open."));
    }
    const activity = activityOf(tab.debuggee.webContents);
    if (viewer === true) {
      takeOver(activity);
      actedNow(activity, "viewerPressedAt");
    } else if (activity.dialog?.personAsked) {
      return Promise.reject(new Error("A person answers this dialog."));
    } else {
      actedNow(activity, "agentActedAt");
    }
    return tab.debuggee.debugger.sendCommand("Page.handleJavaScriptDialog", answer, sessionId);
  };

  const relayFor = (tab: AttachedTab) => {
    if (tab.relay) return tab.relay;
    const { webContents, debugger: debuggee, cookiesCleared } = tab.debuggee;
    const activity = activityOf(webContents);
    const routeHidden = routeMouseToFrame(debuggee, tab.frameSessions, watchFrameDetach(tab));
    // Read when the pointer queue reaches the event: a guest the window shows routes its own input.
    const routeMouse: PointerRoute = (params) =>
      shownTabs.get(keyOf(tab.key)) === true ? Promise.resolve(null) : routeHidden(params);
    // The annotation overlay lives in the guest and takes any input sent there as the
    // person's at this window, so relayed input waits until they finish.
    const annotated = (method: string) =>
      method.startsWith("Input.") && tab.debuggee.annotating?.() === true;
    const detachedOwners = new Set<string>();
    /** Whether the session that sent something still stands, and the connection it came over. */
    const connected = (owner: string | undefined) =>
      tab.relay === relay && (owner === undefined || !detachedOwners.has(owner));
    const send = async (
      method: string,
      params: Record<string, unknown>,
      sessionId: string | undefined,
      {
        owner,
        by,
        acted,
      }: Pick<RelayedInput, "by"> & {
        readonly owner: string | undefined;
        readonly acted: () => void;
      },
    ) => {
      const ready = async () => {
        for (;;) {
          if (!connected(owner)) throw new Error("The preview connection that sent this closed.");
          if (annotated(method)) throw new Error(t(ANNOTATING_MESSAGE));
          acted();
          if (tab.fileRequests.change === null) return;
          await tab.fileRequests.change;
        }
      };
      const deliver: InputDelivery = async (dispatch) => {
        // Asked again: all of it can change while the input waits its turn.
        await ready();
        if (method === "Input.dispatchKeyEvent" && KEY_PRESS.has(params["type"])) {
          activity.personShortcuts.delete(chordOf(params["key"], params["modifiers"]));
        }
        const { promise: left, resolve: leave } = Promise.withResolvers<unknown>();
        const input: RelayedInput = {
          by,
          params,
          sentAt: performance.now(),
          heard: false,
          awaited: true,
          pageLeft: () => {
            inputAnswered(activity, input);
            leave({});
          },
        };
        // A busy page handles input long after it was sent.
        activity.relayedInput.add(input);
        // While one frame hangs with it, the others are the person's to use.
        void elapsed(FRAME_ANSWER_WAIT).then(() => {
          if (input.awaited && activity.relayedInput.has(input)) askFrames(activity, input);
        });
        const handOver = () => {
          activity.sendingInput = true;
          try {
            return dispatch();
          } finally {
            activity.sendingInput = false;
          }
        };
        try {
          const answer = await Promise.race([handOver(), left]);
          inputAnswered(activity, input);
          return answer;
        } catch (cause) {
          answerLost(activity, input);
          throw cause;
        }
      };
      // The page's focus decides how typed input goes there, so it is read after this wait.
      if (method.startsWith("Input.")) await ready();
      const result = await sendPageCommand(
        webContents,
        debuggee,
        method,
        params,
        sessionId,
        routeMouse,
        deliver,
      );
      if (method === "Network.clearBrowserCookies") await cookiesCleared?.();
      return result;
    };
    /** Viewers and recordings stream; the agent's own sessions never do. */
    const streamingOwners = new Set<string>();
    const relay: CdpRelayConnection = createCdpRelayConnection(
      {
        send: (method, params, sessionId, owner) => {
          // A child session's screencast is not the page's, such as a late one on a detached session.
          const stream =
            sessionId === undefined && method === "Page.startScreencast"
              ? (tab.screencasts.get(owner) ?? { started: false, pending: 0, params })
              : undefined;
          if (stream) {
            stream.pending += 1;
            stream.params = params;
            tab.screencasts.set(owner, stream);
            if (owner !== undefined) streamingOwners.add(owner);
            params = mergeScreencastParams(
              [...tab.screencasts.values()].map((entry) => entry.params),
            );
            syncPainting(tab);
          } else if (sessionId === undefined && method === "Page.stopScreencast") {
            tab.screencasts.delete(owner);
            syncPainting(tab);
            // The others keep streaming at their own parameters.
            if (tab.screencasts.size > 0) {
              method = "Page.startScreencast";
              params = mergeScreencastParams(
                [...tab.screencasts.values()].map((entry) => entry.params),
              );
            }
          }
          if (annotated(method)) return Promise.reject(new Error(t(ANNOTATING_MESSAGE)));
          if (method === "Page.handleJavaScriptDialog") return answerDialog(tab, params, sessionId);
          if (method === FILE_REQUESTS_METHOD) {
            return listenForFileRequests(tab.fileRequests, sessionId, params["enabled"] === true);
          }
          // Scripts and navigations are the server's own too: `agentStep` tells which are the agent's.
          const acts = method.startsWith("Input.");
          const fromAgent = owner === undefined || !streamingOwners.has(owner);
          const by = fromAgent
            ? "agentActedAt"
            : POINTER_TRAVEL.has(params["type"])
              ? null
              : "viewerPressedAt";
          const acted = () => {
            actedNow(activity, "relayedAt");
            if (by === "viewerPressedAt") takeOver(activity);
            if (by !== null) actedNow(activity, by);
          };
          if (fromAgent && PAGE_USE_METHOD.test(method)) tab.agentUsed = true;
          if (acts) acted();
          // Waits for focus emulation; insertText and other non-CDP input would not queue behind it.
          const forward = (current?: () => boolean) => {
            const change = tab.focusChange;
            const stale = () => tab.relay !== relay || (current !== undefined && !current());
            const sendUnlessStale = () =>
              stale()
                ? Promise.reject(new Error("The page this screenshot was for has moved on."))
                : send(method, params, sessionId, { owner, by, acted });
            const run = () =>
              current === undefined || stale()
                ? sendUnlessStale()
                : paintUntilAnswered(tab, sendUnlessStale);
            return change === null ? run() : change.then(run);
          };
          return method === "Page.captureScreenshot"
            ? takeScreenshot(
                tab,
                () => connected(owner),
                (current, held) =>
                  held ? holdFocus(tab, owner, () => forward(current)) : forward(current),
              )
            : method === "Page.startScreencast"
              ? holdFocus(tab, owner, forward).then(
                  (result) => {
                    if (stream) {
                      stream.pending -= 1;
                      stream.started = true;
                      // A detach's stop can overtake a start still waiting on focus; nobody owns it now.
                      if (tab.screencasts.get(owner) !== stream && tab.screencasts.size === 0) {
                        void debuggee.sendCommand("Page.stopScreencast").catch(() => {});
                      }
                    }
                    return result;
                  },
                  (cause: unknown) => {
                    if (stream) stream.pending -= 1;
                    // A viewer can outlive a refused start; its running or pending stream still holds it.
                    if (
                      stream &&
                      !stream.started &&
                      stream.pending === 0 &&
                      tab.relay === relay &&
                      tab.screencasts.get(owner) === stream
                    ) {
                      leaveScreencast(tab, owner);
                    }
                    releaseFocusWhenIdle(tab);
                    syncPainting(tab);
                    throw cause;
                  },
                )
              : holdFocus(tab, owner, forward);
        },
        sessionDetached: (owner) => {
          detachedOwners.add(owner);
          dropSessionHolds(tab, owner);
        },
        receivesScreencast: (owner) => tab.screencasts.has(owner),
        ackScreencastFrame: (frameId) =>
          void debuggee
            .sendCommand("Page.screencastFrameAck", { sessionId: frameId })
            .catch(() => {}),
        targetId: () =>
          debuggee
            .sendCommand("Target.getTargetInfo")
            .then((result: { targetInfo: { targetId: string } }) => result.targetInfo.targetId),
        url: () => webContents.getURL(),
        title: () => webContents.getTitle(),
        userAgent: () => webContents.getUserAgent(),
        // Set once Chromium answers, which can be after the server released this relay.
        setDownloadDirectory: (directory) => {
          if (tab.relay === relay) tab.downloadDirectory = directory;
        },
      },
      (message) => {
        if (tab.relay === relay && tabs.get(keyOf(tab.key)) === tab) {
          emit({ type: "cdp", ...tab.key, message });
        }
      },
      // Announcing the tab again would reconnect Playwright, and the page could
      // replay the same oversized event, so the tab stays detached.
      () => {
        if (tab.relay !== relay || tabs.get(keyOf(tab.key)) !== tab) return;
        releaseDebuggee(tab);
        setDriven(tab, false);
        loseServer(tab.key);
      },
    );
    tab.relay = relay;
    return relay;
  };

  // CDP supplies the path before this runs; otherwise Electron opens a Save dialog.
  const placeDownload = (source: Electron.WebContents, item: Electron.DownloadItem) => {
    const tab = [...tabs.values()].find(
      (candidate) => candidate.debuggee.webContents === source && candidate.downloadDirectory,
    );
    if (!tab?.downloadDirectory || !tab.pendingDownloadGuid) return false;
    item.setSavePath(NodePath.join(tab.downloadDirectory, tab.pendingDownloadGuid));
    tab.pendingDownloadGuid = null;
    return true;
  };

  /** Ends what the server does in a tab, whose page and debugger can go on without it. */
  const loseServer = (key: DesktopBrowserTabKey) => {
    const id = keyOf(key);
    const tab = tabs.get(id);
    if (!tab) return;
    tabs.delete(id);
    const announced = tab.stopWaiting === null;
    tab.stopWaiting?.();
    tab.relay = null;
    dropAgent(tab);
    tab.debuggee.debugger.off("message", tab.onMessage);
    tab.debuggee.webContents.off("did-navigate", tab.onNewDocument);
    syncRendering(tab);
    // Input routed to a frame would wait for a detach event the tab no longer hears.
    const listeners = [...tab.frameDetachListeners.values()].flatMap((set) => [...set]);
    tab.frameDetachListeners.clear();
    // A route resolved after this would find no session and go to the page.
    tab.frameSessions.clear();
    for (const listener of listeners) listener();
    syncPainting(tab);
    if (announced) emit({ type: "detached", ...key });
  };

  const detach = (key: DesktopBrowserTabKey) => {
    // The page's debugger goes too, and takes along what it was told.
    fileRequests.delete(keyOf(key));
    loseServer(key);
  };

  const attach = (key: DesktopBrowserTabKey, debuggee: DesktopBrowserTabDebugger) => {
    const id = keyOf(key);
    if (tabs.get(id)?.debuggee.webContents === debuggee.webContents) return;
    loseServer(key);
    const known = fileRequests.get(id);
    const requests: FileRequests =
      known?.debuggee.webContents === debuggee.webContents
        ? known
        : { debuggee, sessions: new Set(), taken: false, change: null, expiring: false };
    fileRequests.set(id, requests);
    const tab: AttachedTab = {
      key,
      debuggee,
      relay: null,
      screenshotTurn: null,
      waitingScreenshots: [],
      downloadDirectory: null,
      pendingDownloadGuid: null,
      fileRequests: requests,
      dialogId: null,
      driven: false,
      releaseRendering: null,
      focusChange: null,
      focusUses: 0,
      focusPending: new Map(),
      capturing: new Set(),
      frameWaits: new Set(),
      frameSessions: new Map(),
      frameDetachListeners: new Map(),
      nudging: null,
      frameStalled: false,
      painting: false,
      agentUsed: false,
      focusReleasing: false,
      screencasts: new Map(),
      onMessage: (_event, method, params, sessionId) => {
        if (method === "Page.downloadWillBegin") {
          const guid = (params as { guid?: unknown } | undefined)?.guid;
          tab.pendingDownloadGuid = typeof guid === "string" ? guid : null;
        } else if (method === "Page.javascriptDialogOpening") {
          tab.dialogId = String(++dialogs);
          params = { ...(params as object), dialogId: tab.dialogId } satisfies DesktopDialogOpening;
        } else if (method === "Page.javascriptDialogClosed") {
          tab.dialogId = null;
          const closed = activityOf(debuggee.webContents).dialog;
          setDialog(debuggee.webContents, null);
          closed?.page.withdraw();
        }
        trackFrameSession(tab, method, params);
        tab.relay?.event(method, params, sessionId);
      },
      // A screenshot pending when the page loads a new document, a reload included, can
      // stay unanswered. A crashed page lands here once it reloads, well after its renderer died.
      onNewDocument: () => {
        // Before the next screenshot starts, so its own holds survive.
        tab.capturing.clear();
        dropFocusHolds(tab);
        if (tab.screenshotTurn !== null) nextScreenshot(tab);
      },
      stopWaiting: null,
    };
    tabs.set(id, tab);
    activityOf(debuggee.webContents);
    debuggee.debugger.on("message", tab.onMessage);
    debuggee.webContents.on("did-navigate", tab.onNewDocument);
    const announce = () => {
      emit({ type: "attached", ...key });
      const shown = shownTabs.get(id);
      if (shown !== undefined) emit({ type: "shown", ...key, shown });
      if (endWait(id)) syncAwaitedRendering();
    };
    if (!debuggee.webContents.isLoadingMainFrame()) {
      announce();
      return;
    }
    // Electron does not pause a guest for the debugger, so Playwright connecting during its first
    // commit builds its utility world in the discarded document and every wait on it hangs.
    const { webContents } = debuggee;
    // ERR_ABORTED is a newer navigation replacing this one, whose commit is still to come.
    const onFailLoad = (
      _event: Electron.Event,
      code: number,
      _description: string,
      _url: string,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame && code !== ERR_ABORTED) ready();
    };
    const ready = () => {
      if (tab.stopWaiting === null) return;
      // The manager's cleanup for a destroyed guest can still be queued behind another tab's attach.
      if (webContents.isDestroyed()) return detach(key);
      tab.stopWaiting();
      announce();
    };
    const timeout = runFork(
      Effect.sleep(FIRST_PAGE_TIMEOUT).pipe(Effect.andThen(Effect.sync(ready))),
    );
    tab.stopWaiting = () => {
      tab.stopWaiting = null;
      webContents.off("dom-ready", ready);
      webContents.off("did-stop-loading", ready);
      webContents.off("did-fail-load", onFailLoad);
      runFork(Fiber.interrupt(timeout));
    };
    webContents.on("dom-ready", ready);
    webContents.on("did-stop-loading", ready);
    webContents.on("did-fail-load", onFailLoad);
  };

  const setShown = (key: DesktopBrowserTabKey, shown: boolean | undefined) => {
    const id = keyOf(key);
    if (shown === undefined) {
      shownTabs.delete(id);
      return;
    }
    if (shownTabs.get(id) === shown) return;
    shownTabs.set(id, shown);
    if (tabs.get(id)?.stopWaiting === null) emit({ type: "shown", ...key, shown });
  };

  const setCaptureDrawn = (key: DesktopBrowserTabKey, drawn: boolean | undefined) => {
    const id = keyOf(key);
    if (!drawn) {
      drawnTabs.delete(id);
      return;
    }
    drawnTabs.add(id);
    for (const done of drawWaiters.get(id) ?? []) done();
    drawWaiters.delete(id);
  };

  const loadFailed: DesktopBrowserHost["Service"]["loadFailed"] = (key, failure) => {
    if (tabs.has(keyOf(key))) emit({ type: "loadFailed", ...key, ...failure });
  };

  const awaitTab = (key: DesktopBrowserTabKey, active: boolean) => {
    const id = keyOf(key);
    if (!active) endWait(id);
    // The server then runs the tab headless rather than wait out its timeout.
    else if (mainWindow === null) emit({ type: "declined", ...key });
    else if (tabs.get(id)?.stopWaiting !== null) {
      const wait = { key };
      awaited.set(id, wait);
      // The server has stopped waiting by then, so an `awaiting: false` lost on the way,
      // whichever pipe or process failed, cannot keep the window rendering. A newer wait for
      // the same tab replaces this timer.
      runLease(
        id,
        Effect.sleep(DESKTOP_BROWSER_ATTACH_WAIT_MS).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (awaited.get(id) !== wait) return;
              awaited.delete(id);
              syncAwaitedRendering();
            }),
          ),
        ),
      );
    }
    syncAwaitedRendering();
  };

  const setMainWindow = (webContents: Electron.WebContents | null) => {
    mainWindow = webContents;
    if (webContents === null) {
      for (const { key } of awaited.values()) emit({ type: "declined", ...key });
      endAllWaits();
    }
    syncAwaitedRendering();
  };

  const handleCommandLine = (line: string) =>
    Effect.sync(() => {
      const command = decodeCommand(line);
      if (Option.isNone(command)) return;
      if (command.value.type === "turn") {
        if (command.value.active) agentTurns.add(command.value.threadId);
        else endAgentTurn(command.value.threadId);
        return;
      }
      if (command.value.type === "awaiting") {
        const { threadId, tabId, active } = command.value;
        awaitTab({ threadId, tabId }, active);
        return;
      }
      const tab = tabs.get(keyOf(command.value));
      if (!tab) return;
      if (command.value.type === "pointer") {
        const { threadId, tabId, phase, x, y } = command.value;
        runFork(PubSub.publish(pointers, { key: { threadId, tabId }, phase, x, y }));
        return;
      }
      if (command.value.type === "release") {
        dropRelay(tab);
        return;
      }
      if (command.value.type === "agentStep") {
        const activity = activityOf(tab.debuggee.webContents);
        if (command.value.active) {
          activity.agentStep = true;
          actedNow(activity, "agentActedAt");
        } else endAgentStep(activity);
        return;
      }
      if (command.value.type === "viewerActed") {
        const activity = activityOf(tab.debuggee.webContents);
        takeOver(activity);
        actedNow(activity, "viewerPressedAt");
        return;
      }
      relayFor(tab).receive(command.value.message);
    });

  const claimGuest = (
    source: Electron.WebContents,
    opener: GuestOpener,
    tabKey: DesktopBrowserTabKey | null = null,
  ) => {
    const activity = activityOf(source);
    activity.opener = opener;
    activity.tabKey = tabKey;
    // Its first page can have asked already.
    reportPersonAnswers(source);
    syncFileRequests(activity);
  };

  const personPressed = (activity: GuestActivity) => {
    takeOver(activity);
    actedNow(activity, "personPressedAt");
  };

  // Whoever acted since says nothing of the press: a busy page can hold it that long.
  const mayBeRelayed = (source: Electron.WebContents, frame: Electron.WebFrameMain | null) => {
    const activity = guests.get(source);
    if (activity === undefined) return false;
    if (lately(Math.max(activity.relayedAt, activity.answeredAt))) return true;
    const shown = frame === null ? null : documentOf(frame);
    // One thread runs all frames of a process: one that the input's handler just added there can
    // take the rest of it, and none there can take the person's while another is busy.
    return inputHeld(activity).some(
      ({ heldBy }) =>
        heldBy === undefined ||
        shown === null ||
        busyWith(heldBy).some(({ processId }) => processId === shown.processId),
    );
  };

  const pageInput = (source: Electron.WebContents) => {
    const activity = guests.get(source);
    // Only the page's own document tells of its input, not the frames in it.
    if (activity !== undefined && !mayBeRelayed(source, source.mainFrame)) personPressed(activity);
  };

  const windowInput = (source: Electron.WebContents) => {
    const activity = guests.get(source);
    // The relay's own press comes here as it is sent, however long the page takes to answer it.
    if (activity === undefined || lately(activity.relayedAt)) return;
    personPressed(activity);
    if (activity.dialog && !activity.dialog.personAsked) askPerson(source, activity.dialog.page);
  };

  const personActed = (source: Electron.WebContents) => {
    personPressed(activityOf(source));
    // A page that waits for its answer neither reloads nor leaves.
    cancelHeldDialog(source);
  };

  // The window never hears of a key sent over the debugger, and of one typed into an unfocused page
  // while it is typed.
  const keyRelayed = (source: Electron.WebContents) => guests.get(source)?.sendingInput === true;

  // Over a cross-site frame, the window hears of a button only after it was sent, but before the
  // page answers it.
  const takeRelayedButton = (source: Electron.WebContents, button: string) => {
    const activity = guests.get(source);
    const input = (activity ? inputHeld(activity) : []).find(
      ({ params, heard }) =>
        !heard && params["type"] === "mouseReleased" && params["button"] === button,
    );
    if (input) input.heard = true;
    return input !== undefined;
  };

  const shortcutPressed = (source: Electron.WebContents, shortcut: Shortcut) => {
    const { personShortcuts } = activityOf(source);
    const chord = chordOfShortcut(shortcut);
    personShortcuts.set(chord, (personShortcuts.get(chord) ?? 0) + 1);
  };

  const takeUnusedShortcut = (source: Electron.WebContents, shortcut: Shortcut) => {
    const { personShortcuts } = activityOf(source);
    const chord = chordOfShortcut(shortcut);
    const presses = personShortcuts.get(chord) ?? 0;
    if (presses > 0) personShortcuts.set(chord, presses - 1);
    return presses > 0;
  };

  const downloadBegan = (source: Electron.WebContents, item: Electron.DownloadItem) => {
    const activity = guests.get(source);
    // Redirects follow the address that the navigation started with.
    if (activity && item.getURLChain()[0] === activity.agentNavigation) {
      endAgentNavigation(activity, false);
    }
  };

  const personLedPage = (source: Electron.WebContents) => {
    const activity = guests.get(source);
    return activity !== undefined && personCaused(activity);
  };

  const agentLedPage = (source: Electron.WebContents) => {
    const activity = guests.get(source);
    if (activity === undefined) return false;
    const { opener, agentActedAt, viewerPressedAt, personPressedAt } = activity;
    // As with downloads, a script left running in the agent's tab acts for the agent.
    if (opener === "agent") return agentActedAt >= Math.max(viewerPressedAt, personPressedAt);
    return agentActs(activity);
  };

  const pageDialogOpened = (source: Electron.WebContents, page: PageDialog) => {
    if (!agentLedPage(source)) return askPerson(source, page);
    const tab = tabOf(source);
    if (tab && tab.dialogId !== null && tab.relay?.hearsDialogs()) {
      setDialog(source, { page, personAsked: false });
      return;
    }
    runFork(
      Effect.logInfo("A page dialog in an agent's tab was answered with Cancel.", {
        webContentsId: source.id,
      }),
    );
    page.dismiss();
  };

  const pageDialogAnswered = (source: Electron.WebContents, byPerson: boolean) => {
    if (byPerson) personPressed(activityOf(source));
    // While devtools hold the debugger, or nothing listens over it, only this says that it ended.
    setDialog(source, null);
    const tab = tabOf(source);
    if (tab) tab.dialogId = null;
  };

  const pageDialogClosed = (source: Electron.WebContents) => {
    setDialog(source, null);
    const tab = tabOf(source);
    if (!tab || tab.dialogId === null) return;
    // A renderer that dies takes its dialog along, and the debugger never says that it closed.
    tab.dialogId = null;
    tab.relay?.event("Page.javascriptDialogClosed", { result: false, userInput: "" }, "");
  };

  /** Counts backends that subscribed, so one that leaves after its successor came keeps out of its way. */
  let backends = 0;
  // A backend that leaves ends its turns, waits and relays without telling us. Its turns kept
  // the guests it drove focused; with no relay they drop their holds once idle.
  const forgetBackend = () => {
    agentTurns.clear();
    endAllWaits();
    syncAwaitedRendering();
    for (const tab of tabs.values()) dropRelay(tab);
  };

  // The windows and guests can outlive the host: its end lets go of them as a backend's does,
  // and what it kept rendering and focused throttles again.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      forgetBackend();
      for (const tab of tabs.values()) setDriven(tab, false);
    }),
  );

  const announceAll = Effect.gen(function* () {
    forgetBackend();
    for (const { key } of personAnswers.values()) {
      yield* PubSub.publish(outbox, { type: "personAnswers", ...key, active: true });
    }
    yield* Effect.forEach(
      [...tabs.values()],
      (tab) => {
        dropRelay(tab);
        // Announced once its first page is up.
        if (tab.stopWaiting !== null) return Effect.void;
        const shown = shownTabs.get(keyOf(tab.key));
        return PubSub.publish(outbox, { type: "attached", ...tab.key }).pipe(
          Effect.andThen(
            shown !== undefined
              ? PubSub.publish(outbox, { type: "shown", ...tab.key, shown })
              : Effect.void,
          ),
        );
      },
      { discard: true },
    );
  });

  return DesktopBrowserHost.of({
    pointers: Stream.fromPubSub(pointers),
    painting: Stream.fromPubSub(painting),
    acts: Stream.fromPubSub(acts),
    // Subscribes before announcing, so no attach falls between the two.
    events: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(outbox);
        const backend = ++backends;
        yield* announceAll;
        return Stream.fromSubscription(subscription).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              if (backend === backends) forgetBackend();
            }),
          ),
        );
      }),
    ).pipe(Stream.map((event) => lineEncoder.encode(`${encodeEvent(event)}\n`))),
    handleCommandLine,
    attach,
    detach,
    loadFailed,
    setShown,
    setCaptureDrawn,
    placeDownload,
    claimGuest,
    guestOpener: (source) => guests.get(source)?.opener,
    pageInput,
    mayBeRelayed,
    windowInput,
    personActed,
    pageDialogOpened,
    pageDialogAnswered,
    pageDialogClosed,
    keyRelayed,
    takeRelayedButton,
    shortcutPressed,
    takeUnusedShortcut,
    downloadBegan,
    personLedPage,
    keepRendering,
    agentLedPage,
    setMainWindow,
  });
});

export const layer = Layer.effect(DesktopBrowserHost, make);
