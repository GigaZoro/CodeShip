const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { anchors, brokenLinks, isDoc, links, main } = require("./doc-links.cjs");

function repository(t, files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "doc-links-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

test("a link to a missing file or a renamed heading is reported with its line", (t) => {
  const root = repository(t, {
    "docs/a.md": [
      "# A",
      "[moved](gone.md) and [renamed](b.md#old-name)",
      "[fine](b.md#new-name), [here](#a), [root](/docs/b.md), [folder](../docs)",
      "[site](https://example.com/x.md#y) and [mail](mailto:a@example.com)",
      "",
      "[ref]: b.md#also-gone",
    ].join("\n"),
    "docs/b.md": "## New name\n",
  });

  assert.deepEqual(brokenLinks(root, ["docs/a.md"]), [
    { file: "docs/a.md", line: 2, target: "gone.md", reason: "no such file" },
    {
      file: "docs/a.md",
      line: 2,
      target: "b.md#old-name",
      reason: "no heading #old-name in docs/b.md",
    },
    {
      file: "docs/a.md",
      line: 6,
      target: "b.md#also-gone",
      reason: "no heading #also-gone in docs/b.md",
    },
  ]);
});

test("a page's anchors are the ones GitHub gives it", () => {
  const page = [
    "# Chat & diffs",
    "## `t3_review_records`",
    "## Setup",
    "## Setup",
    "## See [the guide](guide.md), v2.0 ##",
    '<a id="vouched-features"></a>',
    "```sh",
    "# not a heading",
    "```",
  ].join("\n");

  assert.deepEqual(
    [...anchors(page)],
    [
      "chat--diffs",
      "t3_review_records",
      "setup",
      "setup-1",
      "see-the-guide-v20",
      "vouched-features",
    ],
  );
});

test("a link in code or a comment is an example, and one after it still counts", () => {
  const page = [
    "`![...](/abs/path.mp4)` then [real](real.md)",
    "~~~md",
    "[fenced](fenced.md)",
    "~~~",
    "<!-- [hidden](hidden.md) -->",
    '[titled](titled.md "A title")',
  ].join("\n");

  assert.deepEqual(links(page), [
    { target: "real.md", line: 1 },
    { target: "titled.md", line: 6 },
  ]);
});

test("every Markdown file is checked but shipped release notes and vendored projects", () => {
  assert.deepEqual(
    [
      "README.md",
      "docs/user/cli.md",
      ".agents/skills/launch-video/SKILL.md",
      "docs/release-notes.md",
      "docs/release-notes.d/2026-01-01-x.md",
      ".repos/effect/README.md",
      "apps/web/README.md",
      "apps/web/src/main.tsx",
    ].filter(isDoc),
    ["README.md", "docs/user/cli.md", ".agents/skills/launch-video/SKILL.md", "apps/web/README.md"],
  );
});

test("the repository's own docs have no broken link", () => {
  assert.equal(main(), 0);
});
