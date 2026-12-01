import * as Schema from "effect/Schema";
import type * as CodexSchema from "../../packages/effect-codex-app-server/src/_generated/schema.gen.ts";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
} from "../../apps/server/src/provider/CodexTurnTokenUsage.ts";
import type { RequestAttempt } from "./accounting.ts";

interface ObservedTurn {
  threadId: string;
  turnId: string;
  startedAtMs?: number;
  startObserved?: boolean;
  endedAtMs?: number;
  status: RequestAttempt["status"];
  model?: string;
  deliveredBrief?: string;
}

interface ObservedSpawn {
  callId: string;
  parentTurnId: string;
  requestedAtMs?: number;
  rejectedAtMs?: number;
  receivers: Set<string>;
}

interface WorkerActivity {
  threadId: string;
  startedAtMs?: number;
  endedAtMs?: number | undefined;
  status: RequestAttempt["status"];
}

const readSpawnError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]),
    }),
  ),
);

export function userBriefFromItems(
  items: readonly (
    | CodexSchema.V2ThreadReadResponse__ThreadItem
    | CodexSchema.V2ThreadItemsListResponse__ThreadItem
  )[],
) {
  return items
    .filter((item) => item.type === "userMessage")
    .map(({ content }) =>
      content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim(),
    )
    .find(Boolean);
}

export function matchNativeBrief(
  expected: string,
  delivered: string | undefined,
  recorded: string | undefined,
  decodedSpawnPrompt: string | null | undefined,
) {
  const brief = delivered ?? recorded ?? decodedSpawnPrompt?.trim();
  const source =
    delivered !== undefined
      ? "child-event"
      : recorded !== undefined
        ? "child-history"
        : brief
          ? "spawn-event"
          : null;
  return { briefMatched: brief ? brief === expected.trim() : null, briefSource: source };
}

export function makeNativeAttempts() {
  const turns = new Map<string, ObservedTurn>();
  const usages = new Map<string, ReturnType<typeof makeCodexTurnTokenUsageState>>();
  const spawns = new Map<string, ObservedSpawn>();
  const parentTurns = new Map<string, string>();
  const usageOf = (threadId: string) => {
    const usage = usages.get(threadId) ?? makeCodexTurnTokenUsageState();
    usages.set(threadId, usage);
    return usage;
  };
  const turn = (threadId: string, turnId: string) => {
    const existing = turns.get(turnId);
    if (existing !== undefined) return existing;
    const created: ObservedTurn = { threadId, turnId, status: "running" };
    turns.set(turnId, created);
    return created;
  };

  const spawn = (callId: string, parentTurnId: string) => {
    const existing = spawns.get(callId);
    if (existing !== undefined) return existing;
    const created: ObservedSpawn = { callId, parentTurnId, receivers: new Set() };
    spawns.set(callId, created);
    return created;
  };

  return {
    submitTurn(threadId: string, turnId: string, startedAtMs: number) {
      const entry = turn(threadId, turnId);
      entry.startedAtMs = Math.min(entry.startedAtMs ?? startedAtMs, startedAtMs);
    },
    startTurn(threadId: string, turnId: string, startedAtMs: number, model?: string) {
      const entry = turn(threadId, turnId);
      if (entry.startObserved === true || entry.endedAtMs !== undefined) return false;
      entry.startObserved = true;
      usageOf(threadId).activeTurnId = turnId;
      entry.startedAtMs ??= startedAtMs;
      if (model !== undefined) entry.model ??= model;
      return true;
    },
    completeTurn(
      threadId: string,
      turnId: string,
      status: ObservedTurn["status"],
      endedAtMs: number,
    ) {
      const entry = turn(threadId, turnId);
      if (entry.endedAtMs !== undefined) return false;
      entry.status = status;
      entry.endedAtMs = endedAtMs;
      return true;
    },
    observeUsage(
      threadId: string,
      turnId: string,
      usage: CodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
    ) {
      turn(threadId, turnId);
      accumulateCodexTurnTokenUsage(usageOf(threadId), turnId, usage);
    },
    observeModel(threadId: string, turnId: string, model: string) {
      turn(threadId, turnId).model = model;
    },
    observeUserMessage(threadId: string, turnId: string, text: string) {
      const brief = text.trim();
      if (brief.length > 0) turn(threadId, turnId).deliveredBrief ??= brief;
    },
    firstObservedTurn(threadId: string) {
      return [...turns.values()].find((entry) => entry.threadId === threadId);
    },
    requestSpawn(callId: string, threadId: string, parentTurnId: string, startedAtMs?: number) {
      turn(threadId, parentTurnId);
      const entry = spawn(callId, parentTurnId);
      if (startedAtMs !== undefined) entry.requestedAtMs ??= startedAtMs;
    },
    rejectSpawn(callId: string, endedAtMs: number) {
      const entry = spawns.get(callId);
      if (entry !== undefined) entry.rejectedAtMs ??= endedAtMs;
    },
    observeSpawnOutput(
      callId: string,
      body: CodexSchema.V2RawResponseItemCompletedNotification__FunctionCallOutputBody,
      endedAtMs: number,
    ) {
      const entry = spawns.get(callId);
      if (entry === undefined) return;
      const output =
        typeof body === "string"
          ? body
          : body.flatMap((part) => (part.type === "input_text" ? [part.text] : [])).join("\n");
      if (/^error:/i.test(output.trimStart()) || readSpawnError(output)._tag === "Some") {
        entry.rejectedAtMs ??= endedAtMs;
      }
    },
    launchWorker(callId: string, threadId: string, turnId: string, receiverId: string) {
      turn(threadId, turnId);
      spawn(callId, turnId).receivers.add(receiverId);
      parentTurns.set(receiverId, turnId);
      getCodexTurnAccumulator(usageOf(threadId), turnId).hasSubagents = true;
    },
    hasSpawnInTurn(turnId: string | undefined) {
      return [...spawns.values()].some(({ parentTurnId }) => parentTurnId === turnId);
    },
    collect(rootThreadId: string, workers: readonly WorkerActivity[]) {
      const attempts: RequestAttempt[] = [];
      const workerThreads = new Set<string>();
      let lifecycleObserved = true;
      for (const entry of turns.values()) {
        const { threadId, turnId, startedAtMs, endedAtMs, status, model } = entry;
        const parentAttemptId = parentTurns.get(threadId);
        if (threadId !== rootThreadId) {
          workerThreads.add(threadId);
          if (parentAttemptId === undefined) lifecycleObserved = false;
        }
        attempts.push({
          attemptId: turnId,
          kind: "native",
          status,
          ...(parentAttemptId === undefined ? {} : { parentAttemptId }),
          ...(startedAtMs === undefined ? {} : { startedAtMs }),
          ...(endedAtMs === undefined ? {} : { endedAtMs }),
          usage: completeCodexTurnTokenUsage(
            usageOf(threadId),
            turnId,
            status === "completed",
            model,
          ),
        });
      }
      for (const worker of workers) {
        if (workerThreads.has(worker.threadId)) continue;
        const parentAttemptId = parentTurns.get(worker.threadId);
        lifecycleObserved = false;
        attempts.push({
          attemptId: worker.threadId,
          kind: "native",
          status: worker.status,
          ...(parentAttemptId === undefined ? {} : { parentAttemptId }),
          ...(worker.startedAtMs === undefined ? {} : { startedAtMs: worker.startedAtMs }),
          ...(worker.endedAtMs === undefined ? {} : { endedAtMs: worker.endedAtMs }),
        });
      }
      const spawnObservations = [...spawns.values()].map((entry) => {
        const { callId, parentTurnId, requestedAtMs, rejectedAtMs, receivers } = entry;
        const outcome =
          receivers.size > 0 ? "launched" : rejectedAtMs === undefined ? "unknown" : "rejected";
        if (outcome !== "launched") {
          const startedAtMs = requestedAtMs ?? rejectedAtMs;
          attempts.push({
            attemptId: `spawn:${callId}`,
            kind: "native",
            status: outcome === "rejected" ? "failed" : "running",
            parentAttemptId: parentTurnId,
            ...(startedAtMs === undefined ? {} : { startedAtMs }),
            ...(rejectedAtMs === undefined
              ? {}
              : { endedAtMs: Math.max(startedAtMs ?? 0, rejectedAtMs) }),
            ...(outcome === "rejected"
              ? {
                  usage: {
                    usageStatus: "complete",
                    usageScope: "main_agent",
                    inputTokens: 0,
                    outputTokens: 0,
                    hasSubagents: false,
                  },
                }
              : {}),
          });
        }
        return {
          callId,
          parentAttemptId: parentTurnId,
          outcome,
          receiverThreadIds: [...receivers],
        };
      });
      return {
        attempts,
        spawnObservations,
        lifecycleObserved:
          lifecycleObserved &&
          attempts.every(({ status }) => status !== "running" && status !== "abandoned"),
      };
    },
  };
}
