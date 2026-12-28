import { msg, t } from "@t3tools/shared/i18n";
// CDP input follows shared window focus; send directly to unfocused guests to avoid typing into the app.

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const FOCUS_ROUTED_INPUT = new Set([
  "Input.insertText",
  "Input.dispatchKeyEvent",
  "Input.imeSetComposition",
]);

/** Direct input reaches only the main-frame process; insertText crashes when a cross-site frame has focus. */
const FOCUSED_DOCUMENT = `(() => {
  let doc = document;
  for (;;) {
    const active = doc.activeElement;
    if (active?.tagName !== "IFRAME" && active?.tagName !== "FRAME") return doc;
    if (!active.contentDocument) return null;
    doc = active.contentDocument;
  }
})()`;

/** Electron runs editing commands only for CDP keys; exclude clipboard commands to preserve the user's clipboard. */
const EDITING_COMMANDS = new Set(["selectAll", "undo", "redo"]);

const CROSS_SITE_FOCUS_MESSAGE =
  // oxlint-disable-next-line t3code/no-untranslated-text -- error text returned to the agent driving the preview, not UI copy
  "The page's focus is inside a cross-site frame, which takes typed input only while the preview has focus. Click the field first.";

const ARROW_KEYS: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};
const NAMED_KEYS = new Set([
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "PrintScreen",
]);
/** The modifiers of CDP input, by Electron's name for each. */
export const MODIFIER_BITS = [
  [1, "alt"],
  [2, "control"],
  [4, "meta"],
  [8, "shift"],
] as const;

const keyCodeFor = (key: string) => {
  if ([...key].length === 1) return key;
  if (ARROW_KEYS[key]) return ARROW_KEYS[key];
  return NAMED_KEYS.has(key) || /^F(?:[1-9]|1\d|2[0-4])$/u.test(key) ? key : null;
};

/** Electron derives text from keyCode, so typed text needs separate char events. */
export const toKeyboardInputEvents = (
  params: Record<string, unknown>,
): Array<Electron.KeyboardInputEvent> => {
  const bits = typeof params["modifiers"] === "number" ? params["modifiers"] : 0;
  const modifiers = MODIFIER_BITS.flatMap(([bit, name]) => (bits & bit ? [name] : []));
  const text = typeof params["text"] === "string" ? params["text"] : "";
  const chars = [...text].map((char) => ({ type: "char" as const, keyCode: char, modifiers }));
  const keyCode = keyCodeFor(typeof params["key"] === "string" ? params["key"] : "");
  switch (params["type"]) {
    case "keyDown":
      return [...(keyCode ? [{ type: "rawKeyDown" as const, keyCode, modifiers }] : []), ...chars];
    case "rawKeyDown":
    case "keyUp":
      return keyCode ? [{ type: params["type"], keyCode, modifiers }] : [];
    case "char":
      return chars;
    default:
      return [];
  }
};

const evaluate = async (debuggee: Electron.Debugger, expression: string) => {
  const reply = (await debuggee.sendCommand("Runtime.evaluate", {
    expression,
    returnByValue: true,
  })) as { readonly result?: { readonly value?: unknown } };
  return reply.result?.value;
};

/** Host focus shared by the presses in flight in one window, so a later press keeps the field an earlier one saved. */
const HOST_FOCUS = "globalThis.__t3PreviewFocus";

/** A CDP pointer press focuses the guest's native view even with focus emulation enabled. */
const sendPointerPress = async (
  webContents: Electron.WebContents,
  dispatch: () => Promise<unknown>,
) => {
  const host = webContents.hostWebContents;
  if (!host || host.isDestroyed() || webContents.focusedFrame) return dispatch();
  // Focus in a webview with a press in flight came from that press, so keep the earlier save.
  await host.executeJavaScript(`(() => {
    const state = (${HOST_FOCUS} ??= { saved: null, presses: [] });
    const active = document.activeElement;
    let pressed = false;
    try {
      pressed = active?.tagName === "WEBVIEW" && state.presses.includes(active.getWebContentsId());
    } catch {}
    if (!pressed) {
      state.saved = active && active !== document.body && active.tagName !== "WEBVIEW" ? active : null;
    }
    state.presses.push(${webContents.id});
  })()`);
  try {
    return await dispatch();
  } finally {
    if (!host.isDestroyed()) {
      // Membership check: a host reload starts a new state without this press.
      await host.executeJavaScript(`(() => {
        const state = ${HOST_FOCUS};
        const index = state ? state.presses.indexOf(${webContents.id}) : -1;
        if (index < 0) return;
        state.presses.splice(index, 1);
        if (state.presses.length === 0) delete ${HOST_FOCUS};
        const current = document.activeElement;
        try {
          if (state.saved?.isConnected && current?.tagName === "WEBVIEW" &&
              current.getWebContentsId() === ${webContents.id}) state.saved.focus({ preventScroll: true });
        } catch {}
      })()`);
    }
  }
};

/** Calls `listener` once the frame session, which still stands, detaches; returns a stop. */
export type FrameDetachWatch = (sessionId: string, listener: () => void) => () => void;

interface FrameRoute {
  readonly params: Record<string, unknown>;
  readonly sessionId: string;
  readonly onDetach: FrameDetachWatch;
}

/** Moves a page point into the cross-site frame under it, if one has a session; null when none does. */
export type PointerRoute = (params: Record<string, unknown>) => Promise<FrameRoute | null>;

export const FRAME_GONE_MESSAGE = msg(
  "The frame under the pointer went away before it took this input. Check the page before retrying.",
);

/** Elements that show another document in a frame of their own. */
const FRAME_OWNERS = new Set(["iframe", "frame", "object", "embed"]);
const MAX_FRAME_DEPTH = 8;
const LOOKUP_DEADLINE = "1 second";

/**
 * Chromium picks a pointer event's frame by hit-testing what the window composites, so on a
 * guest the window does not show, input over a cross-site frame lands on the page instead.
 * That frame's own session takes the event at frame-local coordinates.
 */
export const routeMouseToFrame =
  (
    debuggee: Electron.Debugger,
    frameSessions: ReadonlyMap<string, string>,
    onDetach: FrameDetachWatch,
  ): PointerRoute =>
  async (params) => {
    // A wheel over a frame that cannot scroll would no longer reach the page behind it.
    if (params["type"] === "mouseWheel" || frameSessions.size === 0) return null;
    // A frame that was there as the event came is known as one, even if it leaves meanwhile.
    const known = new Map(frameSessions);
    const routed = await locateFrame(debuggee, known, params);
    // The page that showed a frame has nothing to do with an event meant for it. Once one left,
    // nothing tells whether a press was: what the page has there now can be what was behind it.
    // Moves and releases do little by themselves, and a page needs the release of its press.
    const needed =
      params["type"] === "mousePressed" ? [...known.values()] : routed ? [routed.sessionId] : [];
    const standing = new Set(frameSessions.values());
    if (!needed.every((session) => standing.has(session))) throw new Error(t(FRAME_GONE_MESSAGE));
    return routed && { ...routed, onDetach };
  };

/** Chromium can drop the reply to input on a frame that detaches before acknowledging it. */
const sendToFrame = (debuggee: Electron.Debugger, method: string, route: FrameRoute) =>
  new Promise<unknown>((resolve, reject) => {
    const stop = route.onDetach(route.sessionId, () => reject(new Error(t(FRAME_GONE_MESSAGE))));
    debuggee.sendCommand(method, route.params, route.sessionId).then(resolve, reject).finally(stop);
  });

/**
 * What the page or a frame says of itself; null if it cannot, or takes too long. Chromium never
 * answers for a frame that detaches mid-navigation.
 */
const lookUp = <A>(
  debuggee: Electron.Debugger,
  method: string,
  params: Record<string, unknown>,
  sessionId: string | undefined,
) =>
  Effect.runPromise(
    Effect.promise(async (): Promise<A | null> => {
      try {
        return await debuggee.sendCommand(method, params, sessionId);
      } catch {
        return null;
      }
    }).pipe(Effect.timeoutOption(LOOKUP_DEADLINE), Effect.map(Option.getOrNull)),
  );

/**
 * The innermost cross-site frame under a page point, with the point in its viewport; null for the
 * page itself. A frame that does not say what it has there takes the event itself.
 */
const locateFrame = async (
  debuggee: Electron.Debugger,
  frameSessions: ReadonlyMap<string, string>,
  params: Record<string, unknown>,
) => {
  let { x, y } = params;
  if (typeof x !== "number" || typeof y !== "number") return null;
  let sessionId: string | undefined;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    const metrics = await lookUp<{
      readonly cssLayoutViewport: { readonly pageX: number; readonly pageY: number };
    }>(debuggee, "Page.getLayoutMetrics", {}, sessionId);
    if (metrics === null) break;
    const { pageX, pageY } = metrics.cssLayoutViewport;
    // The lookup takes whole document pixels; the event and box model use the viewport.
    const hit = await lookUp<{ readonly backendNodeId: number }>(
      debuggee,
      "DOM.getNodeForLocation",
      { x: Math.round(x + pageX), y: Math.round(y + pageY), includeUserAgentShadowDOM: true },
      sessionId,
    );
    if (hit === null) break;
    const { backendNodeId } = hit;
    const described = await lookUp<{
      readonly node: { readonly localName: string; readonly frameId?: string };
    }>(debuggee, "DOM.describeNode", { backendNodeId }, sessionId);
    if (described === null) break;
    const { localName, frameId } = described.node;
    // A cross-site frame's target id is its frame id; a same-site frame has no session,
    // and a document's own root element names the frame it is already in.
    const frameSession = frameId === undefined ? undefined : frameSessions.get(frameId);
    // An element without its frame shows none, or left its page and took the frame along.
    const mayHaveLeft = frameId === undefined && FRAME_OWNERS.has(localName);
    if (!mayHaveLeft && (frameSession === undefined || frameSession === sessionId)) break;
    const box = await lookUp<{ readonly model: { readonly content: ReadonlyArray<number> } }>(
      debuggee,
      "DOM.getBoxModel",
      { backendNodeId },
      sessionId,
    );
    // Its element left the page that still named it.
    if (box === null) throw new Error(t(FRAME_GONE_MESSAGE));
    if (frameSession === undefined) break;
    const xs = box.model.content.filter((_, index) => index % 2 === 0);
    const ys = box.model.content.filter((_, index) => index % 2 === 1);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    // The frame owner's border and padding belong to the page.
    if (x < left || x >= Math.max(...xs) || y < top || y >= Math.max(...ys)) break;
    x -= left;
    y -= top;
    sessionId = frameSession;
  }
  return sessionId === undefined ? null : { params: { ...params, x, y }, sessionId };
};

/**
 * Runs one dispatch of input to the page: `dispatch` hands it over at once, so nothing can stop it
 * any more, and settles as the page answers. A delivery can wait first, reject to drop the input,
 * or end before a page that never answers. `frame` is the session of the frame the input was routed
 * to, which can have left since.
 */
export type InputDelivery = (dispatch: () => Promise<unknown>, frame?: string) => Promise<unknown>;

const pointerCommands = new WeakMap<Electron.WebContents, Promise<unknown>>();

/** Focus capture crosses processes; later pointer events must not overtake the press. */
const sendPointerCommand = async (
  webContents: Electron.WebContents,
  debuggee: Electron.Debugger,
  method: string,
  params: Record<string, unknown>,
  sessionId: string | undefined,
  route: PointerRoute | undefined,
  deliver: InputDelivery,
) => {
  const previous = pointerCommands.get(webContents) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      const routed = route && sessionId === undefined ? await route(params) : null;
      const dispatch = () =>
        deliver(
          () =>
            routed
              ? sendToFrame(debuggee, method, routed)
              : debuggee.sendCommand(method, params, sessionId),
          routed?.sessionId,
        );
      return params["type"] === "mousePressed" || params["type"] === "touchStart"
        ? sendPointerPress(webContents, dispatch)
        : dispatch();
    });
  pointerCommands.set(webContents, current);
  try {
    return await current;
  } finally {
    if (pointerCommands.get(webContents) === current) pointerCommands.delete(webContents);
  }
};

/**
 * Sends one command to the guest's page, keeping reloads and input inside it. Input goes there
 * through `deliver`, once its turn comes.
 */
export const sendPageCommand = async (
  webContents: Electron.WebContents,
  debuggee: Electron.Debugger,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
  routeMouse?: PointerRoute,
  deliver: InputDelivery = (dispatch) => dispatch(),
): Promise<unknown> => {
  if (method === "Input.dispatchMouseEvent") {
    return sendPointerCommand(
      webContents,
      debuggee,
      method,
      params,
      sessionId,
      routeMouse,
      deliver,
    );
  }
  if (method === "Input.dispatchTouchEvent") {
    return sendPointerCommand(webContents, debuggee, method, params, sessionId, undefined, deliver);
  }
  const send = () => debuggee.sendCommand(method, params, sessionId);
  if (sessionId !== undefined) return method.startsWith("Input.") ? deliver(send) : send();
  // Electron's debugger routes Page.reload on a webview to its embedder window.
  if (method === "Page.reload") {
    if (params["ignoreCache"] === true) webContents.reloadIgnoringCache();
    else webContents.reload();
    return {};
  }
  if (method === "Page.stopLoading") {
    webContents.stop();
    return {};
  }
  if (!method.startsWith("Input.")) return send();
  if (!FOCUS_ROUTED_INPUT.has(method) || webContents.focusedFrame) return deliver(send);
  if ((await evaluate(debuggee, `${FOCUSED_DOCUMENT} !== null`)) !== true) {
    throw new Error(CROSS_SITE_FOCUS_MESSAGE);
  }
  switch (method) {
    case "Input.insertText":
      return deliver(async () => {
        await webContents.insertText(typeof params["text"] === "string" ? params["text"] : "");
        return {};
      });
    case "Input.dispatchKeyEvent": {
      const events = toKeyboardInputEvents(params);
      const commands = Array.isArray(params["commands"])
        ? params["commands"].filter((command) => EDITING_COMMANDS.has(command))
        : [];
      // Such as a dead key, which Electron has no name for: the page gets nothing.
      if (events.length === 0 && commands.length === 0) return {};
      return deliver(async () => {
        for (const event of events) webContents.sendInputEvent(event);
        // Runs after the page handles the keys, so the reply also waits for them.
        await evaluate(
          debuggee,
          `(() => { const doc = ${FOCUSED_DOCUMENT}; for (const name of ${JSON.stringify(commands)}) doc?.execCommand(name); return 0; })()`,
        );
        return {};
      });
    }
    default:
      throw new Error(`${method} needs the preview to have focus.`);
  }
};
