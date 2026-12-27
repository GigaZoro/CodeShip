// @test-input ../**/*.{test,spec}.*
// @effect-diagnostics nodeBuiltinImport:off - Reads this file's own declared inputs.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { testsReaching } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";
import { darwinNativeProcessTests, isTestFile } from "./lib/cached-tests.ts";

const self = "scripts/worktree-release-suites.test.ts";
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
  const source = tests.find(({ file }) => file === self)?.text ?? "";
  const read = [
    ...tests.map(({ file }) => file),
    ".github/scripts/added.test.mjs",
    "apps/server/src/added.spec.mts",
    "scripts/.added.test.ts",
  ];
  const missed = read.filter(
    (file) =>
      file !== self &&
      !testsReaching({
        changed: [file],
        files: new Set([self, file]),
        packages: [],
        read: (name) => (name === self ? source : ""),
      }).includes(self),
  );
  expect(missed).toEqual([]);
});
