const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const {
  testing: { withPrivateCheckout },
} = require("./landing-turn.cjs");
const { checkoutFixture } = require("./landing-turn.repo.testkit.cjs");

test("a second check reuses the kept checkout's node_modules, even under a non-English locale, and nothing else", async () => {
  const { root, git, dir, first, second } = checkoutFixture();
  const savedLocale = {
    LC_ALL: process.env.LC_ALL,
    LANG: process.env.LANG,
    LANGUAGE: process.env.LANGUAGE,
  };
  try {
    const used = await withPrivateCheckout({ cwd: dir, commit: first }, (directory) => {
      for (const file of [
        "node_modules/.vite/task-cache/marker",
        "kept/node_modules/marker",
        "gone/node_modules/marker",
        "stray.txt",
        "build/out.js",
        "kept/app.tsbuildinfo",
        // Sorts first in git's listing; trimmed, it would name the tracked base.txt.
        " base.txt",
      ]) {
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), "");
      }
      fs.writeFileSync(path.join(directory, "base.txt"), "edited\n");
      return directory;
    });

    // A non-English host locale must not change which leftovers the reset finds.
    process.env.LC_ALL = "uk_UA.UTF-8";
    process.env.LANG = "uk_UA.UTF-8";
    process.env.LANGUAGE = "uk:de";
    await withPrivateCheckout({ cwd: dir, commit: second }, (directory) => {
      assert.equal(directory, used);
      assert.equal(git(directory, "rev-parse", "HEAD"), second);
      assert.equal(fs.readFileSync(path.join(directory, "base.txt"), "utf8"), "base\n");
      // The package the second commit removed takes its node_modules with it.
      assert.equal(fs.existsSync(path.join(directory, "gone")), false);
      assert.deepEqual(git(directory, "status", "--porcelain", "--ignored").split("\n").sort(), [
        "!! kept/node_modules/",
        "!! node_modules/",
      ]);
      assert.ok(fs.existsSync(path.join(directory, "node_modules/.vite/task-cache/marker")));
      assert.ok(fs.existsSync(path.join(directory, "kept/node_modules/marker")));
    });
  } finally {
    for (const [key, value] of Object.entries(savedLocale)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resetting a kept checkout never walks inside the node_modules it keeps", async () => {
  const { root, dir, first, second } = checkoutFixture();
  const events = path.join(root, "trace2.jsonl");
  const traceKeys = ["GIT_TRACE2_EVENT", "GIT_TRACE2_EVENT_NESTING"];
  const savedTrace = traceKeys.map((key) => process.env[key]);
  const packages = 40;
  try {
    await withPrivateCheckout({ cwd: dir, commit: first }, (directory) => {
      for (let index = 0; index < packages; index += 1) {
        const file = path.join(directory, "kept", "node_modules", `package-${index}`, "index.js");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "");
      }
    });

    // A real pnpm install holds hundreds of thousands of files; walking them made each reset outlast the landing.
    // git reports directory statistics at nesting 2; a lower configured nesting would hide them.
    process.env.GIT_TRACE2_EVENT = events;
    process.env.GIT_TRACE2_EVENT_NESTING = "2";
    await withPrivateCheckout({ cwd: dir, commit: second }, (directory) => {
      assert.ok(fs.existsSync(path.join(directory, "kept/node_modules/package-0/index.js")));
    });
    for (const key of traceKeys) delete process.env[key];

    const visited = fs
      .readFileSync(events, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.key === "directories-visited")
      .map((event) => Number(event.value));
    assert.ok(visited.length > 0, "git reported no directory walk, so nothing was measured");
    assert.ok(Math.max(...visited) < packages, `git visited ${Math.max(...visited)} directories`);
  } finally {
    traceKeys.forEach((key, index) => {
      if (savedTrace[index] === undefined) delete process.env[key];
      else process.env[key] = savedTrace[index];
    });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
