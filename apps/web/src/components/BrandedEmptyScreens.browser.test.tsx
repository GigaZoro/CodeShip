import { RegistryProvider } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { BRAND_MARK_CUTS } from "@t3tools/shared/brandMark";
import { BUILT_IN_THEMES, type ThemeAppearance } from "@t3tools/shared/themePalettes";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import indexHtml from "../../index.html?raw";
import "~/index.css";
import { render } from "../../test/render";
import { environmentCatalog } from "../connection/catalog";
import { environmentThreadShells } from "../state/threads";
import { applyThemePalette, getThemeColorsForMode, themeColorContrast } from "../themePalette";
import {
  BrandedEmptyIllustration,
  BrandedEmptyScreen,
  type BrandedScreenKind,
} from "./BrandedEmptyIllustration";
import { HostedEmptyState } from "./HostedEmptyState";
import { NoActiveThreadState } from "./NoActiveThreadState";
import { NoProjectsHero } from "./NoProjectsHero";

vi.mock("~/cloud/publicConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/cloud/publicConfig")>()),
  hasCloudPublicConfig: () => false,
}));

const SCREEN_KINDS: ReadonlyArray<BrandedScreenKind> = [
  "new-chat",
  "no-project",
  "all-clear",
  "launch",
];

const BOOT_STYLE = (() => {
  const match = indexHtml.match(/<style>([\s\S]*?)<\/style>/);
  if (!match?.[1]) throw new Error("Missing inline <style> in apps/web/index.html");
  return match[1];
})();

const BOOT_CARD_HTML = (() => {
  const match = indexHtml.match(/<div id="boot-shell">[\s\S]*?<\/div>\s*<\/div>/);
  if (!match?.[0]) throw new Error("Missing #boot-shell in apps/web/index.html");
  return match[0].replace(/\s*<\/div>\s*$/, "");
})();

function setRootMotion(motion: string): Disposable {
  const root = document.documentElement;
  root.dataset.motion = motion;
  return {
    [Symbol.dispose]() {
      delete root.dataset.motion;
    },
  };
}

function preserveRootTheme(): Disposable {
  const root = document.documentElement;
  const style = root.getAttribute("style");
  const wasDark = root.classList.contains("dark");
  const themeId = root.dataset.themeId;
  const themeSelected = root.dataset.themeSelected;
  return {
    [Symbol.dispose]() {
      if (themeId === undefined) delete root.dataset.themeId;
      else root.dataset.themeId = themeId;
      if (themeSelected === undefined) delete root.dataset.themeSelected;
      else root.dataset.themeSelected = themeSelected;
      root.classList.toggle("dark", wasDark);
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
    },
  };
}

async function emulateMediaFeatures(
  features: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): Promise<AsyncDisposable> {
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", { features: [...features] });
  return {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setEmulatedMedia", {
        features: features.map(({ name }) => ({
          name,
          value: name === "forced-colors" ? "none" : "no-preference",
        })),
      });
    },
  };
}

function makeThreadShell(overrides: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: { status: "completed" } as EnvironmentThreadShell["latestRun"],
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  } as EnvironmentThreadShell;
}

function AllScreensShowcase() {
  return (
    <div className="bg-background text-foreground">
      <section data-testid="screen-new-chat" className="bg-background p-4">
        <BrandedEmptyScreen className="gap-3">
          <BrandedEmptyIllustration kind="new-chat" />
          <p data-testid="copy-new-chat" className="text-sm text-muted-foreground">
            Send a message to start the conversation.
          </p>
        </BrandedEmptyScreen>
      </section>
      <section data-testid="screen-no-project">
        <RegistryProvider
          initialValues={[
            [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() }],
          ]}
        >
          <NoProjectsHero />
        </RegistryProvider>
      </section>
      <section data-testid="screen-all-clear">
        <RegistryProvider
          initialValues={[[environmentThreadShells.quietThreadShellsAtom, [makeThreadShell()]]]}
        >
          <NoActiveThreadState />
        </RegistryProvider>
      </section>
      <section data-testid="screen-launch">
        <RegistryProvider>
          <HostedEmptyState />
        </RegistryProvider>
      </section>
    </div>
  );
}

function BootShellHarness() {
  return (
    <div>
      <style>{BOOT_STYLE}</style>
      <div dangerouslySetInnerHTML={{ __html: BOOT_CARD_HTML }} />
    </div>
  );
}

describe("Branded empty, launch and all-clear screens", () => {
  it("draws every variant as an aria-hidden currentColor SVG without hardcoded colours", async () => {
    await using screen = await render(<AllScreensShowcase />);

    const illustrations = SCREEN_KINDS.map((kind) => {
      const svg = screen.container.querySelector<SVGSVGElement>(
        `svg[data-branded-illustration="${kind}"]`,
      );
      expect(svg, `missing illustration for ${kind}`).not.toBeNull();
      expect(svg!.getAttribute("aria-hidden")).toBe("true");
      expect(svg!.getAttribute("focusable")).toBe("false");
      expect(svg!.className.baseVal).toContain("forced-colors:hidden");

      for (const node of [svg!, ...svg!.querySelectorAll<SVGElement>("*")]) {
        for (const attr of ["fill", "stroke"]) {
          const value = node.getAttribute(attr);
          if (value !== null) {
            expect(["none", "currentColor"]).toContain(value);
          }
        }
        expect(node.getAttribute("style")).toBeNull();
      }

      return {
        kind,
        shapes: [...svg!.querySelectorAll("rect, circle, path")].map(
          (el) =>
            `${el.tagName}:${el.getAttribute("d") ?? el.getAttribute("r") ?? el.getAttribute("rx")}`,
        ),
      };
    });

    expect(new Set(illustrations.map((entry) => JSON.stringify(entry.shapes))).size).toBe(
      SCREEN_KINDS.length,
    );
    expect(indexHtml).toContain(BRAND_MARK_CUTS.standard);
  });

  it("meets WCAG 2.2 AA and resolves theme roles across every built-in theme in light and dark", async () => {
    using _theme = preserveRootTheme();
    using _motion = setRootMotion("off");
    await using screen = await render(
      <div>
        <AllScreensShowcase />
        <BootShellHarness />
      </div>,
    );

    const root = document.documentElement;
    const appearances: ReadonlyArray<ThemeAppearance> = ["light", "dark"];
    const snapshots: Array<{
      readonly themeId: string;
      readonly mode: ThemeAppearance;
      readonly primarySvgColor: string;
      readonly successSvgColor: string;
      readonly bootMarkColor: string;
    }> = [];

    for (const theme of BUILT_IN_THEMES) {
      for (const mode of appearances) {
        const palette = getThemeColorsForMode(theme, mode);
        expect(palette).not.toBeNull();

        applyThemePalette(theme.id, mode);
        root.classList.toggle("dark", mode === "dark");
        root.dataset.themeSelected = "true";
        root.style.setProperty("--boot-background", palette!.canvas);
        root.style.setProperty("--boot-foreground", palette!.text);
        root.style.setProperty("--boot-accent", palette!.accent);

        const background = getComputedStyle(
          screen.container.querySelector<HTMLElement>('[data-testid="screen-new-chat"]')!,
        ).backgroundColor;

        for (const copy of [
          screen.container.querySelector<HTMLElement>('[data-testid="copy-new-chat"]')!,
          ...screen.container.querySelectorAll<HTMLElement>(
            '[data-slot="empty-title"], [data-slot="empty-description"]',
          ),
        ]) {
          const fg = getComputedStyle(copy).color;
          expect(
            themeColorContrast(fg, background),
            `${theme.id} (${mode}) contrast for "${copy.textContent}"`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        const bootShell = screen.container.querySelector<HTMLElement>("#boot-shell")!;
        const bootCopy = screen.container.querySelector<HTMLElement>("#boot-shell-copy")!;
        const bootMark = screen.container.querySelector<SVGElement>("#boot-shell-mark")!;
        const bootBg = getComputedStyle(bootShell).backgroundColor;
        const bootCopyFg = getComputedStyle(bootCopy).color;
        expect(
          themeColorContrast(bootCopyFg, bootBg),
          `${theme.id} (${mode}) boot splash copy contrast`,
        ).toBeGreaterThanOrEqual(4.5);

        const launchPrimary = screen.container.querySelector<SVGElement>(
          'svg[data-branded-illustration="launch"] g.text-primary',
        )!;
        const allClearCheck = screen.container.querySelector<SVGElement>(
          'svg[data-branded-illustration="all-clear"] path.text-success-foreground',
        )!;

        const primarySvgColor = getComputedStyle(launchPrimary).color;
        const successSvgColor = getComputedStyle(allClearCheck).color;
        const bootMarkColor = getComputedStyle(bootMark).color;
        expect(primarySvgColor).not.toBe(background);
        expect(successSvgColor).not.toBe(background);
        expect(bootMarkColor).not.toBe(bootBg);

        snapshots.push({
          themeId: theme.id,
          mode,
          primarySvgColor,
          successSvgColor,
          bootMarkColor,
        });
      }
    }

    expect(snapshots).toHaveLength(BUILT_IN_THEMES.length * 2);
    expect(
      new Set(snapshots.map((entry) => `${entry.mode}:${entry.primarySvgColor}`)).size,
    ).toBeGreaterThan(2);
  });

  it("hides decorative SVGs and keeps plain copy visible under forced-colors: active", async () => {
    await using _forcedColors = await emulateMediaFeatures([
      { name: "forced-colors", value: "active" },
    ]);
    using _motion = setRootMotion("off");
    await using screen = await render(
      <div>
        <AllScreensShowcase />
        <BootShellHarness />
      </div>,
    );

    expect(window.matchMedia("(forced-colors: active)").matches).toBe(true);

    for (const kind of SCREEN_KINDS) {
      const svg = screen.container.querySelector<SVGSVGElement>(
        `svg[data-branded-illustration="${kind}"]`,
      )!;
      expect(getComputedStyle(svg).display).toBe("none");
    }
    const bootLogo = screen.container.querySelector<SVGSVGElement>("#boot-shell-logo")!;
    expect(getComputedStyle(bootLogo).display).toBe("none");

    await expect
      .element(screen.getByText("Send a message to start the conversation."))
      .toBeVisible();
    await expect.element(screen.getByText("What should we work on?")).toBeVisible();
    await expect.element(screen.getByText("All clear")).toBeVisible();
    await expect.element(screen.getByText("Every agent has finished.")).toBeVisible();
    await expect.element(screen.getByText("No computer connected")).toBeVisible();
    await expect.element(screen.getByText("Starting T3.CodeShip")).toBeVisible();
  });

  it("runs zero animations at motion level off or prefers-reduced-motion, and one-shot entrance at calm/expressive", async () => {
    {
      using _motion = setRootMotion("off");
      await using screen = await render(
        <div>
          <AllScreensShowcase />
          <BootShellHarness />
        </div>,
      );
      expect(screen.container.getAnimations({ subtree: true })).toEqual([]);
    }

    {
      await using _reduced = await emulateMediaFeatures([
        { name: "prefers-reduced-motion", value: "reduce" },
      ]);
      using _motion = setRootMotion("expressive");
      await using screen = await render(<AllScreensShowcase />);
      expect(screen.container.getAnimations({ subtree: true })).toEqual([]);
    }

    for (const level of ["calm", "expressive"] as const) {
      await using _noPref = await emulateMediaFeatures([
        { name: "prefers-reduced-motion", value: "no-preference" },
      ]);
      using _motion = setRootMotion(level);
      await using screen = await render(
        <BrandedEmptyScreen>
          <BrandedEmptyIllustration kind="all-clear" />
          <p>Every agent has finished.</p>
        </BrandedEmptyScreen>,
      );
      const animations = screen.container.getAnimations({ subtree: true });
      expect(animations.length).toBeGreaterThan(0);
      for (const animation of animations) {
        expect(animation.effect?.getTiming().iterations).toBe(1);
      }
    }
  });

  it("switches NoActiveThreadState to All clear only when active threads exist and all are ready", async () => {
    const workingThread = makeThreadShell({
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-live"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-12-02T07:00:00.000Z",
      },
    });

    {
      await using screen = await render(
        <RegistryProvider initialValues={[[environmentThreadShells.quietThreadShellsAtom, []]]}>
          <NoActiveThreadState />
        </RegistryProvider>,
      );
      await expect.element(screen.getByText("Pick a thread to continue")).toBeVisible();
      expect(
        screen.container.querySelector('svg[data-branded-illustration="new-chat"]'),
      ).not.toBeNull();
    }

    {
      await using screen = await render(
        <RegistryProvider
          initialValues={[
            [environmentThreadShells.quietThreadShellsAtom, [makeThreadShell(), workingThread]],
          ]}
        >
          <NoActiveThreadState />
        </RegistryProvider>,
      );
      await expect.element(screen.getByText("Pick a thread to continue")).toBeVisible();
      expect(
        screen.container.querySelector('svg[data-branded-illustration="all-clear"]'),
      ).toBeNull();
    }

    {
      await using screen = await render(
        <RegistryProvider
          initialValues={[[environmentThreadShells.quietThreadShellsAtom, [makeThreadShell()]]]}
        >
          <NoActiveThreadState />
        </RegistryProvider>,
      );
      await expect.element(screen.getByText("All clear")).toBeVisible();
      await expect.element(screen.getByText("Every agent has finished.")).toBeVisible();
      expect(
        screen.container.querySelector('svg[data-branded-illustration="all-clear"]'),
      ).not.toBeNull();
    }
  });
});
