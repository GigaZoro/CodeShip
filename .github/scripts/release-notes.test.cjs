const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { isWindowsHost } = require("../../packages/shared/src/testing/hostPlatform.ts");
const { compileReleaseNotes } = require("./release-notes.cjs");

// The fixtures' git init and git config must not reach the checkout whose hook exported GIT_DIR.
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];

const entry = (date, title) => `## ${date} — ${title}\n\n- ${title}.`;
const notes = (...entries) => `${entries.join("\n\n")}\n`;
const shipped = entry("2026-11-18", "Shipped");
const older = entry("2026-11-04", "Older");
const mine = entry("2026-11-19", "Mine");
const theirs = entry("2026-11-19", "Theirs");

// A checkout that holds only the script, with git cut off from this machine's config, hooks and attributes.
const withRepo = (run) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "release-notes-")));
  try {
    fs.mkdirSync(path.join(root, ".github/scripts"), { recursive: true });
    for (const script of ["release-notes.cjs", "git-history.cjs"]) {
      fs.copyFileSync(path.join(__dirname, script), path.join(root, ".github/scripts", script));
    }
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    const repo = {
      root,
      git,
      write,
      read: (file) => fs.readFileSync(path.join(root, file), "utf8"),
      remove: (file) => fs.rmSync(path.join(root, file)),
      fragments: () =>
        fs.existsSync(path.join(root, "docs/release-notes.d"))
          ? fs.readdirSync(path.join(root, "docs/release-notes.d")).toSorted()
          : [],
      fragment: (name, text) => write(`docs/release-notes.d/${name}.md`, `${text}\n`),
      commit: () => {
        git("add", "-A");
        git("commit", "-q", "--allow-empty", "-m", "fixture");
      },
      run: (...args) =>
        spawnSync(process.execPath, [".github/scripts/release-notes.cjs", ...args], {
          cwd: root,
          env,
          encoding: "utf8",
        }),
      compiled: () => compileReleaseNotes(root),
    };
    git("init", "-q", "-b", "main");
    run(repo);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const passes = (repo, ...args) => {
  const result = repo.run("check", ...args);
  assert.equal(result.status, 0, result.stderr);
};
const fails = (repo, message, ...args) => {
  const result = repo.run("check", ...args);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, message);
};

test("compiles fragments among the file's entries by date, in the format entries had", () => {
  withRepo((repo) => {
    repo.write("docs/release-notes.md", notes(shipped, older));
    const between = entry("2026-11-10", "Between");
    // A fragment's line endings and blank lines around its entry do not reach the compiled file.
    repo.write(
      "docs/release-notes.d/2026-11-10-between.md",
      `\r\n${between.replace(/\n/g, "\r\n")}\r\n\r\n\r\n`,
    );
    repo.fragment("2026-11-18-same-day", entry("2026-11-18", "Same day"));
    repo.fragment("2026-11-19-b-theirs", theirs);
    repo.fragment("2026-11-19-a-mine", `${mine}\n- And more,\n  on two lines.`);
    repo.write("docs/release-notes.d/.DS_Store", "not a fragment");
    assert.equal(
      repo.compiled(),
      `## 2026-11-19 — Mine

- Mine.
- And more,
  on two lines.

## 2026-11-19 — Theirs

- Theirs.

## 2026-11-18 — Same day

- Same day.

## 2026-11-18 — Shipped

- Shipped.

## 2026-11-10 — Between

- Between.

## 2026-11-04 — Older

- Older.
`,
    );
  });
});

test("rejects a fragment that is not one dated entry under its date, with a unique title", () => {
  for (const [file, text, message] of [
    ["2026-11-19.md", mine, /name a fragment <YYYY-MM-DD>-<slug>\.md/],
    ["2026-11-19-Mine.md", mine, /name a fragment/],
    ["2026-11-19-mine.txt", mine, /name a fragment/],
    ["2026-11-18-mine.md", mine, /date its entry 2026-11-18/],
    ["2026-11-19-mine.md", `${mine}\n\n${theirs}`, /one entry/],
    ["2026-11-19-mine.md", "## 2026-11-19 — Mine", /each entry needs/],
    ["2026-11-19-mine.md", `# Notes\n\n${mine}`, /each entry needs/],
    ["2026-11-19-mine.md", "", /one entry/],
    ["2026-02-30-mine.md", entry("2026-02-30", "Mine"), /invalid date/],
    ["2026-11-18-again.md", shipped, /unique dated title/],
  ]) {
    withRepo((repo) => {
      repo.write("docs/release-notes.md", notes(shipped));
      repo.write(`docs/release-notes.d/${file}`, `${text}\n`);
      fails(repo, message);
    });
  }
});

test("rejects a notes file that is out of order, repeats a title, or leaves no entry", () => {
  for (const [text, message] of [
    [notes(older, shipped), /newest entries first/],
    [notes(shipped, shipped), /unique dated title/],
    ["# Notes\n- Changed.\n", /each entry needs/],
    ["", /dated summary/],
  ]) {
    withRepo((repo) => {
      repo.write("docs/release-notes.md", text);
      fails(repo, message);
    });
  }
});

test("a push to main needs its own fragment, and keeps every entry main holds", () => {
  withRepo((repo) => {
    repo.write("docs/release-notes.md", notes(shipped, older));
    repo.fragment("2026-11-19-theirs", theirs);
    repo.commit();
    fails(repo, /docs\/release-notes\.d: add <YYYY-MM-DD>-<slug>\.md/, "HEAD");

    repo.fragment("2026-11-19-mine", mine);
    passes(repo, "HEAD");
    assert.equal(repo.run("render", "HEAD").stdout, `${mine}\n`);
    fails(repo, /unable|ambiguous|Needed a single revision|bad revision/i, "missing-base");
    repo.commit();
    passes(repo, "HEAD~1", "HEAD");
    fails(repo, /add <YYYY-MM-DD>-<slug>\.md/, "HEAD", "HEAD");
    // With nothing added, a release shows the latest entry.
    assert.equal(repo.run("render", "HEAD").stdout, `${mine}\n`);

    // Entries main holds stay word for word, in the file or in a fragment.
    repo.fragment("2026-11-20-next", entry("2026-11-20", "Next"));
    repo.fragment("2026-11-19-theirs", theirs.replace("- Theirs.", "- Reworded."));
    fails(repo, /preserve existing entries/, "HEAD");
    repo.remove("docs/release-notes.d/2026-11-19-theirs.md");
    fails(repo, /preserve existing entries/, "HEAD");
    repo.fragment("2026-11-19-theirs", theirs);
    repo.write("docs/release-notes.md", notes(shipped));
    fails(repo, /preserve existing entries/, "HEAD");
  });
});

// Symlinks need privileges on Windows.
test(
  "a commit's fragments are the files a checkout of it reads: no nested file or link",
  { skip: isWindowsHost },
  () => {
    withRepo((repo) => {
      repo.write("docs/release-notes.md", notes(shipped));
      repo.commit();
      repo.fragment("2026-11-19-mine", mine);
      repo.write("docs/release-notes.d/archive/notes.txt", "Not a fragment.\n");
      fs.symlinkSync("2026-11-19-mine.md", path.join(repo.root, "docs/release-notes.d/linked.md"));
      repo.commit();

      passes(repo, "HEAD~1");
      passes(repo, "HEAD~1", "HEAD");
    });
  },
);

test("a shipment cannot edit the shared file, with or without a fragment of its own", () => {
  withRepo((repo) => {
    repo.write("docs/release-notes.md", notes(shipped));
    repo.commit();
    repo.write("docs/release-notes.md", notes(mine, shipped));
    fails(repo, /add a fragment .* instead of editing this file/, "HEAD");
    repo.fragment("2026-11-19-theirs", theirs);
    fails(repo, /instead of editing this file/, "HEAD");
    // Moving an entry out of the file into a fragment edits the file too.
    repo.write("docs/release-notes.md", "");
    repo.remove("docs/release-notes.d/2026-11-19-theirs.md");
    repo.fragment("2026-11-18-shipped", shipped);
    repo.fragment("2026-11-19-mine", mine);
    fails(repo, /instead of editing this file/, "HEAD");
  });
});

test("compile folds the fragments a ref holds into the file, which a shipment may then push", () => {
  withRepo((repo) => {
    repo.write("docs/release-notes.md", notes(shipped));
    repo.fragment("2026-11-19-theirs", theirs);
    repo.fragment("2026-11-10-between", entry("2026-11-10", "Between"));
    repo.commit();
    const before = repo.compiled();
    repo.fragment("2026-11-20-mine", entry("2026-11-20", "Mine"));
    const everything = repo.compiled();

    const compiled = repo.run("compile", "HEAD");
    assert.equal(compiled.status, 0, compiled.stderr);
    // Only what the ref holds moves; the shipment's own fragment stays for the check to find.
    assert.deepEqual(repo.fragments(), ["2026-11-20-mine.md"]);
    assert.equal(repo.read("docs/release-notes.md"), before);
    assert.equal(repo.compiled(), everything);
    passes(repo, "HEAD");

    repo.remove("docs/release-notes.d/2026-11-20-mine.md");
    fails(repo, /add <YYYY-MM-DD>-<slug>\.md/, "HEAD");
    // With nothing left to fold, nothing changes.
    repo.commit();
    assert.equal(repo.run("compile", "HEAD").status, 0);
    assert.equal(repo.git("status", "--porcelain"), "");
    assert.equal(repo.run("compile").status, 1);
  });
});

test("two branches that each add a fragment merge and rebase without a conflict", () => {
  withRepo((repo) => {
    repo.write("docs/release-notes.md", notes(shipped));
    repo.commit();
    for (const [branch, text] of [
      ["mine", mine],
      ["theirs", theirs],
    ]) {
      repo.git("switch", "-q", "-c", branch, "main");
      repo.fragment(`2026-11-19-${branch}`, text);
      repo.commit();
      passes(repo, "main", "HEAD");
    }
    // The first lands as it is; the second rebases onto it, as a landing does, and needs nothing more.
    repo.git("switch", "-q", "main");
    repo.git("merge", "-q", "--ff-only", "mine");
    repo.git("switch", "-q", "-c", "merged", "theirs");
    repo.git("merge", "-q", "--no-edit", "main");
    assert.equal(repo.compiled(), notes(mine, theirs, shipped));
    passes(repo, "main", "HEAD");
    repo.git("switch", "-q", "theirs");
    repo.git("rebase", "-q", "main");
    assert.equal(repo.compiled(), notes(mine, theirs, shipped));
    passes(repo, "main", "HEAD");
  });
});

test("reads notes past Node's 1 MiB default from a commit", () => {
  withRepo((repo) => {
    const history = Array.from({ length: 3000 }, (_, index) =>
      entry("2026-11-04", `Earlier change ${index} ${"x".repeat(200)}`),
    );
    repo.write("docs/release-notes.md", notes(...history));
    repo.fragment("2026-11-19-theirs", `${theirs}\n- ${"y".repeat(1_100_000)}`);
    repo.commit();
    repo.fragment("2026-11-19-mine", mine);
    repo.commit();
    passes(repo, "HEAD~1", "HEAD");
    assert.equal(repo.run("render", "HEAD~1", "HEAD").stdout, `${mine}\n`);
  });
});
