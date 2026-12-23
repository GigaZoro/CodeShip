// @effect-diagnostics nodeBuiltinImport:off - tests read the log synchronously, between two steps.
import * as NodeFS from "node:fs";

/**
 * The finished lines of a log another process may still append to, such as a mock agent's request
 * log. Linux shows a reader an append one memory page at a time, so the last line can lack its end.
 */
export const readFinishedLines = (file: string): ReadonlyArray<string> => {
  const text = NodeFS.readFileSync(file, "utf8");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
};
