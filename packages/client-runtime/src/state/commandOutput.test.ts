import { describe, expect, it } from "vite-plus/test";

import {
  applyCommandOutputFrame,
  commandOutputParts,
  EMPTY_COMMAND_OUTPUT,
} from "./commandOutput.ts";

describe("applyCommandOutputFrame", () => {
  it("continues an escape and a redraw split across appends", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "install\n12%\u001b[3",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("install\n12%");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "2m\r100%\u001b[0m\n",
      truncated: false,
      running: true,
    });
    // The colour opened before the redraw survives it.
    expect(view.output.text).toBe("install\n\u001b[0;32m100%\u001b[0m\n");
    expect(view.running).toBe(true);
  });

  it("marks output the server removed, and only that output", () => {
    const frame = { kind: "replace", text: "", truncated: false, running: false } as const;
    expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, { ...frame, removed: true }).removed).toBe(
      true,
    );
    expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, frame).removed).toBe(false);
  });
});

describe("commandOutputParts", () => {
  const settled = { kind: "replace", running: false } as const;

  it("splits a head-and-tail frame around the lines it dropped", () => {
    const view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      ...settled,
      text: "first\nsecond\nlast",
      truncated: true,
      omitted: { afterLine: 2, lines: 40 },
    });
    expect(commandOutputParts(view)).toEqual([
      { kind: "text", text: "first\nsecond" },
      { kind: "omitted", lines: 40 },
      { kind: "text", text: "last" },
    ]);
  });

  it("marks a tail-only cut before the output", () => {
    const view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      ...settled,
      text: "last",
      truncated: true,
    });
    expect(commandOutputParts(view)).toEqual([
      { kind: "omitted", lines: null },
      { kind: "text", text: "last" },
    ]);
  });

  it("keeps whole output whole, and forgets a cut once a live replace arrives", () => {
    const cut = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      ...settled,
      text: "a\nb",
      truncated: true,
      omitted: { afterLine: 1, lines: 3 },
    });
    const live = applyCommandOutputFrame(cut, {
      kind: "replace",
      text: "a\nb",
      truncated: false,
      running: true,
    });
    expect(commandOutputParts(live)).toEqual([{ kind: "text", text: "a\nb" }]);
  });
});
