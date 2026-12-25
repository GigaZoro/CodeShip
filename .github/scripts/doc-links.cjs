// Links between the repository's docs that lead nowhere: a missing file, or a heading that was renamed. The page still
// renders, so nobody notices until a reader follows the link. check:changed and CI run this on every change, because
// moving any file can break a link to it.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { GIT_OUTPUT_MAX_BYTES } = require("./git-history.cjs");

// Shipped notes describe the past, so a link in one may name a page that has moved since. .repos holds other projects.
const NOT_OURS_TO_FIX = /^(docs\/release-notes(\.md$|\.d\/)|\.repos\/)/;

const isDoc = (file) => file.endsWith(".md") && !NOT_OURS_TO_FIX.test(file);

/** `markdown` with code blocks, inline code and comments blanked out, so every offset and line number stays. */
function prose(markdown) {
  const blank = (text) => text.replace(/[^\n]/g, " ");
  return markdown
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|$(?![\s\S]))/gm, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, blank);
}

/** The anchors GitHub gives a page: one per heading, numbered when repeated, and every explicit id. */
function anchors(markdown) {
  const found = new Set();
  const seen = new Map();
  // Headings keep their inline code, which is part of the anchor, so only the lines come from the prose.
  const lines = markdown.split("\n");
  for (const [index, line] of prose(markdown).split("\n").entries()) {
    for (const [, id] of line.matchAll(/<[a-z][^>]*\s(?:id|name)="([^"]+)"/gi)) found.add(id);
    if (!/^ {0,3}#{1,6}\s/.test(line)) continue;
    const slug = lines[index]
      .replace(/^ {0,3}#{1,6}\s+|\s+#*\s*$/g, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replaceAll(" ", "-");
    const repeats = seen.get(slug) ?? 0;
    seen.set(slug, repeats + 1);
    found.add(repeats === 0 ? slug : `${slug}-${repeats}`);
  }
  return found;
}

/** Every link target in `markdown` with its line: `[text](target "title")` and `[label]: target`. */
function links(markdown) {
  const text = prose(markdown);
  const found = [
    ...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+["'(][^\n]*?)?\)/g),
    ...text.matchAll(/^ {0,3}\[[^\]\n]+\]:\s+<?([^\s>]+)/gm),
  ];
  return found
    .sort((a, b) => a.index - b.index)
    .map(({ 1: target, index }) => ({ target, line: text.slice(0, index).split("\n").length }));
}

/** The broken links of `docs`, paths relative to `root`, as `{ file, line, target, reason }`. */
function brokenLinks(root, docs) {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const pages = new Map();
  const anchorsOf = (file) => {
    if (!pages.has(file)) pages.set(file, anchors(read(file)));
    return pages.get(file);
  };
  return docs.flatMap((file) =>
    links(read(file)).flatMap(({ target, line }) => {
      if (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return [];
      const [pathname, fragment] = target.split("#").map(decodeURIComponent);
      const linked = pathname.startsWith("/")
        ? path.posix.normalize(pathname.slice(1))
        : path.posix.join(path.posix.dirname(file), pathname);
      const page = pathname === "" ? file : linked;
      if (!fs.existsSync(path.join(root, page)))
        return [{ file, line, target, reason: "no such file" }];
      if (!fragment || !page.endsWith(".md") || anchorsOf(page).has(fragment)) return [];
      return [{ file, line, target, reason: `no heading #${fragment} in ${page}` }];
    }),
  );
}

/** Checks every doc Git knows under `root`, a new one included. */
function main(root = path.resolve(__dirname, "../..")) {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.md"],
    { cwd: root, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES, timeout: 60_000 },
  );
  const docs = [...new Set(listed.split("\0"))].filter(
    (file) => isDoc(file) && fs.existsSync(path.join(root, file)),
  );
  const broken = brokenLinks(root, docs);
  for (const { file, line, target, reason } of broken) {
    console.error(`${file}:${line}: ${target}: ${reason}.`);
  }
  return broken.length === 0 ? 0 : 1;
}

if (require.main === module) {
  require("node:util").parseArgs({});
  process.exitCode = main();
}

module.exports = { anchors, brokenLinks, isDoc, links, main };
