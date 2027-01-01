// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { isTestkitName, isTestSupport } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";

// A testkit the selector does not recognize silently drops the tests behind its importers.
it("selects through every testkit by its name", () => {
  // oxlint-disable-next-line t3code/require-test-input-for-listed-folders -- CHECKOUT_LISTERS in check-changed.ts selects this test.
  const testkits = checkoutFiles(NodePath.join(import.meta.dirname, ".."), isTestkitName).map(
    ({ file }) => file,
  );
  expect(testkits).toContain(".github/scripts/landing-turn.repo.testkit.cjs");
  expect(testkits.filter((file) => !isTestSupport(file))).toEqual([]);
});
