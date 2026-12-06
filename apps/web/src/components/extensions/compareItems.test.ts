import { describe, expect, it } from "vite-plus/test";

import {
  compareItems,
  differenceCounts,
  differencesOnlyActive,
  peerCopiesByKey,
  tallyDifferences,
} from "./compareItems";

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

const countOf = (
  comparison: ReturnType<typeof compareItems<Item>>,
  localKeys: ReadonlyArray<string>,
  elsewhereKeys = comparison.onlyElsewhere.map((entry) => entry.key),
) => differenceCounts({ byKey: comparison.byKey, localKeys, elsewhereKeys });

describe("differenceCounts", () => {
  const ids = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => item(`${prefix}-${index + 1}`));
  const counts = (here: ReadonlyArray<Item>, there: ReadonlyArray<Item> | null) =>
    countOf(compareItems(here, [{ label: "Other", items: there }], rule), here.map(rule.key));

  it("counts an item only a peer has, apart from the identical ones kept for the summary", () => {
    const shared = ids("shared", 30);
    expect(counts(shared, [...shared, item("extra")])).toEqual({ differing: 1, identical: 30 });
  });

  it("gives the same count whichever of the two machines is selected", () => {
    const left = [item("only-left"), item("same"), item("changed", "a")];
    const right = [item("same"), item("changed", "b"), item("only-right")];
    expect(counts(left, right)).toEqual({ differing: 3, identical: 1 });
    expect(counts(right, left)).toEqual(counts(left, right));
  });

  it("counts every item its peer has as missing when an inventory answered empty", () => {
    const peerItems = ids("deploy", 4);
    expect(counts([], peerItems)).toEqual({ differing: 4, identical: 0 });
    expect(counts(peerItems, [])).toEqual({ differing: 4, identical: 0 });
  });

  it("counts nothing for a machine that has not answered", () => {
    expect(counts(ids("one", 2), null)).toEqual({ differing: 0, identical: 2 });
  });

  it("counts an item once however many machines lack it or have it alone", () => {
    const comparison = compareItems(
      [item("here")],
      [
        { label: "Mac", items: [item("there")] },
        { label: "PC", items: [item("there")] },
      ],
      rule,
    );
    expect(countOf(comparison, ["here"])).toEqual({ differing: 2, identical: 0 });
  });

  it("leaves out peer-only items the caller's own filter excludes", () => {
    const comparison = compareItems(
      [item("a")],
      [{ label: "Mac", items: [item("b"), item("c")] }],
      rule,
    );
    expect(countOf(comparison, ["a"], ["b"])).toEqual({ differing: 2, identical: 0 });
  });
});

describe("tallyDifferences", () => {
  it("counts each key once and never calls a differing key identical", () => {
    expect(
      tallyDifferences({
        differing: ["a", "a", "b"],
        identical: ["b", "c", "c"],
      }),
    ).toEqual({ differing: 2, identical: 1 });
  });
});

describe("peerCopiesByKey", () => {
  it("keeps every answered machine's copy of an item, in peer order", () => {
    const copies = peerCopiesByKey(
      [
        { label: "Mac", items: [item("a", "1"), item("b")] },
        { label: "Down", items: null },
        { label: "PC", items: [item("a", "2")] },
      ],
      rule.key,
    );
    expect(copies.get("a")).toEqual([item("a", "1"), item("a", "2")]);
    expect(copies.get("b")).toEqual([item("b")]);
    expect(copies.size).toBe(2);
  });
});
