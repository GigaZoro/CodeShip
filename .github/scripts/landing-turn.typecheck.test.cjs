const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const {
  land,
  landRemote,
  testing: { acquireCheckoutSlot, sourceErrorScan, unansweredCause },
} = require("./landing-turn.cjs");
const { recordLandingPass } = require("./landing-record.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { readLandings } = require("./landing-turn.records.testkit.cjs");

const STEPS = "early-steps.log";

// The committed lockfile, which starts with the document that sets up pnpm itself, and pnpm's copy of what it installed.
const LOCKED = "---\npackageManagerDependencies: {}\n\n---\nlockfileVersion: '9.0'\n";
const INSTALLED = "lockfileVersion: '9.0'\n";

// The worktree's `vp`. A package typechecks with an error in its file holding "type error", none in a source file for
// "compiler missing", "build info unwritable" or "quoted error", is killed for "hung up", runs on for "takes long", and
// fixes a file holding "saved meanwhile" while it runs. It logs each package it typechecks and each install, which a
// landing must not run: release holds a worktree reinstalled after setup.
function installTypechecker(dir, version = "1.0.0") {
  const install = path.join(dir, "node_modules", "vite-plus");
  fs.mkdirSync(path.join(install, "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", ".pnpm"));
  fs.writeFileSync(path.join(dir, "node_modules", ".pnpm", "lock.yaml"), INSTALLED);
  fs.writeFileSync(path.join(install, "package.json"), JSON.stringify({ version }));
  fs.writeFileSync(
    path.join(install, "bin", "vp"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const args = process.argv.slice(2);",
      `const log = (line) => fs.appendFileSync(${JSON.stringify(STEPS)}, line + "\\n");`,
      'if (args[0] === "fmt") process.exit(0);',
      'if (args[0] === "i" || args[0] === "install") { log("install"); process.exit(0); }',
      "const [run, cache, filter, name, task] = args;",
      'if (`${run} ${cache} ${filter} ${task}` !== "run --cache --filter typecheck") process.exit(9);',
      "log(name);",
      'const dir = fs.readdirSync("packages").map((each) => path.join("packages", each))',
      '  .find((each) => JSON.parse(fs.readFileSync(path.join(each, "package.json"), "utf8")).name === name);',
      "const sources = fs.readdirSync(dir, { recursive: true }).map((file) => path.join(dir, file));",
      'const holds = (text) => sources.find((file) => fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").includes(text));',
      "for (const file of sources) {",
      '  if (fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").includes("saved meanwhile")) {',
      '    fs.writeFileSync(file, "export const value = 4;\\n");',
      "  }",
      "}",
      'if (holds("hung up")) process.kill(process.pid, "SIGKILL");',
      'if (holds("takes long")) setInterval(() => {}, 1000);',
      'else if (holds("compiler missing")) { console.error("Error: Cannot find module \'@effect/tsgo-linux-x64\'"); process.exit(1); }',
      'else if (holds("build info unwritable")) {',
      "  console.error(\"error TS5033: Could not write file 'tsconfig.tsbuildinfo': EACCES: permission denied.\");",
      "  process.exit(1);",
      "}",
      'else if (holds("quoted error")) {',
      "  console.log(`~/${dir}$ effect-tsgo tsrs --noEmit`);",
      "  console.log(\"error TS5033: Could not write file 'tsconfig.tsbuildinfo': EACCES: permission denied.\");",
      '  console.log(`${holds("quoted error")}:1:1 - warning TS377064: This code uses \\`console.log\\`.`);',
      "  console.log('\\n1 console.log(\"a.ts(1,14): error TS2322: quoted error\");\\n  ~~~~~~~~~~~\\n\\nFound 1 error.');",
      "  process.exit(1);",
      "}",
      'else if (holds("type error")) {',
      "  console.error(`${holds(\"type error\")}(1,14): error TS2322: Type 'string' is not assignable to type 'number'.`);",
      "  process.exit(2);",
      "}",
    ].join("\n"),
  );
  fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), `node_modules/\n${STEPS}\n`);
}

const steps = (dir) => {
  const file = path.join(dir, STEPS);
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
  write("pnpm-lock.yaml", LOCKED);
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

const BROKEN = 'export const value: number = "type error";\n';

test("an edit made after a passing typecheck stops the landing before it waits for a checkout", async () => {
  const { root, origin, git, dir, edit } = workspace();
  let holder = null;
  try {
    edit("packages/app/src/app.ts", "export const value = 2;\n");
    // The pre-check the ship skill asks for, then one more edit it never saw.
    execFileSync(
      process.execPath,
      ["node_modules/vite-plus/bin/vp", "run", "--cache", "--filter", "@fixture/app", "typecheck"],
      { cwd: dir },
    );
    edit("packages/app/src/app.ts", BROKEN);
    fs.rmSync(path.join(dir, STEPS));
    const before = git(origin, "rev-parse", "main");
    // Another landing holds the only checkout, so a landing that went to wait for one would.
    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });

    const reports = [];
    const refused = await land({
      cwd: dir,
      remote: origin,
      warmLimit: 1,
      check: () => assert.fail("checked a tree whose typecheck fails"),
      waitSlot: () => assert.fail("waited for a checkout"),
      report: (line) => reports.push(line),
    });

    assert.equal(refused.status, "typecheck-failed");
    assert.equal(refused.package, "@fixture/app");
    assert.equal(refused.head, git(dir, "rev-parse", "HEAD"));
    // Only the package the branch changes, and no install.
    assert.deepEqual(steps(dir), ["@fixture/app"]);
    assert.match(reports.join("\n"), /typecheck of @fixture\/app fails/);
    assert.equal(git(origin, "rev-parse", "main"), before);
    assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
    const record = readLandings(dir, git).at(-1);
    assert.equal(record.status, "typecheck-failed");
    assert.equal(record.failedStep, "typecheck");
    holder.release();
    holder = null;

    edit("packages/app/src/app.ts", "export const value: number = 3;\n");
    const landed = await land({ cwd: dir, remote: origin, check: () => true });
    assert.equal(landed.status, "landed");
  } finally {
    holder?.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rebase that breaks a package the branch changes stops the landing it relaunches", async () => {
  const { root, origin, git, clone, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", "export const value = 2;\n");
    const mover = clone("mover");
    fs.writeFileSync(path.join(mover, "packages/app/src/moved.ts"), BROKEN);
    git(mover, "add", ".");
    git(mover, "commit", "-qm", "main moves");
    git(mover, "push", "-q", "--no-verify", "origin", "HEAD:main");
    const options = {
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked a rebased tree whose typecheck fails"),
      waitSlot: () => assert.fail("waited for a checkout"),
    };

    const first = await land(options);
    assert.equal(first.status, "rebased");
    // The branch's own commit is not what queues.
    assert.deepEqual(steps(dir), []);
    const refused = await land({ ...options, rebased: { base: first.base, head: first.head } });

    assert.equal(refused.status, "typecheck-failed");
    assert.equal(refused.package, "@fixture/app");
    assert.equal(refused.head, first.head);
    assert.deepEqual(steps(dir), ["@fixture/app"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const offload = (dir) =>
  landRemote({
    cwd: dir,
    hosts: "vps-box",
    remoteDir: "/opt/CodeShip",
    localHostname: "lander-host",
    probeHost: () => assert.fail("asked a landing host"),
    runRemote: () => assert.fail("offloaded a tree whose typecheck fails"),
  });

test("an offloaded landing typechecks here, since the host's worktree has nothing installed", async () => {
  const { root, git, dir, edit } = workspace();
  try {
    edit("packages/other/src/other.ts", BROKEN);

    const refused = await offload(dir);

    assert.equal(refused.status, "typecheck-failed");
    assert.equal(refused.package, "@fixture/other");
    assert.deepEqual(steps(dir), ["@fixture/other"]);
    assert.equal(git(dir, "ls-remote", "origin", "refs/heads/landing-staging/*"), "");
    assert.equal(readLandings(dir, git).at(-1).status, "typecheck-failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an offloaded landing finds what changed against main fetched now, with no tracking ref", async () => {
  const { root, git, dir, edit } = workspace();
  try {
    edit("packages/other/src/other.ts", BROKEN);
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");

    const refused = await offload(dir);

    assert.equal(refused.status, "typecheck-failed");
    assert.equal(refused.package, "@fixture/other");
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
    assert.deepEqual(steps(dir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a tree whose check already passed against this main is not typechecked again", async () => {
  const { root, origin, git, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", BROKEN);
    const gitDir = path.resolve(dir, git(dir, "rev-parse", "--git-common-dir"));
    recordLandingPass(
      () => gitDir,
      git(dir, "rev-parse", "HEAD^{tree}"),
      git(origin, "rev-parse", "main"),
    );

    const landed = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked a tree whose check already passed"),
    });

    assert.equal(landed.status, "landed");
    assert.deepEqual(steps(dir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rebase that brings a lockfile this worktree has not installed leaves the typecheck to check:changed", async () => {
  const { root, origin, git, clone, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", "export const value = 2;\n");
    // Main adds a dependency and code that needs it, which only a fresh install has.
    const mover = clone("mover");
    fs.writeFileSync(path.join(mover, "pnpm-lock.yaml"), `${LOCKED}\npackages: {}\n`);
    fs.writeFileSync(path.join(mover, "packages/app/src/needs.ts"), BROKEN);
    git(mover, "add", ".");
    git(mover, "commit", "-qm", "main adds a dependency");
    git(mover, "push", "-q", "--no-verify", "origin", "HEAD:main");
    const reports = [];
    let checked = false;
    const options = {
      cwd: dir,
      remote: origin,
      check: () => (checked = true),
      report: (line) => reports.push(line),
    };

    const first = await land(options);
    assert.equal(first.status, "rebased");
    const landed = await land({ ...options, rebased: { base: first.base, head: first.head } });

    assert.equal(landed.status, "landed");
    assert.equal(checked, true);
    assert.deepEqual(steps(dir), []);
    assert.match(reports.join("\n"), /install is not the one the pnpm-lock\.yaml of \w+ describes/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a branch whose lockfile this worktree has not installed leaves the typecheck to check:changed", async () => {
  const { root, origin, dir, edit } = workspace();
  try {
    // As a rebase onto main made by hand, with no install after it.
    edit("pnpm-lock.yaml", `${LOCKED}\npackages: {}\n`);
    edit("packages/app/src/app.ts", BROKEN);
    let checked = false;

    const landed = await land({ cwd: dir, remote: origin, check: () => (checked = true) });

    assert.equal(landed.status, "landed");
    assert.equal(checked, true);
    assert.deepEqual(steps(dir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an edit saved while the early typecheck runs stops the landing, so a fix it read cannot pass a broken commit", async () => {
  const { root, origin, git, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", `// saved meanwhile\n${BROKEN}`);
    const before = git(origin, "rev-parse", "main");

    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked a commit whose typecheck read another tree"),
      waitSlot: () => assert.fail("waited for a checkout"),
    });
    assert.equal(refused.status, "uncommitted");
    assert.match(refused.files.join("\n"), /M packages\/app\/src\/app\.ts$/);
    assert.equal(git(origin, "rev-parse", "main"), before);

    git(dir, "restore", ".");
    const offloaded = await offload(dir);
    assert.equal(offloaded.status, "uncommitted");
    assert.deepEqual(steps(dir), ["@fixture/app", "@fixture/app"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a manifest edit saved while the landing fetches main stops it, though the typecheck then finds no package", async () => {
  const { root, origin, git, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", BROKEN);
    // Saved as the fetch writes its ref: the workspace the typecheck then reads holds no package the branch changes.
    const hook = path.join(dir, ".git", "hooks", "reference-transaction");
    fs.writeFileSync(
      hook,
      [
        "#!/bin/sh",
        '[ "$1" = committed ] || exit 0',
        'grep -q " refs/worktree/landing-turn/" || exit 0',
        "grep -q packages/ pnpm-workspace.yaml || exit 0",
        `printf 'packages:\n  - "elsewhere/*"\n' > pnpm-workspace.yaml`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const before = git(origin, "rev-parse", "main");

    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked a commit whose typecheck read another workspace"),
      waitSlot: () => assert.fail("waited for a checkout"),
    });

    assert.equal(refused.status, "uncommitted");
    assert.match(refused.files.join("\n"), /M pnpm-workspace\.yaml$/);
    assert.deepEqual(steps(dir), []);
    assert.equal(git(origin, "rev-parse", "main"), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an untracked file git is set not to show still stops the landing, since a check reads it and the push does not", async () => {
  const { root, origin, git, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", 'export { value } from "./helper";\n');
    git(dir, "config", "status.showUntrackedFiles", "no");
    fs.writeFileSync(
      path.join(dir, "packages", "app", "src", "helper.ts"),
      "export const value = 1;\n",
    );

    const refused = await land({
      cwd: dir,
      remote: origin,
      check: () => assert.fail("checked a tree with a file the push leaves out"),
      waitSlot: () => assert.fail("waited for a checkout"),
    });

    assert.equal(refused.status, "uncommitted");
    assert.match(refused.files.join("\n"), /\?\? packages\/app\/src\/helper\.ts$/);
    assert.deepEqual(steps(dir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const [marker, as] of [
  ["compiler missing", "an install that lacks the compiler"],
  ["build info unwritable", "a build info file it cannot write"],
  [
    "quoted error",
    "a build info file it cannot write beside a warning whose source line quotes an error",
  ],
]) {
  test(`a typecheck that fails with no error in a source file, as ${as}, leaves the landing to check:changed`, async () => {
    const { root, origin, dir, edit } = workspace();
    try {
      edit("packages/app/src/app.ts", `// ${marker}\nexport const value = 2;\n`);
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
      assert.deepEqual(steps(dir), ["@fixture/app"]);
      assert.match(
        reports.join("\n"),
        /@fixture\/app gave no answer \(exit code 1 with no error in a source file\)/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a shallow clone that lacks the commit main and the branch share still offloads, with the drift check", async () => {
  const { root, git, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", BROKEN);
    // The branch's own commit stands in for the clone's depth: what it shares with main is beyond it.
    fs.writeFileSync(path.join(dir, ".git", "shallow"), `${git(dir, "rev-parse", "HEAD")}\n`);
    let asked = false;

    const refused = await landRemote({
      cwd: dir,
      hosts: "vps-box",
      remoteDir: "/opt/CodeShip",
      localHostname: "lander-host",
      probeHost: async ({ host }) => ((asked = true), { host, ok: false, reason: "no host here" }),
      runRemote: () => assert.fail("offloaded to a host this test has not got"),
    });

    assert.equal(refused.status, "remote-refused");
    assert.equal(asked, true);
    assert.deepEqual(steps(dir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the early typecheck has one time limit for all its packages", async () => {
  const { root, origin, dir, edit } = workspace();
  try {
    edit("packages/app/src/app.ts", "// takes long\n");
    edit("packages/other/src/other.ts", BROKEN);
    const reports = [];
    let checked = false;

    const landed = await land({
      cwd: dir,
      remote: origin,
      earlyTypecheckMs: 500,
      check: () => (checked = true),
      report: (line) => reports.push(line),
    });

    assert.equal(landed.status, "landed");
    assert.equal(checked, true);
    // The package after the one that used the time up is left to check:changed. The first may be stopped before it logs.
    assert.equal(steps(dir).includes("@fixture/other"), false);
    assert.match(reports.join("\n"), /typecheck of @fixture\/app gave no answer \(it ran out of/);
    assert.match(reports.join("\n"), /ran out of time before @fixture\/other/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rebase while waiting for a checkout typechecks the rebased commit before any check", async () => {
  const { root, origin, git, clone, dir, edit } = workspace();
  let holder = null;
  try {
    edit("packages/app/src/app.ts", "export const value = 2;\n");
    const branchTip = git(dir, "rev-parse", "HEAD");
    const mover = clone("mover");
    holder = await acquireCheckoutSlot({ cwd: dir, role: "preWait", warmLimit: 1 });

    const refused = await land({
      cwd: dir,
      remote: origin,
      warmLimit: 1,
      waitSlot: async () => {
        if (!holder) return;
        // Main moves while this landing waits, in a way that breaks the package the branch changes.
        fs.writeFileSync(path.join(mover, "packages/app/src/moved.ts"), BROKEN);
        git(mover, "add", ".");
        git(mover, "commit", "-qm", "main moves");
        git(mover, "push", "-q", "--no-verify", "origin", "HEAD:main");
        holder.release();
        holder = null;
      },
      check: () => assert.fail("checked a rebased tree whose typecheck fails"),
    });

    assert.equal(refused.status, "typecheck-failed");
    assert.equal(refused.package, "@fixture/app");
    assert.equal(refused.head, git(dir, "rev-parse", "HEAD"));
    assert.notEqual(refused.head, branchTip);
    // The branch's own commit before the wait, then the rebased one.
    assert.deepEqual(steps(dir), ["@fixture/app", "@fixture/app"]);
  } finally {
    holder?.release();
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
    edit("packages/app/src/app.ts", BROKEN);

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
    assert.deepEqual(steps(dir), []);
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
    assert.match(reports.join("\n"), /early typecheck of @fixture\/app gave no answer/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("only a typecheck that ran to an error in a source file, or passed, answers for the commit", () => {
  // Whatever exit code Windows gave a process tree the time limit stopped.
  assert.match(
    unansweredCause({ code: 1, signal: null, stopped: true, sourceError: true }),
    /ran out of the early typecheck's time/,
  );
  assert.equal(
    unansweredCause({ code: null, signal: "SIGKILL", stopped: false, sourceError: false }),
    "stopped by SIGKILL",
  );
  assert.equal(
    unansweredCause({ code: 1, signal: null, stopped: false, sourceError: false }),
    "exit code 1 with no error in a source file",
  );
  assert.equal(unansweredCause({ code: 2, signal: null, stopped: false, sourceError: true }), null);
  assert.equal(
    unansweredCause({ code: 0, signal: null, stopped: false, sourceError: false }),
    null,
  );
});

test("an error counts against the commit only where the compiler places it in a source file", () => {
  const found = (...chunks) => {
    const scan = sourceErrorScan();
    return chunks.some((chunk) => scan(chunk));
  };
  const red = (text) => `\u001b[91m${text}\u001b[0m`;

  assert.equal(
    found("src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n"),
    true,
  );
  // tsgo with --pretty, and `astro check`, which renames the code after the source that reported it.
  assert.equal(
    found(
      `\u001b[96msrc/a.ts\u001b[0m:\u001b[93m1\u001b[0m:\u001b[93m14\u001b[0m - ${red("error")} TS2322: x\n`,
    ),
    true,
  );
  assert.equal(found(`src/pages/index.astro:3:7 - ${red("error")} ts(2322): x\n`), true);
  assert.equal(found(`src/pages/index.astro:3:7 - ${red("error")} astro(4000): x\n`), true);
  // Split between chunks, inside a colour code too.
  assert.equal(found("src/a.ts:1:14 - \u001b[9", "1merror\u001b[0m TS2322: x\n"), true);
  assert.equal(found("src/a.ts(1,", "14): error TS2322: x\n"), true);

  assert.equal(
    found(
      "error TS5033: Could not write file 'tsconfig.tsbuildinfo': EACCES: permission denied.\n",
    ),
    false,
  );
  assert.equal(found("Error: Cannot find module '@effect/tsgo-linux-x64'\n"), false);
  // As `vp run` prints a warning: the source line it quotes, numbered or indented, reports nothing.
  const quoted =
    "error TS5033: Could not write file 'tsconfig.tsbuildinfo': Is a directory (os error 21).\n" +
    "src/a.ts:2:1 - warning TS377064: This code uses `console.log`. effect(globalConsole)\n\n" +
    '2 console.log("a.ts(1,14): error TS2322: x");\n  ~~~~~~~~~~~\n\nFound 1 error.\n';
  assert.equal(found(quoted), false);
  assert.equal(found(quoted.replace("2 console", "\u001b[7m2\u001b[0m console")), false);
  assert.equal(found(' 9 const at = "src/a.ts:1:14 - error TS2322";\n'), false);
  // Even where a chunk starts inside the quoted line.
  assert.equal(found('2 console.log("', 'a.ts(1,14): error TS2322: x");\n'), false);
  assert.equal(
    found(`2 console.log("${"x".repeat(300)}`, 'a.ts(1,14): error TS2322: x");\n'),
    false,
  );
});
