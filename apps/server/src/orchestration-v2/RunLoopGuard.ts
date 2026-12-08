import type {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_RUN_LOOP_GUARD_SETTINGS,
  type RunLoopGuardSettings,
  type RunLoopRole,
  type RunLoopRoleLimit,
} from "@t3tools/contracts/runLoopGuard";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { compactDynamicToolOutput, toolOutputIndicatesFailure } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";

export type RunLoopAbortReasonCode =
  | "turn_cap_exceeded"
  | "tool_call_cap_exceeded"
  | "thrash_circuit_breaker";

export interface RunLoopAbortDecision {
  readonly code: RunLoopAbortReasonCode;
  readonly role: RunLoopRole;
  readonly reason: string;
  readonly observedCount: number;
  readonly limit: number;
  readonly errorSignature?: string;
}

export interface RunLoopGuardState {
  readonly role: RunLoopRole;
  readonly settings: RunLoopGuardSettings;
  readonly limits: RunLoopRoleLimit;
  readonly seenRootTurnIds: Set<ProviderTurnId>;
  readonly completedRootTurnIds: Set<ProviderTurnId>;
  readonly seenToolCallIds: Set<TurnItemId>;
  readonly settledToolCallIds: Set<TurnItemId>;
  lastErrorSignature: string | null;
  /** Model step of the error that last advanced the streak; its parallel siblings are not retries. */
  lastCountedErrorStepId: string | null;
  consecutiveErrorCount: number;
  abortedDecision: RunLoopAbortDecision | null;
  readonly failedCheckCounts: Map<string, number>;
  readonly countedCheckCallIds: Set<TurnItemId>;
}

export interface FailedCheckTrip {
  /** A canonical check name such as `vp test`, built from known words only. */
  readonly check: string;
  readonly failureCount: number;
}

const COUNTED_TOOL_CALL_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

const MAX_OUTPUT_SCAN_CHARS = 32_768;
const MAX_SIGNATURE_DETAIL_CHARS = 200;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi;
const ISO_DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
const TIME_OF_DAY_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const UNIX_TMP_PATH_RE = /(?:\/private)?\/(?:tmp|var\/folders|dev\/shm)\/[^\s:'"`)\]]+/gi;
const WINDOWS_TMP_PATH_RE =
  /[A-Za-z]:\\(?:Users\\[^\\]+\\AppData\\Local\\Temp|Windows\\Temp)\\[^\s:'"`)\]]+/gi;
const GENERIC_TMP_TOKEN_RE = /\btmp[-_][a-z0-9_-]{3,}\b/gi;
const PID_RE = /\b(pid|process)\s*[:=#]?\s*\d+\b/gi;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|ns|us|µs|s)\b/gi;
const HEX_ADDR_RE = /\b0x[0-9a-f]+\b/gi;
const LONG_HEX_HASH_RE = /\b[0-9a-f]{12,}\b/gi;

export function resolveRunLoopRole(input: {
  readonly appThread: Pick<OrchestrationV2AppThread, "lineage"> & {
    readonly createdBy?: OrchestrationV2AppThread["createdBy"];
    readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"];
  };
  readonly run: Pick<OrchestrationV2Run, "delegatedTaskId">;
  readonly message: Pick<
    ProviderAdapter.ProviderAdapterV2TurnMessage,
    "createdBy" | "scheduledTaskId"
  >;
}): RunLoopRole {
  if (input.message.scheduledTaskId !== undefined) {
    return "scheduled";
  }
  if (
    input.appThread.lineage.relationshipToParent === "subagent" ||
    input.appThread.delegatedFrom !== undefined ||
    input.run.delegatedTaskId !== undefined
  ) {
    return "delegated";
  }
  // User-created root threads remain interactive on background-task/delegate continuation wakes
  // (which ProviderContinuationService dispatches with createdBy: "agent").
  if (input.appThread.createdBy === "user") {
    return "interactive";
  }
  if (input.message.createdBy === "system" || input.appThread.createdBy === "system") {
    return "maintenance";
  }
  if (input.message.createdBy === "agent" || input.appThread.createdBy === "agent") {
    return "delegated";
  }
  return "interactive";
}

function resolveRunLoopLimits(
  settings: RunLoopGuardSettings | undefined,
  role: RunLoopRole,
): { readonly settings: RunLoopGuardSettings; readonly limits: RunLoopRoleLimit } {
  const effective = settings ?? DEFAULT_RUN_LOOP_GUARD_SETTINGS;
  return {
    settings: effective,
    limits: effective.limits[role],
  };
}

export function makeRunLoopGuardState(input: {
  readonly role: RunLoopRole;
  readonly settings?: RunLoopGuardSettings;
}): RunLoopGuardState {
  const resolved = resolveRunLoopLimits(input.settings, input.role);
  return {
    role: input.role,
    settings: resolved.settings,
    limits: resolved.limits,
    seenRootTurnIds: new Set(),
    completedRootTurnIds: new Set(),
    seenToolCallIds: new Set(),
    settledToolCallIds: new Set(),
    lastErrorSignature: null,
    lastCountedErrorStepId: null,
    consecutiveErrorCount: 0,
    abortedDecision: null,
    failedCheckCounts: new Map(),
    countedCheckCallIds: new Set(),
  };
}

function resetErrorStreak(state: RunLoopGuardState): void {
  state.lastErrorSignature = null;
  state.lastCountedErrorStepId = null;
  state.consecutiveErrorCount = 0;
}

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function normalizeToolErrorDetail(raw: string): string {
  const normalized = raw
    .slice(0, 4_096)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(ISO_TIMESTAMP_RE, "<ts>")
    .replace(ISO_DATE_RE, "<date>")
    .replace(TIME_OF_DAY_RE, "<time>")
    .replace(UUID_RE, "<uuid>")
    .replace(UNIX_TMP_PATH_RE, "<tmp>")
    .replace(WINDOWS_TMP_PATH_RE, "<tmp>")
    .replace(GENERIC_TMP_TOKEN_RE, "<tmp>")
    .replace(PID_RE, "$1 <pid>")
    .replace(DURATION_RE, "<dur>")
    .replace(HEX_ADDR_RE, "<hex>")
    .replace(LONG_HEX_HASH_RE, "<hash>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (normalized.length <= MAX_SIGNATURE_DETAIL_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_SIGNATURE_DETAIL_CHARS - 3)}...`;
}

function formatErrorSignature(prefix: string, detail: string): string {
  const normalizedDetail = normalizeToolErrorDetail(detail);
  return normalizedDetail.length === 0 ? prefix : `${prefix}: ${normalizedDetail}`;
}

function collectDynamicToolErrorText(
  value: unknown,
  state: { hasErrorTag: boolean; remainingNodes: number },
): string | undefined {
  if (state.remainingNodes-- <= 0 || value == null) return undefined;
  if (typeof value === "string") {
    const trimmed = nonEmptyTrimmed(value);
    if (trimmed === undefined) return undefined;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return collectDynamicToolErrorText(JSON.parse(trimmed) as unknown, state) ?? trimmed;
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = collectDynamicToolErrorText(entry, state);
      if (text !== undefined) return text;
    }
    return undefined;
  }
  if (!Predicate.isObject(value)) return undefined;
  const tag = typeof value._tag === "string" ? value._tag : undefined;
  if (
    value.isError === true ||
    value.is_error === true ||
    value.error != null ||
    (tag !== undefined && /Error$|Failure$/.test(tag))
  ) {
    state.hasErrorTag = true;
  }
  for (const key of ["error", "message", "reason", "detail", "text"] as const) {
    const candidate = collectDynamicToolErrorText(value[key], state);
    if (candidate !== undefined) return candidate;
  }
  for (const key of ["structuredContent", "content"] as const) {
    if (value[key] !== undefined) {
      const candidate = collectDynamicToolErrorText(value[key], state);
      if (candidate !== undefined) return candidate;
    }
  }
  return tag;
}

type CommandExecutionItem = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

function commandExecutionFailed(item: CommandExecutionItem): boolean {
  const outputHead = item.output?.slice(0, MAX_OUTPUT_SCAN_CHARS);
  return (
    item.status === "failed" ||
    item.outputIndicatesFailure === true ||
    (item.exitCode !== undefined && item.exitCode !== 0) ||
    (item.exitCode === undefined &&
      outputHead !== undefined &&
      toolOutputIndicatesFailure(outputHead))
  );
}

export function extractToolItemErrorSignature(item: OrchestrationV2TurnItem): string | undefined {
  switch (item.type) {
    case "command_execution": {
      const outputHead = item.output?.slice(0, MAX_OUTPUT_SCAN_CHARS);
      if (!commandExecutionFailed(item)) return undefined;
      const prefix =
        item.exitCode !== undefined && item.exitCode !== 0
          ? `command_execution(exit=${item.exitCode})`
          : "command_execution";
      const detail =
        nonEmptyTrimmed(outputHead) ??
        nonEmptyTrimmed(item.title) ??
        nonEmptyTrimmed(item.input) ??
        "command failed";
      return formatErrorSignature(prefix, detail);
    }
    case "dynamic_tool": {
      const compact = item.output === undefined ? undefined : compactDynamicToolOutput(item.output);
      const scanState = { hasErrorTag: false, remainingNodes: 64 };
      const extractedText = collectDynamicToolErrorText(item.output, scanState);
      const failed = item.status === "failed" || compact?.isError === true || scanState.hasErrorTag;
      if (!failed) return undefined;
      const toolLabel = nonEmptyTrimmed(item.toolName) ?? "unknown";
      const detail = extractedText ?? nonEmptyTrimmed(item.title) ?? "tool failed";
      return formatErrorSignature(`dynamic_tool(${toolLabel.toLowerCase()})`, detail);
    }
    case "file_change": {
      if (item.status !== "failed") return undefined;
      return formatErrorSignature("file_change", nonEmptyTrimmed(item.title) ?? item.fileName);
    }
    case "file_search": {
      if (item.status !== "failed") return undefined;
      const preview = item.results
        ?.map((result) => nonEmptyTrimmed(result.preview))
        .find((value): value is string => value !== undefined);
      return formatErrorSignature(
        "file_search",
        preview ??
          nonEmptyTrimmed(item.title) ??
          nonEmptyTrimmed(item.pattern) ??
          "file search failed",
      );
    }
    case "web_search": {
      if (item.status !== "failed") return undefined;
      const patterns = nonEmptyTrimmed(item.patterns?.join(" "));
      return formatErrorSignature(
        "web_search",
        nonEmptyTrimmed(item.title) ?? patterns ?? "web search failed",
      );
    }
    case "subagent": {
      if (item.status !== "failed") return undefined;
      return formatErrorSignature(
        "subagent",
        nonEmptyTrimmed(item.result) ??
          nonEmptyTrimmed(item.progress) ??
          nonEmptyTrimmed(item.title) ??
          "subagent failed",
      );
    }
    default:
      return undefined;
  }
}

const SINGLE_WORD_CHECKS = new Set([
  "vitest",
  "jest",
  "pytest",
  "mocha",
  "karma",
  "tsc",
  "tsgo",
  "eslint",
  "oxlint",
  "mypy",
  "ruff",
]);
const SUBCOMMAND_CHECKS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["playwright", new Set(["test"])],
  ["go", new Set(["test", "vet", "build"])],
  ["cargo", new Set(["test", "clippy", "check", "build"])],
  ["dotnet", new Set(["test", "build"])],
  ["make", new Set(["test", "check", "lint", "build"])],
  ["vp", new Set(["test", "check", "lint", "build", "typecheck"])],
  ["vpr", new Set(["test", "check", "lint", "build", "typecheck"])],
]);
const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "vp", "vpr"]);
// Only the category is kept: a script's suffix is free text a command can carry anything in.
const CHECK_SCRIPT = /^(test|typecheck|lint|build|check)(?:[:._-][a-z0-9:._-]{1,30})?$/;
const ENV_ASSIGNMENT = /^[a-z_][a-z0-9_]*=/i;
const COMMAND_PREFIXES = new Set(["env", "npx", "bunx", "exec", "time", "nice"]);
const SETUP_COMMANDS = new Set(["cd", "pushd", "export"]);

interface ShellSegment {
  readonly words: ReadonlyArray<string>;
  /** The operator after this segment; undefined for the last one. */
  readonly next: "&&" | "||" | "|" | ";" | undefined;
}

// Forms whose exit status this parser cannot follow: substitutions and heredocs.
const UNFOLLOWED_SYNTAX = /\$\(|`|<<|<\(|>\(/;

/**
 * Splits a command line at its top-level operators, keeping quoted and escaped text whole.
 * Undefined for a line whose status it cannot follow: UNFOLLOWED_SYNTAX, a subshell, a background `&`.
 */
function shellSegments(command: string): ReadonlyArray<ShellSegment> | undefined {
  if (UNFOLLOWED_SYNTAX.test(command)) return undefined;
  const segments: ShellSegment[] = [];
  let words: string[] = [];
  let word = "";
  let quote: string | undefined;
  const endWord = () => {
    if (word !== "") words.push(word.toLowerCase());
    word = "";
  };
  const endSegment = (next: ShellSegment["next"]) => {
    endWord();
    if (words.length > 0) segments.push({ words, next });
    words = [];
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const pair = command.slice(index, index + 2);
    if (char === "\\" && quote !== "'") {
      const escaped = command[index + 1];
      if (escaped === undefined) return undefined;
      if (quote === '"' && !/["\\$\n]/.test(escaped)) word += char;
      if (escaped !== "\n") word += escaped;
      index++;
    } else if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (pair === "&&" || pair === "||") {
      endSegment(pair);
      index++;
    } else if (char === "(") {
      return undefined;
    } else if (char === "&") {
      // `2>&1` and `&>` redirect; any other lone `&` backgrounds a job.
      if (command[index - 1] !== ">" && command[index + 1] !== ">") return undefined;
      word += char;
    } else if (char === "|" || char === ";" || char === "\n") {
      endSegment(char === "|" ? "|" : ";");
    } else if (/\s/.test(char)) endWord();
    else word += char;
  }
  if (quote !== undefined) return undefined;
  endSegment(undefined);
  return segments;
}

interface CheckIdentity {
  /** A fixed name for records, built from known words only. */
  readonly label: string;
  /** Kept in memory only: tells `test:unit` from `test:e2e`, which share a label. */
  readonly key: string;
}

function segmentCheck(segmentWords: ReadonlyArray<string>): CheckIdentity | undefined {
  let words = segmentWords;
  for (;;) {
    const [first = "", second = ""] = words;
    if (ENV_ASSIGNMENT.test(first) || COMMAND_PREFIXES.has(first)) words = words.slice(1);
    else if (/^(?:p?npm|yarn)$/.test(first) && (second === "exec" || second === "dlx"))
      words = words.slice(2);
    else if (/^python3?$/.test(first) && second === "-m") words = words.slice(2);
    else if (first === "timeout" && /^\d/.test(second)) words = words.slice(2);
    else if (first === "node" && second.endsWith("/test-slots.mjs"))
      words = words.slice(words.indexOf("--") + 1 || words.length);
    else break;
  }
  const executable = (words[0] ?? "").split("/").pop() ?? "";
  const [sub = "", script = ""] = words.slice(1);
  if (SINGLE_WORD_CHECKS.has(executable)) return { label: executable, key: executable };
  if (SUBCOMMAND_CHECKS.get(executable)?.has(sub)) {
    const label = `${executable} ${sub}`;
    return { label, key: label };
  }
  if (!SCRIPT_RUNNERS.has(executable)) return undefined;
  const runCategory = sub === "run" ? CHECK_SCRIPT.exec(script)?.[1] : undefined;
  if (runCategory !== undefined)
    return { label: `${executable} run ${runCategory}`, key: `${executable} run ${script}` };
  const category = CHECK_SCRIPT.exec(sub)?.[1];
  if (executable !== "vp" && executable !== "vpr" && category !== undefined)
    return { label: `${executable} ${category}`, key: `${executable} ${sub}` };
  return undefined;
}

/**
 * The known check whose exit status is the command's.
 * Only the last segment sets the status. A pipe or `||` hides it, and an earlier `&&` segment
 * other than setup (`cd`, `export`) could be the one that failed.
 */
export function commandCheck(command: string): CheckIdentity | undefined {
  const segments = shellSegments(command);
  const last = segments?.at(-1);
  if (segments === undefined || last === undefined) return undefined;
  for (const segment of segments.slice(0, -1)) {
    if (segment.next === "|" || segment.next === "||") return undefined;
    const setup =
      SETUP_COMMANDS.has(segment.words[0] ?? "") ||
      segment.words.every((word) => ENV_ASSIGNMENT.test(word));
    if (segment.next === "&&" && !setup) return undefined;
  }
  return segmentCheck(last.words);
}

/**
 * Tracks consecutive failures of each objective check key, resetting the streak when that check
 * passes so separate failing-first TDD cycles do not trip `checks_failed_twice`.
 */
export function stepCommandCheckStreak(
  counts: Map<string, number>,
  input: { readonly command: string; readonly failed: boolean },
): FailedCheckTrip | null {
  const check = commandCheck(input.command);
  if (check === undefined) return null;
  if (!input.failed) {
    counts.delete(check.key);
    return null;
  }
  const failureCount = (counts.get(check.key) ?? 0) + 1;
  counts.set(check.key, failureCount);
  return failureCount === 2 ? { check: check.label, failureCount } : null;
}

/**
 * Log-only: reports the second consecutive failure of the same objective check in a delegated run,
 * once per streak. It never aborts the run; the record is evidence for escalating to a higher tier.
 */
export function stepFailedCheckDetector(
  state: RunLoopGuardState,
  input: {
    readonly event: ProviderAdapter.ProviderAdapterV2Event;
    readonly rootThreadId: ThreadId;
  },
): FailedCheckTrip | null {
  const { event } = input;
  if (state.role !== "delegated" || event.type !== "turn_item.updated") return null;
  const item = event.turnItem;
  if (
    item.type !== "command_execution" ||
    item.threadId !== input.rootThreadId ||
    (item.status !== "completed" && item.status !== "failed") ||
    state.countedCheckCallIds.has(item.id)
  ) {
    return null;
  }
  state.countedCheckCallIds.add(item.id);
  return stepCommandCheckStreak(state.failedCheckCounts, {
    command: item.input,
    failed: commandExecutionFailed(item),
  });
}

function recordAbort(
  state: RunLoopGuardState,
  decision: RunLoopAbortDecision,
): RunLoopAbortDecision {
  state.abortedDecision = decision;
  return decision;
}

export function stepRunLoopGuard(
  state: RunLoopGuardState,
  input: {
    readonly event: ProviderAdapter.ProviderAdapterV2Event;
    readonly attemptId: RunAttemptId;
    readonly rootThreadId: ThreadId;
    readonly rootProviderThreadId: ProviderThreadId;
  },
): RunLoopAbortDecision | null {
  if (!state.settings.enabled || state.abortedDecision !== null) {
    return null;
  }

  const { event } = input;

  if (event.type === "provider_turn.updated") {
    const isRootTurn =
      event.providerTurn.runAttemptId === input.attemptId ||
      event.providerTurn.providerThreadId === input.rootProviderThreadId;
    if (!isRootTurn) {
      return null;
    }

    if (!state.seenRootTurnIds.has(event.providerTurn.id)) {
      state.seenRootTurnIds.add(event.providerTurn.id);
      if (state.settings.enabled && state.seenRootTurnIds.size > state.limits.maxTurns) {
        return recordAbort(state, {
          code: "turn_cap_exceeded",
          role: state.role,
          observedCount: state.seenRootTurnIds.size,
          limit: state.limits.maxTurns,
          reason: `Run aborted by loop guard (${state.role} turn cap: ${state.seenRootTurnIds.size}/${state.limits.maxTurns} turns).`,
        });
      }
    }

    if (
      event.providerTurn.status === "completed" &&
      !state.completedRootTurnIds.has(event.providerTurn.id)
    ) {
      state.completedRootTurnIds.add(event.providerTurn.id);
      resetErrorStreak(state);
    }
    return null;
  }

  if (event.type !== "turn_item.updated") {
    return null;
  }

  const item = event.turnItem;
  if (item.threadId !== input.rootThreadId) {
    return null;
  }
  if (!COUNTED_TOOL_CALL_TYPES.has(item.type)) {
    return null;
  }

  if (!state.seenToolCallIds.has(item.id)) {
    state.seenToolCallIds.add(item.id);
    if (state.settings.enabled && state.seenToolCallIds.size > state.limits.maxToolCalls) {
      return recordAbort(state, {
        code: "tool_call_cap_exceeded",
        role: state.role,
        observedCount: state.seenToolCallIds.size,
        limit: state.limits.maxToolCalls,
        reason: `Run aborted by loop guard (${state.role} tool-call cap: ${state.seenToolCallIds.size}/${state.limits.maxToolCalls} tool calls).`,
      });
    }
  }

  if (item.status !== "completed" && item.status !== "failed") {
    return null;
  }
  if (state.settledToolCallIds.has(item.id)) {
    return null;
  }
  state.settledToolCallIds.add(item.id);

  const errorSignature = extractToolItemErrorSignature(item);
  if (errorSignature !== undefined) {
    if (state.lastErrorSignature === errorSignature) {
      // Calls written in one model step ran before the model saw any of their results, so a
      // sibling's identical failure is the same attempt, not a retry. Timestamps cannot tell
      // this: Claude starts tool calls while the message streams, and adapters mix clocks.
      if (
        item.providerStepId !== undefined &&
        item.providerStepId === state.lastCountedErrorStepId
      ) {
        return null;
      }
      state.consecutiveErrorCount += 1;
    } else {
      state.lastErrorSignature = errorSignature;
      state.consecutiveErrorCount = 1;
    }
    state.lastCountedErrorStepId = item.providerStepId ?? null;
    if (
      state.settings.thrashBreakerEnabled &&
      state.consecutiveErrorCount >= state.settings.identicalErrorThreshold
    ) {
      return recordAbort(state, {
        code: "thrash_circuit_breaker",
        role: state.role,
        observedCount: state.consecutiveErrorCount,
        limit: state.settings.identicalErrorThreshold,
        errorSignature,
        reason: `Run aborted by thrash circuit breaker (${state.role} hit ${state.consecutiveErrorCount} consecutive identical tool errors: ${errorSignature}).`,
      });
    }
    return null;
  }

  resetErrorStreak(state);
  return null;
}
