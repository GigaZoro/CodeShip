import { MessageId, type NodeId, type ThreadId } from "@t3tools/contracts/baseSchemas";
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

/** What one thread recorded: the delegate's own, or that of a subagent it started. */
export interface DelegateRecords {
  readonly scopes: ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "cwd">>;
  readonly subagents: ReadonlyArray<
    Pick<
      OrchestrationV2Subagent,
      "childThreadId" | "command" | "origin" | "status" | "workflowRole"
    >
  >;
  readonly editedFiles: ProjectionThreadEditedFiles;
  readonly activity: ProjectionScratchActivity;
  /** The thread belongs to a subagent its provider runs. */
  readonly providerNative: boolean;
}

export interface DelegateWork {
  readonly delivered: boolean;
  /** The work items it left started. */
  readonly startedItems: ReadonlyArray<string>;
  /** The threads that hold the rest of its work. */
  readonly subagentThreadIds: ReadonlyArray<ThreadId>;
}

const CONTINUATION_ID_PREFIX = "no-progress-continuation:";

/** The one message that asks a delegate to carry out its plan: its id allows no second one. */
export const noProgressContinuationMessageId = (taskId: NodeId) =>
  MessageId.make(`${CONTINUATION_ID_PREFIX}${taskId}`);

export const isNoProgressContinuation = (messageId: MessageId): boolean =>
  messageId.startsWith(CONTINUATION_ID_PREFIX);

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
const RUNS_SCRIPT = /^(?:bash|bun|deno|node|powershell|pwsh|python[\d.]*|ruby|sh|tsx|zsh)$/u;
const RUNS_TASK =
  /^(?:bun|cargo|deno|dotnet|eas|firebase|fly|flyctl|gradle|just|make|netlify|npm|npx|pnpm|rake|task|vercel|vp|vpr|wrangler|yarn)$/u;
const SCRIPT_FILE = /^[^\s-]\S*\.[a-z][a-z\d]*$/iu;
const TEST_FILE = /\.(?:spec|test)\.\w+$/iu;
/** A script or task named for bringing work to where it is used, as in `land-main.mjs`. */
const NAMES_LANDING = /(?:^|[-._:/\\])(?:deploy|land|publish|release|ship)(?=$|[-._:])/iu;
const RUNS_NOTHING = /^(?:-h|--help|--dry-run)$/u;

// Tools that read or arrange the chat. Commands and delegates count by what they did.
const TOOL_WITHOUT_WORK =
  /(?:^|_)(?:capabilities|find|get|guide|links?|list|logs|query|read|receipts|records|search|status|unlink|wait)(?:_|$)|^(?:ask_user|comment_on_issue|delegate_task|request_secret|send_to_user|set_issue_state|t3_command_run|t3_thread_(?:configure|organize|update)|task_cancel)$/iu;
// Some providers record all a subagent did as tools of their own, named freely, such as `Edit a.ts`.
const OWN_TOOL_WITHOUT_WORK =
  /^(?!.*replace)(?:fetch|find|glob|grep|list|ls|manage_task|monitor|read|search|send_message|skill|structuredoutput|task(?:output|stop)|think|todo|toolsearch|view|web)/iu;
const MCP_TOOL = /^(?:mcp__.+?__|[\w-]+\.)(?<tool>[\w-]+)$/u;

const STARTED_STATE = /^(?:active|committed|doing|in[ -]?progress|started)$/iu;
const BLOCKED_REPLY = /^\W*blocked\b/iu;

type ItemState = readonly [item: string, state: string];

/** An id the shell fills in, as in `--id $ID`: its item changed state, but has no name here. */
const EXPANSION = /[$`]/u;
const itemName = (id: string) => (/^\d+$/u.test(id) ? `AB#${id}` : id);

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

function runsLanding({ name, args }: ShellCommand): boolean {
  const words = args.map(({ value }) => value);
  if (words.some((word) => RUNS_NOTHING.test(word))) return false;
  if (NAMES_LANDING.test(name)) return true;
  const script = RUNS_SCRIPT.test(name) ? words.find((word) => SCRIPT_FILE.test(word)) : undefined;
  if (script !== undefined)
    return !TEST_FILE.test(script) && NAMES_LANDING.test(script.split(/[/\\]/u).at(-1) ?? "");
  return (
    RUNS_TASK.test(name) &&
    words.some((word) => /^[\w:-]+$/u.test(word) && NAMES_LANDING.test(word))
  );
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
      ? [itemName(id), state]
      : undefined;
  }
  const script = words.findIndex((word) => /\.[cm]?js$/u.test(word));
  const [verb, item = "", state] = words.slice(script + 1);
  const id = item.replace(/^AB#/u, "");
  if (script === -1 || !(/^\d+$/u.test(id) || EXPANSION.test(id))) return undefined;
  const named = itemName(id);
  switch (verb) {
    case "set":
      return state === undefined || state.startsWith("-") ? undefined : [named, state];
    case "claim":
    case "start":
      return [named, "Active"];
    case "release":
    case "requeue":
      return [named, "New"];
    case "close":
      return [named, "Closed"];
    default:
      return undefined;
  }
}

// Providers wrap a tool's arguments differently, so its fields are read wherever they are.
function toolItemState(inputJson: string): ItemState | undefined {
  const state = /"state"\s*:\s*"([^"]+)"/u.exec(inputJson)?.[1];
  const issue = /"(?:key|url)"\s*:\s*"([^"]+)"/u.exec(inputJson)?.[1];
  if (issue === undefined || state === undefined) return undefined;
  const workItem = /(?:^AB#|^|\/_workitems\/edit\/)(\d+)$/u.exec(issue)?.[1];
  return [workItem === undefined ? issue : itemName(workItem), state];
}

function toolDidWork(toolName: string | null, providerNative: boolean): boolean {
  if (toolName === null) return true;
  const tool = resolveT3McpToolId(toolName) ?? MCP_TOOL.exec(toolName)?.groups?.tool;
  if (tool !== undefined) return !TOOL_WITHOUT_WORK.test(tool);
  // On a delegate's own thread, these leave file changes, commands and subagents of their own.
  return providerNative ? !OWN_TOOL_WITHOUT_WORK.test(toolName) : toolName === "Artifact";
}

/** Whether a reply says that something blocks the work. */
export const handsBackBlocker = (reply: string): boolean => BLOCKED_REPLY.test(reply);

/**
 * Whether a thread's records show that it changed, committed or landed anything, the work items it
 * left started, and where the rest of its work is. What cannot be read counts as work, so only a
 * delegate whose whole record shows none has delivered nothing. `workspaceUnchanged` judges the
 * checkpoints.
 */
export function delegateWork(
  { scopes, subagents, editedFiles, activity, providerNative }: DelegateRecords,
  host: DelegateHost,
): DelegateWork {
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
  const started = [...itemStates].flatMap(([item, state]) =>
    STARTED_STATE.test(state) ? [item] : [],
  );
  // Commands have records of their own, and a review or research is no work done.
  const helpers = subagents.filter(
    ({ command, workflowRole }) =>
      command === undefined && workflowRole !== "research" && workflowRole !== "review",
  );

  const delivered =
    editedFiles.capped ||
    activity.capped ||
    started.length < itemStates.size ||
    editedFiles.paths.some((path) => place(path) !== "scratch") ||
    helpers.some(
      ({ childThreadId, origin, status }) =>
        childThreadId === null || (origin === "app_owned" && status === "completed"),
    ) ||
    // A provider that does not stream a subagent's work leaves a thread without any of it.
    (providerNative &&
      editedFiles.paths.length +
        activity.commandExecutions.length +
        activity.dynamicTools.length +
        helpers.length ===
        0) ||
    activity.dynamicTools.some(({ toolName }) => toolDidWork(toolName, providerNative)) ||
    scripts.some(({ input, commands, incomplete }) => {
      const passesToGit = commands.some(
        ({ name, args }) =>
          name === "git" && args.some(({ value }) => PASSES_ARGUMENTS.test(value)),
      );
      return (
        isLandCommand(input) ||
        isPushCommand(input, reading) ||
        (incomplete && NAMES_WORK.test(input)) ||
        commands.some((command) => runsLanding(command) || didWork(command, passesToGit, place))
      );
    });
  return {
    delivered,
    startedItems: started.filter((item) => !EXPANSION.test(item)),
    subagentThreadIds: helpers.flatMap(({ childThreadId }) => childThreadId ?? []),
  };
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
