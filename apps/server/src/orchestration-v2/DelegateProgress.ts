import { MessageId, type NodeId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { gitSubcommand } from "@t3tools/shared/git";
import { readShellScript, type ShellCommand } from "@t3tools/shared/shellScript";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import type * as Path from "effect/Path";

import { isLandCommand } from "../peer/ThreadIntent.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { isPushCommand } from "./changeRequestCommands.ts";
import type { ProjectionScratchActivity, ProjectionThreadEditedFiles } from "./ProjectionStore.ts";

export interface DelegateHost {
  readonly path: Path.Path;
  /** Folders for temporary files, where a write delivers nothing. */
  readonly scratchRoots: ReadonlyArray<string>;
  readonly powerShell: boolean;
}

export interface DelegateRecords {
  readonly scopes: ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "cwd">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "command" | "origin" | "status" | "workflowRole">
  >;
  readonly editedFiles: ProjectionThreadEditedFiles;
  readonly activity: ProjectionScratchActivity;
  /** What the delegate said last. */
  readonly reply: string;
}

/** The one message that asks a delegate to carry out its plan: its id allows no second one. */
export const noProgressContinuationMessageId = (taskId: NodeId) =>
  MessageId.make(`no-progress-continuation:${taskId}`);

/** Whether a task's first result must be work done, not a plan, a report or a review. */
export const mustDeliverWork = (
  task: Pick<OrchestrationV2Subagent, "id" | "origin" | "command" | "workflowRole">,
  child: Pick<OrchestrationV2AppThread, "forkedFrom" | "interactionMode" | "kind">,
): boolean =>
  task.origin === "app_owned" &&
  task.command === undefined &&
  child.forkedFrom?.type === "node" &&
  child.forkedFrom.nodeId === task.id &&
  child.interactionMode !== "plan" &&
  (task.workflowRole === "implementation" ||
    (child.kind === "fix" && (task.workflowRole ?? "general") === "general"));

// Rebasing, fetching or switching branches brings in other people's work.
const GIT_WRITES = new Set([
  "add",
  "am",
  "apply",
  "cherry-pick",
  "commit",
  "mv",
  "push",
  "revert",
  "rm",
]);
/** Words that may be work in a script that cannot be read in full. */
const NAMES_WORK = /\b(?:add|am|apply|cherry-pick|commit|create|merge|mv|push|revert|rm|submit)\b/u;
/** A shell function that passes its arguments on, as in `g() { git -C repo "$@"; }`. */
const PASSES_ARGUMENTS = /\$(?:[@*]|\{[@*]\})/u;
// `az boards` and `gh issue` write the tracker, which says what is planned, not what is done.
const FORGE_WRITE =
  /^(?:gh|glab|tea|cafe|az(?!\s+boards))(?:\s+(?!issue\b)[\w-]+){1,2}\s+(?:close|create|delete|edit|land|merge|ready|reopen|rerun|review|run|submit|update|upload)(?=$|\s)/u;
const HTTP_WRITE = /\s(?:-X|--request|--method)[\s=]?(?:DELETE|PATCH|POST|PUT)\b/iu;
const EDITS_IN_PLACE = /^(?:perl|sed)\s(?:.*\s)?(?:-[a-zA-Z]*i|--in-place)/su;
const OUTPUT_REDIRECT = /^(?:&?>>?|>\|)$/u;
const WRITES_EVERY_OPERAND = /^(?:mkdir|mv|patch|rm|tee|touch|truncate)$/u;
const WRITES_LAST_OPERAND = /^(?:cp|install|ln|rsync)$/u;
const POWERSHELL_WRITE =
  /^(?:add-content|copy-item|move-item|new-item|out-file|remove-item|set-content)$/u;
const RUNS_PROGRAM_TEXT = /^(?:bun|deno|node|perl|php|python[\d.]*|ruby|tsx)$/u;
const PROGRAM_WRITES =
  /\b(?:append|copy|write)(?:_text|_bytes|All|File)|\bopen\([^)]*,\s*["'][wax]|\bgit\b.*\b(?:commit|push)\b/u;
const NAMED_HOME = /^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE)(?=$|[/\\])/u;
const NO_FILE = /^(?:\$null|nul)$/iu;

// Tools that read or arrange the chat. Commands and delegates count by what they did.
const TOOL_WITHOUT_WORK =
  /(?:^|_)(?:capabilities|find|get|guide|links?|list|logs|query|read|receipts|records|search|status|unlink|wait)(?:_|$)|^(?:ask_user|comment_on_issue|delegate_task|request_secret|send_to_user|set_issue_state|t3_command_run|t3_thread_(?:configure|organize|update)|task_cancel)$/iu;
const MCP_TOOL = /^(?:mcp__.+?__|[\w-]+\.)(?<tool>[\w-]+)$/u;

const STARTED_STATE = /^(?:active|committed|doing|in[ -]?progress|started)$/iu;
const BLOCKED_REPLY = /^\W*blocked\b/iu;

type ItemState = readonly [id: string, state: string];

/** Where a write goes: to scratch, to the workspace, whose changes checkpoints show, or elsewhere. */
function placeOf(
  target: string,
  { path, scratchRoots }: DelegateHost,
  workspaces: ReadonlyArray<string>,
): "elsewhere" | "scratch" | "workspace" {
  if (NO_FILE.test(target)) return "scratch";
  if (NAMED_HOME.test(target)) return "elsewhere";
  if (!path.isAbsolute(target)) return "workspace";
  if (workspaces.some((root) => isWithinRoot(path, target, root))) return "workspace";
  return scratchRoots.some((root) => isWithinRoot(path, target, root)) ? "scratch" : "elsewhere";
}

function didWork(
  { name, args, redirects }: ShellCommand,
  passesToGit: boolean,
  place: (target: string) => ReturnType<typeof placeOf>,
): boolean {
  const words = args.map(({ value }) => value);
  const line = [name, ...words].join(" ");
  const operands = words.filter((word) => !word.startsWith("-"));
  const written = WRITES_EVERY_OPERAND.test(name)
    ? operands
    : WRITES_LAST_OPERAND.test(name)
      ? operands.slice(-1)
      : [];
  const gitCommand = name === "git" ? gitSubcommand(words) : passesToGit ? words[0] : undefined;
  return (
    (gitCommand !== undefined && GIT_WRITES.has(gitCommand)) ||
    FORGE_WRITE.test(line) ||
    HTTP_WRITE.test(line) ||
    EDITS_IN_PLACE.test(line) ||
    POWERSHELL_WRITE.test(name) ||
    written.some((target) => place(target) === "elsewhere") ||
    redirects.some(
      ({ operator, target }) => OUTPUT_REDIRECT.test(operator) && place(target.value) !== "scratch",
    ) ||
    (RUNS_PROGRAM_TEXT.test(name) &&
      [...words, ...redirects.map(({ target }) => target.value)].some((text) =>
        PROGRAM_WRITES.test(text),
      ))
  );
}

/** The state a command sets a work item to, as in `node <helper>.mjs set 14160 Active`. */
function itemStateFrom({ name, args }: ShellCommand): ItemState | undefined {
  const words = [name, ...args.map(({ value }) => value)];
  if (words.slice(0, 4).join(" ") === "az boards work-item update") {
    const id = words[words.indexOf("--id") + 1];
    const state = words[words.indexOf("--state") + 1];
    return words.includes("--id") && words.includes("--state") && id && state
      ? [id, state]
      : undefined;
  }
  const script = words.findIndex((word) => /\.[cm]?js$/u.test(word));
  const [verb, item = "", state] = words.slice(script + 1);
  const id = /^(?:AB#)?(?<id>\d+)$/u.exec(item)?.groups?.id;
  if (script === -1 || id === undefined) return undefined;
  switch (verb) {
    case "set":
      return state === undefined || state.startsWith("-") ? undefined : [id, state];
    case "claim":
    case "start":
      return [id, "Active"];
    case "release":
    case "requeue":
      return [id, "New"];
    case "close":
      return [id, "Closed"];
    default:
      return undefined;
  }
}

// Providers wrap a tool's arguments differently, so its fields are read wherever they are.
function toolItemState(inputJson: string): ItemState | undefined {
  const state = /"state"\s*:\s*"([^"]+)"/u.exec(inputJson)?.[1];
  const id = /"(?:key|url)"\s*:\s*"[^"]*?(\d+)"/u.exec(inputJson)?.[1];
  return id === undefined || state === undefined ? undefined : [id, state];
}

function toolDidWork(toolName: string | null): boolean {
  if (toolName === null) return true;
  const tool = resolveT3McpToolId(toolName) ?? MCP_TOOL.exec(toolName)?.groups?.tool;
  // A provider's own tools leave their own records: file changes, commands and subagents.
  return tool === undefined ? toolName === "Artifact" : !TOOL_WITHOUT_WORK.test(tool);
}

/**
 * Whether a delegate changed, committed or landed anything, or handed back a blocker, and the work
 * items it left started. What cannot be read counts as work, so only a delegate whose whole record
 * shows none has delivered nothing. `workspaceUnchanged` judges the checkpoints.
 */
export function delegateWork(
  { scopes, subagents, editedFiles, activity, reply }: DelegateRecords,
  host: DelegateHost,
): { readonly delivered: boolean; readonly startedItems: ReadonlyArray<string> } {
  const workspaces = scopes.map(({ cwd }) => cwd);
  const place = (target: string) => placeOf(target, host, workspaces);
  const reading = { powerShell: host.powerShell };
  const scripts = activity.commandExecutions.map(({ command: input, exitCode }) => ({
    input,
    failed: exitCode !== null && exitCode !== 0,
    ...readShellScript(input, reading),
  }));

  const itemStates = new Map<string, string>(
    [
      ...scripts.flatMap(({ failed, commands }) => (failed ? [] : commands.map(itemStateFrom))),
      ...activity.dynamicTools.map(({ toolName, inputJson }) =>
        resolveT3McpToolId(toolName) === "set_issue_state" ? toolItemState(inputJson) : undefined,
      ),
    ].filter((item) => item !== undefined),
  );
  const startedItems = [...itemStates].flatMap(([id, state]) =>
    STARTED_STATE.test(state) ? [`AB#${id}`] : [],
  );

  const delivered =
    editedFiles.capped ||
    activity.capped ||
    startedItems.length < itemStates.size ||
    BLOCKED_REPLY.test(reply) ||
    editedFiles.paths.some((path) => place(path) !== "scratch") ||
    subagents.some(
      ({ origin, command, status, workflowRole }) =>
        origin === "app_owned" &&
        command === undefined &&
        status === "completed" &&
        workflowRole !== "research" &&
        workflowRole !== "review",
    ) ||
    activity.dynamicTools.some(({ toolName }) => toolDidWork(toolName)) ||
    scripts.some(({ input, commands, incomplete }) => {
      const passesToGit = commands.some(
        ({ name, args }) =>
          name === "git" && args.some(({ value }) => PASSES_ARGUMENTS.test(value)),
      );
      return (
        isLandCommand(input) ||
        isPushCommand(input, reading) ||
        (incomplete && NAMES_WORK.test(input)) ||
        commands.some((command) => didWork(command, passesToGit, place))
      );
    });
  return { delivered, startedItems };
}

/** Whether checkpoints on both sides of every turn prove that none of them changed a file. */
export function workspaceUnchanged(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "checkpointId" | "startedAt">>,
  checkpoints: ReadonlyArray<
    Pick<OrchestrationV2Checkpoint, "files" | "id" | "parentCheckpointId" | "runId" | "status">
  >,
): boolean {
  if (checkpoints.some(({ runId, files }) => runId !== null && files.length > 0)) return false;
  const ready = new Map(
    checkpoints.flatMap((checkpoint) =>
      checkpoint.status === "ready" ? [[checkpoint.id, checkpoint] as const] : [],
    ),
  );
  return runs.every(({ startedAt, checkpointId }) => {
    if (startedAt === null) return true;
    const before = checkpointId === null ? null : ready.get(checkpointId)?.parentCheckpointId;
    return before != null && ready.has(before);
  });
}

const leftActive = (startedItems: ReadonlyArray<string>) =>
  startedItems.length === 0 ? "" : ` Still Active: ${startedItems.join(", ")}.`;

export const noProgressContinuationText = (startedItems: ReadonlyArray<string>): string =>
  [
    `Your last turn ended without file changes, commits, a landing or a blocker handed back.${leftActive(startedItems)} A plan is not a result.`,
    "Carry out your plan now, through to the end state your task asks for.",
    'If something blocks you, or nothing needs to change, set each work item you started back to New with the reason, and start your reply with "Blocked:" and that reason. If this turn also ends with nothing done, your task is reported as stopped.',
  ].join("\n\n");

export const noProgressResult = (startedItems: ReadonlyArray<string>, reply: string): string =>
  `no_progress: the delegate stopped without file changes, commits, a landing or a blocker handed back.${leftActive(startedItems)} Its last reply:\n\n${reply}`;
