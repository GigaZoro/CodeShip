import { MessageId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { ChatMessage } from "../../types";
import {
  beginOptimisticMessage,
  createSendInFlight,
  finishOptimisticHandoffs,
  loadedHandoffMessageIdsAtom,
  optimisticUserMessagesAtom,
  reconcileOptimisticUserMessages,
  visibleOptimisticUserMessagesAtom,
} from "./optimisticUserMessages";

function message(id: string, previewUrl?: string): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: id,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    streaming: false,
    ...(previewUrl
      ? {
          attachments: [
            {
              type: "image",
              id: `${id}-image`,
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 1,
              previewUrl,
            },
          ],
        }
      : {}),
  } as ChatMessage;
}

const ids = (...values: string[]) => new Set(values.map((value) => MessageId.make(value)));

describe("optimistic user messages", () => {
  it("keeps a successful send until its echo and never restores it after a rewind", () => {
    const key = "host:echo";
    const atom = optimisticUserMessagesAtom(key);
    using _view = { [Symbol.dispose]: appAtomRegistry.mount(atom) };
    const sent = message("m1");
    beginOptimisticMessage(key, sent);
    expect(appAtomRegistry.get(atom).messages).toEqual([sent]);

    const pending = beginOptimisticMessage(key, message("m2"));
    appAtomRegistry.update(atom, (state) => reconcileOptimisticUserMessages(state, ids("m1")));
    expect(appAtomRegistry.get(atom).messages.map((row) => row.id)).toEqual(["m2"]);
    expect(pending.acknowledgedAfterFailure()).toBe(false);
    expect(appAtomRegistry.getNodes().has(visibleOptimisticUserMessagesAtom(key))).toBe(false);
    pending.discard();
    expect(reconcileOptimisticUserMessages(appAtomRegistry.get(atom), ids()).messages).toEqual([]);
  });

  it("isolates the same thread id on different machines even when the first send fails late", () => {
    const a = optimisticUserMessagesAtom("first:thread");
    const b = optimisticUserMessagesAtom("second:thread");
    using _viewA = { [Symbol.dispose]: appAtomRegistry.mount(a) };
    using _viewB = { [Symbol.dispose]: appAtomRegistry.mount(b) };
    const lockA = createSendInFlight("first:thread");
    const lockB = createSendInFlight("second:thread");
    lockA.current = true;
    expect(appAtomRegistry.get(a).sending).toBe(true);
    expect(appAtomRegistry.get(b).sending).toBe(false);
    const first = beginOptimisticMessage("first:thread", message("a"));
    expect(appAtomRegistry.get(b).messages).toEqual([]);
    lockB.current = true;
    const second = beginOptimisticMessage("second:thread", message("b"));
    first.discard();
    lockA.current = false;
    expect(appAtomRegistry.get(a)).toMatchObject({ sending: false, messages: [] });
    expect(appAtomRegistry.get(b)).toMatchObject({ sending: true, messages: [message("b")] });
    expect(second.acknowledgedAfterFailure()).toBe(false);
    lockB.current = false;
  });

  it("releases a preview only once the last view and the dispatch have both left", async () => {
    using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const key = "host:preview";
    const leave = appAtomRegistry.mount(optimisticUserMessagesAtom(key));
    const lock = createSendInFlight(key);
    lock.current = true;
    beginOptimisticMessage(key, message("a1", "blob:a1"));
    leave();
    await Promise.resolve();
    expect(revoke).not.toHaveBeenCalled();
    lock.current = false;
    await vi.waitFor(() => expect(revoke.mock.calls).toEqual([["blob:a1"]]));
  });

  it("a failed reply after the server echo leaves the preview for its handoff", () => {
    using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const key = "host:handoff";
    const atom = optimisticUserMessagesAtom(key);
    using _view = { [Symbol.dispose]: appAtomRegistry.mount(atom) };
    const sent = message("m1", "blob:m1");
    const pending = beginOptimisticMessage(key, sent);
    appAtomRegistry.update(atom, (state) => reconcileOptimisticUserMessages(state, ids("m1")));
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(pending.acknowledgedAfterFailure()).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("acknowledgement"), {
      messageId: sent.id,
    });
    expect(appAtomRegistry.get(atom)).toMatchObject({ messages: [], handoff: { m1: ["blob:m1"] } });
    expect(revoke).not.toHaveBeenCalled();
    finishOptimisticHandoffs(key, [sent.id]);
    expect(appAtomRegistry.get(atom).handoff).toEqual({});
    const finished = appAtomRegistry.get(atom);
    finishOptimisticHandoffs(key, [sent.id]);
    expect(appAtomRegistry.get(atom)).toBe(finished);
    expect(revoke.mock.calls).toEqual([["blob:m1"]]);
  });

  it("a send that fails before acknowledgement revokes its previews", () => {
    using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    beginOptimisticMessage("host:failed", message("m1", "blob:m1")).discard();
    expect(revoke.mock.calls).toEqual([["blob:m1"]]);
  });
});

class FakeImage {
  static readonly created: FakeImage[] = [];
  src = "";
  private readonly listeners = new Map<string, () => void>();
  constructor() {
    FakeImage.created.push(this);
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  fire(type: "load" | "error") {
    this.listeners.get(type)?.();
  }
}

describe("handoff preloads", () => {
  it("reports a handoff loaded once every server preview loads", async () => {
    vi.stubGlobal("Image", FakeImage);
    try {
      FakeImage.created.length = 0;
      const registry = AtomRegistry.make();
      const atom = loadedHandoffMessageIdsAtom(
        JSON.stringify([
          ["m-loaded", ["https://server/a.png", "https://server/b.png"]],
          ["m-failed", ["https://server/c.png"]],
        ]),
      );
      const release = registry.mount(atom);
      const image = (src: string) => FakeImage.created.find((candidate) => candidate.src === src);

      image("https://server/a.png")?.fire("load");
      image("https://server/c.png")?.fire("error");
      await Promise.resolve();
      expect(registry.get(atom)).toEqual([]);

      image("https://server/b.png")?.fire("load");
      await vi.waitFor(() => expect(registry.get(atom)).toEqual(["m-loaded"]));
      release();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
