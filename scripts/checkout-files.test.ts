// @effect-diagnostics nodeBuiltinImport:off - Builds a checkout with git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";
import { checkoutFiles } from "./checkout-files.testkit.ts";

it("lists new and hidden files, and leaves out ignored, deleted and replaced ones", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-checkout-files-"));
  using _root = {
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
  const write = (file: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, file), text);
  };
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      stdio: "pipe",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      ...GIT_CALL_LIMITS,
    });
  git("init", "-q");
  write(".gitignore", "ignored.test.ts\n");
  write("tracked.test.ts", "tracked");
  write("deleted.test.ts", "deleted");
  write("replaced.test.ts", "a file, then a directory");
  git("add", ".");
  NodeFS.rmSync(NodePath.join(root, "deleted.test.ts"));
  NodeFS.rmSync(NodePath.join(root, "replaced.test.ts"));
  write("replaced.test.ts/inner.test.ts", "inner");
  write("ignored.test.ts", "ignored");
  write("new.test.ts", "new");
  write(".github/hidden.test.mjs", "hidden");

  const files = checkoutFiles(root, (file) => file.includes(".test."));

  expect(files.toSorted((a, b) => (a.file < b.file ? -1 : 1))).toEqual([
    { file: ".github/hidden.test.mjs", text: "hidden" },
    { file: "new.test.ts", text: "new" },
    { file: "replaced.test.ts/inner.test.ts", text: "inner" },
    { file: "tracked.test.ts", text: "tracked" },
  ]);
});
