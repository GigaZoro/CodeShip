import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { guardRequestTimestamp, makeAbortContext } from "./RunAbort.ts";

NodeV8.setFlagsFromString("--expose-gc");
const runGc = NodeVM.runInNewContext("gc") as () => void;

const threadId = ThreadId.make("thread:run-abort-test");
const runId = RunId.make("run:run-abort-test");
const rootNodeId = NodeId.make("node:run-abort-root");
const attemptId = RunAttemptId.make("attempt:run-abort-test");
const providerThreadId = ProviderThreadId.make("provider-thread:run-abort-test");

function makeRun(): OrchestrationV2Run {
  return {
    id: runId,
    threadId,
    rootNodeId,
    activeAttemptId: attemptId,
    providerThreadId,
  } as unknown as OrchestrationV2Run;
}

function makeTurn(ordinal: number): OrchestrationV2ProviderTurn {
  const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
  return {
    id: ProviderTurnId.make(`turn:run-abort:${ordinal}`),
    providerThreadId,
    nodeId: rootNodeId,
    runAttemptId: attemptId,
    nativeTurnRef: null,
    ordinal,
    status: "running",
    startedAt: now,
    completedAt: null,
  };
}

function makeCommandItem(input: {
  readonly id: string;
  readonly providerTurnId: ProviderTurnId;
  readonly ordinal: number;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly at: DateTime.Utc;
  readonly output?: string;
}): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(input.id),
    threadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status,
    title: null,
    startedAt: input.at,
    completedAt: input.status === "running" ? null : input.at,
    updatedAt: input.at,
    type: "command_execution",
    input: `echo ${input.ordinal}`,
    ...(input.output === undefined ? {} : { exitCode: 0, output: input.output }),
  };
}

it("does not retain observed turn item objects or tool payloads in memory", async () => {
  const context = makeAbortContext(makeRun());
  const turn = makeTurn(1);
  context.turn(turn);
  const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");

  // Run observation inside a separate frame so the async function's registers retain no item.
  const refs = (() => {
    const tracked: Array<WeakRef<OrchestrationV2TurnItem>> = [];
    for (let ordinal = 1; ordinal <= 10; ordinal += 1) {
      const item = makeCommandItem({
        id: `item:payload:${ordinal}`,
        providerTurnId: turn.id,
        ordinal,
        status: ordinal === 1 ? "running" : "completed",
        at: now,
        ...(ordinal === 1 ? {} : { output: `payload-${ordinal}-`.repeat(2048) }),
      });
      context.observe(item);
      if (ordinal === 1 || ordinal === 2 || ordinal === 10) {
        tracked.push(new WeakRef(item));
      }
    }
    return tracked;
  })();

  context.markGuardInterrupt();
  assert.deepEqual(context.inFlight([]), {
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "command_execution", input: "execute" }],
  });
  assert.equal(context.snapshot().calls?.length, 3);

  // WeakRef requires leaving the current job before GC can clear a collected target.
  await new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.once("message", () => {
      port1.close();
      port2.close();
      resolve();
    });
    port2.postMessage(null);
  });
  runGc();

  assert.deepEqual(
    refs.map((ref) => ref.deref()),
    [undefined, undefined, undefined],
    "makeAbortContext must not retain OrchestrationV2TurnItem objects or payloads",
  );
});

it("counts post-guard interrupted calls via interruptedSince while ignoring pre-guard cancelled and earlier interrupted calls", () => {
  const before = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
  const atGuard = DateTime.makeUnsafe("2026-12-25T10:01:00.000Z");
  const after = DateTime.makeUnsafe("2026-12-25T10:01:05.000Z");
  const context = makeAbortContext(makeRun());
  const turn = makeTurn(1);
  context.turn(turn);

  const items = [
    makeCommandItem({
      id: "cancelled-before",
      providerTurnId: turn.id,
      ordinal: 1,
      status: "cancelled",
      at: before,
    }),
    makeCommandItem({
      id: "interrupted-before",
      providerTurnId: turn.id,
      ordinal: 2,
      status: "interrupted",
      at: before,
    }),
    makeCommandItem({
      id: "interrupted-after",
      providerTurnId: turn.id,
      ordinal: 3,
      status: "interrupted",
      at: after,
    }),
  ];
  for (const item of items) context.observe(item);

  const since = guardRequestTimestamp({
    startedAt: atGuard,
    completedAt: atGuard,
    updatedAt: atGuard,
  });
  assert.deepEqual(context.inFlight(items, { interruptedSince: since }), {
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "command_execution", input: "execute" }],
  });
  assert.deepEqual(context.inFlight(items), { inFlightAtAbort: 0 });
});

it("records only counted non-subagent in-flight calls in inFlightCalls even when evicted from calls", () => {
  const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
  const context = makeAbortContext(makeRun());
  const turn = makeTurn(1);
  context.turn(turn);

  const openCommand = makeCommandItem({
    id: "open-command",
    providerTurnId: turn.id,
    ordinal: 1,
    status: "running",
    at: now,
  });
  const subagentItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("running-subagent"),
    threadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId,
    providerTurnId: turn.id,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "running",
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "subagent",
    subagentId: NodeId.make("node:subagent-helper"),
    origin: "provider_native",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: null,
    prompt: "inspect",
    result: null,
  };
  const finishedItems = [3, 4, 5].map((ordinal) =>
    makeCommandItem({
      id: `done:${ordinal}`,
      providerTurnId: turn.id,
      ordinal,
      status: "completed",
      at: now,
    }),
  );

  for (const item of [openCommand, subagentItem, ...finishedItems]) context.observe(item);
  context.markGuardInterrupt();
  context.observe({ ...openCommand, status: "interrupted", completedAt: now, updatedAt: now });

  assert.deepEqual(context.inFlight([]), {
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "command_execution", input: "execute" }],
  });
});

it("preserves an earlier root turn's open call across turn advancement on live and recovery paths", () => {
  const before = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
  const atGuard = DateTime.makeUnsafe("2026-12-25T10:01:00.000Z");
  const after = DateTime.makeUnsafe("2026-12-25T10:01:05.000Z");
  const turn1 = makeTurn(1);
  const turn2 = makeTurn(2);
  const turn1Open: OrchestrationV2TurnItem = {
    id: TurnItemId.make("turn1-edit"),
    threadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId,
    providerTurnId: turn1.id,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt: before,
    completedAt: null,
    updatedAt: before,
    type: "file_change",
    fileName: "a.ts",
    diffStr: "+1",
  };
  const turn1Cut: OrchestrationV2TurnItem = {
    ...turn1Open,
    status: "interrupted",
    completedAt: after,
    updatedAt: after,
  };
  const turn2Done = makeCommandItem({
    id: "turn2-done",
    providerTurnId: turn2.id,
    ordinal: 1,
    status: "completed",
    at: before,
  });

  // Live path: turn 1 leaves a call open, turn 2 starts, guard fires, drain cuts turn 1's call.
  const live = makeAbortContext(makeRun());
  live.turn(turn1);
  live.observe(turn1Open);
  live.turn(turn2);
  live.observe(turn2Done);
  live.markGuardInterrupt();
  live.observe(turn1Cut);
  assert.deepEqual(live.inFlight([]), {
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "file_change", input: "edit" }],
  });
  assert.deepEqual(live.snapshot().calls, [
    { tool: "command_execution", input: "execute", status: "completed" },
  ]);

  // Recovery path: guard fired after turn 1 started, turn 1's call was cut after guardRequestedAt.
  const recovered = makeAbortContext(makeRun());
  recovered.turn(turn1);
  recovered.turn(turn2);
  recovered.observe(turn1Cut);
  recovered.observe(turn2Done);
  const since = guardRequestTimestamp({
    startedAt: atGuard,
    completedAt: atGuard,
    updatedAt: atGuard,
  });
  assert.deepEqual(recovered.inFlight([turn1Cut, turn2Done], { interruptedSince: since }), {
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "file_change", input: "edit" }],
  });
});

it("treats post-guard cancelled calls identically to interrupted calls on live and recovery paths", () => {
  const before = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
  const atGuard = DateTime.makeUnsafe("2026-12-25T10:01:00.000Z");
  const after = DateTime.makeUnsafe("2026-12-25T10:01:05.000Z");
  const turn = makeTurn(1);
  const declinedBefore = makeCommandItem({
    id: "declined-before",
    providerTurnId: turn.id,
    ordinal: 1,
    status: "cancelled",
    at: before,
  });
  const cutOpen = makeCommandItem({
    id: "cut-as-cancelled",
    providerTurnId: turn.id,
    ordinal: 2,
    status: "running",
    at: before,
  });
  const cutAsCancelled = makeCommandItem({
    id: "cut-as-cancelled",
    providerTurnId: turn.id,
    ordinal: 2,
    status: "cancelled",
    at: after,
  });
  const firstSeenCancelledInDrain: OrchestrationV2TurnItem = {
    id: TurnItemId.make("first-seen-cancelled-in-drain"),
    threadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId,
    providerTurnId: turn.id,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    status: "cancelled",
    title: null,
    startedAt: after,
    completedAt: after,
    updatedAt: after,
    type: "file_change",
    fileName: "b.ts",
    diffStr: "+2",
  };

  const live = makeAbortContext(makeRun());
  live.turn(turn);
  live.observe(declinedBefore);
  live.observe(cutOpen);
  live.markGuardInterrupt();
  live.observe(cutAsCancelled);
  live.observe(firstSeenCancelledInDrain);
  assert.deepEqual(live.inFlight([]), {
    inFlightAtAbort: 2,
    inFlightCalls: [
      { tool: "command_execution", input: "execute" },
      { tool: "file_change", input: "edit" },
    ],
  });

  const recovered = makeAbortContext(makeRun());
  recovered.turn(turn);
  recovered.observe(declinedBefore);
  recovered.observe(cutAsCancelled);
  recovered.observe(firstSeenCancelledInDrain);
  const since = guardRequestTimestamp({
    startedAt: atGuard,
    completedAt: atGuard,
    updatedAt: atGuard,
  });
  assert.deepEqual(
    recovered.inFlight([declinedBefore, cutAsCancelled, firstSeenCancelledInDrain], {
      interruptedSince: since,
    }),
    {
      inFlightAtAbort: 2,
      inFlightCalls: [
        { tool: "command_execution", input: "execute" },
        { tool: "file_change", input: "edit" },
      ],
    },
  );
});
