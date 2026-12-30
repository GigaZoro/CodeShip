// @effect-diagnostics nodeBuiltinImport:off - Searches the checkout this test sits in with git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";
import { machineBashTests } from "./lib/cached-tests.ts";

// No osh gets these files' flags: processGroup starts only a bash it has seen take them, and
// ElectronUpdater relaunches AppImages, which only Linux has.
const oshSafe = [
  "apps/desktop/src/electron/ElectronUpdater.test.ts",
  "apps/desktop/src/electron/ElectronUpdater.ts",
  "packages/shared/src/processGroup.ts",
];

it("keeps every test that starts bash with bash's own flags out of the file tracker", () => {
  const root = NodePath.join(import.meta.dirname, "..");
  const search = (pattern: string, ...files: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      "git",
      ["grep", "--untracked", "-lzE", "-e", pattern, "--", ...files, ":(exclude).repos"],
      { cwd: root, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES },
    )
      .split("\0")
      .filter((file) => file !== "");
  // The flag on a line of code; a comment starts no shell.
  const starters = search("--no(profile|rc)", "*.ts", "*.tsx", "*.mjs", "*.cjs").filter((file) =>
    /^(?!\s*(?:\/\/|\/?\*)).*--no(?:profile|rc)\b/m.test(
      NodeFS.readFileSync(NodePath.join(root, file), "utf8"),
    ),
  );
  expect(starters).toEqual(expect.arrayContaining(oshSafe));
  const refused = starters.filter((file) => !oshSafe.includes(file));
  const isTest = (file: string) => /\.test\.[a-z]+$/.test(file);
  const modules = refused.filter((file) => !isTest(file)).map((file) => NodePath.parse(file).name);
  // A test also starts the bash of a module it imports.
  const tests = [
    ...refused.filter(isTest),
    ...search(
      `from "[^"]*/(${modules.join("|")})(\\.[a-z]+)?"`,
      "*.test.ts",
      "*.test.tsx",
      "*.test.mjs",
    ),
  ];
  expect(tests).toContain("apps/server/src/project/ProjectSetupScriptRunner.test.ts");
  expect(tests).toContain("scripts/scenarios/start-app.test.ts");
  expect(tests.filter((file) => !machineBashTests.includes(file))).toEqual([]);
});
