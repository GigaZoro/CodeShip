// @test-input ../**/*.test.{ts,tsx,mjs}
// @effect-diagnostics nodeBuiltinImport:off - Lists the tracked tests with git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";
import { testsReaching } from "./check-changed.ts";
import { darwinNativeProcessTests } from "./lib/cached-tests.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const self = "scripts/worktree-release-suites.test.ts";
const tests = NodeChildProcess.execFileSync(
  "git",
  ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx", "*.test.mjs", ":(exclude).repos"],
  { cwd: root, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES },
)
  .split("\0")
  .filter((file) => file !== "");

it("runs every suite that releases a worktree outside macOS file tracking", async () => {
  const releasing = [];
  for (const file of tests) {
    const source = await NodeFSP.readFile(NodePath.join(root, file), "utf8");
    if (/\/(?:worktreeRelease|storageCleanup)\.ts["']/.test(source)) releasing.push(file);
  }
  expect(releasing).toContain("apps/server/src/storageCleanup.test.ts");
  expect(releasing.filter((file) => !darwinNativeProcessTests.includes(file))).toEqual([]);
});

// A test that newly imports a releasing module must bring this check along, or main turns red.
it("is selected by a change to any test it reads", async () => {
  const source = await NodeFSP.readFile(NodePath.join(root, self), "utf8");
  const missed = tests.filter(
    (file) =>
      file !== self &&
      !testsReaching({
        changed: [file],
        files: new Set([self, file]),
        packages: [],
        read: (name) => (name === self ? source : ""),
      }).includes(self),
  );
  expect(tests).toContain(self);
  expect(missed).toEqual([]);
});
