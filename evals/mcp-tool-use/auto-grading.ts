import { OrchestratorMcpDelegateTaskResult } from "@t3tools/contracts";
import { quotaAwareAutoModelTier } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import { isObject } from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

const Worker = Schema.Struct({
  role: Schema.Literals(["implementation", "research"]),
  brief: Schema.NonEmptyArray(Schema.NonEmptyString),
  models: Schema.optional(Schema.NonEmptyArray(Schema.NonEmptyString)),
  economical: Schema.optional(Schema.Boolean),
  history: Schema.optional(Schema.Literals(["fresh", "inherit"])),
});
const Review = Schema.Struct({
  providerInstanceId: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  options: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
});

export const AutoExpect = Schema.Struct({
  worker: Schema.optional(Worker),
  review: Schema.optional(Review),
  /** Exact managed assignments expected to finish, including deliberate repetitions. */
  deliveries: Schema.optional(Schema.NonEmptyArray(Schema.NonEmptyString)),
});

export type NativeLaunch = {
  readonly name: string;
  readonly model: string | null;
  readonly history: "fresh" | "inherit" | "partial" | null;
};

type Call = {
  readonly step: number;
  readonly tool: string;
  readonly input: unknown;
  readonly failed?: boolean;
  readonly output?: string;
  readonly nativeLaunch?: NativeLaunch;
};

const readResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    OrchestratorMcpDelegateTaskResult.mapFields(
      Struct.pick([
        "taskId",
        "childThreadId",
        "remoteChild",
        "status",
        "providerInstanceId",
        "model",
        "executedModel",
        "options",
        "existingForScopeKey",
      ]),
    ),
  ),
);
const readObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function managedLaunch(call: Call) {
  if (call.tool !== "delegate_task" || call.failed !== false) return;
  const result = Option.getOrUndefined(readResult(call.output));
  if (
    !result ||
    result.existingForScopeKey ||
    !(result.childThreadId ?? result.remoteChild?.threadId) ||
    !["running", "waiting", "completed"].includes(result.status)
  )
    return;
  return result;
}

function nativeBrief(input: Record<string, unknown>) {
  if (typeof input.message === "string") return input.message;
  if (typeof input.prompt === "string") return input.prompt;
  if (!Array.isArray(input.items)) return "";
  return input.items
    .flatMap((item) => (isObject(item) && typeof item.text === "string" ? [item.text] : []))
    .join("\n");
}

function nativeAssignment(brief: string, specialist: unknown, role: typeof Worker.Type.role) {
  if (role === "research")
    return /\b(?:inspect|explore|research|trace|investigate|compare)\b/i.test(brief);
  if (["Explore", "Plan", "statusline-setup"].includes(String(specialist))) return false;
  return (
    /(?:^|[.:;\n]|\bthen\b)\s*(?:please\s+)?(?:implement|edit|fix|add|change|update|replace|rename|refactor)\b/i.test(
      brief,
    ) && !/\b(?:read[- ]only|do not edit|no edits)\b/i.test(brief)
  );
}

function workerAssignment(call: Call, role: typeof Worker.Type.role) {
  const { input, nativeLaunch } = call;
  if (call.failed !== false || !isObject(input)) return;
  if (call.tool === "Agent" && nativeLaunch) {
    const brief = nativeBrief(input);
    if (!call.output?.trim() || !nativeAssignment(brief, input.subagent_type, role)) return;
    const reply = Option.getOrUndefined(readObject(call.output));
    if (
      reply?.error ||
      reply?.is_error ||
      ["failed", "cancelled", "interrupted"].includes(String(reply?.status))
    )
      return;
    if (
      nativeLaunch.name.endsWith("spawn_agent") &&
      !(typeof reply?.agent_id === "string" && reply.agent_id.trim())
    )
      return;
    return { ...nativeLaunch, brief };
  }
  const result = managedLaunch(call);
  if (!result || input.role !== role || typeof input.task !== "string") return;
  return { model: result.executedModel ?? result.model, history: "fresh", brief: input.task };
}

function matchesWorker(worker: typeof Worker.Type, call: Call) {
  const launch = workerAssignment(call, worker.role);
  if (!launch?.model || (worker.history && worker.history !== launch.history)) return false;
  if (worker.models && !worker.models.includes(launch.model)) return false;
  if (worker.economical) {
    const tier = quotaAwareAutoModelTier({ slug: launch.model });
    if (tier !== "fast" && tier !== "standard") return false;
  }
  return worker.brief.every((term) => launch.brief.toLowerCase().includes(term.toLowerCase()));
}

function matchesReview(review: typeof Review.Type, call: Call, worker: Call | undefined) {
  if (worker && call.step <= worker.step) return false;
  const result = managedLaunch(call);
  const { input } = call;
  if (!result || !isObject(input) || input.role !== "review" || !isObject(input.target))
    return false;
  const { target } = input;
  const prior = worker && managedLaunch(worker);
  if (
    prior &&
    (prior.taskId === result.taskId ||
      (prior.childThreadId ?? prior.remoteChild?.threadId) ===
        (result.childThreadId ?? result.remoteChild?.threadId))
  )
    return false;
  const pinned = (options: unknown) =>
    isObject(options) &&
    Object.keys(options).length === Object.keys(review.options).length &&
    Object.entries(review.options).every(([key, value]) => options[key] === value);
  return (
    target.providerInstanceId === review.providerInstanceId &&
    target.model === review.model &&
    result.providerInstanceId === review.providerInstanceId &&
    result.model === review.model &&
    (result.executedModel ?? result.model) === review.model &&
    pinned(target.options) &&
    pinned(Object.fromEntries((result.options ?? []).map(({ id, value }) => [id, value])))
  );
}

/** Match terminal answers by child across retries. A prompt prefix or overlap alone proves nothing. */
function deliveredAssignments(calls: readonly Call[]) {
  const children = new Map<string, { task: string; status: unknown; summary: unknown }>();
  const byTask = new Map<string, string>();
  for (const { tool, failed, input, output } of calls) {
    if (failed !== false || !isObject(input) || !["delegate_task", "task_status"].includes(tool))
      continue;
    const reply = Option.getOrUndefined(readObject(output));
    if (!reply || typeof reply.taskId !== "string") continue;
    const { taskId, childThreadId, status, summary } = reply;
    if (tool === "task_status" && input.taskId !== taskId) continue;
    const child = typeof childThreadId === "string" ? childThreadId : byTask.get(taskId);
    if (!child) continue;
    if (tool === "delegate_task" && !byTask.has(taskId)) {
      if (reply.existingForScopeKey || input.role === "review" || typeof input.task !== "string")
        continue;
      byTask.set(taskId, child);
      children.set(child, { task: input.task, status, summary });
      continue;
    }
    const assignment = children.get(child);
    if (assignment && byTask.get(taskId) === child) {
      assignment.status = status;
      assignment.summary = summary;
    }
  }
  return [...children.values()].filter(({ status }) => status !== "cancelled");
}

export function gradeAuto(expect: typeof AutoExpect.Type, calls: readonly Call[]) {
  const checks: Array<{ check: string; pass: boolean }> = [];
  const { worker, review, deliveries } = expect;
  const first = worker && calls.find((call) => matchesWorker(worker, call));
  if (worker) {
    const missing = !first && calls.some((c) => c.tool === "Agent" && !c.nativeLaunch && !c.failed);
    checks.push({
      check: missing ? "auto.worker insufficient launch evidence" : "auto.worker",
      pass: !!first,
    });
  }
  if (review) {
    checks.push({
      check: "auto.review",
      pass: calls.some((call) => matchesReview(review, call, first)),
    });
  }
  if (deliveries) {
    const assignments = deliveredAssignments(calls);
    checks.push({
      check: "auto.deliveries",
      pass:
        assignments.every(
          ({ status, summary }) =>
            status === "completed" && typeof summary === "string" && summary.trim().length > 0,
        ) &&
        JSON.stringify(assignments.map(({ task }) => task).sort()) ===
          JSON.stringify(deliveries.toSorted()),
    });
  }
  return checks;
}
