// @test-input ../**/*.{test,spec}.*
// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { checkoutFiles } from "./checkout-files.testkit.ts";
import { darwinNativeProcessTests, isTestFile } from "./lib/cached-tests.ts";
import { unselectedInputs } from "./test-input.testkit.ts";

const tests = checkoutFiles(NodePath.resolve(import.meta.dirname, ".."), isTestFile);

it("runs every suite that releases a worktree outside macOS file tracking", () => {
  const releasing = tests
    .filter(({ text }) => /\/(?:worktreeRelease|storageCleanup)\.ts["']/.test(text))
    .map(({ file }) => file);
  expect(releasing).toContain("apps/server/src/storageCleanup.test.ts");
  expect(releasing.filter((file) => !darwinNativeProcessTests.includes(file))).toEqual([]);
});

// A test that newly imports a releasing module must bring this check along, or main turns red.
it("is selected by a change to any test it reads", () => {
  const added = [
    ".github/scripts/added.test.mjs",
    "apps/server/src/added.spec.mts",
    "scripts/.added.test.ts",
    "scripts/.test.ts",
    "scripts/..hidden/added.test.ts",
  ];
  expect(added.filter((file) => !isTestFile(file))).toEqual([]);
  expect(
    unselectedInputs("scripts/worktree-release-suites.test.ts", [
      ...tests.map(({ file }) => file),
      ...added,
    ]),
  ).toEqual([]);
});
