import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  readToolOutputImage,
  toolOutputImageBlocks,
} from "@t3tools/shared/toolOutput";

import { classifyMcpAppToolOutput } from "./WireProjection.ts";

const IMAGE_MIME_KEYS = ["mimeType", "mime_type", "media_type", "type"] as const;
const IMAGE_BODY_KEYS = new Set(["data", "blob", "base64"]);
const MIN_BODY_LENGTH = 64;
const BASE64_BODY = /^[A-Za-z0-9+/_-]+={0,2}$/;

type UnknownRecord = Record<string, unknown>;

function hasImageMime(record: UnknownRecord): boolean {
  return IMAGE_MIME_KEYS.some((key) => {
    const mime = record[key];
    return typeof mime === "string" && mime.toLowerCase().startsWith("image/");
  });
}

function isImageBody(record: UnknownRecord, key: string | undefined): boolean {
  if (record.type === "image" || key === "image") return true;
  if (!hasImageMime(record)) return false;
  return (
    record.type === undefined ||
    record.type === "base64" ||
    (typeof record.type === "string" && record.type.toLowerCase().startsWith("image/"))
  );
}

function isBase64Body(value: unknown): value is string {
  return typeof value === "string" && value.length >= MIN_BODY_LENGTH && BASE64_BODY.test(value);
}

function base64DecodedLength(encoded: string): number {
  let length = encoded.length;
  while (length > 0 && encoded.charCodeAt(length - 1) === 0x3d) {
    length -= 1;
  }
  return Math.floor((length * 3) / 4);
}

interface StripContext {
  readonly output: unknown;
  readonly serveBlocks: boolean;
  served: ReadonlyArray<unknown> | undefined;
}

function isServed(context: StripContext, record: UnknownRecord): boolean {
  if (!context.serveBlocks) return false;
  context.served ??= toolOutputImageBlocks(context.output);
  if (!context.served.includes(record)) return false;
  const data = readToolOutputImage(record)?.data;
  return data === undefined || data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH;
}

type ArrayFrame = {
  readonly kind: "array";
  readonly source: ReadonlyArray<unknown>;
  index: number;
  next: Array<unknown> | undefined;
};

type RecordFrame = {
  readonly kind: "record";
  readonly source: UnknownRecord;
  readonly keys: ReadonlyArray<string>;
  readonly imageBody: boolean;
  index: number;
  changed: boolean;
  overrides: Map<string, unknown> | undefined;
  removedKeys: Set<string> | undefined;
  removedBody: string | undefined;
};

type StripFrame = ArrayFrame | RecordFrame;

function applyChildResult(parent: StripFrame, result: unknown): void {
  if (parent.kind === "array") {
    const index = parent.index;
    if (result !== parent.source[index]) {
      parent.next ??= parent.source.slice();
      parent.next[index] = result;
    }
    parent.index += 1;
    return;
  }
  const key = parent.keys[parent.index]!;
  if (result !== parent.source[key]) {
    parent.changed = true;
    parent.overrides ??= new Map();
    parent.overrides.set(key, result);
  }
  parent.index += 1;
}

// Explicit-stack traversal avoids call-stack limits so deeply nested (>1,000-level) outputs
// still strip unserved image bodies while preserving structural sharing and fast-mode objects.
function strip(root: unknown, context: StripContext): unknown {
  const ancestors = new Set<object>();
  const enter = (value: unknown, key: string | undefined): StripFrame | null => {
    if (typeof value !== "object" || value === null || ancestors.has(value)) {
      return null;
    }
    if (Array.isArray(value)) {
      ancestors.add(value);
      return { kind: "array", source: value, index: 0, next: undefined };
    }
    const record = value as UnknownRecord;
    if (record.type === "image" && isServed(context, record)) return null;
    ancestors.add(record);
    return {
      kind: "record",
      source: record,
      keys: Object.keys(record),
      imageBody: isImageBody(record, key),
      index: 0,
      changed: false,
      overrides: undefined,
      removedKeys: undefined,
      removedBody: undefined,
    };
  };

  const rootFrame = enter(root, undefined);
  if (rootFrame === null) return root;
  const stack: Array<StripFrame> = [rootFrame];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index < frame.source.length) {
        const child = enter(frame.source[frame.index], undefined);
        if (child !== null) {
          stack.push(child);
          continue;
        }
        frame.index += 1;
        continue;
      }
      ancestors.delete(frame.source);
      stack.pop();
      const result = frame.next ?? frame.source;
      if (stack.length === 0) return result;
      applyChildResult(stack[stack.length - 1]!, result);
      continue;
    }

    if (frame.index < frame.keys.length) {
      const entryKey = frame.keys[frame.index]!;
      const entry = frame.source[entryKey];
      if (frame.imageBody && IMAGE_BODY_KEYS.has(entryKey) && isBase64Body(entry)) {
        frame.changed = true;
        frame.removedKeys ??= new Set();
        frame.removedKeys.add(entryKey);
        frame.removedBody = entry;
        frame.index += 1;
        continue;
      }
      const child = enter(entry, entryKey);
      if (child !== null) {
        stack.push(child);
        continue;
      }
      frame.index += 1;
      continue;
    }

    ancestors.delete(frame.source);
    stack.pop();
    let result: UnknownRecord = frame.source;
    if (frame.changed) {
      // Define own JSON fields (including "__proto__") without deleting keys from a copy.
      const next = Object.fromEntries(
        frame.keys
          .filter((key) => !frame.removedKeys?.has(key))
          .map(
            (key) =>
              [
                key,
                frame.overrides?.has(key) ? frame.overrides.get(key) : frame.source[key],
              ] as const,
          ),
      );
      if (frame.removedBody !== undefined) {
        next.sizeBytes = base64DecodedLength(frame.removedBody);
      }
      result = next;
    }
    if (stack.length === 0) return result;
    applyChildResult(stack[stack.length - 1]!, result);
  }
  return root;
}

/** Image bytes are stored twice; retain only size-limited toolOutputImageBlocks that are served
 * and canonical MCP App results forwarded to the app host. Read-file previews use viewedImagePath. */
export function stripUnservedToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (item.type !== "dynamic_tool" || typeof item.output !== "object" || item.output === null) {
    return item;
  }
  const mcp = classifyMcpAppToolOutput(item.output);
  if (mcp !== null) {
    if (mcp.kind === "keep") return item;
    return {
      ...item,
      output: { [MCP_APP_OUTPUT_KEY]: mcp.app, result: mcp.result },
    };
  }
  const output = strip(item.output, {
    output: item.output,
    serveBlocks: item.viewedImagePath === undefined,
    served: undefined,
  });
  return output === item.output ? item : { ...item, output };
}
