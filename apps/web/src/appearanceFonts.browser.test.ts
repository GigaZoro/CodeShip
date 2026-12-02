import interCyrillicWoff2Url from "@fontsource-variable/inter/files/inter-cyrillic-wght-normal.woff2?url";
import interLatinWoff2Url from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import jetbrainsMonoCyrillicWoff2Url from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-cyrillic-wght-normal.woff2?url";
import jetbrainsMonoLatinWoff2Url from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2?url";
import { createElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import indexHtmlSource from "../index.html?raw";
import { render } from "../test/render";
import {
  applyAppearanceFontVariables,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_SANS_FONT_STACK,
  isMonospaceFamily,
  resolveDefaultFamilyLabel,
} from "./appearanceFonts";

function renderedFontSize(style: (probe: HTMLElement) => void): string {
  const probe = document.createElement("div");
  style(probe);
  document.body.append(probe);
  try {
    return getComputedStyle(probe).fontSize;
  } finally {
    probe.remove();
  }
}

const composerFontSize = () =>
  renderedFontSize((probe) => {
    // The composer editor's own size class.
    probe.className = "text-(length:--font-size-prompt,var(--text-sm))";
  });

const touchComposerFontSize = () =>
  renderedFontSize((probe) => {
    probe.style.fontSize = "var(--font-size-prompt-touch)";
  });

function saveRootStyle(): Disposable {
  const root = document.documentElement;
  const previous = root.getAttribute("style");
  return {
    [Symbol.dispose]() {
      if (previous === null) root.removeAttribute("style");
      else root.setAttribute("style", previous);
    },
  };
}

function normalizeFamilyName(family: string): string {
  return family.trim().replace(/^(['"])(.*)\1$/, "$2");
}

function firstComputedFamily(element: Element): string {
  const raw = getComputedStyle(element).fontFamily.split(",")[0] ?? "";
  return normalizeFamilyName(raw);
}

const LATIN_SUBSET_UNICODE_RANGE =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const CYRILLIC_SUBSET_UNICODE_RANGE = "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116";

function collectFallbackFontFaceRules(rules: Iterable<CSSRule>): Map<string, string> {
  const byFamily = new Map<string, string>();
  for (const rule of rules) {
    if (rule instanceof CSSFontFaceRule) {
      const family = normalizeFamilyName(rule.style.getPropertyValue("font-family"));
      if (family === "Inter Variable Fallback" || family === "JetBrains Mono Variable Fallback") {
        byFamily.set(family, rule.cssText);
      }
    }
  }
  return byFamily;
}

function extractStylesheetFallbackFontFaceCss(): string {
  const byFamily = new Map<string, string>();
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const [family, cssText] of collectFallbackFontFaceRules(Array.from(rules))) {
      byFamily.set(family, cssText);
    }
  }
  const interRule = byFamily.get("Inter Variable Fallback");
  const monoRule = byFamily.get("JetBrains Mono Variable Fallback");
  expect(interRule).toBeDefined();
  expect(monoRule).toBeDefined();
  return `${interRule}\n${monoRule}`;
}

function extractHtmlFallbackFontFaceCss(html: string): string {
  const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(html);
  expect(styleMatch?.[1]).toBeDefined();
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(styleMatch?.[1] ?? "");
  const byFamily = collectFallbackFontFaceRules(Array.from(sheet.cssRules));
  const interRule = byFamily.get("Inter Variable Fallback");
  const monoRule = byFamily.get("JetBrains Mono Variable Fallback");
  expect(interRule).toBeDefined();
  expect(monoRule).toBeDefined();
  return `${interRule}\n${monoRule}`;
}

function countRenderedLines(doc: Document, element: HTMLElement): number {
  const range = doc.createRange();
  range.selectNodeContents(element);
  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0 && rect.height > 0,
  );
  const distinctTops: number[] = [];
  for (const rect of rects) {
    if (!distinctTops.some((top) => Math.abs(top - rect.top) < 1)) {
      distinctTops.push(rect.top);
    }
  }
  return distinctTops.length;
}

function measureCanvasTextWidth(doc: Document, font: string): number {
  const canvas = doc.createElement("canvas");
  const ctx = canvas.getContext("2d");
  expect(ctx).not.toBeNull();
  ctx!.font = font;
  return ctx!.measureText("mmmmmmmmMMWli1O0@# fjord").width;
}

// IntersectionObserver callbacks run in Blink's post-paint step after LayoutShiftTracker records the frame.
async function waitForIframePaintCycle(
  iframeDoc: Document,
  iframeWin: Window & typeof globalThis,
): Promise<void> {
  let painted = false;
  const sentinel = iframeDoc.createElement("div");
  sentinel.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;pointer-events:none;";
  iframeDoc.body.append(sentinel);
  const observer = new iframeWin.IntersectionObserver(
    (entries) => {
      if (entries.length > 0) {
        painted = true;
      }
    },
    { root: iframeDoc },
  );
  observer.observe(sentinel);
  try {
    await vi.waitFor(() => {
      expect(painted).toBe(true);
    });
  } finally {
    observer.disconnect();
    sentinel.remove();
  }
}

interface SwapLayoutSnapshot {
  readonly proseLines: number;
  readonly proseHeight: number;
  readonly codeLines: number;
  readonly codeHeight: number;
  readonly anchorTop: number;
}

interface FontSwapMeasurement {
  readonly before: SwapLayoutSnapshot;
  readonly after: SwapLayoutSnapshot;
  readonly cls: number;
}

async function measureIframeFontSwap(fallbackFontFaceCss: string): Promise<FontSwapMeasurement> {
  using stack = new DisposableStack();
  const iframe = document.createElement("iframe");
  iframe.style.cssText =
    "position:fixed;left:0;top:0;width:400px;height:360px;border:0;background:#fff;z-index:9999;";
  iframe.srcdoc = "<!doctype html><html><head></head><body></body></html>";
  stack.defer(() => iframe.remove());

  await new Promise<void>((resolve) => {
    iframe.addEventListener("load", () => resolve(), { once: true });
    document.body.append(iframe);
  });

  const iframeWin = iframe.contentWindow as (Window & typeof globalThis) | null;
  const iframeDoc = iframe.contentDocument;
  expect(iframeWin).not.toBeNull();
  expect(iframeDoc).not.toBeNull();

  const seenEntries = new WeakSet<PerformanceEntry>();
  const shifts: Array<{ readonly value: number; readonly hadRecentInput: boolean }> = [];
  const recordEntries = (entries: ReadonlyArray<PerformanceEntry>) => {
    for (const entry of entries) {
      if (seenEntries.has(entry)) continue;
      seenEntries.add(entry);
      const shift = entry as PerformanceEntry & {
        value?: number;
        hadRecentInput?: boolean;
      };
      shifts.push({
        value: shift.value ?? 0,
        hadRecentInput: shift.hadRecentInput ?? false,
      });
    }
  };

  const shiftObserver = new iframeWin!.PerformanceObserver((list) => {
    recordEntries(list.getEntries());
  });
  shiftObserver.observe({ type: "layout-shift", buffered: true });
  stack.defer(() => shiftObserver.disconnect());

  const styleEl = iframeDoc!.createElement("style");
  styleEl.textContent = `
    ${fallbackFontFaceCss}
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #262626;
      font-family: ${DEFAULT_SANS_FONT_STACK};
      font-size: 14px;
    }
    #stage {
      width: 320px;
      padding: 12px;
    }
    #prose {
      margin: 0 0 12px 0;
      font-family: ${DEFAULT_SANS_FONT_STACK};
      font-size: 14px;
      line-height: normal;
    }
    #code {
      margin: 0 0 12px 0;
      font-family: ${DEFAULT_CODE_FONT_STACK};
      font-size: 13px;
      line-height: normal;
      white-space: pre-wrap;
      overflow-wrap: break-word;
    }
    #anchor {
      padding: 8px 12px;
      background: #e5e7eb;
      color: #111827;
      font-size: 13px;
    }
  `;
  iframeDoc!.head.append(styleEl);

  const stageEl = iframeDoc!.createElement("div");
  stageEl.id = "stage";
  const proseEl = iframeDoc!.createElement("p");
  proseEl.id = "prose";
  proseEl.textContent =
    "Settings and workspace preferences configure interface typography, keyboard shortcuts, connected environments, and terminal rendering across projects.";
  const codeEl = iframeDoc!.createElement("pre");
  codeEl.id = "code";
  codeEl.textContent =
    "export function resolveWorkspaceTypography(sans: string, mono: string): FontStack { return mergeStacks(sans, mono); }";
  const anchorEl = iframeDoc!.createElement("div");
  anchorEl.id = "anchor";
  anchorEl.textContent = "Workspace preview footer";
  stageEl.append(proseEl, codeEl, anchorEl);
  iframeDoc!.body.append(stageEl);

  const initialRegistered = Array.from(iframeDoc!.fonts).map((face) =>
    normalizeFamilyName(face.family),
  );
  expect(initialRegistered).not.toContain("Inter Variable");
  expect(initialRegistered).not.toContain("JetBrains Mono Variable");

  const serifWidth = measureCanvasTextWidth(iframeDoc!, "16px serif");
  const beforeSansCanvasWidth = measureCanvasTextWidth(iframeDoc!, '16px "Inter Variable", serif');
  const beforeMonoCanvasWidth = measureCanvasTextWidth(
    iframeDoc!,
    '16px "JetBrains Mono Variable", serif',
  );
  expect(beforeSansCanvasWidth).toBe(serifWidth);
  expect(beforeMonoCanvasWidth).toBe(serifWidth);

  await waitForIframePaintCycle(iframeDoc!, iframeWin!);
  recordEntries(shiftObserver.takeRecords());

  const snapshot = (): SwapLayoutSnapshot => ({
    proseLines: countRenderedLines(iframeDoc!, proseEl),
    proseHeight: proseEl.getBoundingClientRect().height,
    codeLines: countRenderedLines(iframeDoc!, codeEl),
    codeHeight: codeEl.getBoundingClientRect().height,
    anchorTop: anchorEl.getBoundingClientRect().top,
  });

  const before = snapshot();
  expect(before.proseLines).toBeGreaterThanOrEqual(3);
  expect(before.codeLines).toBeGreaterThanOrEqual(3);

  const interFace = new iframeWin!.FontFace(
    "Inter Variable",
    `url("${interLatinWoff2Url}") format("woff2-variations")`,
    {
      style: "normal",
      weight: "100 900",
      display: "swap",
      unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
    },
  );
  const monoFace = new iframeWin!.FontFace(
    "JetBrains Mono Variable",
    `url("${jetbrainsMonoLatinWoff2Url}") format("woff2-variations")`,
    {
      style: "normal",
      weight: "100 800",
      display: "swap",
      unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
    },
  );
  iframeDoc!.fonts.add(interFace);
  iframeDoc!.fonts.add(monoFace);
  await Promise.all([interFace.load(), monoFace.load()]);
  await iframeDoc!.fonts.ready;

  await vi.waitFor(() => {
    expect(interFace.status).toBe("loaded");
    expect(monoFace.status).toBe("loaded");
    expect(iframeDoc!.fonts.check('14px "Inter Variable"', "Settings")).toBe(true);
    expect(iframeDoc!.fonts.check('13px "JetBrains Mono Variable"', "export")).toBe(true);
    expect(measureCanvasTextWidth(iframeDoc!, '16px "Inter Variable", serif')).not.toBe(
      beforeSansCanvasWidth,
    );
    expect(measureCanvasTextWidth(iframeDoc!, '16px "JetBrains Mono Variable", serif')).not.toBe(
      beforeMonoCanvasWidth,
    );
  });

  await waitForIframePaintCycle(iframeDoc!, iframeWin!);
  recordEntries(shiftObserver.takeRecords());

  const after = snapshot();
  const cls = shifts
    .filter((entry) => !entry.hadRecentInput)
    .reduce((sum, entry) => sum + entry.value, 0);

  return { before, after, cls };
}

function registerTemporaryFontFace(stack: DisposableStack, face: FontFace): FontFace {
  document.fonts.add(face);
  stack.defer(() => {
    document.fonts.delete(face);
  });
  return face;
}

describe("applyAppearanceFontVariables", () => {
  it("sizes the composer from the interface size until fonts are set separately", () => {
    using _rootStyle = saveRootStyle();
    const root = document.documentElement;
    const preferences = {
      sans: "",
      code: "",
      composer: "",
      sizeInterface: 20,
      sizePrompt: 14,
      sizeCode: 13,
      smoothing: true,
    };
    applyAppearanceFontVariables(root, { ...preferences, separate: false });
    expect(composerFontSize()).toBe("17.5px");
    expect(touchComposerFontSize()).toBe("17.5px");

    applyAppearanceFontVariables(root, { ...preferences, separate: true });
    expect(composerFontSize()).toBe("14px");
    // iOS zooms into inputs under 16px.
    expect(touchComposerFontSize()).toBe("16px");
  });

  it("overrides the bundled default pair with user font-family settings and restores defaults when cleared", async () => {
    using _rootStyle = saveRootStyle();
    const root = document.documentElement;
    applyAppearanceFontVariables(root, {
      sans: "Georgia",
      code: "Courier New",
      composer: "Verdana",
      sizeInterface: 14,
      sizePrompt: 14,
      sizeCode: 13,
      smoothing: true,
      separate: true,
    });

    // No routing needed; renders CSS font-family variable probes.
    await using screen = await render(
      createElement(
        "div",
        null,
        createElement("p", { "data-testid": "sans", className: "font-sans" }, "Interface text"),
        createElement("pre", { "data-testid": "code", className: "font-mono" }, "const x = 1;"),
        createElement(
          "div",
          { "data-testid": "composer", style: { fontFamily: "var(--font-composer)" } },
          "Prompt text",
        ),
      ),
      { router: false },
    );

    const sansEl = screen.getByTestId("sans").element();
    const codeEl = screen.getByTestId("code").element();
    const composerEl = screen.getByTestId("composer").element();

    expect(firstComputedFamily(sansEl)).toBe("Georgia");
    expect(getComputedStyle(sansEl).fontFamily).toContain("Inter Variable");
    expect(firstComputedFamily(codeEl)).toBe("Courier New");
    expect(getComputedStyle(codeEl).fontFamily).toContain("JetBrains Mono Variable");
    expect(firstComputedFamily(composerEl)).toBe("Verdana");

    applyAppearanceFontVariables(root, {
      sans: "",
      code: "",
      composer: "",
      sizeInterface: 14,
      sizePrompt: 14,
      sizeCode: 13,
      smoothing: true,
      separate: false,
    });

    expect(firstComputedFamily(sansEl)).toBe("Inter Variable");
    expect(firstComputedFamily(codeEl)).toBe("JetBrains Mono Variable");
    expect(firstComputedFamily(composerEl)).toBe("Inter Variable");
  });
});

describe("bundled default font pairing", () => {
  it("swaps multi-line prose and code from fallback @font-face rules to bundled webfonts with zero CLS while catching mismatched metrics", async () => {
    const fallbackCss = extractStylesheetFallbackFontFaceCss();
    expect(extractHtmlFallbackFontFaceCss(indexHtmlSource)).toBe(fallbackCss);

    const matched = await measureIframeFontSwap(fallbackCss);
    expect(matched.cls).toBe(0);
    expect(matched.after.proseLines).toBe(matched.before.proseLines);
    expect(matched.after.proseHeight).toBe(matched.before.proseHeight);
    expect(matched.after.codeLines).toBe(matched.before.codeLines);
    expect(matched.after.codeHeight).toBe(matched.before.codeHeight);
    expect(matched.after.anchorTop).toBe(matched.before.anchorTop);

    const mismatchedControlCss = `
      @font-face {
        font-family: "Inter Variable Fallback";
        font-style: normal;
        font-weight: 100 900;
        src: local("Arial"), local("Helvetica Neue"), local("Liberation Sans"), local("DejaVu Sans");
        size-adjust: 165%;
        ascent-override: 185%;
        descent-override: 45%;
        line-gap-override: 0%;
      }
      @font-face {
        font-family: "JetBrains Mono Variable Fallback";
        font-style: normal;
        font-weight: 100 800;
        src: local("Courier New"), local("Liberation Mono"), local("Menlo"), local("DejaVu Sans Mono"), local("Consolas");
        size-adjust: 165%;
        ascent-override: 185%;
        descent-override: 45%;
        line-gap-override: 0%;
      }
    `;
    const control = await measureIframeFontSwap(mismatchedControlCss);
    expect(control.cls).toBeGreaterThan(0);
    expect(control.after.proseHeight).not.toBe(control.before.proseHeight);
    expect(control.after.codeHeight).not.toBe(control.before.codeHeight);
    expect(control.after.anchorTop).not.toBe(control.before.anchorTop);
  });

  it("resolves bundled variable font labels when Latin subsets are registered and loaded", async () => {
    using stack = new DisposableStack();
    const interFace = registerTemporaryFontFace(
      stack,
      new FontFace("Inter Variable", `url("${interLatinWoff2Url}") format("woff2-variations")`, {
        style: "normal",
        weight: "100 900",
        unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
      }),
    );
    const monoFace = registerTemporaryFontFace(
      stack,
      new FontFace(
        "JetBrains Mono Variable",
        `url("${jetbrainsMonoLatinWoff2Url}") format("woff2-variations")`,
        {
          style: "normal",
          weight: "100 800",
          unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
        },
      ),
    );

    expect(interFace.status).toBe("unloaded");
    expect(monoFace.status).toBe("unloaded");
    expect(resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK)).toBe("Inter Variable");
    expect(resolveDefaultFamilyLabel(DEFAULT_CODE_FONT_STACK)).toBe("JetBrains Mono Variable");

    await Promise.all([interFace.load(), monoFace.load()]);
    await document.fonts.ready;

    expect(resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK)).toBe("Inter Variable");
    expect(resolveDefaultFamilyLabel(DEFAULT_CODE_FONT_STACK)).toBe("JetBrains Mono Variable");
    expect(isMonospaceFamily("JetBrains Mono Variable")).toBe(true);
  });

  it("falls through to system fonts when a webfont Latin subset fails or only non-Latin subsets exist", async () => {
    using stack = new DisposableStack();
    const brokenInterLatin = registerTemporaryFontFace(
      stack,
      new FontFace("Inter Variable", "url(data:font/woff2;base64,AA==)", {
        style: "normal",
        weight: "100 900",
        unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
      }),
    );
    const interCyrillic = registerTemporaryFontFace(
      stack,
      new FontFace("Inter Variable", `url("${interCyrillicWoff2Url}") format("woff2-variations")`, {
        style: "normal",
        weight: "100 900",
        unicodeRange: CYRILLIC_SUBSET_UNICODE_RANGE,
      }),
    );
    const brokenMonoLatin = registerTemporaryFontFace(
      stack,
      new FontFace("JetBrains Mono Variable", "url(data:font/woff2;base64,AA==)", {
        style: "normal",
        weight: "100 800",
        unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
      }),
    );
    const monoCyrillic = registerTemporaryFontFace(
      stack,
      new FontFace(
        "JetBrains Mono Variable",
        `url("${jetbrainsMonoCyrillicWoff2Url}") format("woff2-variations")`,
        {
          style: "normal",
          weight: "100 800",
          unicodeRange: CYRILLIC_SUBSET_UNICODE_RANGE,
        },
      ),
    );

    await Promise.allSettled([brokenInterLatin.load(), brokenMonoLatin.load()]);
    expect(brokenInterLatin.status).toBe("error");
    expect(brokenMonoLatin.status).toBe("error");
    expect(interCyrillic.status).toBe("unloaded");
    expect(monoCyrillic.status).toBe("unloaded");

    const assertFallsBackToSystemFont = () => {
      const sansLabel = resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK);
      const codeLabel = resolveDefaultFamilyLabel(DEFAULT_CODE_FONT_STACK);
      expect(sansLabel).not.toBeNull();
      expect(sansLabel).not.toBe("Inter Variable");
      expect(sansLabel).not.toBe("Inter Variable Fallback");
      expect(codeLabel).not.toBeNull();
      expect(codeLabel).not.toBe("JetBrains Mono Variable");
      expect(codeLabel).not.toBe("JetBrains Mono Variable Fallback");
    };

    assertFallsBackToSystemFont();

    await Promise.all([interCyrillic.load(), monoCyrillic.load()]);
    expect(interCyrillic.status).toBe("loaded");
    expect(monoCyrillic.status).toBe("loaded");
    assertFallsBackToSystemFont();

    // Removing the failed Latin faces leaves only Cyrillic subsets, where CSS `fonts.check` is vacuously true for ASCII.
    document.fonts.delete(brokenInterLatin);
    document.fonts.delete(brokenMonoLatin);
    expect(document.fonts.check('16px "Inter Variable"', "AaBbCc0123")).toBe(true);
    expect(document.fonts.check('16px "JetBrains Mono Variable"', "AaBbCc0123")).toBe(true);
    assertFallsBackToSystemFont();
  });

  it("falls through to system fonts when only a bold-weight webfont face is registered", async () => {
    using stack = new DisposableStack();
    const boldOnlyInter = registerTemporaryFontFace(
      stack,
      new FontFace("Inter Variable", `url("${interLatinWoff2Url}") format("woff2-variations")`, {
        style: "normal",
        weight: "bold",
        unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
      }),
    );

    await boldOnlyInter.load();
    await document.fonts.ready;
    expect(boldOnlyInter.status).toBe("loaded");
    expect(boldOnlyInter.weight).toBe("bold");

    const sansLabel = resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK);
    expect(sansLabel).not.toBeNull();
    expect(sansLabel).not.toBe("Inter Variable");
    expect(sansLabel).not.toBe("Inter Variable Fallback");
  });

  it("resolves the webfont family when an errored Latin face is accompanied by an unloaded normal-weight Latin face", async () => {
    using stack = new DisposableStack();
    const brokenInterLatin = registerTemporaryFontFace(
      stack,
      new FontFace("Inter Variable", "url(data:font/woff2;base64,AA==)", {
        style: "normal",
        weight: "100 900",
        unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
      }),
    );
    const unloadedInterLatin = registerTemporaryFontFace(
      stack,
      new FontFace("Inter Variable", `url("${interLatinWoff2Url}") format("woff2-variations")`, {
        style: "normal",
        weight: "100 900",
        unicodeRange: LATIN_SUBSET_UNICODE_RANGE,
      }),
    );

    await Promise.allSettled([brokenInterLatin.load()]);
    expect(brokenInterLatin.status).toBe("error");
    expect(unloadedInterLatin.status).toBe("unloaded");

    expect(resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK)).toBe("Inter Variable");

    await unloadedInterLatin.load();
    await document.fonts.ready;
    expect(unloadedInterLatin.status).toBe("loaded");
    expect(resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK)).toBe("Inter Variable");
  });

  it("widens the numbered-list gutter only when the interface font's marker would clip", () => {
    const root = document.documentElement;
    const style = root.getAttribute("style");
    const gutter = (sans: string) => {
      applyAppearanceFontVariables(root, {
        sans,
        code: "",
        composer: "",
        sizeInterface: 16,
        sizePrompt: 14,
        sizeCode: 13,
        smoothing: true,
        separate: false,
      });
      const markdown = document.createElement("div");
      markdown.className = "chat-markdown";
      markdown.style.fontSize = "14px";
      const list = document.createElement("ol");
      markdown.append(list);
      document.body.append(markdown);
      try {
        return Number.parseFloat(getComputedStyle(list).paddingInlineStart);
      } finally {
        markdown.remove();
      }
    };
    try {
      // `0. ` in a 14px monospace font exceeds the 20px default (~23.1px in Windows Consolas, ~25px in Linux/macOS).
      expect(gutter("monospace")).toBeGreaterThan(22);
      expect(gutter("sans-serif")).toBe(20);
    } finally {
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
    }
  });
});
