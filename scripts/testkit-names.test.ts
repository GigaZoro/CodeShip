// @test-input-name {*,.*}[Tt][Ee][Ss][Tt][Kk][Ii][Tt]*
// @effect-diagnostics nodeBuiltinImport:off - Lists the tracked testkits with git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { directTests, isTestSupport, testsReaching } from "./check-changed.ts";

// A testkit the selector does not recognize silently drops the tests behind its importers.
it("selects through every testkit by its name", () => {
  const testkits = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--", ":(icase)*testkit*", ":(exclude).repos"],
    { cwd: NodePath.join(import.meta.dirname, ".."), encoding: "utf8", timeout: 60_000 },
  )
    .split("\0")
    .filter((file) => /testkit[^/]*\.[cm]?[jt]sx?$/i.test(file) && !/\.test\./.test(file));

  expect(testkits).toContain(".github/scripts/landing-turn.repo.testkit.cjs");
  expect(testkits.filter((file) => !isTestSupport(file))).toEqual([]);
});

it("selects the naming guard for a testkit under hidden directories", () => {
  const guard = "scripts/testkit-names.test.ts";
  const file = "scripts/.helpers/.nested/Probe.testkit-helper.ts";
  const input = {
    changed: [file],
    files: new Set([file, guard]),
    packages: [],
    read: (path: string) =>
      path === guard ? NodeFS.readFileSync(import.meta.filename, "utf8") : "",
  };
  expect(testsReaching(input)).toContain(guard);
  expect(directTests(input)).toContain(guard);
});
