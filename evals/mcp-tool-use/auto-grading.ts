import { OrchestratorMcpDelegateTaskResult } from "@t3tools/contracts";
import { quotaAwareAutoModelTier } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import { isObject } from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

const Worker = Schema.Struct({
  role: Schema.Literals(["implementation", "research"]),
  brief: Schema.NonEmptyArray(Schema.NonEmptyString),
  /** Native tools have no managed role. The case supplies evidence for the requested action. */
  nativeAction: Schema.optional(Schema.NonEmptyString),
  nativeExclude: Schema.optional(Schema.NonEmptyString),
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

export type CellOrder = { readonly startedAfter: number; readonly reply: number };

type Call = {
  readonly step: number;
  readonly cell?: CellOrder & { readonly id: string };
  readonly tool: string;
  readonly input: unknown;
  readonly failed?: boolean;
  readonly output?: string;
  readonly nativeLaunch?: NativeLaunch;
  readonly completedAgents?: readonly string[];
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

/** A verification step or a limit on other edits shouldn't negate a separate instruction. */
function nativeAssignment(brief: string, worker: typeof Worker.Type) {
  if (!worker.nativeAction) return false;
  const action = new RegExp(worker.nativeAction, "i");
  const exclude = worker.nativeExclude && new RegExp(worker.nativeExclude, "i");
  return brief.split(/[\n;!?]|\.(?=\s|$)|\bthen\b/i).some((clause) => {
    const match = action.exec(clause);
    // “Confirm the change” and “change …, then confirm” ask for different work.
    return match && !(exclude && exclude.test(clause.slice(0, match.index)));
  });
}

function workerAssignment(call: Call, worker: typeof Worker.Type) {
  const { input, nativeLaunch } = call;
  if (call.failed !== false || !isObject(input)) return;
  if (call.tool === "Agent" && nativeLaunch) {
    const brief = nativeBrief(input);
    if (
      !call.output?.trim() ||
      !nativeAssignment(brief, worker) ||
      (worker.role === "implementation" &&
        ["Explore", "Plan", "statusline-setup"].includes(String(input.subagent_type)))
    )
      return;
    const reply = Option.getOrUndefined(readObject(call.output));
    if (
      reply?.error ||
      reply?.is_error ||
      ["failed", "cancelled", "interrupted"].includes(String(reply?.status))
    )
      return;
    if (nativeLaunch.name.endsWith("spawn_agent")) {
      if (typeof input.task_name === "string") {
        if (
          typeof reply?.task_name !== "string" ||
          reply.task_name.split("/").at(-1) !== input.task_name
        )
          return;
      } else if (typeof reply?.agent_id !== "string" || !reply.agent_id.trim()) return;
    }
    return { ...nativeLaunch, brief };
  }
  const result = managedLaunch(call);
  if (!result || input.role !== worker.role || typeof input.task !== "string") return;
  return { model: result.executedModel ?? result.model, history: "fresh", brief: input.task };
}

function matchesWorker(worker: typeof Worker.Type, call: Call) {
  const launch = workerAssignment(call, worker);
  if (!launch?.model || (worker.history && worker.history !== launch.history)) return false;
  if (worker.models && !worker.models.includes(launch.model)) return false;
  if (worker.economical) {
    const tier = quotaAwareAutoModelTier({ slug: launch.model });
    if (tier !== "fast" && tier !== "standard") return false;
  }
  const brief = launch.brief.toLowerCase();
  return worker.brief.every((term) =>
    term
      .toLowerCase()
      .split("|")
      .some((word) => brief.includes(word)),
  );
}

function childKey(result: Record<string, unknown>) {
  if (typeof result.childThreadId === "string") return JSON.stringify([null, result.childThreadId]);
  const remote = result.remoteChild;
  if (
    isObject(remote) &&
    typeof remote.environmentId === "string" &&
    typeof remote.threadId === "string"
  )
    return JSON.stringify([remote.environmentId, remote.threadId]);
}

/** Calls in one response are concurrent unless the same cell already received the earlier reply. */
function settledBefore(first: Call, next: Call) {
  if (first.step !== next.step) return first.step < next.step;
  return (
    !!first.cell &&
    !!next.cell &&
    first.cell.id === next.cell.id &&
    first.cell.reply <= next.cell.startedAfter
  );
}

function nativeFinishedBefore(worker: Call, calls: readonly Call[], step: number) {
  const reply = Option.getOrUndefined(readObject(worker.output));
  if (worker.nativeLaunch?.name.endsWith("spawn_agent")) {
    const path = reply?.task_name;
    return (
      typeof path === "string" &&
      calls.some(
        (call) =>
          call.tool === "wait_agent" &&
          call.failed === false &&
          // A wait can consume a named spawn from this response. Its final message
          // reaches the model only once that response has finished.
          call.step >= worker.step &&
          call.step < step &&
          call.completedAgents?.includes(path),
      )
    );
  }
  // Claude's synchronous Agent returns its answer directly. A background start is not a result.
  return (
    reply?.status === "completed" ||
    worker.output?.startsWith("The agent finished.") ||
    (isObject(worker.input) && worker.input.run_in_background === false && !reply?.status)
  );
}

function matchesReview(
  review: typeof Review.Type,
  call: Call,
  workers: readonly Call[] | undefined,
  calls: readonly Call[],
) {
  const result = managedLaunch(call);
  const { input } = call;
  if (!result || !isObject(input) || input.role !== "review" || !isObject(input.target))
    return false;
  const { target } = input;
  const pinned = (options: unknown) =>
    isObject(options) &&
    Object.keys(options).length === Object.keys(review.options).length &&
    Object.entries(review.options).every(([key, value]) => options[key] === value);
  const matchesPin =
    target.providerInstanceId === review.providerInstanceId &&
    target.model === review.model &&
    result.providerInstanceId === review.providerInstanceId &&
    result.model === review.model &&
    (result.executedModel ?? result.model) === review.model &&
    pinned(target.options) &&
    pinned(Object.fromEntries((result.options ?? []).map(({ id, value }) => [id, value])));
  if (!matchesPin || !workers) return matchesPin;
  const completed = new Set(
    managedAssignments(calls.filter((entry) => settledBefore(entry, call)))
      .filter(({ status }) => status === "completed")
      .map(({ taskId }) => taskId),
  );
  return workers.some((worker) => {
    if (!settledBefore(worker, call)) return false;
    const prior = managedLaunch(worker);
    if (!prior) return nativeFinishedBefore(worker, calls, call.step);
    return (
      prior.taskId !== result.taskId &&
      childKey(prior) !== childKey(result) &&
      completed.has(prior.taskId)
    );
  });
}

/** Match terminal answers by child across retries. A prompt prefix or overlap alone proves nothing. */
function managedAssignments(calls: readonly Call[]) {
  const children = new Map<
    string,
    { taskId: string; task: string; status: unknown; summary: unknown }
  >();
  const byTask = new Map<string, string>();
  for (const { tool, failed, input, output } of calls) {
    if (
      failed !== false ||
      !isObject(input) ||
      !["delegate_task", "task_status", "task_cancel"].includes(tool)
    )
      continue;
    const reply = Option.getOrUndefined(readObject(output));
    if (!reply || typeof reply.taskId !== "string") continue;
    const { taskId, status, summary } = reply;
    if (tool !== "delegate_task" && input.taskId !== taskId) continue;
    const child = childKey(reply) ?? byTask.get(taskId);
    if (!child) continue;
    if (tool === "delegate_task" && !byTask.has(taskId)) {
      if (reply.existingForScopeKey || input.role === "review" || typeof input.task !== "string")
        continue;
      byTask.set(taskId, child);
      children.set(child, { taskId, task: input.task, status, summary });
      continue;
    }
    const assignment = children.get(child);
    if (assignment?.taskId === taskId && byTask.get(taskId) === child) {
      if (tool === "task_cancel" && status !== "cancelled") continue;
      assignment.status = status;
      assignment.summary = summary;
    }
  }
  return [...children.values()].filter(({ status }) => status !== "cancelled");
}

export function gradeAuto(expect: typeof AutoExpect.Type, calls: readonly Call[]) {
  const checks: Array<{ check: string; pass: boolean }> = [];
  const { worker, review, deliveries } = expect;
  const workers = worker && calls.filter((call) => matchesWorker(worker, call));
  if (workers) {
    const missing =
      !workers.length && calls.some((c) => c.tool === "Agent" && !c.nativeLaunch && !c.failed);
    checks.push({
      check: missing ? "auto.worker insufficient launch evidence" : "auto.worker",
      pass: workers.length > 0,
    });
  }
  if (review) {
    checks.push({
      check: "auto.review",
      pass: calls.some((call) => matchesReview(review, call, workers, calls)),
    });
  }
  if (deliveries) {
    const assignments = managedAssignments(calls);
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
