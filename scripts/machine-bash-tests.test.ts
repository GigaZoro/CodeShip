// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { isMachineBashInput, testsReaching, uncachedTests } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";
import { isTestFile } from "./lib/cached-tests.ts";
import type { ImportedPackage } from "./lib/import-targets.ts";

// The process holder starts only a bash it has seen take the flags, so the tests that reach it can
// stay tracked. These are its launches as reviewed; a new one needs the same review.
const HOLDER = "packages/shared/src/processGroup.ts";
const HOLDER_LAUNCHES = [
  'const HOLDER_FLAGS = ["--norc", "-p"] as const;',
  `[...HOLDER_FLAGS, "-c", 'set -m; [ -n "$BASH_VERSION" ] && printf ok'],`,
  'const probe = NodeChildProcess.spawnSync(holder, [...HOLDER_FLAGS, "-c", ":"], {',
  'args: [...HOLDER_FLAGS, "-c", holderScript(options, restore), ...exec, ...args],',
];

const FLAG = String.raw`--no(?:profile|rc)\b`;
const HELD_FLAG = new RegExp(String.raw`\bconst (\w+)\b.*${FLAG}`, "g");
// A comment starts no shell.
const COMMENT = /^(?:\/\/|\/?\*)/;

/** The lines that name bash's own flags, or a constant of the file that holds them. */
function launchesIn(text: string): ReadonlyArray<string> {
  if (!text.includes("--no")) return [];
  const held = Array.from(text.matchAll(HELD_FLAG), ([, name]) => String.raw`\b${name}\b`);
  const launch = new RegExp([FLAG, ...held].join("|"));
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !COMMENT.test(line) && launch.test(line));
}

/** The tests that give a bash its own flags, and those `check:changed` runs for a module that does. */
function testsStartingBash(
  files: ReadonlyMap<string, string>,
  packages: ReadonlyArray<ImportedPackage>,
): ReadonlyArray<string> {
  const launching = [...files.keys()].filter(
    (file) => file !== HOLDER && launchesIn(files.get(file) ?? "").length > 0,
  );
  const reaching = testsReaching({
    changed: launching.filter((file) => !isTestFile(file)),
    files: new Set(files.keys()),
    packages,
    read: (file) => files.get(file) ?? "",
  });
  return [...launching.filter(isTestFile), ...reaching];
}

it("keeps every test that starts bash with bash's own flags out of the file tracker", () => {
  const root = NodePath.join(import.meta.dirname, "..");
  const files = new Map(
    checkoutFiles(root, isMachineBashInput).map(({ file, text }) => [file, text]),
  );
  expect(launchesIn(files.get(HOLDER) ?? "")).toEqual(HOLDER_LAUNCHES);
  const tests = testsStartingBash(files, readWorkspace());
  expect(tests).toContain("apps/server/src/project/ProjectSetupScriptRunner.test.ts");
  expect(tests).toContain("scripts/scenarios/start-app.test.ts");
  expect(tests.filter((file) => !uncachedTests.includes(file))).toEqual([]);
});

const launch = 'spawn("bash", ["--norc"]);';

it("finds a launch in every kind of test file, and in a module a test reaches", () => {
  const files = {
    "a/own.test.js": launch,
    "a/own.spec.mts": launch,
    "a/comment.test.ts": `// ${launch}`,
    "a/shell.ts": launch,
    "a/relative.test.ts": 'import { run } from "./shell.ts";',
    "a/package.test.ts": 'import { run } from "@t3tools/a/run";',
    "a/runner.ts": 'import { run } from "./shell.ts";',
    "a/runner.test.ts": 'import { runner } from "./runner.ts";',
    // The same module name in another folder.
    "b/shell.ts": "",
    "b/relative.test.ts": 'import { run } from "./shell.ts";',
    // A fixture's manifest is no package of the workspace.
    "b/unnamed/package.json": '{"type":"module"}',
    "b/copy/package.json": '{"name":"@t3tools/a","exports":{"./run":"./other.ts"}}',
  };
  const packages = [{ name: "@t3tools/a", dir: "a", exports: { "./run": "./shell.ts" } }];
  expect(Object.keys(files).filter((file) => !isMachineBashInput(file))).toEqual([]);
  expect(testsStartingBash(new Map(Object.entries(files)), packages).toSorted()).toEqual([
    "a/own.spec.mts",
    "a/own.test.js",
    "a/package.test.ts",
    "a/relative.test.ts",
    "a/runner.test.ts",
  ]);
});

it("counts every use of a constant that holds the flags as a launch", () => {
  const held = 'const FLAGS = ["--norc", "-p"] as const;';
  const use = "spawn(bash, [...FLAGS, script]);";
  expect(launchesIn([held, "// FLAGS", use, "spawn(bash, [script]);", use].join("\n"))).toEqual([
    held,
    use,
    use,
  ]);
});
