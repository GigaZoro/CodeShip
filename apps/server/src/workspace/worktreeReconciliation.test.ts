import { assert, it } from "vite-plus/test";
import { nextWorktreeBatch } from "./worktreeReconciliation.ts";

it("visits the entire mixed backlog under continuous foreground demand and retries holds after restart", () => {
  const rows = Array.from({ length: 137 }, (_, i) => ({
    thread: { id: "thread-" + i.toString().padStart(3, "0") },
    installed: i < 76,
    blocked: i % 4 === 0,
  }));
  const released = new Map<string, number>();
  const held = new Map<string, string>();
  const urgent = new Set(rows.slice(65, 90).map(({ thread }) => thread.id));
  const sweep = () => {
    let cursor = "";
    let inspected = 0;
    do {
      const batch = nextWorktreeBatch(rows.toReversed(), cursor, urgent);
      assert.isAtMost(batch.items.length, 16);
      assert.equal(new Set(batch.items).size, batch.items.length);
      for (const row of batch.items) {
        const id = row.thread.id;
        if (released.has(id)) continue;
        if (row.blocked) {
          held.set(id, row.installed ? "altered install" : "active owner");
          continue;
        }
        held.delete(id);
        released.set(id, row.installed ? 1 : 0);
        inspected++;
      }
      // Rebuild from durable state after every batch while the first row keeps waking.
      urgent.add(rows[0]!.thread.id);
      if (batch.cursor === cursor) throw new Error("The cursor did not advance.");
      cursor = batch.cursor;
    } while (cursor !== rows.at(-1)!.thread.id);
    return inspected;
  };
  assert.equal(sweep(), 102);
  assert.equal(held.size, 35);
  assert.equal(sweep(), 0);
  assert.equal(released.size + held.size, 137);
  rows[0]!.blocked = false;
  assert.equal(sweep(), 1);
  assert.equal(held.size, 34);
  assert.equal([...released.values()].filter(Boolean).length, 58);
});
