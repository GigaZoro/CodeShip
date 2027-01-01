// @effect-diagnostics nodeBuiltinImport:off - reads the scheduled tasks' prompts on disk.
// @test-input ../automations/**/*.md
import * as NodeFS from "node:fs";
import { expect, it } from "vite-plus/test";

import machineConfig from "../machine-config.json" with { type: "json" };

function launchesWithoutQuotaAwareAuto(prompt: string) {
  const quotaAwareAuto = /\bauto`?:\s*`?\{\s*"?quotaAware"?:\s*true\s*[,}]/;
  return prompt.split(/\r?\n/).flatMap((line, index) => {
    const calls = line
      .replace(/`select:[^`]*`/g, "")
      .split(/(?<![A-Za-z0-9])(?:mcp__[\w-]+__)?t3_thread_launch\b/)
      .slice(1);
    return calls.some((call) => !quotaAwareAuto.test(call)) ? [index + 1] : [];
  });
}

it("detects scheduled launches missing quota-aware Auto alongside valid calls", () => {
  const prompt = [
    'Call `t3_thread_launch` with `auto: {"quotaAware": true}`.',
    "Load `select:t3_thread_launch`.",
    "Call `t3_thread_launch`.",
    'Call `t3_thread_launch` with `auto: {"quotaAware": false}`.',
    'Call `t3_thread_launch`, then call `t3_thread_launch` with `auto: {"quotaAware": true}`.',
  ].join("\n");
  expect(launchesWithoutQuotaAwareAuto(prompt)).toEqual([3, 4, 5]);
});

it("detects prefixed scheduled launches missing quota-aware Auto", () => {
  expect(launchesWithoutQuotaAwareAuto("Call `mcp__t3-code__t3_thread_launch`.")).toEqual([1]);
});

it("accepts quota-aware Auto alongside launch options", () => {
  const prompt = 'Call `t3_thread_launch` with `auto: {"quotaAware": true, "options": []}`.';
  expect(launchesWithoutQuotaAwareAuto(prompt)).toEqual([]);
});

it("requires quota-aware Auto in all scheduled prompt launch instructions", () => {
  const root = new URL("../", import.meta.url);
  const paths = new Set([
    ...NodeFS.globSync("automations/**/*.md", { cwd: root }).map((path) =>
      path.replaceAll("\\", "/"),
    ),
    ...Object.values(machineConfig.scheduled_tasks).map(({ prompt }) => prompt),
  ]);
  const missing = [...paths].sort().flatMap((path) => {
    const prompt = NodeFS.readFileSync(new URL(path, root), "utf8");
    return launchesWithoutQuotaAwareAuto(prompt).map((line) => `${path}:${line}`);
  });
  expect(missing).toEqual([]);
});
