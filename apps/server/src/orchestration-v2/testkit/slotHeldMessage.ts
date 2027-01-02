import { CommandId, EventId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";

/** An agent's message in the chat's queue that waits for a free repository slot. */
export const queueSlotHeldMessage = Effect.fn("queueSlotHeldMessage")(function* (
  threadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const messageId = MessageId.make("message:slot-held");
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("slot-held"),
    threadId,
    messageId,
    text: "Your turn",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "mcp",
  });
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (candidate) => candidate.userMessageId === messageId,
  )!;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make("event:slot-held"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: yield* DateTime.now,
        payload: { ...run, queueHeld: true, queueHeldByRepoCap: true },
      },
    ],
  });
  return run.id;
});
