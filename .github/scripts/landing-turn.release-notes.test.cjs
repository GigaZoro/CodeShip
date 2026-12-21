const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { land } = require("./landing-turn.api.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");

const NOTES = "docs/release-notes.md";
const FRAGMENTS = "docs/release-notes.d";

function publishNotes({ clone, git }) {
  const seed = clone("notes-seed");
  fs.mkdirSync(path.join(seed, "docs"));
  fs.writeFileSync(path.join(seed, NOTES), "## 2026-12-01 — Earlier\n\n- An earlier change.\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "notes");
  git(seed, "push", "-q", "origin", "HEAD:main");
}

test("a landing without a release note stops before it waits for a check slot, and checks once it has one", async () => {
  const fixture = setup();
  const { root, origin, git, clone, commit } = fixture;
  try {
    publishNotes(fixture);
    const dir = clone("lander");
    commit(dir, "change.ts");
    const before = git(origin, "rev-parse", "main");

    const reports = [];
    const refused = await land({
      cwd: dir,
      remote: origin,
      report: (line) => reports.push(line),
      check: () => assert.fail("checked a tree without a release note"),
      waitSlot: () => assert.fail("waited for a check slot"),
    });

    assert.equal(refused.status, "release-notes-failed");
    assert.match(refused.reason, /docs\/release-notes\.d: add <YYYY-MM-DD>-<slug>\.md/);
    assert.match(reports.join("\n"), /release notes would fail check:changed/);
    assert.equal(git(origin, "rev-parse", "main"), before);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    assert.equal(readLandings(dir, git).at(-1).status, "release-notes-failed");

    fs.mkdirSync(path.join(dir, FRAGMENTS));
    fs.writeFileSync(
      path.join(dir, FRAGMENTS, "2026-12-06-change.md"),
      "## 2026-12-06 — Change\n\n- A change.\n",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "note");
    const landed = await land({ cwd: dir, remote: origin, check: () => true });
    assert.equal(landed.status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an edit to the compiled notes file stops before it waits", async () => {
  const fixture = setup();
  const { root, origin, git, clone } = fixture;
  try {
    publishNotes(fixture);
    const dir = clone("lander");
    fs.writeFileSync(
      path.join(dir, NOTES),
      "## 2026-12-06 — Change\n\n- A change.\n\n## 2026-12-01 — Earlier\n\n- An earlier change.\n",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "edited notes");

    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked an edited notes file"),
    });

    assert.equal(refused.status, "release-notes-failed");
    assert.match(refused.reason, /instead of editing this file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a repository whose main holds no release notes lands without one", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "change.ts");

    const landed = await land({ cwd: dir, remote: origin, check: () => true });

    assert.equal(landed.status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
