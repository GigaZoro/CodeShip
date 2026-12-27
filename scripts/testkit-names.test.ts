// @test-input ../**/*[Tt][Ee][Ss][Tt][Kk][Ii][Tt]*
// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { isTestSupport } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";
import { isReferenceRepoPath } from "./lib/cached-tests.ts";
import { unselectedInputs } from "./test-input.testkit.ts";

const isTestkitName = (file: string) =>
  /testkit[^/]*\.[cm]?[jt]sx?$/i.test(file) && !/\.test\./.test(file) && !isReferenceRepoPath(file);
const testkits = checkoutFiles(NodePath.join(import.meta.dirname, ".."), isTestkitName).map(
  ({ file }) => file,
);

// A testkit the selector does not recognize silently drops the tests behind its importers.
it("selects through every testkit by its name", () => {
  expect(testkits).toContain(".github/scripts/landing-turn.repo.testkit.cjs");
  expect(testkits.filter((file) => !isTestSupport(file))).toEqual([]);
});

it("is selected by a change to any testkit it reads", () => {
  const added = [
    ".github/scripts/added.TESTKIT.ts",
    "scripts/.testkit.ts",
    "scripts/..hidden/addedTestKit.cjs",
  ];
  expect(added.filter((file) => !isTestkitName(file))).toEqual([]);
  expect(unselectedInputs("scripts/testkit-names.test.ts", [...testkits, ...added])).toEqual([]);
});
