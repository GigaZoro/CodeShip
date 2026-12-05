const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { land } = require("./landing-turn.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");

// Stands in for the worktree's `vp fmt --list-different`: a file that holds "unformatted" is not formatted, and a
// "broken" file in the worktree makes the formatter fail without naming one.
function installFormatter(dir) {
  const install = path.join(dir, "node_modules", "vite-plus");
  fs.mkdirSync(path.join(install, "bin"), { recursive: true });
  fs.writeFileSync(path.join(install, "package.json"), JSON.stringify({ version: "1.0.0" }));
  fs.writeFileSync(
    path.join(install, "bin", "vp"),
    [
      'const fs = require("node:fs");',
      'if (fs.existsSync("broken")) process.exit(1);',
      "const files = process.argv.slice(2).filter((arg) => !arg.startsWith('--') && arg !== 'fmt');",
      'if (files.some((file) => fs.readFileSync(file, "utf8").includes("syntax error"))) process.exit(2);',
      'const bad = files.filter((file) => fs.readFileSync(file, "utf8").includes("unformatted"));',
      "for (const file of bad) console.log(file);",
      "process.exit(bad.length > 0 ? 1 : 0);",
    ].join("\n"),
  );
  fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), "node_modules/\nbroken\n");
}

test("a landing with an unformatted file stops before it waits for a checkout, and checks once it is formatted", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    installFormatter(dir);
    // As a conflict resolved by hand leaves it after `git rebase --continue`.
    fs.writeFileSync(path.join(dir, "resolved.ts"), "unformatted\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "resolved");
    const before = git(origin, "rev-parse", "main");

    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked an unformatted tree"),
      waitSlot: () => assert.fail("waited for a checkout"),
    });

    assert.equal(refused.status, "format-failed");
    assert.deepEqual(refused.files, ["resolved.ts"]);
    assert.equal(git(origin, "rev-parse", "main"), before);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    assert.equal(readLandings(dir, git).at(-1).status, "format-failed");

    fs.writeFileSync(path.join(dir, "resolved.ts"), "formatted\n");
    commit(dir, "other.txt");
    const landed = await land({ cwd: dir, remote: origin, check: () => true });
    assert.equal(landed.status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a landing with a partial install repairs it before the check, and a later batch that fails keeps what was found", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const dir = clone("lander");
    fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), "node_modules/\nbroken\n");
    // An interrupted install: the locked version's package.json without its binary.
    installFormatter(dir);
    fs.rmSync(path.join(dir, "node_modules", "vite-plus", "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "packages:\n\n  vite-plus@1.0.0:\n    resolution: {}\n",
    );
    fs.writeFileSync(path.join(dir, "a-resolved.ts"), "unformatted\n");
    // Enough files for a second batch, in which the formatter fails without naming one.
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(dir, `b-${100 + i}.ts`), "fine\n");
    fs.writeFileSync(path.join(dir, "z-syntax.ts"), "syntax error\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "resolved");
    const installer = path.join(root, "install.cjs");
    fs.writeFileSync(
      installer,
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        `(${installFormatter.toString()})(process.cwd());`,
      ].join("\n"),
    );

    const refused = await land({
      cwd: dir,
      remote: origin,
      installCommand: `"${process.execPath}" "${installer}"`,
      check: () => assert.fail("checked an unformatted tree"),
      waitSlot: () => assert.fail("waited for a checkout"),
    });

    assert.equal(refused.status, "format-failed");
    assert.deepEqual(refused.files, ["a-resolved.ts"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a worktree without an install gets none for the early check", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const dir = clone("lander");
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "packages:\n\n  vite-plus@1.0.0:\n    resolution: {}\n",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "locked");
    const installed = path.join(root, "installed");

    await land({
      cwd: dir,
      remote: origin,
      installCommand: `"${process.execPath}" -e "require('node:fs').writeFileSync(process.argv[1], '')" "${installed}"`,
      check: () => ({ ok: true }),
    });

    assert.equal(fs.existsSync(installed), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a formatter that fails without naming a file leaves the landing to check:changed", async () => {
  const { root, origin, clone, commit } = setup();
  try {
    const dir = clone("lander");
    installFormatter(dir);
    commit(dir, "change.txt");
    fs.writeFileSync(path.join(dir, "broken"), "");

    const landed = await land({ cwd: dir, remote: origin, check: () => true });

    assert.equal(landed.status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
