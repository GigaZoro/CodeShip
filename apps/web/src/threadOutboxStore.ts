import {
  CommandId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { shareBetweenTabs } from "./lib/tabSharedStorage";

const QueuedThreadMessage = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** Fixed at queue time, so a resend after a lost reply is the same command to the server. */
  commandId: CommandId,
  messageId: MessageId,
  text: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  /** Written after `/clear`: it starts the thread's fresh session. */
  freshContext: Schema.optional(Schema.Boolean),
  createdAt: Schema.String,
  /** Why the machine refused it; such a message waits for the user, not for a reconnect. */
  failure: Schema.NullOr(Schema.String),
});
export type QueuedThreadMessage = typeof QueuedThreadMessage.Type;

export const THREAD_OUTBOX_STORAGE_KEY = "t3code:thread-outbox:v1";
const isQueuedThreadMessage = Schema.is(QueuedThreadMessage);

interface ThreadOutboxState {
  readonly messages: ReadonlyArray<QueuedThreadMessage>;
  /** False when the browser could not store the message; it does not wait then. */
  readonly enqueue: (message: Omit<QueuedThreadMessage, "failure">) => boolean;
  /** False when the message no longer waited: another tab sent, edited or cancelled it. */
  readonly remove: (messageId: MessageId) => boolean;
  readonly markFailed: (messageId: MessageId, failure: string) => void;
  /** The messages that wait now in any tab, also when this tab was not told of a change yet. */
  readonly readLatest: () => ReadonlyArray<QueuedThreadMessage>;
}

/**
 * Messages written to a thread while its machine was unreachable. They live in this browser
 * until the machine reconnects, then send in the order they were written.
 */
export const useThreadOutboxStore = create<ThreadOutboxState>()(
  shareBetweenTabs(
    (set, get) => {
      const readLatest = () => {
        set((state) => state);
        return get().messages;
      };
      return {
        messages: [],
        // Undone when refused: the composer keeps the text then, so it must not wait here as well.
        enqueue: (message) =>
          set(
            (state) => ({ messages: [...state.messages, { ...message, failure: null }] }),
            "undo",
          ),
        remove: (messageId) => {
          if (!readLatest().some((message) => message.messageId === messageId)) return false;
          set((state) => ({
            messages: state.messages.filter((message) => message.messageId !== messageId),
          }));
          return true;
        },
        markFailed: (messageId, failure) =>
          set((state) => ({
            messages: state.messages.map((message) =>
              message.messageId === messageId ? { ...message, failure } : message,
            ),
          })),
        readLatest,
      };
    },
    {
      key: THREAD_OUTBOX_STORAGE_KEY,
      version: 1,
      select: ({ messages }) => ({ messages }),
      restore: (saved): Pick<ThreadOutboxState, "messages"> => {
        const { messages } = saved as { messages?: unknown };
        return { messages: Array.isArray(messages) ? messages.filter(isQueuedThreadMessage) : [] };
      },
    },
  ),
);

/**
 * The message each thread may send next: its oldest one not refused by the machine. A thread
 * with a send in flight sends nothing more until that one settles, so messages keep their order.
 */
export function nextQueuedMessagePerThread(
  messages: ReadonlyArray<QueuedThreadMessage>,
  inFlight: ReadonlySet<MessageId>,
): ReadonlyArray<QueuedThreadMessage> {
  const decided = new Set<string>();
  const next: QueuedThreadMessage[] = [];
  for (const message of messages) {
    if (message.failure !== null) continue;
    const key = `${message.environmentId}\u0000${message.threadId}`;
    if (decided.has(key)) continue;
    decided.add(key);
    if (!inFlight.has(message.messageId)) next.push(message);
  }
  return next;
}
