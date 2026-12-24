// @effect-diagnostics nodeBuiltinImport:off - the test writes the log bytes a reader would see.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { readFinishedLines } from "./finishedLines.ts";

describe("readFinishedLines", () => {
  let directory = "";
  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-finished-lines-"));
  });
  afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

  const logHolding = (content: string | Uint8Array) => {
    const file = NodePath.join(directory, "requests.ndjson");
    NodeFS.writeFileSync(file, content);
    return file;
  };

  it("leaves out a line whose end is not written yet", () => {
    const first = JSON.stringify({ method: "session/new" });
    const second = JSON.stringify({ method: "session/prompt", text: "é".repeat(20) });
    const written = Buffer.from(`${first}\n${second}\n`);
    for (let end = first.length + 1; end < written.length; end++) {
      expect(readFinishedLines(logHolding(written.subarray(0, end)))).toEqual([first]);
    }
    expect(readFinishedLines(logHolding(written))).toEqual([first, second]);
  });

  it("reads Windows line ends and skips empty lines", () => {
    expect(readFinishedLines(logHolding("one\r\n\r\ntwo\r\n"))).toEqual(["one", "two"]);
  });

  it("has no lines in an empty log or before the first line ends", () => {
    expect(readFinishedLines(logHolding(""))).toEqual([]);
    expect(readFinishedLines(logHolding('{"method":'))).toEqual([]);
  });
});
