// @test-input ../**/*[Tt]est[Kk]it*
// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { isTestSupport } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";
import { isReferenceRepoPath } from "./lib/cached-tests.ts";

// A testkit the selector does not recognize silently drops the tests behind its importers.
it("selects through every testkit by its name", () => {
  const testkits = checkoutFiles(
    NodePath.join(import.meta.dirname, ".."),
    (file) =>
      /testkit[^/]*\.[cm]?[jt]sx?$/i.test(file) &&
      !/\.test\./.test(file) &&
      !isReferenceRepoPath(file),
  ).map(({ file }) => file);

  expect(testkits).toContain(".github/scripts/landing-turn.repo.testkit.cjs");
  expect(testkits.filter((file) => !isTestSupport(file))).toEqual([]);
});
