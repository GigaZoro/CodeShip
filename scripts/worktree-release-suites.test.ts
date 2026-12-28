// @effect-diagnostics nodeBuiltinImport:off - Exercises task discovery in a temporary checkout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { checkoutFiles } from "./checkout-files.testkit.ts";
import {
  cachedTestTasks,
  countServerTestGroups,
  isTestFile,
  referencesWorktreeRelease,
} from "./lib/cached-tests.ts";

it("isolates new worktree release suites only on macOS without registering their names", () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-release-suites-"));
  const server = NodePath.join(root.path, "apps/server");
  NodeFS.mkdirSync(server, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(server, "package.json"), '{"scripts":{"test":"vp test run"}}');
  const cleanup = "storageCleanup.ts";
  const release = "worktreeRelease.ts";
  const sources = {
    "new.test.ts": `import * as Cleanup from "./${cleanup}";`,
    "another.spec.ts": `import {\n  release\n} from './workspace/${release}';`,
    "other.test.ts": 'import { run } from "./other.ts";',
  };
  for (const [file, text] of Object.entries(sources)) {
    NodeFS.writeFileSync(NodePath.join(server, file), text);
  }
  const request = {
    files: Object.keys(sources).map((file) => `apps/server/${file}`),
    groupSize: 16,
  };
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const tasks = cachedTestTasks(JSON.stringify(request), root.path, platform);
    const groups = tasks["test-cache"]!.dependsOn!.map((key) => tasks[key]!);
    const native = groups.filter((group) => group.cache === false);
    expect(native, platform).toHaveLength(platform === "darwin" ? 2 : 0);
    if (platform === "darwin") {
      expect(native.map((group) => group.command)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("./another.spec.ts"),
          expect.stringContaining("./new.test.ts"),
        ]),
      );
      expect(groups).toHaveLength(3);
    }
    expect(countServerTestGroups(request, root.path, platform)).toBe(groups.length);
  }
});

it("runs every suite that releases a worktree outside macOS file tracking", () => {
  const releasing = checkoutFiles(NodePath.join(import.meta.dirname, ".."), isTestFile)
    .filter(({ text }) => referencesWorktreeRelease(text))
    .map(({ file }) => file);
  expect(releasing.length).toBeGreaterThan(0);
  const tasks = cachedTestTasks(
    JSON.stringify({ files: releasing, groupSize: 16 }),
    undefined,
    "darwin",
  );
  const groups = tasks["test-cache"]!.dependsOn!;
  expect(groups).toHaveLength(releasing.length);
  for (const key of groups) expect(tasks[key]!.cache, tasks[key]!.command).toBe(false);
});
