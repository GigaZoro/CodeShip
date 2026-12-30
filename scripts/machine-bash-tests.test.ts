// @effect-diagnostics nodeBuiltinImport:off - Finds the checkout this test sits in.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { isMachineBashInput, MODULE_SPECIFIER_PREFIX } from "./check-changed.ts";
import { checkoutFiles } from "./checkout-files.testkit.ts";
import { isTestFile, machineBashTests } from "./lib/cached-tests.ts";
import { importResolver, PACKAGE_IMPORT, RELATIVE_REFERENCE } from "./lib/import-targets.ts";

// Spelled apart, so that the scan does not read a line quoted in this file as a launch.
const NORC = `--no${"rc"}`;

// The lines that give a bash its flags where no osh gets them, by file. Each covers itself alone.
const oshSafe: Readonly<Record<string, ReadonlyArray<string>>> = {
  // An AppImage's relaunch, which only Linux has.
  "apps/desktop/src/electron/ElectronUpdater.ts": [
    `["${NORC}", "-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],`,
  ],
  "apps/desktop/src/electron/ElectronUpdater.test.ts": [
    `["${NORC}", "-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],`,
  ],
  // The process holder starts only a bash it has seen take them.
  "packages/shared/src/processGroup.ts": [`const HOLDER_FLAGS = ["${NORC}", "-p"] as const;`],
};

// The flag on a line of code; a comment starts no shell.
const LAUNCH = /^(?!\s*(?:\/\/|\/?\*)).*--no(?:profile|rc)\b.*$/gm;

type SourceFile = ReturnType<typeof checkoutFiles>[number];

const startsBash = ({ file, text }: SourceFile) => {
  const launches = Array.from(text.matchAll(LAUNCH), ([line]) => line.trim());
  for (const line of oshSafe[file] ?? []) {
    const index = launches.indexOf(line);
    if (index !== -1) launches.splice(index, 1);
  }
  return launches.length > 0;
};

/** The tests that give a bash its own flags, in their own text or through a module they import. */
function testsStartingBash(files: ReadonlyArray<SourceFile>): ReadonlyArray<string> {
  const starters = new Set(files.filter(startsBash).map(({ file }) => file));
  const { resolvePath, resolvePackage } = importResolver({
    files: new Set(files.map(({ file }) => file)),
    packages: files
      .filter(({ file }) => NodePath.posix.basename(file) === "package.json")
      .map(({ file, text }) => {
        const { name, exports } = JSON.parse(text);
        return { name, dir: NodePath.posix.dirname(file), exports };
      }),
  });
  const importsOf = ({ file, text }: SourceFile) => [
    ...Array.from(text.matchAll(RELATIVE_REFERENCE))
      // A test can also name a module's path without running it.
      .filter(({ index }) =>
        MODULE_SPECIFIER_PREFIX.test(text.slice(Math.max(0, index - 80), index)),
      )
      .flatMap(([, path = ""]) =>
        resolvePath(NodePath.posix.join(NodePath.posix.dirname(file), path)),
      ),
    ...Array.from(text.matchAll(PACKAGE_IMPORT)).flatMap(([, specifier = ""]) =>
      resolvePackage(specifier),
    ),
  ];
  return files
    .filter(
      (source) =>
        isTestFile(source.file) &&
        (starters.has(source.file) || importsOf(source).some((target) => starters.has(target))),
    )
    .map(({ file }) => file);
}

it("keeps every test that starts bash with bash's own flags out of the file tracker", () => {
  const files = checkoutFiles(NodePath.join(import.meta.dirname, ".."), isMachineBashInput);
  for (const [exempt, lines] of Object.entries(oshSafe)) {
    const text = files.find(({ file }) => file === exempt)?.text ?? "";
    const present = text.split("\n").map((line) => line.trim());
    expect(present, exempt).toEqual(expect.arrayContaining([...lines]));
  }
  const tests = testsStartingBash(files);
  expect(tests).toContain("apps/server/src/project/ProjectSetupScriptRunner.test.ts");
  expect(tests).toContain("scripts/scenarios/start-app.test.ts");
  expect(tests.filter((file) => !machineBashTests.includes(file))).toEqual([]);
});

const launch = `spawn("bash", ["${NORC}"]);`;

it("finds a launch in every kind of code file, and in the module a test imports", () => {
  const files = {
    "a/own.test.js": launch,
    "a/own.spec.mts": launch,
    "a/comment.test.ts": `// ${launch}`,
    "a/shell.ts": launch,
    "a/relative.test.ts": 'import { run } from "./shell.ts";',
    "a/required.test.cjs": 'const { run } = require("./shell.ts");',
    "a/package.test.ts": 'import { run } from "@t3tools/a/run";',
    "a/path.test.ts": 'const path = "./shell.ts";',
    "a/package.json": '{"name":"@t3tools/a","exports":{"./run":"./shell.ts"}}',
    // The same name in another folder.
    "b/shell.ts": "",
    "b/relative.test.ts": 'import { run } from "./shell.ts";',
  };
  expect(Object.keys(files).filter((file) => !isMachineBashInput(file))).toEqual([]);
  expect(testsStartingBash(Object.entries(files).map(([file, text]) => ({ file, text })))).toEqual([
    "a/own.test.js",
    "a/own.spec.mts",
    "a/relative.test.ts",
    "a/required.test.cjs",
    "a/package.test.ts",
  ]);
});

it("exempts a line that no osh gets, and no other launch in its file", () => {
  const file = "apps/desktop/src/electron/ElectronUpdater.test.ts";
  const [line = ""] = oshSafe[file] ?? [];
  expect(testsStartingBash([{ file, text: line }])).toEqual([]);
  expect(testsStartingBash([{ file, text: `${line}\n${launch}` }])).toEqual([file]);
  expect(testsStartingBash([{ file, text: `${line}\n${line}` }])).toEqual([file]);
});
