const assert = require("node:assert/strict");
const test = require("node:test");
const { shardFiles } = require("../../scripts/lib/server-test-durations.ts");

test("shards cover the whole selection exactly once regardless of discovery order", () => {
  const files = Array.from({ length: 281 }, (_, index) => `apps/server/test-${index}.ts`);
  const shards = Array.from({ length: 8 }, (_, index) =>
    shardFiles(files, index + 1, 8, {}, "win32", (file) => file),
  );
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  assert.equal(Math.max(...shards.map((files) => files.length)), 36);
  assert.deepEqual(
    shardFiles(files.reverse(), 1, 8, {}, "win32", (file) => file),
    shards[0],
  );
});

test("the quarantine covers only the owned Cursor cleanup operation", () => {
  const {
    cursorCleanupOwner,
  } = require("../../packages/provider-cursor/src/server/windowsCleanupQuarantine.test-support.ts");
  const home = "C:\\Temp\\cursor-abc";
  const cause = {
    code: "EBUSY",
    syscall: "unlink",
    path:
      home + "\\.cursor\\projects\\workspace\\sdk-agent-store\\" + "f".repeat(64) + "\\index.db",
  };
  assert.equal(cursorCleanupOwner("cursor-attribution-", home, cause), 9778);
  assert.equal(cursorCleanupOwner("cursor-new-model-", home, cause), 9779);
  assert.equal(cursorCleanupOwner("other-", home, cause), undefined);
  for (const other of [
    { ...cause, path: cause.path + "-wal" },
    { ...cause, syscall: "open" },
    { ...cause, code: "ENOENT" },
  ]) {
    assert.equal(cursorCleanupOwner("cursor-attribution-", home, other), undefined);
  }
});

test("split files use their platform's durations and ties survive reordering and mixed separators", () => {
  const files = ["commit", "pull", "status", "push", "renamed", "unmeasured"].map(
    (part) => `apps/server/src/vcs/GitVcsDriverCore.${part}.test.ts`,
  );
  const table = {
    [files[0]]: { linux: 90, win32: 10 },
    [files[1]]: { linux: 10, win32: 90 },
    [files[2]]: { linux: 10, win32: 10 },
    [files[3]]: { linux: 10, win32: 10 },
  };
  for (const [platform, heavy] of [
    ["linux", files[0]],
    ["win32", files[1]],
  ]) {
    const split = (input) =>
      [1, 2].map((index) =>
        shardFiles(input, index, 2, table, platform, (file) => file).map((file) =>
          file.replaceAll("\\", "/"),
        ),
      );
    const shards = split(files);
    assert.deepEqual(shards[0], [heavy]);
    assert.deepEqual(shards.flat().sort(), [...files].sort());
    assert.deepEqual(
      split([...files].reverse().map((file, i) => (i % 2 ? file : file.replaceAll("/", "\\")))),
      shards,
    );
  }
});
