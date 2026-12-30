// @effect-diagnostics nodeBuiltinImport:off - Builds a checkout with git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isLinuxHost } from "@t3tools/shared/testing/hostPlatform";
import { expect, it } from "vite-plus/test";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";
import { checkoutFiles } from "./checkout-files.testkit.ts";

function checkout() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-checkout-files-"));
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      stdio: "pipe",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      ...GIT_CALL_LIMITS,
    });
  git("init", "-q");
  // The user's own ignore file can name a folder these tests list.
  git("config", "core.excludesFile", "/dev/null");
  return {
    root,
    git,
    write(file: string, text: string) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, file), text);
    },
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

it("lists new, hidden and all tracked files, and leaves out ignored, deleted and replaced ones", () => {
  using fixture = checkout();
  const { root, git, write } = fixture;
  write(".gitignore", "ignored.test.ts\ntracked-ignored.test.ts\n");
  write("tracked.test.ts", "tracked");
  write("deleted.test.ts", "deleted");
  write("replaced.test.ts", "a file, then a directory");
  write("tracked-ignored.test.ts", "tracked, though ignored");
  git("add", ".");
  git("add", "--force", "tracked-ignored.test.ts");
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
    { file: "tracked-ignored.test.ts", text: "tracked, though ignored" },
    { file: "tracked.test.ts", text: "tracked" },
  ]);
});

// Only Linux keeps such a name.
it.runIf(isLinuxHost)("names a file whose name is not UTF-8 rather than leaving it out", () => {
  using fixture = checkout();
  NodeFS.writeFileSync(
    Buffer.concat([Buffer.from(`${fixture.root}/a`), Buffer.of(0xff), Buffer.from(".test.ts")]),
    "",
  );
  expect(() => checkoutFiles(fixture.root, (file) => file.includes(".test."))).toThrow(
    "not UTF-8, so rename it",
  );
});
