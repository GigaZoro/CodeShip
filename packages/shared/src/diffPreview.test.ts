import { describe, expect, it } from "vite-plus/test";
import {
  DIFF_PREVIEW_MAX_LINES,
  TRANSPORT_TRUNCATION_MARKER,
  fileChangeDiffPreview,
} from "./diffPreview.ts";

describe("fileChangeDiffPreview", () => {
  it("shows only the first hunk of a git patch, sized by the hunk's own line counts", () => {
    const diffStr = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,3 @@ export function a() {",
      " keep",
      "--- a removed line that looks like a file header",
      "+++ an added line that looks like a file header",
      " keep",
      "@@ -20 +20 @@",
      "-later",
      "+later!",
      "",
    ].join("\n");
    expect(fileChangeDiffPreview({ diffStr })).toEqual([
      { kind: "hunk", text: "@@ -1,3 +1,3 @@ export function a() {" },
      { kind: "context", text: "keep" },
      { kind: "delete", text: "-- a removed line that looks like a file header" },
      { kind: "add", text: "++ an added line that looks like a file header" },
      { kind: "context", text: "keep" },
      { kind: "more" },
    ]);
  });

  it("caps a long hunk and skips no-newline markers", () => {
    const body = Array.from({ length: 60 }, (_, index) => `+line ${index}`);
    const rows = fileChangeDiffPreview({
      diffStr: `@@ -0,0 +1,60 @@\n${body.join("\n")}\n\\ No newline at end of file\n`,
    });
    expect(rows).toHaveLength(DIFF_PREVIEW_MAX_LINES + 2);
    expect(rows.at(-2)).toEqual({ kind: "add", text: `line ${DIFF_PREVIEW_MAX_LINES - 1}` });
    expect(rows.at(-1)).toEqual({ kind: "more" });

    expect(
      fileChangeDiffPreview({ diffStr: "@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n" }),
    ).toEqual([
      { kind: "hunk", text: "@@ -1 +1 @@" },
      { kind: "delete", text: "a" },
      { kind: "add", text: "b" },
    ]);
  });

  it("treats a blank line inside a hunk as context, as editors that trim whitespace write it", () => {
    expect(fileChangeDiffPreview({ diffStr: "@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n" })).toEqual([
      { kind: "hunk", text: "@@ -1,3 +1,3 @@" },
      { kind: "context", text: "a" },
      { kind: "context", text: "" },
      { kind: "delete", text: "b" },
      { kind: "add", text: "c" },
    ]);
  });

  it("reads recorded file contents of an added or deleted file as all-added or all-deleted lines", () => {
    for (const [operation, kind] of [
      ["add", "add"],
      ["delete", "delete"],
    ] as const) {
      // Content that merely looks like a hunk is still the file's content.
      expect(
        fileChangeDiffPreview({ diffStr: "@@ -0,0 +1 @@\nsecond\n", changes: [{ operation }] }),
      ).toEqual([
        { kind, text: "@@ -0,0 +1 @@" },
        { kind, text: "second" },
      ]);
    }
    expect(
      fileChangeDiffPreview({
        diffStr: "--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+content\n",
        changes: [{ operation: "add" }],
      }),
    ).toEqual([
      { kind: "hunk", text: "@@ -0,0 +1 @@" },
      { kind: "add", text: "content" },
    ]);
  });

  it("shows a diff cut at the transport limit as continuing, without the marker as code", () => {
    expect(
      fileChangeDiffPreview({ diffStr: `@@ -1,3 +1,3 @@\n a\n-b${TRANSPORT_TRUNCATION_MARKER}` }),
    ).toEqual([
      { kind: "hunk", text: "@@ -1,3 +1,3 @@" },
      { kind: "context", text: "a" },
      { kind: "delete", text: "b" },
      { kind: "more" },
    ]);
    expect(
      fileChangeDiffPreview({
        diffStr: `first${TRANSPORT_TRUNCATION_MARKER}`,
        changes: [{ operation: "add" }],
      }),
    ).toEqual([{ kind: "add", text: "first" }, { kind: "more" }]);
  });

  it("has nothing to show without a hunk", () => {
    expect(fileChangeDiffPreview({})).toEqual([]);
    expect(fileChangeDiffPreview({ diffStr: "  \n" })).toEqual([]);
    expect(fileChangeDiffPreview({ diffStr: "Permission denied" })).toEqual([]);
  });
});
