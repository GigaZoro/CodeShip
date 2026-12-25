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
  assert.equal(context.countInFlight([]), 1);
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
  assert.equal(context.countInFlight(items, { interruptedSince: since }), 1);
  assert.equal(context.countInFlight(items), 0);
});
