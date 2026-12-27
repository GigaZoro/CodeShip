// @effect-diagnostics nodeBuiltinImport:off - Reads the declarations of a test in this checkout.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { directTests, testsReaching } from "./check-changed.ts";

/** The `files` whose change, alone, does not make check:changed select `test` by its declared inputs. */
export function unselectedInputs(
  test: string,
  files: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", test), "utf8");
  return files.filter((file) => {
    const input = {
      changed: [file],
      files: new Set([test, file]),
      packages: [],
      read: (name: string) => (name === test ? source : ""),
    };
    return ![testsReaching(input), directTests(input)].every((selected) => selected.includes(test));
  });
}
