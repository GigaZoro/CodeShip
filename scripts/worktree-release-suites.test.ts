// @effect-diagnostics nodeBuiltinImport:off - Exercises task discovery in a temporary checkout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { checkoutFiles } from "./checkout-files.testkit.ts";
import {
  cachedTestTasks,
  countServerTestGroups,
  isFileAt,
  isTestFile,
} from "./lib/cached-tests.ts";

const cleanup = "storageCleanup.ts";
const release = "worktreeRelease.ts";

it("isolates new worktree release suites only on macOS without registering their names", () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-release-suites-"));
  const server = NodePath.join(root.path, "apps/server");
  NodeFS.mkdirSync(server, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(server, "package.json"), '{"scripts":{"test":"vp test run"}}');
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

// @test-input ../apps/server/src/storageCleanup.ts
// @test-input ../apps/server/src/workspace/worktreeRelease.ts
it("runs every suite that releases a worktree outside macOS file tracking", () => {
  const root = NodePath.join(import.meta.dirname, "..");
  const server = NodePath.join(root, "apps/server/src");
  expect(isFileAt(NodePath.join(server, cleanup)), cleanup).toBe(true);
  expect(isFileAt(NodePath.join(server, "workspace", release)), release).toBe(true);

  // Discover callers independently so a narrower planner match can't hide a missed suite.
  const endings = [cleanup, release].flatMap((file) =>
    ['"', "'", "`"].map((quote) => `/${file}${quote}`),
  );
  const releasing = checkoutFiles(root, isTestFile)
    .filter(({ text }) => endings.some((ending) => text.includes(ending)))
    .map(({ file }) => file);
  expect(releasing.length).toBeGreaterThan(0);
  const tasks = cachedTestTasks(
    JSON.stringify({ files: releasing, groupSize: 16 }),
    root,
    "darwin",
  );
  const groups = tasks["test-cache"]!.dependsOn!;
  expect(groups).toHaveLength(releasing.length);
  for (const key of groups) expect(tasks[key]!.cache, tasks[key]!.command).toBe(false);
});
