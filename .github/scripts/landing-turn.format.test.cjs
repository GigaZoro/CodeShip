const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { land, landRemote } = require("./landing-turn.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");

// Stands in for the worktree's `vp fmt --list-different`: a file that holds "unformatted" is not formatted, and a
// "broken" file in the worktree makes the formatter fail without naming one, and "hung up" content kills it.
function installFormatter(dir) {
  const install = path.join(dir, "node_modules", "vite-plus");
  fs.mkdirSync(path.join(install, "bin"), { recursive: true });
  fs.writeFileSync(path.join(install, "package.json"), JSON.stringify({ version: "1.0.0" }));
  fs.writeFileSync(
    path.join(install, "bin", "vp"),
    [
      'const fs = require("node:fs");',
      'if (fs.existsSync("broken")) process.exit(3);',
      "const files = process.argv.slice(2).filter((arg) => !arg.startsWith('--') && arg !== 'fmt');",
      'const holds = (text) => files.some((file) => fs.readFileSync(file, "utf8").includes(text));',
      'if (holds("hung up")) process.kill(process.pid, "SIGKILL");',
      'if (holds("syntax error")) process.exit(2);',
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

test("land repairs a locked formatter that cannot load its entrypoint before it queues", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const dir = clone("lander");
    installFormatter(dir);
    const bin = path.join(dir, "node_modules/vite-plus/bin/vp");
    const backup = path.join(root, "formatter");
    fs.copyFileSync(bin, backup);
    fs.writeFileSync(bin, 'require("../dist/bin.js");');
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "packages:\n  vite-plus@1.0.0:\n");
    fs.writeFileSync(path.join(dir, "resolved.ts"), "unformatted\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "resolved");

    const installer = path.join(root, "install.cjs");
    fs.writeFileSync(
      installer,
      'require("node:fs").copyFileSync(process.argv[2], process.argv[3]);',
    );
    const result = await land({
      cwd: dir,
      remote: origin,
      formatInstallCommand: `"${process.execPath}" "${installer}" "${backup}" "${bin}"`,
      check: () => assert.fail("checked an unformatted tree"),
      waitSlot: () => assert.fail("waited for a checkout"),
    });
    assert.equal(result.status, "format-failed");
    assert.deepEqual(result.files, ["resolved.ts"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("land leaves a worktree without dependencies and an SSH worktree to the gate", async () => {
  const { root, origin, git, clone } = setup();
  try {
    for (const local of [true, false]) {
      const dir = clone(local ? "empty-install" : "ssh-worktree");
      if (!local) {
        installFormatter(dir);
        fs.rmSync(path.join(dir, "node_modules/vite-plus/bin/vp"));
      }
      fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "packages:\n  vite-plus@1.0.0:\n");
      fs.writeFileSync(path.join(dir, "change.ts"), String(local));
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "change");
      const marker = path.join(root, "unexpected-install");
      const installer = path.join(root, "install.cjs");
      fs.writeFileSync(installer, 'require("node:fs").writeFileSync(process.argv[2], "");');
      const result = await land({
        cwd: dir,
        remote: origin,
        allowFormatRepair: local,
        formatInstallCommand: `"${process.execPath}" "${installer}" "${marker}"`,
        check: () => true,
      });
      assert.equal(result.status, "landed");
      assert.equal(fs.existsSync(marker), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a later batch that fails keeps what an earlier one found", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const dir = clone("lander");
    fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), "node_modules/\nbroken\n");
    installFormatter(dir);
    fs.writeFileSync(path.join(dir, "a-resolved.ts"), "unformatted\n");
    // Enough files for a second batch, in which the formatter fails without naming one.
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(dir, `b-${100 + i}.ts`), "fine\n");
    fs.writeFileSync(path.join(dir, "z-syntax.ts"), "syntax error\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "resolved");

    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked an unformatted tree"),
      waitSlot: () => assert.fail("waited for a checkout"),
    });

    assert.equal(refused.status, "format-failed");
    assert.deepEqual(refused.files, ["a-resolved.ts"]);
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

    const reports = [];
    const report = (line) => reports.push(line);
    const landed = await land({ cwd: dir, remote: origin, check: () => true, report });

    assert.equal(landed.status, "landed");
    assert.match(reports.join("\n"), /did not run on 1 files \(exit code 3\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a formatter that is killed runs no further batch", POSIX_ONLY, async () => {
  const { root, origin, git, clone } = setup();
  try {
    const dir = clone("lander");
    installFormatter(dir);
    fs.writeFileSync(path.join(dir, "a-hung.ts"), "hung up\n");
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(dir, `b-${100 + i}.ts`), "fine\n");
    fs.writeFileSync(path.join(dir, "z-resolved.ts"), "unformatted\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "resolved");

    const landed = await land({ cwd: dir, remote: origin, check: () => true });

    assert.equal(landed.status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a symlink replaced by an unformatted file is checked", POSIX_ONLY, async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    commit(dir, "target.ts");
    fs.symlinkSync("target.ts", path.join(dir, "linked.ts"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "link");
    git(dir, "push", "-q", "origin", "HEAD:main");
    git(dir, "fetch", "-q", "origin");
    installFormatter(dir);
    fs.rmSync(path.join(dir, "linked.ts"));
    fs.writeFileSync(path.join(dir, "linked.ts"), "unformatted\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "unlinked");

    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked an unformatted tree"),
    });

    assert.equal(refused.status, "format-failed");
    assert.deepEqual(refused.files, ["linked.ts"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an offloaded landing leaves the format to the host, which checks after it rebases", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const dir = clone("lander");
    git(dir, "switch", "-q", "-c", "cs/offloaded");
    installFormatter(dir);
    commit(dir, "change.txt");
    fs.writeFileSync(path.join(dir, "resolved.ts"), "unformatted\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "resolved");

    let ran = false;
    await landRemote({
      cwd: dir,
      hosts: "vps-box",
      remoteDir: "/opt/CodeShip",
      localHostname: "lander-host",
      probeHost: async ({ host, remoteDir: found }) => ({ host, dir: found, ok: true }),
      runRemote: async () => ((ran = true), { code: 0, result: { status: "check-failed" } }),
    });

    assert.equal(ran, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
