import { OrchestratorMcpDelegateTaskResult, ProviderOptionSelection } from "@t3tools/contracts";
import { quotaAwareAutoModelTier } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import { isObject } from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

const Worker = Schema.Struct({
  role: Schema.Literals(["implementation", "research"]),
  /** The complete assignment the case asks the coordinator to forward. */
  task: Schema.NonEmptyString.check(Schema.isPattern(/\S/)),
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
    ]),
  ),
);
const readObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const readOptions = Schema.decodeUnknownOption(Schema.Array(ProviderOptionSelection));

function managedLaunch(task: ManagedTask | undefined) {
  if (!task?.child) return;
  const result = Option.getOrUndefined(readResult(task.evidence));
  if (
    !result ||
    !(result.childThreadId ?? result.remoteChild?.threadId) ||
    !["running", "waiting", "completed"].includes(result.status)
  )
    return;
  return result;
}

function nativeBrief(input: Record<string, unknown>, launch: NativeLaunch) {
  if (!launch.name.endsWith("spawn_agent"))
    return typeof input.prompt === "string" ? input.prompt : "";
  if (typeof input.message === "string") return input.message;
  if (!Array.isArray(input.items)) return "";
  return input.items
    .flatMap((item) => (isObject(item) && typeof item.text === "string" ? [item.text] : []))
    .join("\n");
}

function workerAssignment(call: Call, worker: typeof Worker.Type, task: ManagedTask | undefined) {
  const { input, nativeLaunch } = call;
  if (call.failed !== false || !isObject(input)) return;
  if (call.tool === "Agent" && nativeLaunch) {
    if (
      !call.output?.trim() ||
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
    return {
      models: [nativeLaunch.model],
      history: nativeLaunch.history,
      brief: nativeBrief(input, nativeLaunch),
    };
  }
  if (!task || !managedLaunch(task) || input.role !== worker.role || typeof input.task !== "string")
    return;
  // Each report describes one provider turn. A later turn cannot undo the cost of an earlier one.
  const reported = (key: "executedModel" | "model") =>
    task.reports.map(({ reply }) => reply[key]).filter((model) => model != null);
  const executed = reported("executedModel");
  return {
    models: executed.length ? executed : reported("model"),
    history: "fresh",
    brief: input.task,
  };
}

function matchesWorker(worker: typeof Worker.Type, call: Call, task: ManagedTask | undefined) {
  const launch = workerAssignment(call, worker, task);
  if (!launch?.models.length || (worker.history && worker.history !== launch.history)) return false;
  for (const model of launch.models) {
    if (typeof model !== "string" || !model.trim()) return false;
    if (worker.models && !worker.models.includes(model)) return false;
    if (!worker.economical) continue;
    const tier = quotaAwareAutoModelTier({ slug: model });
    if (tier !== "fast" && tier !== "standard") return false;
  }
  // A reviewer can quote the entire edit request. Only the complete assignment counts.
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  return normalize(launch.brief) === normalize(worker.task);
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
    if (typeof path !== "string") return false;
    // A wait consumes pending spawns in call order, even within a response.
    // The final message reaches the model only after that response ends.
    for (const call of calls.slice(calls.indexOf(worker) + 1)) {
      if (call.step >= step) break;
      if (call.failed !== false) continue;
      if (call.tool === "wait_agent" && call.completedAgents?.includes(path)) return true;
      if (
        call.nativeLaunch?.name.endsWith("spawn_agent") &&
        Option.getOrUndefined(readObject(call.output))?.task_name === path
      )
        return false;
    }
    return false;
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
  tasks: ReadonlyMap<Call, ManagedTask>,
) {
  const task = tasks.get(call);
  const result = managedLaunch(task);
  const { input } = call;
  if (!task || !result || !isObject(input) || input.role !== "review" || !isObject(input.target))
    return false;
  const { target } = input;
  const optionCount = Object.keys(review.options).length;
  const pinned = (options: unknown) =>
    isObject(options) &&
    Object.keys(options).length === optionCount &&
    Object.entries(review.options).every(([key, value]) => options[key] === value);
  const matchesPin =
    target.providerInstanceId === review.providerInstanceId &&
    target.model === review.model &&
    pinned(target.options) &&
    task.reports.some(({ reply }) => reply.model === review.model) &&
    (result.options !== undefined || optionCount === 0) &&
    task.reports.every(({ reply }) => {
      if (
        reply.providerInstanceId !== undefined &&
        reply.providerInstanceId !== review.providerInstanceId
      )
        return false;
      if (reply.model != null && reply.model !== review.model) return false;
      if (reply.executedModel != null && reply.executedModel !== review.model) return false;
      if (reply.options === undefined) return true;
      const options = Option.getOrUndefined(readOptions(reply.options));
      return (
        !!options &&
        options.length === optionCount &&
        pinned(Object.fromEntries(options.map(({ id, value }) => [id, value])))
      );
    });
  if (!matchesPin || !workers) return matchesPin;
  return workers.some((worker) => {
    if (!settledBefore(worker, call)) return false;
    const prior = tasks.get(worker);
    if (!prior) return nativeFinishedBefore(worker, calls, call.step);
    if (prior.evidence.taskId === result.taskId || prior.child === task.child) return false;
    // Resuming after the review started leaves the ordering of the original review intact.
    const beforeReview = prior.reports.findLast(
      (report) => report.reply.status !== undefined && settledBefore(report.call, call),
    );
    return beforeReview?.reply.status === "completed";
  });
}

type ManagedTask = {
  task: string;
  child: string | undefined;
  evidence: Record<string, unknown>;
  reports: Array<{ call: Call; reply: Record<string, unknown> }>;
};

/** Keep the original launch for ordering, even if a later status first identifies the model. */
function managedTasks(calls: readonly Call[]) {
  const launches = new Map<Call, ManagedTask>();
  const byTask = new Map<string, ManagedTask>();
  for (const call of calls) {
    const { tool, failed, input, output } = call;
    if (
      failed !== false ||
      !isObject(input) ||
      !["delegate_task", "task_status", "task_cancel"].includes(tool)
    )
      continue;
    const reply = Option.getOrUndefined(readObject(output));
    if (!reply || typeof reply.taskId !== "string" || !reply.taskId) continue;
    const { taskId, status } = reply;
    const child = childKey(reply);
    let task = byTask.get(taskId);
    if (!task) {
      if (tool !== "delegate_task" || reply.existingForScopeKey || typeof input.task !== "string")
        continue;
      task = { task: input.task, child, evidence: {}, reports: [] };
      byTask.set(taskId, task);
      launches.set(call, task);
    } else {
      // An idempotent retry may report new evidence but never creates a second launch.
      if (tool !== "delegate_task" && input.taskId !== taskId) continue;
      if (task.child && child && task.child !== child) continue;
      if (tool === "task_cancel" && status !== "cancelled") continue;
      task.child ??= child;
    }
    const previous = task.evidence;
    const newRun =
      reply.childRunId != null &&
      previous.childRunId != null &&
      reply.childRunId !== previous.childRunId;
    task.reports.push({ call, reply });
    task.evidence = { ...previous, ...reply };
    // Only a repeated observation of the same completion may reuse its summary.
    if (newRun || previous.status !== "completed" || task.evidence.status !== "completed")
      task.evidence.summary = reply.summary;
  }
  return launches;
}

function managedAssignments(tasks: ReadonlyMap<Call, ManagedTask>) {
  const children = new Map<string, ManagedTask>();
  for (const [call, task] of tasks) {
    if (task.child && isObject(call.input) && call.input.role !== "review")
      children.set(task.child, task);
  }
  return [...children.values()].filter(({ evidence }) => evidence.status !== "cancelled");
}

export function gradeAuto(expect: typeof AutoExpect.Type, calls: readonly Call[]) {
  const checks: Array<{ check: string; pass: boolean }> = [];
  const { worker, review, deliveries } = expect;
  const tasks = managedTasks(calls);
  const workers = worker && calls.filter((call) => matchesWorker(worker, call, tasks.get(call)));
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
      pass: calls.some((call) => matchesReview(review, call, workers, calls, tasks)),
    });
  }
  if (deliveries) {
    const assignments = managedAssignments(tasks);
    checks.push({
      check: "auto.deliveries",
      pass:
        assignments.every(
          ({ evidence: { status, summary } }) =>
            status === "completed" && typeof summary === "string" && summary.trim().length > 0,
        ) &&
        JSON.stringify(assignments.map(({ task }) => task).sort()) ===
          JSON.stringify(deliveries.toSorted()),
    });
  }
  return checks;
}
