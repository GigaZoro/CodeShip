// @effect-diagnostics-next-line nodeBuiltinImport:off -- Vite config runs before any Effect runtime.
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";

import {
  compileReleaseNotes,
  FRAGMENTS_DIR,
  fragmentNames,
} from "../../../.github/scripts/release-notes.cjs";

const MODULE_ID = "virtual:release-notes";
const RESOLVED_ID = `\0${MODULE_ID}`;

/** The notes this build ships: docs/release-notes.md with the fragments not yet moved into it. */
export function releaseNotesPlugin(): Plugin {
  const root = NodePath.resolve(import.meta.dirname, "../../..");
  return {
    name: "t3code:release-notes",
    resolveId: (id) => (id === MODULE_ID ? RESOLVED_ID : undefined),
    load(id) {
      if (id !== RESOLVED_ID) return;
      const notes = compileReleaseNotes(root);
      this.addWatchFile(NodePath.join(root, "docs/release-notes.md"));
      // Files only: Vite resolves each watched path as an import, which a directory is not.
      for (const name of fragmentNames(root)) {
        this.addWatchFile(NodePath.join(root, FRAGMENTS_DIR, name));
      }
      return `export default ${JSON.stringify(notes)};`;
    },
  };
}
