// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { isRepositoryCode } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";
import { machineBashTests } from "./lib/cached-tests.ts";

/** Code whose bash runs under the macOS file tracker too, and why. */
const TRACKED: Readonly<Record<string, string>> = {
  "packages/shared/src/processGroup.ts": "asks each shell first and passes over one that refuses",
  "apps/desktop/src/electron/ElectronUpdater.ts": "relaunches an AppImage, which only Linux has",
  "apps/desktop/src/electron/ElectronUpdater.test.ts": "relaunches an AppImage on Linux alone",
};

it("keeps every test that starts bash with bash's own flags out of the file tracker", () => {
  const files = checkoutFiles(NodePath.join(import.meta.dirname, ".."), isRepositoryCode);
  const isTest = (file: string) => /\.test\.[a-z]+$/.test(file);
  // The flag on a line of code; a comment starts no shell.
  const starters = files
    .filter(({ text }) => /^(?!\s*(?:\/\/|\/?\*)).*--no(?:profile|rc)\b/m.test(text))
    .map(({ file }) => file);
  expect(starters).toEqual(expect.arrayContaining(Object.keys(TRACKED)));
  const untracked = starters.filter((file) => !(file in TRACKED));
  const modules = untracked
    .filter((file) => !isTest(file))
    .map((file) => NodePath.parse(file).name);
  // A test also starts the bash of a module it imports.
  const imports = new RegExp(`from "[^"]*/(?:${modules.join("|")})(?:\\.[a-z]+)?"`);
  const tests = files
    .filter(({ file, text }) => isTest(file) && (untracked.includes(file) || imports.test(text)))
    .map(({ file }) => file);
  expect(tests).toContain("apps/server/src/project/ProjectSetupScriptRunner.test.ts");
  expect(tests).toContain("scripts/scenarios/start-app.test.ts");
  expect(tests.filter((file) => !machineBashTests.includes(file))).toEqual([]);
});
