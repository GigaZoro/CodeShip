// @effect-diagnostics nodeBuiltinImport:off -- a synchronous source scan with no Effect runtime.
// @test-input ./toolkits/*/tools.ts
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";
import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

import { MCP_TOOLKITS } from "./toolkits.testkit.ts";

const TOOLKITS_DIR = NodePath.join(import.meta.dirname, "toolkits");

const toolsOf = (value: unknown): ReadonlyArray<Tool.Any> =>
  Predicate.hasProperty(value, "tools") && Predicate.isObject(value.tools)
    ? Object.values(value.tools).filter(Tool.isUserDefined)
    : [];

// The served-tool contracts (advertised descriptions, unknown keys, thread parameters, argument
// names in text) check only what MCP_TOOLKITS lists, so a toolkit left off it escapes them all.
it("lists every tool a toolkit under src/mcp/toolkits defines", async () => {
  const listed = new Set(MCP_TOOLKITS.flatMap((toolkit) => toolsOf(toolkit)));
  const unlisted: Array<string> = [];
  for (const dir of NodeFS.readdirSync(TOOLKITS_DIR)) {
    const file = NodePath.join(TOOLKITS_DIR, dir, "tools.ts");
    if (!NodeFS.existsSync(file)) continue;
    const exported: Record<string, unknown> = await import(NodeURL.pathToFileURL(file).href);
    for (const tool of Object.values(exported).flatMap(toolsOf)) {
      if (!listed.has(tool)) unlisted.push(`${dir}: ${tool.name}`);
    }
  }

  expect(unlisted).toEqual([]);
});
