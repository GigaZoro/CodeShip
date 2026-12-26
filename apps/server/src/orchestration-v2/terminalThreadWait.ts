import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  deriveBlockedOnThreadWait,
  waitsOnAnotherThread,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { readShellScript } from "@t3tools/shared/shellScript";
import {
  resolveT3McpToolId,
  T3_ACP_POWERSHELL_LAUNCHER,
} from "@t3tools/shared/t3McpToolPresentation";
import * as Predicate from "effect/Predicate";

type WaitTool = "delegate_task" | "t3_thread_wait";

export interface LiveThreadCall {
  readonly tool: WaitTool | "async";
  readonly items: ReadonlySet<string>;
}

// PowerShell permits a newline after the pipe. Match the final launcher separately so the
// call operator and stream redirects never look like bash background operators.
const PS_PIPE = new RegExp(
  String.raw`\|\s*&[ \t]*${T3_ACP_POWERSHELL_LAUNCHER}[ \t]+(\w+)[ \t]+-(?:[ \t]+[2-6*]>&1)*\s*;?$`,
  "iu",
);

// Only consume input data, assignments and foreground JSON preparation. Arbitrary scripts,
// including jobs inside assignments and blocks, cannot establish that the caller is idle.
function powerShellInputOnly(source: string): boolean {
  const tokens = [
    /@'[ \t]*\r?\n[\s\S]*?^'@/muy,
    /@"[ \t]*\r?\n(?:[^$`]|\$(?!\())*?^"@/muy,
    /'(?:[^'\u2018-\u201B]|'')*'|"(?:[^"$`\u201C-\u201E]|\$(?!\()|`.)*"/uy,
    /\s+|#[^\n]*|\$[\w:]+|\$\{[\w:]+\}|[\w.-]+(?=\s*=)|[0-9]+|[@{}();=,|]/uy,
    /(?:Get-Content|ConvertTo-Json|ConvertFrom-Json|Write-Output)\b/iuy,
    /-Encoding\b(?:[ \t]+[\w-]+)?/iuy,
    /-(?:Raw|Path|LiteralPath|Compress|Depth|InputObject|AsArray)\b/iuy,
    /[\w./:\\-]+\.json\b/iuy,
  ];
  let index = 0;
  while (index < source.length) {
    const match = tokens.find((token) => {
      token.lastIndex = index;
      return token.test(source);
    });
    if (!match) return false;
    index = match.lastIndex;
  }
  return index > 0;
}

// A loader can take a script under any name. Only accept foreground setup and data commands
// alongside the bridge. The shell reader visits the commands inside inline scripts separately.
const FOREGROUND_PREPARATION = new Set([
  "cd",
  "pwd",
  "set",
  "cat",
  "printf",
  "echo",
  "type",
  "get-content",
  "convertto-json",
  "convertfrom-json",
  "write-output",
]);

function terminalWaitTool(input: string): WaitTool | undefined {
  const pipe = PS_PIPE.exec(input.trim());
  if (pipe) {
    const tool = pipe[1];
    return (tool === "delegate_task" || tool === "t3_thread_wait") &&
      powerShellInputOnly(pipe.input.slice(0, pipe.index))
      ? tool
      : undefined;
  }
  const script = readShellScript(input);
  if (!script.syntaxComplete || script.background) return undefined;
  let tool: WaitTool | undefined;
  for (const { name, args, assignments, opaque, scriptSource } of script.commands) {
    if (scriptSource || FOREGROUND_PREPARATION.has(name)) {
      if (opaque || (scriptSource && scriptSource !== "inline")) return undefined;
      continue;
    }
    const direct =
      name === "acp-mcp-call" ||
      name === "acp-mcp-call.cmd" ||
      name === "$t3_acp_mcp_call" ||
      name === "${t3_acp_mcp_call}";
    // Electron runs as Node under the installed app's executable name.
    const node =
      name === "node" ||
      name === "$t3_acp_mcp_node" ||
      name === "${t3_acp_mcp_node}" ||
      assignments?.includes("ELECTRON_RUN_AS_NODE=1");
    if (!direct && !(node && args.at(-3)?.value === "acp-mcp-call")) return undefined;
    const candidate = args.at(-2)?.value;
    if (
      tool !== undefined ||
      args.at(-1)?.value !== "-" ||
      (candidate !== "delegate_task" && candidate !== "t3_thread_wait")
    ) {
      return undefined;
    }
    tool = candidate;
  }
  return tool;
}

/** Never infer a blocking mode from the contents of a file, variable or stdin. */
function hiddenWaitTool(item: OrchestrationV2TurnItem): WaitTool | undefined {
  if (item.type === "command_execution") return terminalWaitTool(item.input);
  if (
    item.type === "dynamic_tool" &&
    resolveT3McpToolId(item.toolName) === "delegate_task" &&
    !Predicate.hasProperty(item.input, "mode")
  ) {
    return "delegate_task";
  }
  return undefined;
}

export function blockedOnThreadWaitForAdmission(
  id: RunId,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  calls: ReadonlySet<LiveThreadCall> | undefined,
): boolean {
  const activeRun = { id, status: "running" as const };
  if (!calls?.size) return deriveBlockedOnThreadWait({ activeRun, turnItems });
  const remaining = Array.from(calls);
  if (remaining.some((call) => call.tool === "async")) return false;
  const native = { delegate_task: 0, t3_thread_wait: 0 };
  const bridged = new Set<WaitTool>();
  const blocked = deriveBlockedOnThreadWait({
    activeRun,
    turnItems,
    isWait: (item) => {
      if (item.type === "dynamic_tool" && waitsOnAnotherThread(item)) {
        const tool = resolveT3McpToolId(item.toolName);
        if (tool === "delegate_task" || tool === "t3_thread_wait") native[tool]++;
        return true;
      }
      const tool = hiddenWaitTool(item);
      if (!tool) return false;
      const match = remaining.findIndex((call) => call.tool === tool && call.items.has(item.id));
      if (match < 0) return false;
      remaining.splice(match, 1);
      bridged.add(tool);
      return true;
    },
  });
  // An explicit native wait cannot also vouch for a second item whose mode is hidden.
  for (const tool of bridged) {
    const available = remaining.filter(
      (call) => call.tool === tool && turnItems.some((item) => call.items.has(item.id)),
    );
    if (available.length < native[tool]) return false;
  }
  return blocked;
}
