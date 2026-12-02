const assert = require("node:assert/strict");
const test = require("node:test");
const { shardFiles } = require("../../scripts/lib/windows-landing.ts");

test("shards cover the whole selection exactly once regardless of discovery order", () => {
  const files = Array.from({ length: 281 }, (_, index) => `apps/server/test-${index}.ts`);
  const shards = Array.from({ length: 8 }, (_, index) => shardFiles(files, index + 1, 8));
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  assert.equal(Math.max(...shards.map((files) => files.length)), 36);
  assert.deepEqual(shardFiles(files.reverse(), 1, 8), shards[0]);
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
