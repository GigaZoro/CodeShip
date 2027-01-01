// @effect-diagnostics nodeBuiltinImport:off - Exercises task discovery in a temporary checkout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { checkoutFiles } from "./checkout-files.testkit.ts";
import { cachedTestTasks, countTestGroups, isFileAt, isTestFile } from "./lib/cached-tests.ts";

const cleanup = "storageCleanup.ts";
const release = "worktreeRelease.ts";
const recorder = "threadGitTrace";

it("isolates new worktree release and Git trace suites only on macOS without registering their names", () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-release-suites-"));
  const server = NodePath.join(root.path, "apps/server");
  NodeFS.mkdirSync(server, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(server, "package.json"), '{"scripts":{"test":"vp test run"}}');
  const sources = {
    "new.test.ts": `import * as Cleanup from "./${cleanup}";`,
    "another.spec.ts": `import {\n  release\n} from './workspace/${release}';`,
    "trace.test.ts": `import { inspect } from "@t3tools/provider-core/server/${recorder}";`,
    "own-trace.test.ts": `import { inspect } from "./${recorder}.ts";`,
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
    expect(native, platform).toHaveLength(platform === "darwin" ? 4 : 0);
    if (platform === "darwin") {
      expect(native.map((group) => group.command)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("./another.spec.ts"),
          expect.stringContaining("./new.test.ts"),
          expect.stringContaining("./own-trace.test.ts"),
          expect.stringContaining("./trace.test.ts"),
        ]),
      );
      expect(groups).toHaveLength(5);
    }
    expect(countTestGroups(request, root.path, platform).server).toBe(groups.length);
  }
});

// @test-input ../apps/server/src/storageCleanup.ts
// @test-input ../apps/server/src/workspace/worktreeRelease.ts
// @test-input ../packages/provider-core/src/server/threadGitTrace.ts
it("runs every suite that releases a worktree or records Git traces outside macOS file tracking", () => {
  const root = NodePath.join(import.meta.dirname, "..");
  const server = NodePath.join(root, "apps/server/src");
  expect(isFileAt(NodePath.join(server, cleanup)), cleanup).toBe(true);
  expect(isFileAt(NodePath.join(server, "workspace", release)), release).toBe(true);
  const recorderFile = `packages/provider-core/src/server/${recorder}.ts`;
  expect(isFileAt(NodePath.join(root, recorderFile)), recorderFile).toBe(true);

  // Discover callers independently so a narrower planner match can't hide a missed suite.
  const endings = [cleanup, release, recorder, `${recorder}.ts`].flatMap((file) =>
    ['"', "'", "`"].map((quote) => `/${file}${quote}`),
  );
  // oxlint-disable-next-line t3code/require-test-input-for-listed-folders -- CHECKOUT_LISTERS in check-changed.ts selects this test.
  const native = checkoutFiles(root, isTestFile)
    .filter(({ text }) => endings.some((ending) => text.includes(ending)))
    .map(({ file }) => file);
  expect(native).toContain("packages/provider-core/src/server/threadGitTrace.test.ts");
  expect(native).toContain("apps/server/src/storageCleanup.test.ts");
  const tasks = cachedTestTasks(JSON.stringify({ files: native, groupSize: 16 }), root, "darwin");
  const groups = tasks["test-cache"]!.dependsOn!;
  expect(groups).toHaveLength(native.length);
  for (const key of groups) expect(tasks[key]!.cache, tasks[key]!.command).toBe(false);
});
