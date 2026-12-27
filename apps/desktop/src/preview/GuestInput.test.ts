import * as NodeEvents from "node:events";
import * as NodeVM from "node:vm";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  type InputDelivery,
  routeMouseToFrame,
  sendPageCommand,
  toKeyboardInputEvents,
} from "./GuestInput.ts";

const makeGuest = ({
  focused,
  focusedDocument = true,
}: {
  readonly focused: boolean;
  readonly focusedDocument?: boolean;
}) => {
  const sendCommand = vi.fn(async (method: string, params?: { expression?: string }) =>
    method === "Runtime.evaluate" && params?.expression?.endsWith("!== null")
      ? { result: { value: focusedDocument } }
      : { result: {} },
  );
  const webContents = {
    focusedFrame: focused ? {} : null,
    insertText: vi.fn(async () => {}),
    sendInputEvent: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
  };
  return {
    webContents,
    sendCommand,
    send: (method: string, params: Record<string, unknown>) =>
      sendPageCommand(
        webContents as unknown as Electron.WebContents,
        { sendCommand } as unknown as Electron.Debugger,
        method,
        params,
      ),
  };
};

/** A guest of the app's page `host` that does not have the keyboard. */
const makeUnfocusedGuest = (id: number, host: object) =>
  Object.assign(new NodeEvents.EventEmitter(), {
    id,
    focusedFrame: null,
    hostWebContents: host,
  }) as unknown as Electron.WebContents;

interface AppElement {
  readonly tagName: string;
  isConnected: boolean;
  readonly getWebContentsId: () => number;
  readonly focus: () => void;
  readonly blur: () => void;
}

/** The app's page with two fields and one browser tab for each id, and what has the keyboard there. */
const makeAppPage = (...ids: ReadonlyArray<number>) => {
  const makeElement = (tagName: string, id = 0): AppElement => {
    const element: AppElement = {
      tagName,
      isConnected: true,
      getWebContentsId: () => id,
      focus: () => {
        // As in Chromium: focus() moves the keyboard from one webview to another only by way
        // of the app's own page.
        if (tagName !== "WEBVIEW" || document.activeElement.tagName !== "WEBVIEW") {
          keyboard = element;
        }
        document.activeElement = element;
      },
      blur: () => take(body),
    };
    return element;
  };
  const take = (element: AppElement) => {
    document.activeElement = element;
    keyboard = element;
  };
  const body = makeElement("BODY");
  const field = makeElement("INPUT");
  const otherField = makeElement("INPUT");
  const tabs = new Map(ids.map((id) => [id, makeElement("WEBVIEW", id)]));
  const listeners = new Map<string, Set<() => void>>();
  const timers: Array<() => void> = [];
  const document = {
    body,
    activeElement: body,
    querySelectorAll: () => [...tabs.values()].filter((tab) => tab.isConnected),
    addEventListener: (type: string, listener: () => void) =>
      void listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)),
    removeEventListener: (type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener);
    },
  };
  let keyboard = body;
  const context = NodeVM.createContext({
    document,
    setTimeout: (run: () => void) => void timers.push(run),
  });
  const tell = (type: string) => listeners.get(type)?.forEach((listener) => listener());
  const runTimers = () => {
    for (const run of timers.splice(0)) run();
  };
  return {
    body,
    field,
    otherField,
    tab: (id: number) => tabs.get(id)!,
    /** Moves the keyboard as a press does, whatever had it. */
    take,
    /**
     * The person clicks in the app's own page, which hears of it before the keyboard moves. A
     * button can leave the keyboard where it is.
     */
    personClicks: (element: AppElement | "a button that takes no focus") => {
      tell("mousedown");
      if (typeof element !== "string") {
        take(element);
        if (element !== body) tell("focusin");
      }
      runTimers();
    },
    /** The person goes on to a field with the Tab key. */
    personTabsTo: (element: AppElement) => {
      take(element);
      tell("focusin");
      runTimers();
    },
    /** As in Chromium: the keyboard falls to the page's body, and no event tells of it. */
    closeTab: (id: number) => {
      const tab = tabs.get(id)!;
      tab.isConnected = false;
      if (document.activeElement === tab) take(body);
    },
    expectKeyboardIn: (element: AppElement) => {
      expect(document.activeElement).toBe(element);
      expect(keyboard).toBe(element);
    },
    /** Every press left the page as it found it. */
    expectNoTrace: () => {
      expect(Object.keys(context)).toEqual(["document", "setTimeout"]);
      expect([...listeners.values()].flatMap((heard) => [...heard])).toEqual([]);
    },
    host: {
      isDestroyed: () => false,
      executeJavaScript: async (script: string) => NodeVM.runInContext(script, context),
    },
  };
};

/** A relayed press on one of the page's tabs, which the tab answers only when told to. */
const startPress = (
  page: ReturnType<typeof makeAppPage>,
  id: number,
  {
    method = "Input.dispatchMouseEvent",
    type = "mousePressed",
    button = "left",
    deliver,
  }: {
    readonly method?: string;
    readonly type?: string;
    readonly button?: string;
    readonly deliver?: InputDelivery;
  } = {},
) => {
  const guest = makeUnfocusedGuest(id, page.host);
  const sent = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<unknown>();
  const heard = () => guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  const debuggee = {
    sendCommand: () => {
      // The window hears of a relayed mouse press once, and of a touch never.
      if (type === "mousePressed") heard();
      page.take(page.tab(id));
      sent.resolve();
      return answered.promise;
    },
  };
  const result = sendPageCommand(
    guest,
    debuggee as unknown as Electron.Debugger,
    method,
    { type, button },
    undefined,
    undefined,
    deliver,
  );
  return {
    guest,
    result,
    sent: sent.promise,
    /** The person clicks the same tab. */
    personClicks: () => {
      heard();
      page.take(page.tab(id));
    },
    answer: () => {
      answered.resolve({});
      return result;
    },
    /** The tab closes while its page is busy with the press. */
    close: async () => {
      page.closeTab(id);
      answered.reject(new Error("target closed while handling command"));
      await expect(result).rejects.toThrow("target closed");
    },
  };
};

describe("preview guest input", () => {
  it("types into an unfocused guest's own page, not the app's focused field", async () => {
    const guest = makeGuest({ focused: false });
    await guest.send("Input.insertText", { text: "pairing-code" });
    expect(guest.webContents.insertText).toHaveBeenCalledWith("pairing-code");
    expect(guest.sendCommand).not.toHaveBeenCalledWith("Input.insertText", expect.anything());
  });

  it("stops the guest navigation without stopping its embedder", async () => {
    let guestLoading = true;
    let hostLoading = true;
    const guest = {
      stop: () => {
        guestLoading = false;
      },
    };
    const debuggee = {
      sendCommand: async () => {
        hostLoading = false;
        return {};
      },
    };
    await sendPageCommand(
      guest as unknown as Electron.WebContents,
      debuggee as unknown as Electron.Debugger,
      "Page.stopLoading",
      {},
    );
    expect(guestLoading).toBe(false);
    expect(hostLoading).toBe(true);
  });

  it.each([
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "restore",
    },
    {
      sessionId: "child-frame",
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "restore",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchTouchEvent",
      type: "touchStart",
      outcome: "restore",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "other-field",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "removed",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "failure",
    },
  ])(
    "preserves host focus for $method in $sessionId with $outcome",
    async ({ sessionId, method, type, outcome }) => {
      const document = {
        activeElement: {} as object,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      const composer = {
        isConnected: true,
        focus: () => {
          document.activeElement = composer;
        },
      };
      const preview = { tagName: "WEBVIEW", getWebContentsId: () => 7, blur: () => {} };
      const otherField = { tagName: "INPUT" };
      document.activeElement = composer;
      const context = NodeVM.createContext({ document });
      const host = {
        isDestroyed: () => false,
        executeJavaScript: async (script: string) => NodeVM.runInContext(script, context),
      };
      const debuggee = {
        sendCommand: async () => {
          document.activeElement = outcome === "other-field" ? otherField : preview;
          if (outcome === "removed") composer.isConnected = false;
          if (outcome === "failure") throw new Error("Pointer failed");
          return {};
        },
      };
      const result = sendPageCommand(
        makeUnfocusedGuest(7, host),
        debuggee as unknown as Electron.Debugger,
        method,
        { type, x: 10, y: 10, button: "left" },
        sessionId,
      );
      if (outcome === "failure") await expect(result).rejects.toThrow("Pointer failed");
      else await result;
      expect(document.activeElement).toBe(
        outcome === "other-field" ? otherField : outcome === "removed" ? preview : composer,
      );
      expect(Object.keys(context)).toEqual(["document"]);
    },
  );

  it.each(
    (["types on", "clicks the first tab"] as const).flatMap((person) =>
      (["first", "second"] as const).flatMap((answersFirst) =>
        (["left", "right"] as const).map((button) => ({ person, answersFirst, button })),
      ),
    ),
  )(
    "leaves the keyboard with a person who $person while the $button button presses two tabs and the $answersFirst answers first",
    async ({ person, answersFirst, button }) => {
      const page = makeAppPage(7, 8);
      page.take(page.field);
      const first = startPress(page, 7, { button });
      await first.sent;
      if (person === "clicks the first tab") first.personClicks();
      const second = startPress(page, 8, { button });
      await second.sent;

      const presses = answersFirst === "first" ? [first, second] : [second, first];
      for (const press of presses) await press.answer();
      page.expectKeyboardIn(person === "types on" ? page.field : page.tab(7));
      page.expectNoTrace();
    },
  );

  it("gives the keyboard back to a tab the person clicked while the next press waited", async () => {
    const page = makeAppPage(7, 8);
    page.take(page.field);
    const first = startPress(page, 7);
    await first.sent;
    const waits = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const second = startPress(page, 8, {
      deliver: async (dispatch) => {
        waits.resolve();
        await ready.promise;
        return dispatch();
      },
    });
    await waits.promise;
    first.personClicks();
    ready.resolve();
    await second.sent;

    await second.answer();
    page.expectKeyboardIn(page.tab(7));
    await first.answer();
    page.expectKeyboardIn(page.tab(7));
    page.expectNoTrace();
  });

  it("gives the keyboard back to the person's tab when that one was pressed first", async () => {
    const page = makeAppPage(7, 8);
    // The person works in another window, so no guest reports a focused frame.
    page.take(page.tab(7));
    const first = startPress(page, 7);
    await first.sent;
    const second = startPress(page, 8);
    await second.sent;

    await second.answer();
    page.expectKeyboardIn(page.tab(7));
    await first.answer();
    page.expectKeyboardIn(page.tab(7));
    page.expectNoTrace();
  });

  it.each(
    (["types on", "clicks the first tab"] as const).flatMap((person) =>
      (["first", "second"] as const).flatMap((endsFirst) =>
        (["left", "right"] as const).map((button) => ({ person, endsFirst, button })),
      ),
    ),
  )(
    "leaves the keyboard with a person who $person when the second of two tabs under a $button press closes and the $endsFirst press ends first",
    async ({ person, endsFirst, button }) => {
      const page = makeAppPage(6, 7, 8);
      page.take(page.tab(6));
      const first = startPress(page, 7, { button });
      await first.sent;
      if (person === "clicks the first tab") first.personClicks();
      const second = startPress(page, 8, { button });
      await second.sent;

      if (endsFirst === "first") await first.answer();
      await second.close();
      const chosen = page.tab(person === "types on" ? 6 : 7);
      page.expectKeyboardIn(chosen);
      await first.answer();
      page.expectKeyboardIn(chosen);
      page.expectNoTrace();
    },
  );

  it("gives the keyboard back when a press starts as the tab of another one closes", async () => {
    const page = makeAppPage(7, 8);
    page.take(page.field);
    const first = startPress(page, 7);
    await first.sent;
    page.closeTab(7);
    const second = startPress(page, 8);
    await second.sent;
    await first.close();
    await second.answer();
    page.expectKeyboardIn(page.field);
    page.expectNoTrace();
  });

  it.each(["is answered", "loses its tab"] as const)(
    "leaves the keyboard on nothing when the person clicked beside every field before the press %s",
    async (ending) => {
      const page = makeAppPage(7);
      page.take(page.field);
      const press = startPress(page, 7);
      await press.sent;
      page.personClicks(page.body);
      await (ending === "is answered" ? press.answer() : press.close());
      page.expectKeyboardIn(page.body);
      page.expectNoTrace();
    },
  );

  it.each([
    { person: "clicked another field", ends: "otherField" },
    { person: "went to another field with the Tab key", ends: "otherField" },
    { person: "clicked beside every field", ends: "body" },
    { person: "used a button that takes no focus", ends: "field" },
  ] as const)(
    "gives the keyboard back to a person who $person in the app while the press waited",
    async ({ person, ends }) => {
      const page = makeAppPage(7);
      page.take(page.field);
      const waits = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const press = startPress(page, 7, {
        deliver: async (dispatch) => {
          waits.resolve();
          await ready.promise;
          return dispatch();
        },
      });
      await waits.promise;
      if (person === "went to another field with the Tab key") page.personTabsTo(page[ends]);
      else if (person === "used a button that takes no focus")
        page.personClicks("a button that takes no focus");
      else page.personClicks(page[ends]);
      ready.resolve();
      await press.sent;
      await press.answer();
      page.expectKeyboardIn(page[ends]);
      page.expectNoTrace();
    },
  );

  it("leaves the keyboard in the tab a person clicked while a press waited that is then dropped", async () => {
    const page = makeAppPage(7);
    page.take(page.field);
    const waits = Promise.withResolvers<void>();
    const dropped = Promise.withResolvers<never>();
    const press = startPress(page, 7, {
      deliver: () => {
        waits.resolve();
        return dropped.promise;
      },
    });
    await waits.promise;
    press.personClicks();
    dropped.reject(new Error("Dropped"));
    await expect(press.result).rejects.toThrow("Dropped");
    page.expectKeyboardIn(page.tab(7));
    page.expectNoTrace();
  });

  it.each([
    { method: "Input.dispatchMouseEvent", type: "mousePressed", person: "types on", ends: "mine" },
    {
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      person: "clicks the pressed tab",
      ends: "pressed",
    },
    {
      method: "Input.dispatchTouchEvent",
      type: "touchStart",
      person: "clicks the pressed tab",
      ends: "pressed",
    },
    {
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      person: "goes to the app",
      ends: "field",
    },
  ] as const)(
    "leaves the keyboard with the person in another tab who $person during $type",
    async ({ method, type, person, ends }) => {
      const page = makeAppPage(6, 7);
      page.take(page.tab(6));
      const press = startPress(page, 7, { method, type });
      await press.sent;
      if (person === "clicks the pressed tab") press.personClicks();
      if (person === "goes to the app") page.personClicks(page.field);
      await press.answer();
      page.expectKeyboardIn({ mine: page.tab(6), pressed: page.tab(7), field: page.field }[ends]);
      expect(press.guest.listenerCount("before-mouse-event")).toBe(0);
      page.expectNoTrace();
    },
  );

  it.each([
    {
      method: "Input.dispatchMouseEvent",
      press: "mousePressed",
      release: "mouseReleased",
      failPress: false,
    },
    {
      method: "Input.dispatchTouchEvent",
      press: "touchStart",
      release: "touchEnd",
      failPress: false,
    },
    {
      method: "Input.dispatchMouseEvent",
      press: "mousePressed",
      release: "mouseReleased",
      failPress: true,
    },
  ])(
    "keeps $method releases behind presses waiting for host focus, failed press: $failPress",
    async ({ method, press, release, failPress }) => {
      const captureStarted = Promise.withResolvers<void>();
      const finishCapture = Promise.withResolvers<void>();
      const events: Array<unknown> = [];
      const guest = makeUnfocusedGuest(7, {
        isDestroyed: () => false,
        executeJavaScript: async () => {
          captureStarted.resolve();
          await finishCapture.promise;
        },
      });
      const debuggee = {
        sendCommand: async (_method: string, params: Record<string, unknown>) => {
          events.push(params["type"]);
          if (failPress && params["type"] === press) throw new Error("Press failed");
          return {};
        },
      };
      const send = (type: string) =>
        sendPageCommand(guest, debuggee as unknown as Electron.Debugger, method, { type });
      const pressed = send(press);
      await captureStarted.promise;
      const released = send(release);
      finishCapture.resolve();
      const results = await Promise.allSettled([pressed, released]);
      expect(results.map((result) => result.status)).toEqual([
        failPress ? "rejected" : "fulfilled",
        "fulfilled",
      ]);
      expect(events).toEqual([press, release]);
    },
  );

  describe("mouse input over a cross-site frame of a guest the window does not show", () => {
    type Box = readonly [left: number, top: number, right: number, bottom: number];
    // Boxes are in each frame's viewport. The page is scrolled 1000px and holds a cross-site
    // frame with a 10px border and a same-site frame; the cross-site frame, scrolled 300px,
    // holds another cross-site frame.
    const documents: Record<
      string,
      {
        readonly ownFrameId: string;
        readonly scroll: { readonly pageX: number; readonly pageY: number };
        readonly owners: ReadonlyArray<{ border: Box; content: Box; frameId: string }>;
      }
    > = {
      page: {
        ownFrameId: "MAIN",
        scroll: { pageX: 0, pageY: 1000 },
        owners: [
          { border: [0, 89, 620, 409], content: [10, 99, 610, 399], frameId: "CROSS" },
          { border: [700, 0, 900, 200], content: [700, 0, 900, 200], frameId: "SAME" },
        ],
      },
      "session-cross": {
        ownFrameId: "CROSS",
        scroll: { pageX: 0, pageY: 300 },
        owners: [
          { border: [100, 100, 300, 300], content: [100, 100, 300, 300], frameId: "NESTED" },
        ],
      },
      "session-nested": { ownFrameId: "NESTED", scroll: { pageX: 0, pageY: 0 }, owners: [] },
    };
    const inside = ([left, top, right, bottom]: Box, x: number, y: number) =>
      x >= left && x < right && y >= top && y < bottom;
    const makeFramedGuest = (
      frameSessions: ReadonlyMap<string, string> = new Map([
        ["CROSS", "session-cross"],
        ["NESTED", "session-nested"],
      ]),
      unansweredLookup?: string,
    ) => {
      const input: Array<{ sessionId: string | undefined; x: unknown; y: unknown }> = [];
      const lookups: Array<{ sessionId: string | undefined; x: unknown; y: unknown }> = [];
      const sendCommand = vi.fn(
        async (method: string, params: Record<string, unknown>, sessionId?: string) => {
          const document = documents[sessionId ?? "page"]!;
          if (method === "Page.getLayoutMetrics") {
            if (sessionId !== undefined && sessionId === unansweredLookup) {
              return new Promise(() => {});
            }
            return { cssLayoutViewport: document.scroll };
          }
          if (method === "DOM.getNodeForLocation") {
            lookups.push({ sessionId, x: params["x"], y: params["y"] });
            // Chromium hit-tests in document coordinates.
            const x = (params["x"] as number) - document.scroll.pageX;
            const y = (params["y"] as number) - document.scroll.pageY;
            const index = document.owners.findIndex(({ border }) => inside(border, x, y));
            return { backendNodeId: index + 1, frameId: document.ownFrameId };
          }
          const owner = document.owners[(params["backendNodeId"] as number) - 1];
          // A miss lands on the document's root element, which names the document's own frame.
          if (method === "DOM.describeNode") {
            return { node: { frameId: owner?.frameId ?? document.ownFrameId } };
          }
          if (method === "DOM.getBoxModel") {
            const [left, top, right, bottom] = owner!.content;
            return { model: { content: [left, top, right, top, right, bottom, left, bottom] } };
          }
          input.push({ sessionId, x: params["x"], y: params["y"] });
          return {};
        },
      );
      const debuggee = { sendCommand } as unknown as Electron.Debugger;
      const send = (params: Record<string, unknown>, routed: boolean) =>
        sendPageCommand(
          {} as Electron.WebContents,
          debuggee,
          "Input.dispatchMouseEvent",
          params,
          undefined,
          routed ? routeMouseToFrame(debuggee, frameSessions, () => () => {}) : undefined,
        );
      const click = async (x: number, y: number, routed = true) => {
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await send({ type, x, y }, routed);
        }
      };
      return { click, send, input, lookups };
    };

    it("sends it to the frame under the point, at the frame's own coordinates", async () => {
      const guest = makeFramedGuest();
      await guest.click(75.4, 116.5);
      expect(guest.input).toEqual(
        Array.from({ length: 3 }, () => ({ sessionId: "session-cross", x: 65.4, y: 17.5 })),
      );
      // The lookup takes whole document pixels, so it adds each frame's scroll.
      expect(guest.lookups.slice(0, 2)).toEqual([
        { sessionId: undefined, x: 75, y: 1117 },
        { sessionId: "session-cross", x: 65, y: 318 },
      ]);
    });

    it("follows a cross-site frame inside another", async () => {
      const guest = makeFramedGuest();
      await guest.click(160, 250);
      expect(guest.input[0]).toEqual({ sessionId: "session-nested", x: 50, y: 51 });
    });

    it("keeps input over the page, a same-site frame or a frame's border on the page", async () => {
      const guest = makeFramedGuest();
      await guest.click(650, 50);
      await guest.click(750, 50);
      await guest.click(5, 95);
      expect(guest.input.map(({ sessionId }) => sessionId)).toEqual(Array(9).fill(undefined));
    });

    it("gives the page an event whose frame never answers its lookup", async () => {
      vi.useFakeTimers();
      try {
        const guest = makeFramedGuest(undefined, "session-cross");
        const stalled = guest.click(75, 116);
        await vi.advanceTimersByTimeAsync(3_000);
        await stalled;
        await guest.click(650, 50);
        expect(guest.input.map(({ sessionId }) => sessionId)).toEqual(Array(6).fill(undefined));
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves wheels, pages without cross-site frames, and shown guests to Chromium", async () => {
      const guest = makeFramedGuest();
      await guest.send({ type: "mouseWheel", x: 75, y: 116, deltaY: 100 }, true);
      await guest.click(75, 116, false);
      const bare = makeFramedGuest(new Map());
      await bare.click(75, 116);
      expect([...guest.lookups, ...bare.lookups]).toEqual([]);
      expect([...guest.input, ...bare.input].map(({ sessionId }) => sessionId)).toEqual(
        Array(7).fill(undefined),
      );
    });
  });

  it("refuses input when a cross-site frame holds the unfocused page's focus", async () => {
    const guest = makeGuest({ focused: false, focusedDocument: false });
    await expect(guest.send("Input.insertText", { text: "secret" })).rejects.toThrow(
      /cross-site frame/,
    );
    expect(guest.webContents.insertText).not.toHaveBeenCalled();
  });

  it("asks before typing into an unfocused guest, once its focus lookup has answered", async () => {
    const guest = makeGuest({ focused: false });
    let held = false;
    const type = () =>
      sendPageCommand(
        guest.webContents as unknown as Electron.WebContents,
        { sendCommand: guest.sendCommand } as unknown as Electron.Debugger,
        "Input.insertText",
        { text: "note" },
        undefined,
        undefined,
        async (dispatch) => {
          if (held) throw new Error("Held");
          return dispatch();
        },
      );
    const typing = type();
    // The lookup is on its way; the hold starts before it answers.
    held = true;
    await expect(typing).rejects.toThrow("Held");
    expect(guest.webContents.insertText).not.toHaveBeenCalled();
    held = false;
    await type();
    expect(guest.webContents.insertText).toHaveBeenCalledWith("note");
  });
});

describe("CDP key events as Electron input", () => {
  it("sends a key's text as char events after its key down", () => {
    expect(toKeyboardInputEvents({ type: "keyDown", key: "Enter", text: "\r" })).toEqual([
      { type: "rawKeyDown", keyCode: "Enter", modifiers: [] },
      { type: "char", keyCode: "\r", modifiers: [] },
    ]);
    expect(toKeyboardInputEvents({ type: "keyDown", key: "é", text: "é", modifiers: 8 })).toEqual([
      { type: "rawKeyDown", keyCode: "é", modifiers: ["shift"] },
      { type: "char", keyCode: "é", modifiers: ["shift"] },
    ]);
  });

  // regression: #18556 agent typing in a preview tab landed in the app instead of the guest
  it("names arrows and function keys as Electron accelerators", () => {
    expect(toKeyboardInputEvents({ type: "keyUp", key: "ArrowLeft", modifiers: 3 })).toEqual([
      { type: "keyUp", keyCode: "Left", modifiers: ["alt", "control"] },
    ]);
    expect(toKeyboardInputEvents({ type: "rawKeyDown", key: "F12" })).toEqual([
      { type: "rawKeyDown", keyCode: "F12", modifiers: [] },
    ]);
    expect(toKeyboardInputEvents({ type: "rawKeyDown", key: "AudioVolumeUp" })).toEqual([]);
  });
});
