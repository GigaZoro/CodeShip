// @effect-diagnostics nodeBuiltinImport:off -- a synchronous source scan with no Effect runtime.
// @test-input ../**/*.ts
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

describe("workspace recovery architecture", () => {
  const sourceRoot = NodePath.resolve(import.meta.dirname, "..");
  const sources = (NodeFS.readdirSync(sourceRoot, { recursive: true }) as Array<string>)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => ({
      file: file.split(NodePath.sep).join("/"),
      text: NodeFS.readFileSync(NodePath.join(sourceRoot, file), "utf8"),
    }));

  it("only WorkspaceGuard reaches the recovery engine", () => {
    const importers = sources
      .filter(({ text }) => /from\s+["'][^"']*restoreMissingWorktree(\.ts)?["']/.test(text))
      .map(({ file }) => file);

    assert.deepEqual(importers, ["workspace/WorkspaceGuard.ts"]);
  });

  it("no checkout entry point judges managed paths or recreates worktrees itself", () => {
    const entryPoints = [
      "orchestration-v2/ProviderTurnStartService.ts",
      "orchestration-v2/ThreadForkService.ts",
      "orchestration-v2/CheckpointRollbackService.ts",
      "orchestration-v2/ProviderSessionManager.ts",
      "orchestration-v2/ThreadManagementService.ts",
      "terminal/Manager.ts",
      "ws.ts",
    ];
    const offenders = sources
      .filter(({ file }) => entryPoints.includes(file))
      .filter(({ text }) =>
        /makeIsManagedWorktreePath|isManagedWorktreePath|LEFTOVER_WORKTREE_ENTRIES/.test(text),
      )
      .map(({ file }) => file);

    assert.deepEqual(offenders, []);
  });
});
