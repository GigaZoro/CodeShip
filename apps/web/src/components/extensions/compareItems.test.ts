import { describe, expect, it } from "vite-plus/test";

import { compareItems, differencesOnlyActive } from "./compareItems";

interface Item {
  readonly id: string;
  readonly value: string;
}
const item = (id: string, value = "a"): Item => ({ id, value });
const rule = { key: (entry: Item) => entry.id, differs: (a: Item, b: Item) => a.value !== b.value };

describe("compareItems", () => {
  it("counts an item that is missing on a machine or set up differently there", () => {
    const comparison = compareItems(
      [item("same"), item("missing"), item("changed"), item("mixed")],
      [
        {
          label: "Mac",
          items: [item("same"), item("changed", "b"), item("mixed"), item("extra")],
        },
        { label: "PC", items: [item("same"), item("changed"), item("mixed", "c")] },
      ],
      rule,
    );
    expect(comparison.byKey.size).toBe(3);
    expect(comparison.byKey.has("same")).toBe(false);
    expect(comparison.byKey.get("missing")).toEqual({
      missingOn: ["Mac", "PC"],
      differentOn: [],
    });
    expect(comparison.byKey.get("changed")?.differentOn).toEqual([
      { label: "Mac", item: item("changed", "b") },
    ]);
    expect(comparison.byKey.get("mixed")?.differentOn).toEqual([
      { label: "PC", item: item("mixed", "c") },
    ]);
    expect(comparison.onlyElsewhere).toEqual([{ key: "extra", labels: ["Mac"] }]);
  });

  it("leaves a machine whose list has not answered out of the comparison", () => {
    const comparison = compareItems([item("one")], [{ label: "Laptop", items: null }], rule);
    expect(comparison.byKey.size).toBe(0);
    expect(comparison.onlyElsewhere).toEqual([]);
  });
});

describe("differencesOnlyActive", () => {
  it.each([
    ["differences exist", 2, false, true],
    ["the person asked for every item", 2, true, false],
    ["nothing differs, so there is nothing to narrow to", 0, false, false],
  ] as const)("when %s", (_label, differing, showIdentical, expected) => {
    expect(differencesOnlyActive({ differing, showIdentical })).toBe(expected);
  });
});
