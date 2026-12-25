import {
  CommandId,
  type NodeId,
  type ProviderTurnId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  RUN_ABORT_LIMITS,
  isOrchestrationV2WorkActive,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAbort,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterV2Event } from "@t3tools/provider-core/server/ProviderAdapter";
import { isExecutionTurnItemType } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { redactSensitiveText, stripTerminalEscapes } from "@t3tools/shared/redaction";
import { commandIndicatesFailure } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type { RunLoopAbortDecision } from "./RunLoopGuard.ts";

export const GUARD_DRAIN_MS = 4_000;
export const ABORT_WAKE_WINDOW_MS = 30_000;
export const ABORT_WAKE_MAX_CHARS = 16_000;
export const ABORT_RECOVERY_WINDOW_MS = 30 * 60_000;
const MAX_CONSECUTIVE_GUARD_ABORTS = 3;

export function isAbortRootTurn(run: OrchestrationV2Run, turn: OrchestrationV2ProviderTurn) {
  return (
    turn.runAttemptId !== null &&
    turn.runAttemptId === run.activeAttemptId &&
    turn.providerThreadId === run.providerThreadId &&
    turn.nodeId === run.rootNodeId
  );
}

// A Codex goal can advance to another turn of the same attempt while the interrupt drains.
export function storedGuardRequest(
  items: readonly OrchestrationV2TurnItem[],
  run: OrchestrationV2Run,
  turns?: readonly OrchestrationV2ProviderTurn[],
) {
  return items.findLast(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "run_interrupt_request" }> =>
      item.type === "run_interrupt_request" &&
      item.runId === run.id &&
      item.threadId === run.threadId &&
      item.nodeId === run.rootNodeId &&
      item.providerThreadId === run.providerThreadId &&
      (turns === undefined ||
        item.providerTurnId === null ||
        turns.some((turn) => turn.id === item.providerTurnId && isAbortRootTurn(run, turn))) &&
      item.guardAbort?.cause.kind === "loop_guard",
  );
}

export function abortRecoveryBudget(
  run: OrchestrationV2Run,
  cause: OrchestrationV2RunAbort["cause"],
  nowMs: number,
) {
  const prior = run.abortRecovery;
  const priorGuardAborts = cause.kind === "loop_guard" ? (prior?.priorGuardAborts ?? 0) + 1 : 0;
  const blocked =
    priorGuardAborts >= MAX_CONSECUTIVE_GUARD_ABORTS ||
    (prior !== undefined && prior.expiresAtMs > nowMs);
  return { priorGuardAborts, blocked };
}

export function abortDisposition(
  run: OrchestrationV2Run,
  cause: OrchestrationV2RunAbort["cause"],
  nowMs: number,
  unowned: boolean,
) {
  const { blocked } = abortRecoveryBudget(run, cause, nowMs);
  return {
    ...(blocked ? { resumeBlocked: true as const } : {}),
    ...(blocked || unowned ? { needsAttention: true as const } : {}),
  };
}

export function guardCause(decision: RunLoopAbortDecision) {
  const { code, role, observedCount, limit } = decision;
  return { kind: "loop_guard" as const, code, role, observedCount, limit };
}

export function abortNotification(run: OrchestrationV2Run): PendingOrchestrationEffectV2 {
  const id = `effect:run.abort-notify:${run.id}`;
  return {
    id,
    commandId: CommandId.make(`command:${id}`),
    threadId: run.threadId,
    request: { type: "run.abort-notify", runId: run.id },
  };
}

export function terminalAbortCause(input: {
  readonly terminal: Extract<ProviderAdapterV2Event, { type: "turn.terminal" }>;
  readonly guard: RunLoopAbortDecision | null | undefined;
  readonly requestedReason: string | undefined;
  readonly pendingStop: boolean;
  readonly recovering: boolean;
  readonly providerStreamLost: boolean;
}): OrchestrationV2RunAbort["cause"] | undefined {
  const { terminal, guard, requestedReason } = input;
  if (input.pendingStop || input.recovering) return;
  if (requestedReason !== undefined && requestedReason !== guard?.reason) return;
  if (terminal.status === "interrupted") {
    if (!guard) return { kind: "provider_fault", code: "provider_interrupted" };
    return guardCause(guard);
  }
  if (terminal.status !== "failed") return;
  if (input.providerStreamLost) return { kind: "provider_fault", code: "provider_stream_lost" };
  const code = terminal.failure?.class;
  if (code === "provider_error" || code === "transport_error")
    return { kind: "provider_fault", code, detail: snippet(terminal.failure.message) };
}

function snippet(text: string | undefined, limit: number = RUN_ABORT_LIMITS.snippet) {
  if (typeof text !== "string") return "";
  return redactSensitiveText(stripTerminalEscapes(text))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, limit);
}

// ACP can put a tool title in fileName and arbitrary provider text in operation.
const fileOperations = new Set([
  "add",
  "create",
  "delete",
  "edit",
  "move",
  "rename",
  "update",
  "write",
]);

function operation(item: OrchestrationV2TurnItem) {
  switch (item.type) {
    case "file_change": {
      const change = item.changes?.length === 1 ? item.changes[0]?.operation : undefined;
      return change && fileOperations.has(change) ? change : "edit";
    }
    case "command_execution":
      return "execute";
    case "file_search":
    case "web_search":
      return "search";
    case "subagent":
      return "delegate";
    default:
      return "call";
  }
}

function callSummary(item: OrchestrationV2TurnItem) {
  const failed =
    item.status === "failed" ||
    (item.status === "completed" &&
      item.type === "command_execution" &&
      commandIndicatesFailure(item));
  const status = failed ? "failed" : item.status === "completed" ? "completed" : "unknown";
  const error =
    item.type === "command_execution" && item.exitCode
      ? "nonzero_exit"
      : item.type === "file_change"
        ? "change_failed"
        : "tool_failed";
  return {
    tool: item.type,
    input: operation(item),
    status,
    ...(failed ? { error } : {}),
  } as const;
}

function isDiagnosticCall(item: OrchestrationV2TurnItem) {
  return (
    isExecutionTurnItemType(item.type) &&
    item.type !== "compaction" &&
    item.parentItemId === null &&
    !(item.type === "dynamic_tool" && /request_secret|secret_request/iu.test(item.toolName ?? ""))
  );
}

// The start projection holds only the root node, and recovery omits settled leaves.
export const loadAbortToolNodes = Effect.fn("RunAbort.loadToolNodes")(function* (
  projections: ProjectionStoreV2["Service"],
  run: OrchestrationV2Run,
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  items: readonly OrchestrationV2TurnItem[],
) {
  const turnIds = new Set(turns.map((turn) => turn.id));
  const nodeIds = [
    ...new Set(
      items.flatMap((item) =>
        item.runId === run.id &&
        item.providerTurnId !== null &&
        turnIds.has(item.providerTurnId) &&
        item.nodeId !== null &&
        item.nodeId !== run.rootNodeId &&
        isDiagnosticCall(item)
          ? [item.nodeId]
          : [],
      ),
    ),
  ];
  if (nodeIds.length === 0) return [];
  return (yield* projections.getThreadRecords(run.threadId, ["nodes"], { nodeIds })).nodes;
});

export function guardRequestTimestamp(
  request: Pick<OrchestrationV2TurnItem, "completedAt" | "startedAt" | "updatedAt">,
): DateTime.Utc {
  return request.completedAt ?? request.startedAt ?? request.updatedAt ?? DateTime.makeUnsafe(0);
}

interface ObservedCallState {
  readonly id: TurnItemId;
  readonly turnOrdinal: number;
  readonly ordinal: number;
  readonly tool: OrchestrationV2TurnItem["type"];
  readonly input: string;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly completedAt: OrchestrationV2TurnItem["completedAt"];
  readonly updatedAt: OrchestrationV2TurnItem["updatedAt"];
}

interface CountInFlightOptions {
  /** Counts `interrupted` or `cancelled` calls settled at or after this guard-request timestamp. */
  readonly interruptedSince?: DateTime.Utc;
}

export function makeAbortContext(run: OrchestrationV2Run, previous?: OrchestrationV2RunAbort) {
  const calls: Array<{
    readonly id: TurnItemId;
    readonly ordinal: number;
    readonly summary: ReturnType<typeof callSummary>;
  }> = [];
  const rootTurnOrdinals = new Map<ProviderTurnId, number>();
  const toolNodes = new Set<NodeId>();
  const observedCalls = new Map<TurnItemId, ObservedCallState>();
  // Non-null once the loop guard has requested an interrupt, kept across every root turn of the
  // run attempt so open calls from earlier turns and calls started during drain stay tracked.
  let guardOpenIds: Set<TurnItemId> | null = null;
  let current: OrchestrationV2ProviderTurn | undefined;
  let assistant = previous?.assistant ?? "";
  const ownsInAttempt = (item: OrchestrationV2TurnItem) =>
    item.runId === run.id &&
    item.threadId === run.threadId &&
    item.providerThreadId === run.providerThreadId &&
    item.providerTurnId !== null &&
    rootTurnOrdinals.has(item.providerTurnId) &&
    item.nodeId !== null &&
    (item.nodeId === run.rootNodeId || toolNodes.has(item.nodeId));
  const ownsCurrentTurn = (item: OrchestrationV2TurnItem) =>
    current !== undefined && ownsInAttempt(item) && item.providerTurnId === current.id;
  const isCountableCall = (item: OrchestrationV2TurnItem) =>
    item.type !== "subagent" && ownsInAttempt(item) && isDiagnosticCall(item);
  const settledNormally = (status: OrchestrationV2TurnItem["status"]) =>
    status === "completed" || status === "failed";
  const toObservedState = (item: OrchestrationV2TurnItem): ObservedCallState => ({
    id: item.id,
    turnOrdinal:
      item.providerTurnId === null
        ? 0
        : (rootTurnOrdinals.get(item.providerTurnId) ?? current?.ordinal ?? 0),
    ordinal: item.ordinal,
    tool: item.type,
    input: operation(item),
    status: item.status,
    completedAt: item.completedAt,
    updatedAt: item.updatedAt,
  });
  const isCutOrActive = (call: ObservedCallState, options?: CountInFlightOptions) => {
    if (isOrchestrationV2WorkActive(call.status)) return true;
    if (
      options?.interruptedSince === undefined ||
      (call.status !== "interrupted" && call.status !== "cancelled")
    ) {
      return false;
    }
    const settledAt = call.completedAt ?? call.updatedAt;
    return (
      settledAt == null ||
      DateTime.toEpochMillis(settledAt) >= DateTime.toEpochMillis(options.interruptedSince)
    );
  };
  const inFlight = (
    items: Iterable<OrchestrationV2TurnItem>,
    options?: CountInFlightOptions,
  ): Pick<OrchestrationV2RunAbort, "inFlightAtAbort" | "inFlightCalls"> => {
    const activeById = new Map<TurnItemId, ObservedCallState>();
    if (guardOpenIds !== null) {
      for (const id of guardOpenIds) {
        const call = observedCalls.get(id);
        if (call !== undefined && !settledNormally(call.status)) activeById.set(id, call);
      }
    }
    for (const item of items) {
      if (!isCountableCall(item)) continue;
      const state = toObservedState(item);
      if (settledNormally(state.status)) activeById.delete(state.id);
      else if (isCutOrActive(state, options)) activeById.set(state.id, state);
    }
    if (activeById.size === 0) return { inFlightAtAbort: 0 };
    const inFlightCalls = [...activeById.values()]
      .toSorted(
        (left, right) => left.turnOrdinal - right.turnOrdinal || left.ordinal - right.ordinal,
      )
      .slice(-RUN_ABORT_LIMITS.calls)
      .map(({ tool, input }) => ({ tool, input }));
    return { inFlightAtAbort: activeById.size, inFlightCalls };
  };
  return {
    owns: ownsInAttempt,
    markGuardInterrupt(
      items: Iterable<OrchestrationV2TurnItem> = [],
      options?: CountInFlightOptions,
    ) {
      guardOpenIds ??= new Set();
      for (const call of observedCalls.values()) {
        if (isCutOrActive(call, options)) guardOpenIds.add(call.id);
      }
      for (const item of items) {
        if (!isCountableCall(item)) continue;
        const state = toObservedState(item);
        observedCalls.set(state.id, state);
        if (isCutOrActive(state, options)) guardOpenIds.add(state.id);
        else if (settledNormally(state.status)) guardOpenIds.delete(state.id);
      }
    },
    inFlight,
    countInFlight(items: Iterable<OrchestrationV2TurnItem>, options?: CountInFlightOptions) {
      return inFlight(items, options).inFlightAtAbort;
    },
    message(text: string) {
      if (text) assistant = text;
    },
    turn(turn: OrchestrationV2ProviderTurn) {
      if (!isAbortRootTurn(run, turn)) return;
      rootTurnOrdinals.set(turn.id, turn.ordinal);
      if (current && turn.ordinal <= current.ordinal) return;
      current = turn;
      calls.length = 0;
    },
    node(node: OrchestrationV2ExecutionNode) {
      if (!node.providerTurnId || !rootTurnOrdinals.has(node.providerTurnId)) return;
      if (
        node.kind === "tool_call" &&
        node.threadId === run.threadId &&
        node.runId === run.id &&
        node.rootNodeId === run.rootNodeId &&
        node.parentNodeId === run.rootNodeId &&
        node.providerThreadId === run.providerThreadId
      )
        toolNodes.add(node.id);
      else toolNodes.delete(node.id);
    },
    observe(item: OrchestrationV2TurnItem) {
      if (!ownsInAttempt(item)) return;
      if (
        item.type === "assistant_message" &&
        item.nodeId === run.rootNodeId &&
        item.text &&
        ownsCurrentTurn(item)
      ) {
        assistant = item.text;
      }
      if (!isDiagnosticCall(item)) return;
      if (item.type !== "subagent") {
        const prior = observedCalls.get(item.id);
        observedCalls.set(item.id, toObservedState(item));
        if (guardOpenIds !== null) {
          if (settledNormally(item.status)) guardOpenIds.delete(item.id);
          else if (
            isOrchestrationV2WorkActive(item.status) ||
            (prior === undefined && (item.status === "interrupted" || item.status === "cancelled"))
          ) {
            guardOpenIds.add(item.id);
          }
        }
      }
      if (!ownsCurrentTurn(item)) return;
      const entry = { id: item.id, ordinal: item.ordinal, summary: callSummary(item) };
      const i = calls.findIndex((previous) => previous.id === item.id);
      if (i !== -1) calls[i] = entry;
      else {
        calls.push(entry);
        calls.sort((a, b) => a.ordinal - b.ordinal);
        if (calls.length > RUN_ABORT_LIMITS.calls) calls.shift();
      }
    },
    snapshot(): Pick<OrchestrationV2RunAbort, "calls" | "assistant"> {
      return {
        calls: calls.map((entry) => entry.summary),
        ...(assistant ? { assistant: snippet(assistant, RUN_ABORT_LIMITS.assistant) } : {}),
      };
    },
  };
}
