// Short lines in the docs that every landing change edits: a paragraph on one line makes any two edits to it
// conflict. check:changed runs this when such a doc changes.
const fs = require("node:fs");
const path = require("node:path");

const MAX_LINE_LENGTH = 240;
const SHORT_LINE_DOCS = ["docs/operations/development.md"];

/** The lines of `markdown` over the limit, as `{ line, length }`. Code blocks and tables cannot wrap. */
function longLines(markdown) {
  // The delimiter of the open code block: only the same character, at least as long and alone, closes it.
  let fence = null;
  return markdown.split(/\r?\n/).flatMap((text, index) => {
    const [, mark, info] = /^\s*(`{3,}|~{3,})(.*)$/.exec(text) ?? [];
    if (fence) {
      if (mark?.startsWith(fence) && info.trim() === "") fence = null;
      return [];
    }
    if (mark) fence = mark;
    if (mark || text.startsWith("|") || text.length <= MAX_LINE_LENGTH) return [];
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
