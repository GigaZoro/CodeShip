// @effect-diagnostics nodeBuiltinImport:off - Lists the checkout's files with git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";
import { gitPaths, isFileAt } from "./lib/cached-tests.ts";

/** The files of the checkout at `root` that `keep` takes, with their text: new ones too, ignored ones not. */
export function checkoutFiles(
  root: string,
  keep: (file: string) => boolean,
): ReadonlyArray<{ readonly file: string; readonly text: string }> {
  const listing = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, maxBuffer: GIT_OUTPUT_MAX_BYTES, ...GIT_CALL_LIMITS },
  );
  return gitPaths(listing)
    .filter(keep)
    .flatMap((file) => {
      const full = NodePath.join(root, file);
      // Git still lists a file deleted, or replaced by a directory, until that is staged, and one a
      // sparse checkout leaves out.
      return isFileAt(full) ? [{ file, text: NodeFS.readFileSync(full, "utf8") }] : [];
    });
}
