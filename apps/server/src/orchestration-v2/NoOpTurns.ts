import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Notification,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

/**
 * Consecutive turns that changed nothing before a thread stops taking timer wakes. Two, because
 * one quiet check is normal (a wake that found the work still running) and a second one in a row
 * is a poll.
 */
const NO_OP_TURNS_BEFORE_SUSPENSION = 2;

// Items that are progress by themselves: an edit, a command, a delegate, a search or a person's input.
const PROGRESS_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "file_change",
  "command_execution",
  "subagent",
  "web_search",
  "user_input_request",
  "approval_request",
  "proposed_plan",
]);

// Read-only tools an agent uses to look at work that is still running. Any other tool may have
// changed something, so it counts as progress.
const POLLING_TOOLS: ReadonlySet<string> = new Set([
  "task_status",
  "await_task",
  "t3_thread_wait",
  "t3_thread_read",
  "t3_thread_list",
  "t3_worktree_status",
  "t3_worktree_list",
  "t3_command_receipts",
  "t3_review_records",
  "list_thread_pull_requests",
  "list_scheduled_tasks",
  "t3_preview_list",
  "ScheduleWakeup",
  "ToolSearch",
  "TaskOutput",
]);

const toolBaseName = (toolName: string) => toolName.replace(/^mcp__[^_]+(?:[-_][^_]+)*?__/u, "");

/** A run is a no-op when it made no edit, ran no command and read nothing but run state. */
export function isNoOpRun(items: ReadonlyArray<OrchestrationV2TurnItem>): boolean {
  return items.every((item) => {
    if (PROGRESS_ITEM_TYPES.has(item.type)) return false;
    if (item.type !== "dynamic_tool") return true;
    return item.toolName !== null && POLLING_TOOLS.has(toolBaseName(item.toolName));
  });
}

/**
 * The timer-driven wakes: a scheduled wakeup or a monitor tick that names no finished work.
 * A finished task, a pull-request change and a message each report what happened and stay events.
 */
export function isPollWake(notification: OrchestrationV2Notification | undefined): boolean {
  if (notification === undefined) return true;
  const { source } = notification;
  switch (source.kind) {
    case "background_task":
    case "system":
      return true;
    case "monitor":
      return source.pullRequest === undefined && (source.otherPullRequests?.length ?? 0) === 0;
    default:
      return false;
  }
}

type SuspensionProjection = Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

/**
 * The runs a thread's no-op streak rests on, newest first, or null while the thread is not in a
 * streak long enough to suspend. A person's message ends a streak: only agent-started turns count.
 */
export function noOpStreakRunIds(
  projection: SuspensionProjection,
  isNoOp: (runId: RunId) => boolean,
): ReadonlyArray<RunId> | null {
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  const finished = projection.runs
    .filter((run: OrchestrationV2Run) => run.status === "completed")
    .toSorted((left, right) => right.ordinal - left.ordinal);
  const streak: Array<RunId> = [];
  for (const run of finished) {
    if (messages.get(run.userMessageId)?.createdBy === "user" || !isNoOp(run.id)) break;
    streak.push(run.id);
    if (streak.length === NO_OP_TURNS_BEFORE_SUSPENSION) return streak;
  }
  return null;
}
