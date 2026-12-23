import type {
  AssetResource,
  OrchestrationV2FileSearchResult,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { commandItemOutput } from "@t3tools/shared/commandOutput";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import {
  mcpToolResultOutput,
  toolOutputImageBlocks,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

const MAX_TEXT_BLOCK_DEPTH = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSummarizedValue(value: unknown): boolean {
  return isRecord(value) && value.truncated === true && typeof value.summary === "string";
}

function textFromBlocks(
  value: unknown,
  depth: number,
  imageBlocks: ReadonlyArray<unknown>,
): string | null {
  if (depth > MAX_TEXT_BLOCK_DEPTH) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.map((block) => textFromBlocks(block, depth + 1, imageBlocks));
    return parts.every((part) => part !== null)
      ? parts.filter((part) => part !== "").join("\n")
      : null;
  }
  if (!isRecord(value)) return null;
  if (value.type === "text" && typeof value.text === "string") return value.text;
  if (value.type === "image") return imageBlocks.includes(value) ? "" : "[image]";
  if (value.type === "resource_link" && typeof value.uri === "string") return value.uri;
  if (value.type === "resource" && isRecord(value.resource)) {
    const resource = value.resource;
    if (typeof resource.text === "string") return resource.text;
    if (typeof resource.uri === "string") return resource.uri;
  }
  const keys = Object.keys(value).filter((key) => key !== "isError" && key !== "is_error");
  if (keys.length === 1 && keys[0] === "content")
    return textFromBlocks(value.content, depth + 1, imageBlocks);
  if (keys.length === 2 && keys.includes("content") && keys.includes("structuredContent")) {
    const text = textFromBlocks(value.content, depth + 1, imageBlocks);
    const images = Array.isArray(value.content)
      ? value.content.filter((block) => isRecord(block) && block.type === "image")
      : [];
    const structured = formatJsonValue(value.structuredContent);
    if (structured !== null && (images.length > 0 || !text?.trim())) {
      const markers = textFromBlocks(images, depth + 1, imageBlocks);
      return [structured, markers].filter(Boolean).join("\n");
    }
    return text?.trim() ? text : null;
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isJsonToolText(text: string): boolean {
  if (parseJson(text) !== undefined) return true;
  const documents = text.trim().split(/\n\s*\n/);
  return documents.length > 1 && documents.every((document) => parseJson(document) !== undefined);
}

// Strings match whole so numbers inside them are skipped. Scan only parsed JSON: every string closes.
const JSON_STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** JSON.parse rounds integers beyond 2^53 and overflows to Infinity, so reformatting would change the value. */
function hasLossyJsonNumber(json: string): boolean {
  for (const [token] of json.matchAll(JSON_STRING_OR_NUMBER)) {
    if (token.startsWith('"')) continue;
    const value = Number(token);
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      return true;
    }
  }
  return false;
}

function prettyJsonText(text: string): string {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  const whole = parseJson(trimmed);
  if (whole !== undefined) {
    return hasLossyJsonNumber(trimmed) ? text : JSON.stringify(whole, null, 2);
  }
  const lines = trimmed.split("\n").filter((line) => line.trim());
  const documents = lines.map((line) => parseJson(line.trim()));
  if (documents.some((document) => document === undefined) || hasLossyJsonNumber(trimmed)) {
    return text;
  }
  return documents.map((document) => JSON.stringify(document, null, 2)).join("\n\n");
}

function formatJsonValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && !value.trim()) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
  if (json === undefined || json === "{}" || json === "[]") return null;
  return json;
}

function formatToolValue(
  value: unknown,
  kind: "input" | "output",
  hasImagePreview = false,
  previewedImageBlocks = toolOutputImageBlocks(value),
): string | null {
  if (value === undefined || value === null) return null;
  if (hasImagePreview && isRecord(value) && value.type === "image") return null;
  const text = textFromBlocks(value, 0, previewedImageBlocks);
  if (text === null) return formatJsonValue(value);
  if (!text.trim()) return null;
  // Pretty-printing a deeply nested JSON string can multiply the preview size by its depth.
  return kind === "input" ? text : prettyJsonText(text);
}

// Bound the input before JSON.stringify or syntax highlighting. A single argument
// can contain an entire file, or a tree with millions of tiny leaves.
const ARGUMENT_CHARS = 8_192;
const ARGUMENT_NODES = 256;
const ARGUMENT_DEPTH = 12;

interface ArgumentBudget {
  chars: number;
  nodes: number;
}

export function toolArgumentPreview(input: unknown): unknown {
  return previewArgument(input, 0, { chars: ARGUMENT_CHARS, nodes: ARGUMENT_NODES });
}

/** Takes what it shows from `budget`, so the caller can pass on what is left. */
function previewArgument(value: unknown, depth: number, budget: ArgumentBudget): unknown {
  if (--budget.nodes < 0 || depth > ARGUMENT_DEPTH || budget.chars <= 0) return "…";
  if (typeof value === "string") {
    const limit = budget.chars;
    budget.chars = Math.max(0, limit - value.length);
    return value.length <= limit
      ? value
      : value.slice(0, splitsSurrogatePair(value, limit) ? limit - 1 : limit) + "…";
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      if (budget.nodes <= 0 || budget.chars <= 0) {
        items.push("…");
        break;
      }
      items.push(previewArgument(item, depth + 1, budget));
    }
    return items;
  }
  if (!isRecord(value)) return value;
  const keys: string[] = [];
  let complete = true;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (keys.length >= budget.nodes) {
      complete = false;
      break;
    }
    keys.push(key);
  }
  const fields: Record<string, unknown> = Object.create(null);
  // A file body often comes before its path, so each argument gets an equal share of what is left.
  for (const [index, key] of keys.entries()) {
    if (key.length >= budget.chars) {
      complete = false;
      break;
    }
    budget.chars -= key.length;
    const keysLeft = keys.length - index;
    const share = {
      chars: Math.ceil(budget.chars / keysLeft),
      nodes: Math.ceil(budget.nodes / keysLeft),
    };
    budget.chars -= share.chars;
    budget.nodes -= share.nodes;
    fields[key] = previewArgument(value[key], depth + 1, share);
    budget.chars += share.chars;
    budget.nodes += Math.max(0, share.nodes);
  }
  if (!complete) fields["…"] = "…";
  return fields;
}

export function toolCallLines(input: {
  readonly command?: string | undefined;
  readonly args?: unknown;
}): {
  readonly command: string | null;
  readonly args: ReadonlyArray<readonly [string, string]> | null;
  readonly argsText: string | null;
} {
  if (input.command !== undefined) {
    const command = input.command.trim();
    return { command: command || null, args: null, argsText: null };
  }
  const args = toolArgumentPreview(input.args);
  if (isRecord(args) && !isSummarizedValue(args)) {
    const entries = Object.entries(args).flatMap(
      ([key, value]): Array<readonly [string, string]> => {
        if (value === undefined) return [];
        // An empty string or null can be the point of a call (a clear or reset), so show it.
        return [
          [
            key,
            typeof value === "string" && value !== ""
              ? value
              : (JSON.stringify(value) ?? String(value)),
          ],
        ];
      },
    );
    return { command: null, args: entries.length > 0 ? entries : null, argsText: null };
  }
  return { command: null, args: null, argsText: formatToolValue(args, "input") };
}

function hasToolArguments(input: unknown): boolean {
  // Collapsed rows only need to know whether the disclosure opens anything.
  if (isRecord(input)) {
    for (const key in input) {
      if (Object.hasOwn(input, key) && input[key] !== undefined) return true;
    }
    return false;
  }
  return toolCallLines({ args: input }).argsText !== null;
}

const LIVE_TURN_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "idle",
  "pending",
  "running",
  "waiting",
]);

/**
 * A running item keeps one key, so an open row fetches once while it streams and
 * again when it finishes, not on every update.
 */
export function turnItemDetailRevision(item: OrchestrationV2TurnItem): string {
  return LIVE_TURN_ITEM_STATUSES.has(item.status) ? "live" : DateTime.formatIso(item.updatedAt);
}

export function turnItemNeedsDetailFetch(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "command_execution":
      return item.outputOmitted === true;
    case "dynamic_tool":
      return item.outputOmitted === true || isSummarizedValue(item.input);
    default:
      return false;
  }
}

// App calls store the provider result beside the app reference; its images get no preview.
function dynamicToolOutputText(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): string | null {
  const output = item.output;
  if (!isRecord(output) || !(MCP_APP_OUTPUT_KEY in output) || !("result" in output)) {
    return formatToolValue(output, "output", item.viewedImagePath !== undefined);
  }
  const result = output.result;
  return formatToolValue(
    isRecord(result) ? mcpToolResultOutput(result) : result,
    "output",
    false,
    [],
  );
}

export interface FileSearchResultGroup {
  readonly fileName: string;
  readonly results: ReadonlyArray<OrchestrationV2FileSearchResult>;
}

/** Results under one heading per file, in first-seen order, the way `rg --heading` prints them. */
export function groupFileSearchResults(
  results: ReadonlyArray<OrchestrationV2FileSearchResult>,
): ReadonlyArray<FileSearchResultGroup> {
  const groups = new Map<string, OrchestrationV2FileSearchResult[]>();
  for (const result of results) {
    const group = groups.get(result.fileName);
    if (group) group.push(result);
    else groups.set(result.fileName, [result]);
  }
  return Array.from(groups, ([fileName, grouped]) => ({ fileName, results: grouped }));
}

function fileSearchResultsText(results: ReadonlyArray<OrchestrationV2FileSearchResult>): string {
  const groups = groupFileSearchResults(results).map((group) => [
    group.fileName,
    ...group.results.flatMap((result) => {
      const preview = result.preview?.trimEnd() ?? "";
      if (result.line === undefined) return preview.trim() ? [preview] : [];
      const position = `${result.line}${result.column === undefined ? "" : `:${result.column}`}`;
      return [`${position}: ${preview}`.trimEnd()];
    }),
  ]);
  // A plain file list stays one path per line; files with matches get a blank line between them.
  return groups.every((lines) => lines.length === 1)
    ? groups.map(([fileName]) => fileName).join("\n")
    : groups.map((lines) => lines.join("\n")).join("\n\n");
}

export function turnItemOutputText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution": {
      const output = commandItemOutput(item);
      return output?.trim() ? output : null;
    }
    case "dynamic_tool":
      return item.outputOmitted === true ? null : dynamicToolOutputText(item);
    case "file_search":
      return item.results?.length ? fileSearchResultsText(item.results) : null;
    case "web_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                result.title?.trim() || result.url,
                result.title ? result.url : undefined,
                result.snippet?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n\n")
        : null;
    default:
      return null;
  }
}

export function turnItemOutputImages(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<Extract<AssetResource, { readonly _tag: "tool-output-image" }>> {
  if (item.type !== "dynamic_tool" || item.outputOmitted === true) return [];
  return toolOutputImages(item.output).map((_, index) => ({
    _tag: "tool-output-image",
    threadId: item.threadId,
    itemId: item.id,
    index,
  }));
}

export function turnItemHasDetail(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "reasoning":
      return item.text.trim().length > 0;
    case "command_execution":
      return (
        toolCallLines({ command: item.input }).command !== null ||
        item.outputOmitted === true ||
        Boolean(item.output?.trim()) ||
        (item.exitCode !== undefined && item.exitCode !== 0)
      );
    case "file_change":
    case "checkpoint":
    case "fork":
    case "handoff":
      return true;
    case "file_search":
      return (item.results?.length ?? 0) > 0 || Boolean(item.pattern?.trim());
    case "web_search":
      return (item.results?.length ?? 0) > 0 || (item.patterns?.length ?? 0) > 0;
    case "dynamic_tool":
      return item.outputOmitted === true || hasToolArguments(item.input);
    case "approval_request":
      return Boolean(item.prompt?.trim());
    case "user_input_request":
      return item.questions.length > 0;
    case "notification":
      return Boolean(item.detail?.trim());
    case "system_notice":
      return item.message.trim().length > 0;
    case "error":
      return item.failure.message.trim().length > 0;
    case "proposed_plan":
      return item.markdown.trim().length > 0;
    case "todo_list":
      return item.steps.length > 0;
    case "subagent":
      return item.childThreadId !== null;
    default:
      return false;
  }
}
