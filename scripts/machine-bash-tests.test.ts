// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { adjacentTests, isMachineBashInput, splitTests, testsReaching } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";
import { isTestFile, machineBashTests } from "./lib/cached-tests.ts";
import type { ImportedPackage } from "./lib/import-targets.ts";

// Any mention counts, comments included: a rule about what is code would have a way around it.
const MENTION = /--no(?:profile|rc)\b|\b(?:HOLDER_FLAGS|login_shell)\b/g;
const mentions = (text = "") => text.match(MENTION)?.length ?? 0;

// The process holder starts only a bash it has seen take the flags, so the tests that reach it can
// stay tracked.
const HOLDER = "packages/shared/src/processGroup.ts";
const HOLDER_MENTIONS = 5;

/**
 * The tests that name bash's own options, and those `check:changed` runs for a module that does.
 * The `node --test` files are left out: no cached group runs them, so they always get the real shell.
 */
function testsNamingFlags(
  files: ReadonlyMap<string, string>,
  packages: ReadonlyArray<ImportedPackage>,
): ReadonlyArray<string> {
  const naming = [...files.keys()].filter(
    (file) => file !== HOLDER && mentions(files.get(file)) > 0,
  );
  const modules = naming.filter((file) => !isTestFile(file));
  const reaching = testsReaching({
    changed: modules,
    files: new Set(files.keys()),
    packages,
    read: (file) => files.get(file) ?? "",
  });
  // testsReaching leaves the tests beside the modules themselves to adjacentTests.
  return splitTests(
    new Set([...naming.filter(isTestFile), ...adjacentTests(files.keys(), modules), ...reaching]),
  ).vitestTests;
}

it("keeps tests that need bash's own options out of the file tracker", () => {
  const root = NodePath.join(import.meta.dirname, "..");
  const files = new Map(
    // oxlint-disable-next-line t3code/require-test-input-for-listed-folders -- CHECKOUT_LISTERS in check-changed.ts selects this test.
    checkoutFiles(root, isMachineBashInput).map(({ file, text }) => [file, text]),
  );
  expect(
    mentions(files.get(HOLDER)),
    `${HOLDER} names bash's own flags more or less often. Check that it still starts only a bash that took them, then update HOLDER_MENTIONS`,
  ).toBe(HOLDER_MENTIONS);
  const tests = testsNamingFlags(files, readWorkspace());
  expect(tests).toContain("apps/server/src/project/ProjectSetupScriptRunner.test.ts");
  expect(tests).toContain("scripts/scenarios/start-app.test.ts");
  expect(
    tests.filter((file) => !machineBashTests.includes(file)),
    "On macOS the file tracker substitutes a shell that lacks these bash options. Add the tests to machineBashTests in scripts/lib/cached-tests.ts, or reword a comment that names an option",
  ).toEqual([]);
});

it("finds bash options in a test and in a module that a test reaches", () => {
  const files = {
    "a/own.test.js": 'spawn("bash", ["--norc"]);',
    "a/comment.test.ts": "/* why */ spawn(bash, [...HOLDER_FLAGS]);",
    "a/login.test.ts": 'const profile = "if shopt -q login_shell; then exit; fi";',
    "a/config.test.ts": "const config = { allow_login_shell: true };",
    "a/other.test.ts": 'spawn("bash", ["-c", "--no-color"]);',
    "a/shell.ts": 'spawn("bash", ["--noprofile"]);',
    "a/relative.test.ts": 'import { run } from "./shell.ts";',
    "a/package.test.ts": 'import { run } from "@t3tools/a/run";',
    "a/runner.ts": 'import { run } from "./shell.ts";',
    "a/runner.test.ts": 'import { runner } from "./runner.ts";',
    // It mentions a flag itself, and the test beside it starts it as a program.
    "a/program.ts": 'import { run } from "./shell.ts"; // Uses --norc.',
    "a/program.report.test.ts": 'spawn("node", ["program.ts"]);',
    // A test that lists the checkout counts like any other.
    "scripts/testkit-names.ts": 'spawn("bash", ["--norc"]);',
    "scripts/testkit-names.test.ts": 'spawn("node", ["testkit-names.ts"]);',
    ".github/scripts/own.test.cjs": 'spawn("bash", ["--norc"]);',
    // The same module name in another folder.
    "b/shell.ts": "",
    "b/relative.test.ts": 'import { run } from "./shell.ts";',
    [HOLDER]: 'const HOLDER_FLAGS = ["--norc"];',
    "packages/shared/src/processGroup.test.ts": 'import { hold } from "./processGroup.ts";',
  };
  const packages = [{ name: "@t3tools/a", dir: "a", exports: { "./run": "./shell.ts" } }];
  expect(testsNamingFlags(new Map(Object.entries(files)), packages).toSorted()).toEqual([
    "a/comment.test.ts",
    "a/login.test.ts",
    "a/own.test.js",
    "a/package.test.ts",
    "a/program.report.test.ts",
    "a/relative.test.ts",
    "a/runner.test.ts",
    "scripts/testkit-names.test.ts",
  ]);
});
