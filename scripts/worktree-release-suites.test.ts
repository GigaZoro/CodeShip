// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { checkoutFiles } from "./checkout-files.testkit.ts";
import { darwinNativeProcessTests, isTestFile } from "./lib/cached-tests.ts";

it("runs every suite that releases a worktree outside macOS file tracking", () => {
  const releasing = checkoutFiles(NodePath.join(import.meta.dirname, ".."), isTestFile)
    .filter(({ text }) => /\/(?:worktreeRelease|storageCleanup)\.ts["']/.test(text))
    .map(({ file }) => file);
  expect(releasing).toContain("apps/server/src/storageCleanup.test.ts");
  expect(releasing.filter((file) => !darwinNativeProcessTests.includes(file))).toEqual([]);
});
