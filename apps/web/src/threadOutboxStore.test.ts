import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { browserTabs } from "../test/browserTabs";
import {
  nextQueuedMessagePerThread,
  type QueuedThreadMessage,
  THREAD_OUTBOX_STORAGE_KEY,
} from "./threadOutboxStore";

function queued(id: string, threadId: string, failure: string | null = null): QueuedThreadMessage {
  return {
    environmentId: EnvironmentId.make("zoro-pc"),
    threadId: ThreadId.make(threadId),
    commandId: CommandId.make(`command-${id}`),
    messageId: MessageId.make(id),
    text: id,
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-11-07T09:00:00.000Z",
    failure,
  };
}

describe("nextQueuedMessagePerThread", () => {
  it("sends each thread's oldest message and holds the rest until it settles", () => {
    const messages = [queued("a1", "a"), queued("b1", "b"), queued("a2", "a")];
    expect(nextQueuedMessagePerThread(messages, new Set()).map((m) => m.messageId)).toEqual([
      "a1",
      "b1",
    ]);
    expect(
      nextQueuedMessagePerThread(messages, new Set([MessageId.make("a1")])).map((m) => m.messageId),
    ).toEqual(["b1"]);
  });

  it("lets a refused message wait for the user without blocking the next one", () => {
    const messages = [queued("a1", "a", "Thread is archived"), queued("a2", "a")];
    expect(nextQueuedMessagePerThread(messages, new Set()).map((m) => m.messageId)).toEqual(["a2"]);
  });
});

describe("the outbox in two open tabs", () => {
  const openTab = async (tabs: ReturnType<typeof browserTabs>) =>
    (await tabs.open(() => import("./threadOutboxStore"))).useThreadOutboxStore;
  type Tab = Awaited<ReturnType<typeof openTab>>;
  const offered = (tab: Tab) =>
    nextQueuedMessagePerThread(tab.getState().messages, new Set()).map((m) => m.messageId);
  const waiting = (tab: Tab) =>
    tab.getState().messages.map((message) => [message.messageId, message.failure]);

  it("does not offer a message for sending that another tab cancelled", async () => {
    using tabs = browserTabs();
    const first = await openTab(tabs);
    first.getState().enqueue(queued("cancelled", "a"));
    first.getState().enqueue(queued("kept", "b"));
    const second = await openTab(tabs);
    expect(offered(second)).toEqual(["cancelled", "kept"]);

    first.getState().remove(MessageId.make("cancelled"));
    tabs.announceWrite(THREAD_OUTBOX_STORAGE_KEY);

    expect(offered(second)).toEqual(["kept"]);
  });

  it("keeps what each tab queued, removed and marked, whichever tab writes last", async () => {
    using tabs = browserTabs();
    const first = await openTab(tabs);
    const second = await openTab(tabs);
    // No tab hears about the other one here, as while a background tab sleeps.
    first.getState().enqueue(queued("first", "a"));
    second.getState().enqueue(queued("second", "b"));
    first.getState().enqueue(queued("sent", "c"));
    second.getState().markFailed(MessageId.make("second"), "Thread is archived");
    first.getState().remove(MessageId.make("sent"));
    second.getState().enqueue(queued("last", "b"));

    expect(waiting(await openTab(tabs))).toEqual([
      ["first", null],
      ["second", "Thread is archived"],
      ["last", null],
    ]);
  });

  it("gives a waiting message back to one tab only", async () => {
    using tabs = browserTabs();
    const first = await openTab(tabs);
    first.getState().enqueue(queued("edited", "a"));
    const second = await openTab(tabs);

    expect(first.getState().remove(MessageId.make("edited"))).toBe(true);
    expect(second.getState().remove(MessageId.make("edited"))).toBe(false);
  });
});
