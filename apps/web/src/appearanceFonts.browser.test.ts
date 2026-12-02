import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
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
  it("loads Inter Variable and JetBrains Mono Variable with zero CLS and metric-matched fallbacks", async () => {
    using _rootStyle = saveRootStyle();
    const shifts: Array<{ readonly value: number; readonly hadRecentInput: boolean }> = [];
    const observer =
      typeof PerformanceObserver !== "undefined"
        ? new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              const shift = entry as PerformanceEntry & {
                value?: number;
                hadRecentInput?: boolean;
              };
              shifts.push({
                value: shift.value ?? 0,
                hadRecentInput: shift.hadRecentInput ?? false,
              });
            }
          })
        : null;
    observer?.observe({ type: "layout-shift", buffered: true });

    try {
      // No routing needed; renders static prose and code blocks to measure font loading and CLS.
      await using screen = await render(
        createElement(
          "div",
          { style: { width: "420px" } },
          createElement(
            "p",
            {
              "data-testid": "prose",
              className: "font-sans text-sm",
              style: { margin: 0 },
            },
            "Settings & Preferences — Appearance, Keyboard Shortcuts, Providers",
          ),
          createElement(
            "p",
            {
              "data-testid": "prose-fallback",
              className: "text-sm",
              style: { margin: 0, fontFamily: '"Inter Variable Fallback"' },
            },
            "Settings & Preferences — Appearance, Keyboard Shortcuts, Providers",
          ),
          createElement(
            "pre",
            {
              "data-testid": "code",
              className: "font-mono text-xs",
              style: { margin: 0 },
            },
            "export function hello(name: string): string { return name; }",
          ),
          createElement(
            "pre",
            {
              "data-testid": "code-fallback",
              className: "text-xs",
              style: { margin: 0, fontFamily: '"JetBrains Mono Variable Fallback"' },
            },
            "export function hello(name: string): string { return name; }",
          ),
        ),
        { router: false },
      );

      await document.fonts.ready;

      const loadedFamilies = new Set(
        Array.from(document.fonts)
          .filter((face) => face.status === "loaded")
          .map((face) => normalizeFamilyName(face.family)),
      );
      expect(loadedFamilies.has("Inter Variable")).toBe(true);
      expect(loadedFamilies.has("JetBrains Mono Variable")).toBe(true);

      const proseEl = screen.getByTestId("prose").element();
      const proseFallbackEl = screen.getByTestId("prose-fallback").element();
      const codeEl = screen.getByTestId("code").element();
      const codeFallbackEl = screen.getByTestId("code-fallback").element();

      expect(firstComputedFamily(proseEl)).toBe("Inter Variable");
      expect(firstComputedFamily(codeEl)).toBe("JetBrains Mono Variable");
      expect(resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK)).toBe("Inter Variable");
      expect(resolveDefaultFamilyLabel(DEFAULT_CODE_FONT_STACK)).toBe("JetBrains Mono Variable");
      expect(isMonospaceFamily("JetBrains Mono Variable")).toBe(true);

      // Metric-compatible fallback boxes match the bundled webfonts with zero height shift.
      expect(proseFallbackEl.getBoundingClientRect().height).toBe(
        proseEl.getBoundingClientRect().height,
      );
      expect(codeFallbackEl.getBoundingClientRect().height).toBe(
        codeEl.getBoundingClientRect().height,
      );

      const cls = shifts
        .filter((entry) => !entry.hadRecentInput)
        .reduce((sum, entry) => sum + entry.value, 0);
      expect(cls).toBe(0);
    } finally {
      observer?.disconnect();
    }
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
      // `0. ` in a 14px monospace font is about 25px, past the 20px default.
      expect(gutter("monospace")).toBeGreaterThan(24);
      expect(gutter("sans-serif")).toBe(20);
    } finally {
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
    }
  });
});
