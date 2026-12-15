import { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2RunAbort,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterV2Event } from "@t3tools/provider-core/server/ProviderAdapter";
import { isExecutionTurnItemType } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  redactSensitiveText,
  stringifyRedacted,
  stripTerminalEscapes,
} from "@t3tools/shared/redaction";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type { RunLoopAbortDecision } from "./RunLoopGuard.ts";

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
    const { code, role, observedCount, limit } = guard;
    return { kind: "loop_guard", code, role, observedCount, limit };
  }
  if (terminal.status !== "failed") return;
  if (input.providerStreamLost) return { kind: "provider_fault", code: "provider_stream_lost" };
  const code = terminal.failure?.class;
  if (code === "provider_error" || code === "transport_error")
    return { kind: "provider_fault", code, detail: snippet(terminal.failure.message) };
}

function snippet(text: string, limit = 160) {
  if (typeof text !== "string") return "";
  return redactSensitiveText(stripTerminalEscapes(text))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, limit);
}

function toolData(value: unknown) {
  try {
    return stringifyRedacted(value ?? null);
  } catch {
    // Diagnostic data must never block the terminal commit, even for an unserializable tool result.
    return "[unavailable]";
  }
}

function callSummary(item: OrchestrationV2TurnItem) {
  let tool: string = item.type;
  let input = "";
  let error: string | undefined;
  switch (item.type) {
    case "dynamic_tool":
      tool = item.toolName ?? tool;
      if (/request_secret|secret_request/iu.test(tool)) break;
      input = toolData(item.input);
      if (item.status === "failed") error = item.failureSummary ?? toolData(item.output);
      break;
    case "command_execution":
      input = item.input;
      if (item.status === "failed" || item.exitCode || item.outputIndicatesFailure)
        error = item.failureSummary ?? item.output;
      break;
    case "file_change":
      input = item.fileName;
      break;
    case "file_search":
      input = item.pattern ?? "";
      break;
    case "web_search":
      input = item.patterns?.join(" ") ?? "";
      break;
    case "subagent":
      input = item.prompt ?? "";
      break;
  }
  return {
    tool: snippet(tool, 80),
    input: snippet(input),
    ...(error ? { error: snippet(error) } : {}),
  };
}

/** Keep only the latest snapshots. Formatting and redaction run once, at abnormal termination. */
export function makeAbortContext(run: OrchestrationV2Run) {
  const calls: OrchestrationV2TurnItem[] = [];
  let assistant = "";
  return {
    message(text: string) {
      if (text) assistant = text;
    },
    observe(item: OrchestrationV2TurnItem) {
      if (item.runId !== run.id || item.threadId !== run.threadId || item.nodeId !== run.rootNodeId)
        return;
      if (item.type === "assistant_message" && item.text) assistant = item.text;
      if (!isExecutionTurnItemType(item.type) || item.type === "compaction") return;
      const i = calls.findIndex((previous) => previous.id === item.id);
      if (i !== -1) calls[i] = item;
      else {
        calls.push(item);
        calls.sort((a, b) => a.ordinal - b.ordinal);
        if (calls.length > 3) calls.shift();
      }
    },
    snapshot(): Pick<OrchestrationV2RunAbort, "calls" | "assistant"> {
      return {
        calls: calls.map(callSummary),
        ...(assistant ? { assistant: snippet(assistant, 400) } : {}),
      };
    },
  };
}
