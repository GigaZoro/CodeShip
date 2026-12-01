import type { CodeViewDiffItem } from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { StyledDiffCodeView } from "./StyledDiffCodeView";

const fileDiff = parsePatchFiles(
  "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
  "a.ts",
)[0]!.files[0]!;
const items: CodeViewDiffItem<undefined>[] = [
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

function viewer() {
  return (
    <div style={{ height: 400, width: 600 }}>
      <StyledDiffCodeView items={items} />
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
    await using _screen = await render(viewer(), { router: false });
    await expectAddedRowAndGutterPaint(expected);
  });

  it("paints an explicit theme row background as is on the row and its gutter", async () => {
    using _variables = setRootVariables({
      ...THEME_VARIABLES,
      "--diff-role-added-surface": "rgb(10, 200, 30)",
    });
    await using _screen = await render(viewer(), { router: false });
    await expectAddedRowAndGutterPaint([10, 200, 30, 255]);
  });
});
