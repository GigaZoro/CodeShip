// Short lines in the docs that every landing change edits: a paragraph on one line makes any two edits to it
// conflict. check:changed runs this when such a doc changes.
const fs = require("node:fs");
const path = require("node:path");

const MAX_LINE_LENGTH = 240;
const SHORT_LINE_DOCS = ["docs/operations/development.md"];

// The row under a table's header, such as `| --- | :-: |` or `:-- | --`.
const DELIMITER_ROW = /^\s*(?=.*\|)\|?(\s*:?-+:?\s*\|)*(\s*:?-+:?\s*)?$/;

/** The lines of `markdown` over the limit, as `{ line, length }`. Code blocks and tables cannot wrap. */
function longLines(markdown) {
  // Top-level fences allow at most three leading spaces. A leading tab reaches column four.
  let fence = null;
  // A table runs from its header to the first line without a pipe.
  let table = false;
  return markdown.split(/\r?\n/).flatMap((text, index, lines) => {
    // A backtick fence's info string holds no backtick: such a line is inline code.
    const [, mark, info] = /^ {0,3}(`{3,}(?![^`]*`)|~{3,})(.*)$/.exec(text) ?? [];
    if (fence) {
      const closes = mark?.startsWith(fence);
      if (closes && /^[ \t]*$/.test(info)) fence = null;
      return [];
    }
    if (mark) fence = mark;
    table = !mark && text.includes("|") && (table || DELIMITER_ROW.test(lines[index + 1] ?? ""));
    if (mark || table || text.length <= MAX_LINE_LENGTH) return [];
    return [{ line: index + 1, length: text.length }];
  });
}

function main(root = path.resolve(__dirname, "../..")) {
  let status = 0;
  for (const file of SHORT_LINE_DOCS) {
    for (const { line, length } of longLines(fs.readFileSync(path.join(root, file), "utf8"))) {
      status = 1;
      console.error(
        `${file}:${line}: ${length} characters, over ${MAX_LINE_LENGTH}. Put each sentence on its own line.`,
      );
    }
  }
  return status;
}

if (require.main === module) process.exitCode = main();

module.exports = { MAX_LINE_LENGTH, SHORT_LINE_DOCS, longLines, main };
