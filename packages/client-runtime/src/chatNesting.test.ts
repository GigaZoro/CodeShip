import { describe, expect, it } from "vite-plus/test";

import { chatFamilyKeys, nestChatRows } from "./chatNesting.ts";

interface Chat {
  readonly id: string;
  readonly parent: string | null;
}

const chat = (id: string, parent: string | null = null): Chat => ({ id, parent });
const accessors = { keyOf: (c: Chat) => c.id, parentKeyOf: (c: Chat) => c.parent };
const shape = (rows: ReturnType<typeof nestChatRows<Chat>>) =>
  rows.map(
    (row) => `${"  ".repeat(row.depth)}${row.key}${row.childCount ? `(${row.childCount})` : ""}`,
  );

describe("nestChatRows", () => {
  it.each([
    {
      name: "a list without parents stays flat",
      threads: [chat("a"), chat("b")],
      expanded: [],
      expected: ["a", "b"],
    },
    {
      name: "a collapsed parent hides its children and counts them",
      threads: [chat("a"), chat("b", "a"), chat("c")],
      expanded: [],
      expected: ["a(1)", "c"],
    },
    {
      name: "an open parent lists its children after it, in list order",
      threads: [chat("c1", "a"), chat("x"), chat("a"), chat("c2", "a")],
      expanded: ["a"],
      expected: ["x", "a(2)", "  c1", "  c2"],
    },
    {
      name: "descendants past depth 2 follow their depth-2 ancestor at depth 2",
      threads: [chat("a"), chat("b", "a"), chat("c", "b"), chat("d", "c"), chat("e", "d")],
      expanded: ["a", "b", "c"],
      expected: ["a(4)", "  b(3)", "    c", "    d", "    e"],
    },
    {
      name: "a pinned child listed in another section stays top-level here",
      threads: [chat("pinned-child", "active-parent")],
      expanded: ["active-parent"],
      expected: ["pinned-child"],
    },
    {
      name: "a child in a folder whose parent is outside it stays in the folder's top level",
      threads: [chat("filed", "outside"), chat("other")],
      expanded: [],
      expected: ["filed", "other"],
    },
    {
      name: "a parent missing from the group leaves its child top-level",
      threads: [chat("child", "settled-parent"), chat("b", "child")],
      expanded: ["child"],
      expected: ["child(1)", "  b"],
    },
    {
      name: "a self-parent is a root",
      threads: [chat("a", "a")],
      expanded: [],
      expected: ["a"],
    },
    {
      name: "a cycle is broken and lists every thread once",
      threads: [chat("a", "c"), chat("b", "a"), chat("c", "b")],
      expanded: ["a", "b", "c"],
      expected: ["b(2)", "  c(1)", "    a"],
    },
  ])("$name", ({ threads, expanded, expected }) => {
    const openState = new Map(expanded.map((key) => [key, true] as const));
    expect(shape(nestChatRows(threads, accessors, { openState }))).toEqual(expected);
  });

  it("opens the ancestors of the revealed row and marks parents and levels", () => {
    const rows = nestChatRows([chat("a"), chat("b", "a"), chat("c", "b")], accessors, {
      openState: new Map(),
      revealKey: "c",
    });
    expect(
      rows.map(({ key, depth, parentKey, expanded }) => ({ key, depth, parentKey, expanded })),
    ).toEqual([
      { key: "a", depth: 0, parentKey: null, expanded: true },
      { key: "b", depth: 1, parentKey: "a", expanded: true },
      { key: "c", depth: 2, parentKey: "b", expanded: false },
    ]);
  });

  it("keeps a parent the user closed closed over the revealed row", () => {
    const rows = nestChatRows([chat("a"), chat("b", "a")], accessors, {
      openState: new Map([["a", false]]),
      revealKey: "b",
    });
    expect(shape(rows)).toEqual(["a(1)"]);
  });
});

describe("chatFamilyKeys", () => {
  const threads = [
    chat("root"),
    chat("child", "root"),
    chat("grandchild", "child"),
    chat("sibling", "root"),
    chat("stranger"),
    chat("loop-a", "loop-b"),
    chat("loop-b", "loop-a"),
  ];
  it.each([
    { focus: "grandchild", expected: ["root", "child", "grandchild", "sibling"] },
    { focus: "root", expected: ["root", "child", "grandchild", "sibling"] },
    { focus: "stranger", expected: ["stranger"] },
    { focus: "loop-a", expected: ["loop-a", "loop-b"] },
    { focus: "missing", expected: [] },
  ])("the family of $focus", ({ focus, expected }) => {
    expect([...chatFamilyKeys(threads, accessors, focus)].sort()).toEqual([...expected].sort());
  });
});
