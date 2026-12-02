import type { CodeViewDiffItem } from "@pierre/diffs";
import type { CodeViewHandle } from "@pierre/diffs/react";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { useState, type Ref } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

vi.mock(import("../../hooks/useTheme"), async (original) => ({
  ...(await original()),
  useRenderedAppearance: (() => "dark") as never,
}));

import { buildFileDiffEntries, getRenderablePatch } from "../../lib/diffRendering";
import { getDiffHeaderClickAction } from "./diffHeaderClick";
import { StyledDiffCodeView } from "./StyledDiffCodeView";

/** Records each worker pool's initialization so the test can wait for highlighting. */
function captureWorkerPools() {
  const pools = new Map<WorkerPoolManager, Promise<void>>();
  const initialize = WorkerPoolManager.prototype.initialize;
  const spy = vi.spyOn(WorkerPoolManager.prototype, "initialize").mockImplementation(function (
    this: WorkerPoolManager,
    ...args
  ) {
    const pending = initialize.apply(this, args);
    pools.set(this, pending);
    return pending;
  });
  return { pools, [Symbol.dispose]: () => spy.mockRestore() };
}

// Exercises the production click helper against Pierre's real shadow DOM.
function RepeatedDiffs({
  entries,
  viewerRef,
  onOpen,
}: {
  entries: ReturnType<typeof buildFileDiffEntries>;
  viewerRef: Ref<CodeViewHandle<undefined, undefined>>;
  onOpen: (path: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div
      onClickCapture={(event) => {
        const action = getDiffHeaderClickAction(event.nativeEvent);
        if (action?.type === "open") onOpen(action.filePath);
        else if (action?.type === "toggle") toggle(action.fileKey);
      }}
    >
      <StyledDiffCodeView
        viewerRef={viewerRef}
        className="h-[600px] w-[800px]"
        items={entries.map(({ fileDiff, fileKey, fileVersion }) => ({
          type: "diff",
          id: fileKey,
          fileDiff,
          version: fileVersion + Number(collapsed.has(fileKey)),
          collapsed: collapsed.has(fileKey),
        }))}
        options={{ theme: "pierre-dark", diffStyle: "unified" }}
        renderHeaderPrefix={(item) => (
          <button data-diff-file-key={item.id} onClick={() => toggle(item.id)}>
            Chevron
          </button>
        )}
      />
    </div>
  );
}

describe("repeated diff blocks", () => {
  it("renders every repeated block and collapses only the clicked one", async () => {
    const parsed = getRenderablePatch(
      ["first", "second", "second"]
        .map((content) =>
          [
            "diff --git a/same.ts b/same.ts",
            "--- a/same.ts",
            "+++ b/same.ts",
            "@@ -1 +1 @@",
            "-before",
            `+${content}`,
            "",
          ].join("\n"),
        )
        .join(""),
    );
    if (parsed?.kind !== "files") throw new Error("Expected file diffs");
    using captured = captureWorkerPools();
    const { pools } = captured;
    const entries = buildFileDiffEntries(parsed.files);
    const onOpen = vi.fn();
    let viewer: CodeViewHandle<undefined, undefined> | null = null;
    await using _screen = await render(
      <RepeatedDiffs
        entries={entries}
        viewerRef={(value) => {
          viewer = value;
        }}
        onOpen={onOpen}
      />,
      // This viewer fixture does not navigate or read router state.
      { router: false },
    );
    const pool = [...pools.keys()][0]!;
    await act(async () => {
      await pools.get(pool);
      await Promise.all(parsed.files.map((file) => pool.primeDiffHighlightCache(file)));
    });
    const flush = () => act(async () => viewer?.getInstance()?.render(true));
    await flush();
    const blocks = () => [...document.querySelectorAll("diffs-container")];
    const body = (index: number) => blocks()[index]!.shadowRoot!.querySelector("[data-diff]");
    const click = async (element: Element) => {
      await act(async () =>
        element.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true })),
      );
      await flush();
    };
    const expectExpanded = async (expanded: boolean[]) => {
      await vi.waitFor(() => {
        expect(blocks()).toHaveLength(3);
        expect(blocks().map((_, index) => body(index) !== null)).toEqual(expanded);
      });
    };
    await expectExpanded([true, true, true]);
    await vi.waitFor(() => {
      expect(body(0)?.textContent).toContain("first");
      expect(body(1)?.textContent).toContain("second");
      expect(body(2)?.textContent).toContain("second");
    });

    await click(blocks()[1]!.shadowRoot!.querySelector("[data-diffs-header]")!);
    await expectExpanded([true, false, true]);
    await click(blocks()[1]!.shadowRoot!.querySelector("[data-title] bdi")!);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("same.ts");
    await expectExpanded([true, false, true]);
    await click(blocks()[1]!.querySelector("button")!);
    await expectExpanded([true, true, true]);
    await click(blocks()[0]!.shadowRoot!.querySelector("[data-diffs-header]")!);
    await expectExpanded([false, true, true]);
  });
});

/** The text Chromium's accessibility tree gives a screen reader, in reading order. */
async function screenReaderText() {
  const session = cdp();
  const { frameTree } = await session.send("Page.getFrameTree");
  const frame = [frameTree, ...(frameTree.childFrames ?? [])].find(
    (tree) => tree.frame.url === location.href,
  );
  const { nodes } = await session.send("Accessibility.getFullAXTree", {
    frameId: frame!.frame.id,
  });
  return nodes
    .filter((node) => !node.ignored && node.role?.value === "StaticText")
    .map((node) => String(node.name?.value ?? ""))
    .join("");
}

it("tells a screen reader which lines were removed and which were added", async () => {
  const parsed = getRenderablePatch(
    [
      "diff --git a/limits.ts b/limits.ts",
      "--- a/limits.ts",
      "+++ b/limits.ts",
      "@@ -1,2 +1,2 @@",
      " export const name = 1;",
      "-const limit = 10;",
      "+const limit = 20;",
      "",
    ].join("\n"),
  );
  if (parsed?.kind !== "files") throw new Error("Expected file diffs");
  await using _screen = await render(
    <StyledDiffCodeView
      className="h-[600px] w-[800px]"
      items={buildFileDiffEntries(parsed.files).map(({ fileDiff, fileKey, fileVersion }) => ({
        type: "diff",
        id: fileKey,
        fileDiff,
        version: fileVersion,
      }))}
      options={{ theme: "pierre-dark", diffStyle: "unified" }}
    />,
    // This viewer fixture does not navigate or read router state.
    { router: false },
  );
  await vi.waitFor(async () => {
    const text = await screenReaderText();
    expect(text).toContain("export const name = 1;Removedconst limit = 10;Addedconst limit = 20;");
  });
});

const fileDiff = parsePatchFiles(
  "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const value = old;\n+const value = new;\n",
)[0]!.files[0]!;
const tintItems: CodeViewDiffItem<undefined>[] = [
  { id: "a.ts", type: "diff", fileDiff, version: 1, collapsed: false },
];

function findInShadow(selector: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const found = host.shadowRoot?.querySelector<HTMLElement>(selector);
    if (found) return found;
  }
  return null;
}

/** An 8-bit sRGB pixel, so a colour the browser reports in lab or srgb compares by what it paints. */
function pixel(color: string): number[] {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return [...context.getImageData(0, 0, 1, 1).data];
}

/** The pixel a CSS colour expression resolves to in this document. */
function resolved(expression: string): number[] {
  const probe = document.body.appendChild(document.createElement("span"));
  probe.style.backgroundColor = expression;
  const color = pixel(getComputedStyle(probe).backgroundColor);
  probe.remove();
  return color;
}

/** Browser tests load no app stylesheet, so the variables the diff surface reads are set here, including the --code-background that the surface class takes from --background. */
function setRootVariables(variables: Record<string, string>): Disposable {
  const root = document.documentElement.style;
  for (const [name, value] of Object.entries(variables)) root.setProperty(name, value);
  return {
    [Symbol.dispose]: () => Object.keys(variables).forEach((name) => root.removeProperty(name)),
  };
}

const THEME_VARIABLES = {
  "--code-background": "rgb(255, 255, 255)",
  "--code-foreground": "rgb(20, 20, 20)",
  "--diff-addition": "rgb(0, 160, 80)",
  "--diff-deletion": "rgb(200, 60, 20)",
};

/** Waits for the added row and its gutter cell to paint `expected` (within one 8-bit step), then asserts both did. */
async function expectAddedRowAndGutterPaint(expected: number[]) {
  const painted = () =>
    [
      '[data-line][data-line-type="change-addition"]',
      '[data-column-number][data-line-type="change-addition"]',
    ].map((selector) => pixel(getComputedStyle(findInShadow(selector)!).backgroundColor));
  await vi.waitFor(
    () => {
      for (const actual of painted()) {
        const off = Math.max(
          ...actual.map((channel, index) => Math.abs(channel - expected[index]!)),
        );
        expect(off).toBeLessThanOrEqual(1);
      }
    },
    { timeout: 10_000 },
  );
}

function tintViewer() {
  return (
    <div style={{ height: 400, width: 600 }}>
      <StyledDiffCodeView items={tintItems} />
    </div>
  );
}

describe("StyledDiffCodeView row tints", () => {
  it("paints an added row and its gutter as the derived 6% tint of the diff colour", async () => {
    using _variables = setRootVariables(THEME_VARIABLES);
    const expected = resolved(
      "color-mix(in srgb, var(--code-background) 94%, var(--diff-addition))",
    );
    expect(expected[3]).toBe(255);
    // This viewer fixture does not navigate or read router state.
    await using _screen = await render(tintViewer(), { router: false });
    await expectAddedRowAndGutterPaint(expected);
  });

  it("paints an explicit theme row background as is on the row and its gutter", async () => {
    using _variables = setRootVariables({
      ...THEME_VARIABLES,
      "--diff-role-added-surface": "rgb(10, 200, 30)",
    });
    // This viewer fixture does not navigate or read router state.
    await using _screen = await render(tintViewer(), { router: false });
    await expectAddedRowAndGutterPaint([10, 200, 30, 255]);
  });

  it("paints changed words on added and removed lines as the derived 20% emphasis tints", async () => {
    using _variables = setRootVariables(THEME_VARIABLES);
    const expectedAddition = resolved(
      "color-mix(in srgb, var(--code-background) 80%, var(--diff-addition))",
    );
    const expectedDeletion = resolved(
      "color-mix(in srgb, var(--code-background) 80%, var(--diff-deletion))",
    );
    expect(expectedAddition[3]).toBe(255);
    expect(expectedDeletion[3]).toBe(255);
    // This viewer fixture does not navigate or read router state.
    await using _screen = await render(tintViewer(), { router: false });
    await vi.waitFor(
      () => {
        for (const [selector, expected] of [
          ['[data-line-type="change-addition"] [data-diff-span]', expectedAddition],
          ['[data-line-type="change-deletion"] [data-diff-span]', expectedDeletion],
        ] as const) {
          const span = findInShadow(selector);
          expect(span).not.toBeNull();
          const actual = pixel(getComputedStyle(span!).backgroundColor);
          const off = Math.max(
            ...actual.map((channel, index) => Math.abs(channel - expected[index]!)),
          );
          expect(off).toBeLessThanOrEqual(1);
        }
      },
      { timeout: 10_000 },
    );
  });
});
