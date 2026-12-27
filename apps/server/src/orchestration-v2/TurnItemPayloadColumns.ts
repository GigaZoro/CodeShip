// A turn item's payload keys that its row's columns already hold. They are left out of payload_json
// and put back by `turnItemPayloadSql` on read.
const TURN_ITEM_PAYLOAD_COLUMNS = [
  ["id", "turn_item_id"],
  ["threadId", "thread_id"],
  ["runId", "run_id"],
  ["nodeId", "node_id"],
  ["providerThreadId", "provider_thread_id"],
  ["providerTurnId", "provider_turn_id"],
  ["parentItemId", "parent_item_id"],
  ["ordinal", "ordinal"],
  ["type", "type"],
  ["status", "status"],
  ["updatedAt", "updated_at"],
] as const;

export const TURN_ITEM_PAYLOAD_COLUMN_KEYS: ReadonlyArray<string> = TURN_ITEM_PAYLOAD_COLUMNS.map(
  ([key]) => key,
);
const TURN_ITEM_PAYLOAD_COLUMN_KEY_SET = new Set(TURN_ITEM_PAYLOAD_COLUMN_KEYS);

/**
 * RFC 8259 JSON serializer using native `JSON.stringify` on the fast path and an explicit-stack
 * fallback when deep (>5,000-level) nesting overflows the call stack.
 */
export function stringifyJsonSafe(root: unknown): string {
  try {
    const serialized = JSON.stringify(root);
    if (serialized === undefined) {
      throw new TypeError("Value is not JSON-serializable");
    }
    return serialized;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }

  const unwrapToJson = (value: unknown, key: string): unknown => {
    if (typeof value === "object" && value !== null) {
      const candidate = (value as { readonly toJSON?: unknown }).toJSON;
      if (typeof candidate === "function") {
        return candidate.call(value, key);
      }
    }
    return value;
  };

  type ArrayFrame = {
    readonly kind: "array";
    readonly source: ReadonlyArray<unknown>;
    index: number;
  };
  type ObjectFrame = {
    readonly kind: "object";
    readonly source: Record<string, unknown>;
    readonly keys: ReadonlyArray<string>;
    index: number;
    emitted: number;
  };
  type Frame = ArrayFrame | ObjectFrame;

  const ancestors = new Set<object>();
  const parts: Array<string> = [];
  const stack: Array<Frame> = [];

  const pushUnwrapped = (value: unknown, inArray: boolean): boolean => {
    if (value === null) {
      parts.push("null");
      return true;
    }
    const valueType = typeof value;
    if (valueType === "string" || valueType === "number" || valueType === "boolean") {
      parts.push(JSON.stringify(value));
      return true;
    }
    if (valueType === "bigint") {
      throw new TypeError("Do not know how to serialize a BigInt");
    }
    if (valueType !== "object") {
      if (inArray) {
        parts.push("null");
        return true;
      }
      return false;
    }
    const obj = value as object;
    if (ancestors.has(obj)) {
      throw new TypeError("Converting circular structure to JSON");
    }
    if (Array.isArray(obj)) {
      ancestors.add(obj);
      parts.push("[");
      stack.push({ kind: "array", source: obj, index: 0 });
      return true;
    }
    const tag = Object.prototype.toString.call(obj);
    if (tag === "[object Number]" || tag === "[object String]" || tag === "[object Boolean]") {
      parts.push(JSON.stringify(obj.valueOf()));
      return true;
    }
    ancestors.add(obj);
    parts.push("{");
    stack.push({
      kind: "object",
      source: obj as Record<string, unknown>,
      keys: Object.keys(obj),
      index: 0,
      emitted: 0,
    });
    return true;
  };

  if (!pushUnwrapped(unwrapToJson(root, ""), false)) {
    throw new TypeError("Value is not JSON-serializable");
  }

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index < frame.source.length) {
        if (frame.index > 0) parts.push(",");
        const index = frame.index;
        frame.index += 1;
        pushUnwrapped(unwrapToJson(frame.source[index], String(index)), true);
        continue;
      }
      parts.push("]");
      ancestors.delete(frame.source);
      stack.pop();
      continue;
    }

    if (frame.index < frame.keys.length) {
      const entryKey = frame.keys[frame.index]!;
      frame.index += 1;
      const unwrapped = unwrapToJson(frame.source[entryKey], entryKey);
      const valueType = typeof unwrapped;
      if (valueType === "undefined" || valueType === "function" || valueType === "symbol") {
        continue;
      }
      if (frame.emitted > 0) parts.push(",");
      frame.emitted += 1;
      parts.push(`${JSON.stringify(entryKey)}:`);
      pushUnwrapped(unwrapped, false);
      continue;
    }

    parts.push("}");
    ancestors.delete(frame.source);
    stack.pop();
  }

  return parts.join("");
}

export interface TurnItemPayloadColumnRow {
  readonly turn_item_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly node_id: string | null;
  readonly provider_thread_id: string | null;
  readonly provider_turn_id: string | null;
  readonly parent_item_id: string | null;
  readonly ordinal: number;
  readonly type: string;
  readonly status: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

/** Rebuilds the full turn-item payload object in JS from one raw `payload_json` fetch plus row columns. */
export function hydrateTurnItemPayloadObject(
  row: TurnItemPayloadColumnRow,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return {
    ...(parsed as Record<string, unknown>),
    id: row.turn_item_id,
    threadId: row.thread_id,
    runId: row.run_id,
    nodeId: row.node_id,
    providerThreadId: row.provider_thread_id,
    providerTurnId: row.provider_turn_id,
    parentItemId: row.parent_item_id,
    ordinal: row.ordinal,
    type: row.type,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

export function stripTurnItemPayloadColumns(payload: Record<string, unknown> | string): string {
  const source =
    typeof payload === "string" ? (JSON.parse(payload) as Record<string, unknown>) : payload;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!TURN_ITEM_PAYLOAD_COLUMN_KEY_SET.has(key)) {
      rest[key] = value;
    }
  }
  return stringifyJsonSafe(rest);
}

// json_set with a NULL column writes JSON null, which the item schema's NullOr keys decode.
// Fall back to splicing json_object(...) when payload_json exceeds SQLite's JSON nesting limit.
export function turnItemPayloadSql(alias?: string): string {
  const prefix = alias === undefined ? "" : `${alias}.`;
  const sets = TURN_ITEM_PAYLOAD_COLUMNS.map(([key, column]) => `'$.${key}', ${prefix}${column}`);
  const cols = TURN_ITEM_PAYLOAD_COLUMNS.map(([key, column]) => `'${key}', ${prefix}${column}`);
  const trimmed = `rtrim(${prefix}payload_json)`;
  const fallback = `CASE WHEN ${trimmed} = '{}' THEN json_object(${cols.join(", ")}) WHEN substr(${trimmed}, -1) = '}' THEN substr(${trimmed}, 1, length(${trimmed}) - 1) || ',' || substr(json_object(${cols.join(", ")}), 2) ELSE ${prefix}payload_json END`;
  return `CASE WHEN json_valid(${prefix}payload_json) THEN json_set(${prefix}payload_json, ${sets.join(", ")}) ELSE ${fallback} END`;
}

// Strips inside SQLite, so a streamed item's payload is not parsed again in JavaScript on every write.
export const TURN_ITEM_PAYLOAD_REMOVE_PATHS: string = TURN_ITEM_PAYLOAD_COLUMN_KEYS.map(
  (key) => `'$.${key}'`,
).join(", ");
