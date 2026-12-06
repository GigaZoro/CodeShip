const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  land,
  testing: { release, tryAcquire },
} = require("./landing-turn.cjs");
const { ELSEWHERE } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");

const MIGRATIONS_FILE = "apps/server/src/persistence/Migrations.ts";

/** Migrations.ts as the server writes it, for `[id, name]` pairs. */
function migrationsSource(migrations) {
  const variable = (id) => `Migration${String(id).padStart(4, "0")}`;
  const file = (id, name) => `${String(id).padStart(3, "0")}_${name}`;
  return [
    'import * as Effect from "effect/Effect";',
    "",
    ...migrations.map(
      ([id, name]) => `import ${variable(id)} from "./Migrations/${file(id, name)}.ts";`,
    ),
    "",
    "const migrationEntries = [",
    ...migrations.map(([id, name]) => `  [${id}, "${name}", ${variable(id)}],`),
    "] as const;",
    "",
    "export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);",
    "",
  ].join("\n");
}

/** A migration's test, named for it so git follows it by its content as it does a real one. */
const migrationTest = (name, before, id) =>
  [
    `describe("${name}", () => {`,
    `  it("adds ${name}", () => {});`,
    `  it("keeps what came before ${name}", () => {});`,
    `});`,
    `runMigrations({ toMigrationInclusive: ${before} });`,
    `runMigrations({ toMigrationInclusive: ${id} });`,
    "",
  ].join("\n");

/** Commits Migrations.ts listing `migrations`, with a file (and a test that runs up to it) for each of `added`. */
function commitMigrations(git, dir, migrations, added, message) {
  const folder = path.join(dir, "apps/server/src/persistence/Migrations");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(dir, MIGRATIONS_FILE), migrationsSource(migrations));
  for (const [id, name, before = id - 1] of added) {
    const file = `${String(id).padStart(3, "0")}_${name}`;
    fs.writeFileSync(path.join(folder, `${file}.ts`), `export default "${name}";\n`);
    fs.writeFileSync(path.join(folder, `${file}.test.ts`), migrationTest(name, before, id));
  }
  git(dir, "add", ".");
  git(dir, "commit", "-qm", message);
}

test("a lander whose new migrations took main's numbers renumbers them after main's last, one commit or several", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const single = clone("single");
    const several = clone("several");
    const earlier = clone("earlier");
    commitMigrations(
      git,
      earlier,
      [
        [1, "First"],
        [2, "Earlier"],
      ],
      [[2, "Earlier"]],
      "earlier",
    );
    git(earlier, "push", "-q", "origin", "HEAD:main");
    // Some migrations keep more tests beside the main one, as 055_OrchestrationV2 does.
    fs.mkdirSync(path.join(single, "apps/server/src/persistence/Migrations"), { recursive: true });
    fs.writeFileSync(
      path.join(single, "apps/server/src/persistence/Migrations/002_Single.events.test.ts"),
      migrationTest("SingleEvents", 1, 2),
    );
    commitMigrations(
      git,
      single,
      [
        [1, "First"],
        [2, "Single"],
      ],
      [[2, "Single"]],
      "single",
    );
    commitMigrations(
      git,
      several,
      [
        [1, "First"],
        [2, "Alpha"],
      ],
      [[2, "Alpha"]],
      "alpha",
    );
    commitMigrations(
      git,
      several,
      [
        [1, "First"],
        [2, "Alpha"],
        [3, "Beta"],
      ],
      [[3, "Beta", 2]],
      "beta",
    );
    // A later commit that changes a renumbered migration follows it to its new file.
    const alpha = path.join(several, "apps/server/src/persistence/Migrations/002_Alpha.ts");
    fs.writeFileSync(alpha, 'export default "Alpha, fixed";\n');
    git(several, "commit", "-qam", "fix alpha");

    const landRenumbered = async (dir) => {
      const reports = [];
      const result = await land({
        cwd: dir,
        remote: origin,
        check: () => assert.fail("checked before the relaunch"),
        report: (text) => reports.push(text),
      });
      assert.equal(result.status, "rebased");
      assert.equal(git(dir, "status", "--porcelain"), "");
      return reports;
    };
    const files = (dir) =>
      git(dir, "ls-files", "apps/server/src/persistence/Migrations")
        .split("\n")
        .map((file) => path.posix.basename(file));
    const read = (dir, file) =>
      fs.readFileSync(path.join(dir, "apps/server/src/persistence/Migrations", file), "utf8");

    // An ignored file beside the migration, such as a log, is not the branch's and stays put.
    fs.appendFileSync(path.join(single, ".git/info/exclude"), "*.log\n");
    const log = path.join(single, "apps/server/src/persistence/Migrations/002_Single.log");
    fs.writeFileSync(log, "local\n");
    assert.deepEqual(await landRenumbered(single), ["renumbered migration 2 -> 3"]);
    assert.equal(fs.readFileSync(log, "utf8"), "local\n");
    assert.equal(
      git(single, "show", `HEAD:${MIGRATIONS_FILE}`),
      migrationsSource([
        [1, "First"],
        [2, "Earlier"],
        [3, "Single"],
      ]).trim(),
    );
    assert.deepEqual(files(single), [
      "001_First.test.ts",
      "001_First.ts",
      "002_Earlier.test.ts",
      "002_Earlier.ts",
      "003_Single.events.test.ts",
      "003_Single.test.ts",
      "003_Single.ts",
    ]);
    assert.equal(read(single, "003_Single.test.ts"), migrationTest("Single", 1, 3));
    assert.equal(read(single, "003_Single.events.test.ts"), migrationTest("SingleEvents", 1, 3));
    git(single, "push", "-q", "origin", "HEAD:main");

    assert.deepEqual(await landRenumbered(several), [
      "renumbered migration 2 -> 4",
      "renumbered migration 3 -> 5",
    ]);
    assert.equal(
      git(several, "rev-list", "--count", `${git(origin, "rev-parse", "main")}..HEAD`),
      "3",
    );
    assert.equal(
      git(several, "show", `HEAD:${MIGRATIONS_FILE}`),
      migrationsSource([
        [1, "First"],
        [2, "Earlier"],
        [3, "Single"],
        [4, "Alpha"],
        [5, "Beta"],
      ]).trim(),
    );
    assert.deepEqual(files(several).slice(-4), [
      "004_Alpha.test.ts",
      "004_Alpha.ts",
      "005_Beta.test.ts",
      "005_Beta.ts",
    ]);
    assert.equal(read(several, "004_Alpha.ts"), 'export default "Alpha, fixed";\n');
    assert.equal(read(several, "005_Beta.test.ts"), migrationTest("Beta", 4, 5));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander whose migration conflict edits an existing entry, on either side, still stops on the conflict", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const editsOnBranch = clone("branch");
    const editsOnMain = clone("main");
    commitMigrations(
      git,
      editsOnBranch,
      [
        [1, "Renamed"],
        [2, "Mine"],
      ],
      [[2, "Mine"]],
      "mine",
    );
    commitMigrations(
      git,
      editsOnMain,
      [
        [1, "First"],
        [2, "Mine"],
      ],
      [[2, "Mine"]],
      "mine",
    );
    const mover = clone("mover");
    commitMigrations(
      git,
      mover,
      [
        [1, "First"],
        [2, "Main"],
      ],
      [[2, "Main"]],
      "main",
    );
    git(mover, "push", "-q", "origin", "HEAD:main");

    for (const [dir, mainMigrations] of [
      [editsOnBranch, null],
      [
        editsOnMain,
        [
          [1, "Retitled"],
          [2, "Main"],
          [3, "Later"],
        ],
      ],
    ]) {
      if (mainMigrations) {
        commitMigrations(git, mover, mainMigrations, [[3, "Later"]], "retitled");
        git(mover, "push", "-q", "origin", "HEAD:main");
      }
      const before = git(dir, "rev-parse", "HEAD");
      await assert.rejects(
        () => land({ cwd: dir, remote: origin, check: () => assert.fail("checked") }),
        (error) => error.landingStatus === "conflict",
      );
      assert.equal(git(dir, "rev-parse", "HEAD"), before);
      assert.equal(git(dir, "status", "--porcelain"), "");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander refuses to renumber a migration main already has by name, or one a later commit still changes", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    // A branch stacked on one that already landed carries that one's migration under the number it had before.
    const stacked = clone("stacked");
    commitMigrations(
      git,
      stacked,
      [
        [1, "First"],
        [2, "Shared"],
      ],
      [[2, "Shared"]],
      "shared",
    );
    // A later commit changes the test whose numbers the renumbering rewrites, and may name the old number again.
    const retested = clone("retested");
    commitMigrations(
      git,
      retested,
      [
        [1, "First"],
        [2, "Mine"],
      ],
      [[2, "Mine"]],
      "mine",
    );
    const test = path.join(retested, "apps/server/src/persistence/Migrations/002_Mine.test.ts");
    fs.writeFileSync(
      test,
      `runMigrations({ toMigrationInclusive: 2 });\n${fs.readFileSync(test, "utf8")}`,
    );
    git(retested, "commit", "-qam", "test mine again");
    // A later commit adds a test under the number the renumbering moved its migration from.
    const untested = clone("untested");
    commitMigrations(
      git,
      untested,
      [
        [1, "First"],
        [2, "Solo"],
      ],
      [[2, "Solo"]],
      "solo",
    );
    const soloTest = path.join(untested, "apps/server/src/persistence/Migrations/002_Solo.test.ts");
    const soloText = fs.readFileSync(soloTest, "utf8");
    git(untested, "rm", "-q", soloTest);
    git(untested, "commit", "-q", "--amend", "--no-edit");
    fs.writeFileSync(soloTest, soloText);
    git(untested, "add", soloTest);
    git(untested, "commit", "-qm", "test solo");
    const mover = clone("mover");
    commitMigrations(
      git,
      mover,
      [
        [1, "First"],
        [2, "Shared"],
        [3, "MainOnly"],
      ],
      [
        [2, "Shared"],
        [3, "MainOnly"],
      ],
      "main",
    );
    git(mover, "push", "-q", "origin", "HEAD:main");

    for (const dir of [stacked, retested, untested]) {
      const before = git(dir, "rev-parse", "HEAD");
      await assert.rejects(
        () => land({ cwd: dir, remote: origin, check: () => assert.fail("checked") }),
        (error) => error.landingStatus === "conflict",
      );
      assert.equal(git(dir, "rev-parse", "HEAD"), before);
      assert.equal(git(dir, "status", "--porcelain"), "");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Lands a branch that appends migration 2 while another lander holds the turn and main takes migration 2 itself.
 * `edit` changes the branch's Migrations.ts further, in the same commit. `stacked` puts a second commit on the branch
 * and has main take the first one before its own migration. `frees` gives up the turn once the wait looked at main.
 */
async function landQueuedBehindMigration({ edit = (text) => text, stacked, frees }) {
  const { root, origin, git, clone, commit } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const lander = clone("lander");
    const holder = clone("holder");
    const mover = clone("mover");
    const mine = [
      [1, "First"],
      [2, "Mine"],
    ];
    commitMigrations(git, lander, mine, [[2, "Mine"]], "mine");
    const registry = path.join(lander, MIGRATIONS_FILE);
    fs.writeFileSync(registry, edit(fs.readFileSync(registry, "utf8")));
    git(lander, "commit", "-qa", "--amend", "--no-edit", "--allow-empty");
    if (stacked) commit(lander, "feature.txt");
    const holding = tryAcquire({
      cwd: holder,
      remote: origin,
      runId: "holder",
      machine: ELSEWHERE,
    });
    let pushed = false;
    let looks = 0;
    return await land({
      cwd: lander,
      remote: origin,
      check: () => {
        if (!pushed) {
          pushed = true;
          const theirs = stacked
            ? [...mine, [3, "Theirs"]]
            : [
                [1, "First"],
                [2, "Theirs"],
              ];
          if (stacked) {
            // The first commit lands under another id, as a rebased parent branch does.
            commit(mover, "other.txt");
            commitMigrations(git, mover, mine, [[2, "Mine"]], "mine");
          }
          commitMigrations(git, mover, theirs, [theirs.at(-1)], "theirs");
          git(mover, "push", "-q", "origin", "HEAD:main");
        }
        return true;
      },
      // The wait's poll blocks the event loop while it runs git; a short pause would starve the conflict watch.
      pollMs: 2000,
      maxWaitMs: 180_000,
      conflictWatchMs: 100,
      onConflictLook: () => {
        if (frees && ++looks === 2) release({ cwd: holder, remote: origin }, holding);
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a queued lander ends its wait on a migration conflict its rebase cannot renumber", async () => {
  const result = await landQueuedBehindMigration({
    edit: (text) => text.replace('import * as Effect from "effect/Effect";', "// edited too"),
  });
  assert.equal(result.status, "conflict");
  assert.deepEqual(result.files, [MIGRATIONS_FILE]);
});

test("a queued lander keeps its place when its rebase can renumber, and lands", async () => {
  assert.equal((await landQueuedBehindMigration({ frees: true })).status, "landed");
});

test("a queued lander keeps its place when main took its parent's migration commit, and lands", async () => {
  const result = await landQueuedBehindMigration({ stacked: true, frees: true });
  assert.equal(result.status, "landed");
});
