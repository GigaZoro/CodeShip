// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure synchronous hashing derives pin keys inside adapter option builders.
import * as NodeCrypto from "node:crypto";

import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { ORCHESTRATOR_MCP_COMMAND_LABEL_MAX_LENGTH } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";

import type { McpToolExposureMode } from "./mcpSession.ts";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const t3CodeOrchestrationSections = (nativeSubagents = true): ReadonlyArray<string> => [
  `## T3.CodeShip orchestration

Ordinary coding tasks need no T3 tools.

- ${
    nativeSubagents
      ? `Subagents: use your native tool when the child uses your provider and an offered model at inherited settings (Claude \`Agent\` with \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider, requested settings, worktrees (\`isolation:"worktree"\`) or when named. A native type on another provider's model counts too. Background agent: \`delegate_task\`, never a background \`Agent\`.`
      : `Use \`delegate_task\` for subagents, including when the child uses your provider and model. Set \`isolation:"worktree"\` for a separate checkout.`
  } Workflow only when asked.
- Call \`orchestrator_capabilities\` before each thread's first \`delegate_task\`. Repeat only on error or user-named provider change. Settings: \`target.options\`. Report unavailable models or providers. Never switch unasked or fall back to native tools, Workflow or CLIs. No child checkout in shell or \`task\`. For another local repo, pass \`isolation:"worktree"\` and \`target.projectId\`.
- If \`delegate_task\` offers \`workflowParticipation\`, for a requested multi-round panel pass \`participant\` on every task. First declare \`rounds\` (roles, allowed fallbacks) on one task and wait for its returned \`taskId\`; then pass it as \`declaredBy\` on later tasks (never guess \`declaredBy\` in parallel).
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`t3_thread_send\`. Fix small findings yourself. Asked for fewer or none: \`task_cancel\` extras without replacements.
- Follow a delegate's \`next\`. Never poll (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop replaced or unneeded runs with \`task_cancel\`, never \`t3_thread_interrupt\` on a \`childThreadId\`.
- Children and subagents delegate only if their task asks.`,
  `- \`t3_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`t3_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`t3_thread_organize\`.
- Another machine: \`t3_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to T3 tools.
- Unlinked ("delegate this to my vps"): \`t3_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- T3 tools may load late. Try the name once before you call it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart, and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description does not show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send, or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Do not repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
  `### Background work you wait on

Run every test suite (unit or integration), build, install, push, deploy, long script or until-loop with \`t3_command_run\`, unless you know it ends within seconds. Call it first. Never try a suite in your shell, even briefly or in background mode. Its length is unknown. It survives restarts and wakes you once with exit code and last output. End your turn instead of waiting or polling. \`task_status\` and \`task_cancel\` take its \`taskId\`. Use only your own background shell for dev servers and watchers.

- For POSIX syntax like \`grep\` or \`status=$?\`, pass \`shell: "bash"\` on Windows.
- The \`t3_command_run\` \`label\` limit is ${ORCHESTRATOR_MCP_COMMAND_LABEL_MAX_LENGTH} characters. In JS always write \`label: "…".slice(0,${ORCHESTRATOR_MCP_COMMAND_LABEL_MAX_LENGTH})\`, even for a user-supplied label. Never estimate the length. A longer label rejects the entire run.`,
];

// Bump when an instruction change must reach running threads (a security fix, say); it rebuilds every pin.
export const PINNED_INSTRUCTIONS_EPOCH = 1;

/** Stable key for the inputs that legitimately change a thread's pinned instructions. */
export function pinnedSystemInstructionsKey(
  inputs: Readonly<Record<string, string | boolean>>,
  epoch: number = PINNED_INSTRUCTIONS_EPOCH,
): string {
  const canonical = JSON.stringify([
    epoch,
    ...Object.keys(inputs)
      .toSorted()
      .map((name) => [name, inputs[name]]),
  ]);
  return NodeCrypto.createHash("sha256").update(canonical).digest("hex");
}

/** True when `next` must be stored as the thread's new pin. */
export function pinnedSystemInstructionsChanged(
  next: { readonly key: string; readonly text: string },
  stored: { readonly key: string; readonly text: string } | null | undefined,
): boolean {
  return next.key !== stored?.key || next.text !== stored.text;
}

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = `

${t3CodeOrchestrationSections().join("\n\n")}
`;

interface AutoBriefModel {
  readonly slug: string;
  readonly name: string;
  readonly nativeModelFamily?: string | undefined;
  readonly aliases?: ReadonlyArray<string> | undefined;
}

export interface AutoRosterIssue {
  readonly kind: "duplicate-target" | "unlaunchable";
  readonly slug: string;
  readonly target?: string;
  readonly detail: string;
}

/**
 * Each listed model must resolve to one launch target (`target`: its native alias or slug) that no
 * earlier model already claims. Colliding or unlaunchable models are returned as issues and left
 * out of `launchable`, so a coordinator never picks between two models behind one name.
 */
export function auditAutoRoster<M extends AutoBriefModel>(
  models: ReadonlyArray<M>,
  resolveTarget: (model: M) => string | undefined,
): { readonly launchable: ReadonlyArray<M>; readonly issues: ReadonlyArray<AutoRosterIssue> } {
  const claimed = new Map<string, string>();
  const launchable: M[] = [];
  const issues: AutoRosterIssue[] = [];
  for (const model of models) {
    const target = resolveTarget(model);
    if (target === undefined || target.trim() === "") {
      issues.push({ kind: "unlaunchable", slug: model.slug, detail: "no launchable alias" });
      continue;
    }
    const key = target.toLowerCase();
    const owner = claimed.get(key);
    if (owner !== undefined) {
      issues.push({
        kind: "duplicate-target",
        slug: model.slug,
        target,
        detail: `\`${target}\` already launches ${owner}`,
      });
      continue;
    }
    claimed.set(key, model.slug);
    launchable.push(model);
  }
  return { launchable, issues };
}

/**
 * Everything before this line depends only on the thread's driver, model and worker policy, so a
 * provider's prompt cache keeps hitting it. The roster and quota-driven peer targets follow it;
 * keep new volatile state below, never above.
 */
export const AUTO_BRIEF_ROSTER_MARKER = "Roster (can change between turns):";
/** Codex delivers the brief as an additionalContext entry under this key and wraps it in the same tag. */
export const AUTO_MODE_CONTEXT_KEY = "t3_auto_mode";

/** The tagged form for providers whose brief rides on the prompt. */
export function autoModePromptBlock(brief: string): string {
  return `<${AUTO_MODE_CONTEXT_KEY}>\n${brief}\n</${AUTO_MODE_CONTEXT_KEY}>`;
}

export function activeAutoCoordinatorBlock(
  instructions: string | undefined,
  orchestrationAvailable: boolean,
): string | undefined {
  return orchestrationAvailable && instructions !== undefined
    ? autoModePromptBlock(instructions)
    : undefined;
}

const MAX_AUTO_COORDINATOR_MODELS = 8;

/** The brief's body, without its `t3_auto_mode` tag. */
export function autoCoordinatorInstructions(input: {
  readonly model: string;
  readonly quotaPeers: ReadonlyArray<{
    readonly driver: ProviderDriverKind;
    readonly providerInstanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  }>;
}): string {
  const counts = new Map<ProviderDriverKind, number>();
  const ranked = input.quotaPeers
    .map((peer) => {
      const ordinal = counts.get(peer.driver) ?? 0;
      counts.set(peer.driver, ordinal + 1);
      return { peer, ordinal };
    })
    .sort((a, b) => a.ordinal - b.ordinal);
  const listed = ranked.slice(0, MAX_AUTO_COORDINATOR_MODELS);
  const targets = listed.map(({ peer }) =>
    JSON.stringify({
      providerInstanceId: peer.providerInstanceId,
      model: peer.model,
      ...(peer.options?.length
        ? { options: Object.fromEntries(peer.options.map(({ id, value }) => [id, value])) }
        : {}),
    }),
  );
  const review =
    targets.length === 0
      ? "After implementation, review the diff and request an independent review. No other provider currently has a verified default available. Check orchestrator_capabilities. If the workflow allows, delegate a fresh review on this provider. If no reviewer can run, report that."
      : "After implementation, review the diff and delegate an independent review to a different provider. If a target becomes unavailable, use another eligible provider allowed by the requested workflow.";
  return [
    `Coordinate this Auto turn on ${input.model}. Handle simple requests directly.`,
    "For cross-provider work use delegate_task. Follow the requested roles and independent rounds. Keep any named model, provider or effort. When the role supplies its model and no target was requested, pass the role without a target.",
    "Use orchestrator_capabilities to search for other models and their native options. Wait for the delegated results before using them.",
    AUTO_BRIEF_ROSTER_MARKER,
    ...(targets.length === 0
      ? []
      : [
          `Eligible peer targets, in this driver order: ${listed.map(({ peer }) => peer.driver).join(", ")}.`,
          ...targets,
        ]),
    review,
  ].join("\n");
}

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## T3.CodeShip browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## T3.CodeShip devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you already have the device's \`hostId\` and \`id\`.
2. Call \`device_open\` with them as \`hostId\` and \`deviceId\`. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and device \`id\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

const T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: end the command with \`-\` and feed the tool's JSON arguments on stdin, never as an argument (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable):

\`\`\`sh
ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call delegate_task - <<'T3_ARGS'
{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}
T3_ARGS
\`\`\`

Call \`orchestrator_capabilities\` the same way, with \`{}\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## T3.CodeShip interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3.CodeShip supplies a different interaction-mode instruction.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## T3.CodeShip interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3.CodeShip supplies a different interaction-mode instruction.`;

export interface T3AcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly autoModeInstructions?: string | undefined;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

/** ACP lacks system/developer fields; inject context on first prompt, restore/compaction, and tool/mode/Auto changes. */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  const baseUnchanged =
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasT3Mcp === input.state.hasT3Mcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.toolExposure === input.state.toolExposure;
  const autoUnchanged =
    input.previousState?.autoModeInstructions === input.state.autoModeInstructions;
  if (baseUnchanged && autoUnchanged) {
    return input.prompt;
  }
  const autoBlock =
    input.state.autoModeInstructions === undefined
      ? undefined
      : autoModePromptBlock(input.state.autoModeInstructions);
  if (baseUnchanged) {
    return autoBlock === undefined ? input.prompt : `${autoBlock}\n\n${input.prompt}`;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasT3Mcp
      ? [
          T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
          ...(input.state.hasDeviceTools ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
          T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(input.state.toolExposure === "deferred-proxy"
            ? [T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
  const header =
    autoBlock === undefined
      ? `<t3_code_instructions>\n${instructions.join("\n\n")}\n</t3_code_instructions>`
      : `<t3_code_instructions>\n${instructions.join("\n\n")}\n</t3_code_instructions>\n\n${autoBlock}`;
  return `${header}\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (hasDeviceTools: boolean) =>
  hasDeviceTools
    ? `${T3_CODE_ORCHESTRATION_INSTRUCTIONS}\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS}\n`
    : T3_CODE_ORCHESTRATION_INSTRUCTIONS;

function prependT3OrchestrationInstructions(prompt: string, instructions: string): string {
  return `<t3_code_orchestration_instructions>${instructions.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasT3Mcp) return input.prompt;
  const instructions = [
    !input.orchestrationDelivered
      ? orchestrationInstructions(input.hasDeviceTools)
      : input.hasDeviceTools && !input.deviceInstructionsDelivered
        ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
        : undefined,
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependT3OrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  hasDeviceTools: boolean,
): string | undefined {
  return hasT3Mcp ? orchestrationInstructions(hasDeviceTools) : undefined;
}
