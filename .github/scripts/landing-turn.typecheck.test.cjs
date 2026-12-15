const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { land, landRemote } = require("./landing-turn.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");

const TYPECHECKED = "typechecked.log";

// Stands in for the worktree's `vp`, whose `fmt` finds every file formatted. In `run --cache --filter <package>
// typecheck`, a package with a file that holds "type error" fails, and "hung up" kills the typecheck. It logs each
// package it was asked to typecheck.
function installTypechecker(dir, version = "1.0.0") {
  const install = path.join(dir, "node_modules", "vite-plus");
  fs.mkdirSync(path.join(install, "bin"), { recursive: true });
  fs.writeFileSync(path.join(install, "package.json"), JSON.stringify({ version }));
  fs.writeFileSync(
    path.join(install, "bin", "vp"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'if (process.argv[2] === "fmt") process.exit(0);',
      "const [run, cache, filter, name, task] = process.argv.slice(2);",
      'if (`${run} ${cache} ${filter} ${task}` !== "run --cache --filter typecheck") process.exit(9);',
      `fs.appendFileSync(${JSON.stringify(TYPECHECKED)}, name + "\\n");`,
      'const dir = fs.readdirSync("packages").map((each) => path.join("packages", each))',
      '  .find((each) => JSON.parse(fs.readFileSync(path.join(each, "package.json"), "utf8")).name === name);',
      "const sources = fs.readdirSync(dir, { recursive: true }).map((file) => path.join(dir, file));",
      'const holds = (text) => sources.some((file) => fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").includes(text));',
      'if (holds("hung up")) process.kill(process.pid, "SIGKILL");',
      'if (holds("type error")) { console.error(`${dir}: error TS2322`); process.exit(2); }',
    ].join("\n"),
  );
  fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), `node_modules/\n${TYPECHECKED}\n`);
}

const typechecked = (dir) => {
  const file = path.join(dir, TYPECHECKED);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};

/** A lander on a topic branch of a main with two workspace packages. */
function workspace() {
  const repo = setup();
  const { git, clone } = repo;
  const dir = clone("lander");
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  write("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
  for (const name of ["app", "other"]) {
    write(`packages/${name}/package.json`, JSON.stringify({ name: `@fixture/${name}` }));
    write(`packages/${name}/src/${name}.ts`, "export const value = 1;\n");
  }
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "workspace");
  git(dir, "push", "-q", "origin", "HEAD:main");
  git(dir, "fetch", "-q", "origin");
  git(dir, "switch", "-q", "-c", "cs/topic");
  installTypechecker(dir);
  const edit = (file, text) => {
    write(file, text);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", `edit ${file}`);
  };
  return { ...repo, dir, edit };
}

test("an edit made after a passing typecheck stops the landing before it waits for a checkout", async () => {
  const { root, origin, git, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", "export const value = 2;\n");
    // The pre-check the ship skill asks for, then one more edit it never saw.
    execFileSync(
      process.execPath,
      ["node_modules/vite-plus/bin/vp", "run", "--cache", "--filter", "@fixture/app", "typecheck"],
      { cwd: dir },
    );
    edit("packages/app/src/app.ts", 'export const value: number = "type error";\n');
    fs.rmSync(path.join(dir, TYPECHECKED));
    const before = git(origin, "rev-parse", "main");

    const reports = [];
    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked a tree whose typecheck fails"),
      waitSlot: () => assert.fail("waited for a checkout"),
      report: (line) => reports.push(line),
    });

    assert.equal(refused.status, "typecheck-failed");
    assert.deepEqual(refused.packages, ["@fixture/app"]);
    assert.equal(refused.head, git(dir, "rev-parse", "HEAD"));
    // Only the package the branch changes.
    assert.deepEqual(typechecked(dir), ["@fixture/app"]);
    assert.match(reports.join("\n"), /typecheck of @fixture\/app fails/);
    assert.equal(git(origin, "rev-parse", "main"), before);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    const record = readLandings(dir, git).at(-1);
    assert.equal(record.status, "typecheck-failed");
    assert.equal(record.failedStep, "typecheck");

    edit("packages/app/src/app.ts", "export const value: number = 3;\n");
    const landed = await land({ cwd: dir, remote: origin, check: () => true });
    assert.equal(landed.status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an offloaded landing typechecks here, since the host's worktree has nothing installed", async () => {
  const { root, git, dir, edit } = workspace();
  try {
    edit("packages/other/src/other.ts", 'export const value: number = "type error";\n');

    const refused = await landRemote({
      cwd: dir,
      hosts: "vps-box",
      remoteDir: "/opt/CodeShip",
      localHostname: "lander-host",
      probeHost: () => assert.fail("asked a landing host"),
      runRemote: () => assert.fail("offloaded a tree whose typecheck fails"),
    });

    assert.equal(refused.status, "typecheck-failed");
    assert.deepEqual(refused.packages, ["@fixture/other"]);
    assert.equal(git(dir, "ls-remote", "origin", "refs/heads/landing-staging/*"), "");
    assert.equal(readLandings(dir, git).at(-1).status, "typecheck-failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a branch that changes no package typechecks nothing", async () => {
  const { root, origin, dir, edit } = workspace();
  try {
    edit("docs/notes.md", "notes\n");

    const landed = await land({ cwd: dir, remote: origin, check: () => true });

    assert.equal(landed.status, "landed");
    assert.deepEqual(typechecked(dir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a worktree without the gate's vite-plus leaves the typecheck to check:changed", async () => {
  const { root, origin, git, dir, edit } = workspace();
  try {
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n\npackages:\n\n  vite-plus@2.0.0:\n    resolution: {integrity: sha512-x}\n",
    );
    git(dir, "add", "pnpm-lock.yaml");
    edit("packages/app/src/app.ts", 'export const value: number = "type error";\n');

    const reports = [];
    let checked = false;
    const landed = await land({
      cwd: dir,
      remote: origin,
      check: () => (checked = true),
      report: (line) => reports.push(line),
    });

    assert.equal(landed.status, "landed");
    assert.equal(checked, true);
    assert.deepEqual(typechecked(dir), []);
    assert.match(
      reports.join("\n"),
      /skipped the early typecheck, since vite-plus here is 1\.0\.0/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a typecheck that cannot finish leaves the landing to check:changed", POSIX_ONLY, async () => {
  const { root, origin, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", "// hung up\n");

    const reports = [];
    let checked = false;
    const landed = await land({
      cwd: dir,
      remote: origin,
      check: () => (checked = true),
      report: (line) => reports.push(line),
    });

    assert.equal(landed.status, "landed");
    assert.equal(checked, true);
    assert.match(reports.join("\n"), /early typecheck of @fixture\/app did not finish/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
