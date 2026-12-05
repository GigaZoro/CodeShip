import { TERMINAL_PALETTES } from "@t3tools/shared/terminalOutput";
import { describe, expect, it } from "vite-plus/test";

import {
  commandOutputLayout,
  commandOutputTailLines,
  type CommandOutputBlock,
} from "./CommandOutputPanel.logic";

const palette = TERMINAL_PALETTES.dark;
const options = { palette, query: "", errorsOnly: false, links: false };

function blockText(block: CommandOutputBlock | undefined): string {
  return block?.kind === "text" ? block.pieces.map((piece) => piece.text).join("") : "";
}

describe("commandOutputLayout", () => {
  it("keeps only error lines when filtered, across the marker the server left", () => {
    const layout = commandOutputLayout(
      [
        { kind: "text", text: "compiling\nsrc/a.ts:3:1 error TS2304\nok" },
        { kind: "omitted", lines: 12 },
        { kind: "text", text: "\u001b[0;31mFAILED\u001b[0m tests/b.test.ts\ndone" },
      ],
      { ...options, errorsOnly: true },
    );
    expect(layout.blocks.map(blockText)).toEqual([
      "src/a.ts:3:1 error TS2304",
      "",
      "FAILED tests/b.test.ts",
    ]);
    expect(layout.blocks[1]).toEqual({ kind: "omitted", lines: 12 });
    expect(layout.errorLines).toBe(2);
  });

  it("numbers find matches in reading order without changing the text", () => {
    const layout = commandOutputLayout([{ kind: "text", text: "Warn: a\nno\nwarn warn" }], {
      ...options,
      query: "WARN",
    });
    expect(layout.matchCount).toBe(3);
    expect(blockText(layout.blocks[0])).toBe("Warn: a\nno\nwarn warn");
    const matched =
      layout.blocks[0]?.kind === "text"
        ? layout.blocks[0].pieces.flatMap((piece) =>
            piece.match === null ? [] : [[piece.match, piece.text]],
          )
        : [];
    expect(matched).toEqual([
      [0, "Warn"],
      [1, "warn"],
      [2, "warn"],
    ]);
  });

  it("links a path at its line, keeps colour inside the link, and leaves home paths plain", () => {
    const layout = commandOutputLayout(
      [{ kind: "text", text: "\u001b[0;36msrc/app.ts\u001b[0m:12:4 oops ~/x/y.ts:1" }],
      { ...options, links: true },
    );
    const pieces = layout.blocks[0]?.kind === "text" ? layout.blocks[0].pieces : [];
    const linked = pieces.filter((piece) => piece.link !== null);
    expect(linked.map((piece) => piece.text).join("")).toBe("src/app.ts:12:4");
    expect(linked[0]?.link).toEqual({ kind: "path", path: "src/app.ts", line: 12 });
    // Both pieces of the link share it, so the renderer draws one anchor.
    expect(new Set(linked.map((piece) => piece.link)).size).toBe(1);
    expect(linked[0]?.style).not.toBeNull();
  });

  it("links only web URLs, never a script or file scheme", () => {
    const layout = commandOutputLayout(
      [{ kind: "text", text: "see https://example.com/a and javascript://x%0Aalert(1)" }],
      { ...options, links: true },
    );
    const pieces = layout.blocks[0]?.kind === "text" ? layout.blocks[0].pieces : [];
    expect(pieces.flatMap((piece) => (piece.link === null ? [] : [piece.link]))).toEqual([
      { kind: "url", href: "https://example.com/a" },
    ]);
  });

  it("links a path only when it names a file, not a folder", () => {
    const layout = commandOutputLayout(
      [{ kind: "text", text: "apps/web typecheck\nchecking src/a.ts\nscripts/build:4 failed" }],
      { ...options, links: true },
    );
    const pieces = layout.blocks[0]?.kind === "text" ? layout.blocks[0].pieces : [];
    expect(pieces.flatMap((piece) => (piece.link === null ? [] : [piece.link]))).toEqual([
      { kind: "path", path: "src/a.ts", line: undefined },
      { kind: "path", path: "scripts/build", line: 4 },
    ]);
  });

  it("highlights the matched text when lowercasing changes a line's length", () => {
    const layout = commandOutputLayout([{ kind: "text", text: "\u0130 error" }], {
      ...options,
      query: "error",
    });
    const pieces = layout.blocks[0]?.kind === "text" ? layout.blocks[0].pieces : [];
    expect(pieces.filter((piece) => piece.match !== null).map((piece) => piece.text)).toEqual([
      "error",
    ]);
  });

  it("stops styling once the output has used its styled-span budget", () => {
    const text = Array.from(
      { length: 3_000 },
      (_, index) => `\u001b[31mline ${index}\u001b[0m`,
    ).join("\n");
    const layout = commandOutputLayout([{ kind: "text", text }], { ...options, links: true });
    const pieces = layout.blocks[0]?.kind === "text" ? layout.blocks[0].pieces : [];
    expect(pieces.filter((piece) => piece.style !== null).length).toBeLessThanOrEqual(2_000);
  });

  it("leaves a line too long to scan for links as plain text", () => {
    const line = Array.from({ length: 3_000 }, (_, index) => `src/f${index}.ts`).join(" ");
    const layout = commandOutputLayout([{ kind: "text", text: line }], { ...options, links: true });
    const pieces = layout.blocks[0]?.kind === "text" ? layout.blocks[0].pieces : [];
    expect(pieces.some((piece) => piece.link !== null)).toBe(false);
    expect(blockText(layout.blocks[0])).toBe(line);
  });

  it("leaves live output as styled spans without scanning lines", () => {
    const layout = commandOutputLayout([{ kind: "text", text: "a\nb" }], options);
    expect(layout.blocks).toEqual([
      { kind: "text", pieces: [{ text: "a\nb", style: null, link: null, match: null }] },
    ]);
    expect(layout.errorLines).toBeNull();
  });
});

describe("commandOutputTailLines", () => {
  it("keeps the last lines without the trailing newline", () => {
    expect(commandOutputTailLines("a\nb\nc\nd\n", 2)).toBe("c\nd");
  });

  it("keeps everything when the output is shorter", () => {
    expect(commandOutputTailLines("a\nb", 5)).toBe("a\nb");
  });
});
