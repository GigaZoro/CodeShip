/**
 * Preloaded (`node --import`) into the "N" server of an N-1 -> N swap: the same build with the
 * tool surface a release changes, two tools added and one reworded (AB#8111's acceptance case).
 * It edits the shared toolkit modules before bin.ts imports them, so nothing ships to production.
 */
import { ThreadToolkit } from "../../src/mcp/toolkits/thread/tools.ts";
import { ADDED_TOOL_NAMES, REWORDED_SUFFIX } from "./protocol.ts";

const tools = ThreadToolkit.tools as Record<string, { name: string; description?: string }>;
const [firstName] = Object.keys(tools);
const first = tools[firstName!]!;
first.description = `${first.description ?? ""}${REWORDED_SUFFIX}`;
// A copy keeps the original's id, so it resolves to the original's handler.
for (const name of ADDED_TOOL_NAMES) {
  tools[name] = Object.assign(Object.create(Object.getPrototypeOf(first)), first, { name });
}
