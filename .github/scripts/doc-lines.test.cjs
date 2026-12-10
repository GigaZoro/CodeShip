const assert = require("node:assert/strict");
const { test } = require("node:test");

const { MAX_LINE_LENGTH, longLines, main } = require("./doc-lines.cjs");

test("a prose line over the limit is reported with its number, and code blocks are not", () => {
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  const markdown = ["# Title", long, "```sh", long, "```", `  ${long}`].join("\n");

  assert.deepEqual(
    longLines(markdown).map(({ line }) => line),
    [2, 6],
  );
});

test("a table is known by its delimiter row, with or without leading pipes", () => {
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  const overLimit = (lines) => longLines(lines.join("\n")).map(({ line }) => line);

  assert.deepEqual(overLimit([`| ${long} |`, "| --- |", `| ${long} |`, "", long]), [5]);
  assert.deepEqual(overLimit([`Name | ${long}`, ":-- | --:", `a | ${long}`, "", long]), [5]);
  // A pipe opens no table by itself, and a rule under prose is no delimiter row.
  assert.deepEqual(overLimit([`| ${long}`, "", `${long} | b`, "---"]), [1, 3]);
});

test("only the delimiter that opened a code block closes it", () => {
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  const markdown = ["````md", "```", long, "````", long, "~~~", long, "```", long, "~~~", long];
  const overLimit = (lines) => longLines(lines.join("\n")).map(({ line }) => line);

  assert.deepEqual(overLimit(markdown), [5, 11]);
  // Four spaces deeper is the block's text, and backticks around inline code open no block.
  assert.deepEqual(overLimit(["```", "    ```", long, "  ```", long]), [5]);
  assert.deepEqual(overLimit(["``` a `b` ```", long]), [2]);
});

test("fences indented to column four remain inside the block", () => {
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  for (const indent of ["    ", "\t", "  \t"]) {
    const markdown = ["  ~~~", indent + "~~~", long, "   ~~~~", long].join("\n");
    assert.deepEqual(longLines(markdown), [{ line: 5, length: long.length }]);
    assert.deepEqual(longLines(indent + "~~~\n" + long), [{ line: 2, length: long.length }]);
  }
});

test("the docs that landing changes edit keep short lines", () => {
  assert.equal(main(), 0);
});
