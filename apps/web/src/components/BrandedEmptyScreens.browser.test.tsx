import { RegistryProvider } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerSettings,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { BRAND_MARK_CUTS } from "@t3tools/shared/brandMark";
import { BUILT_IN_THEMES, type ThemeAppearance } from "@t3tools/shared/themePalettes";
import "culori/css";
import { converter, parse } from "culori/fn";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import indexHtml from "../../index.html?raw";
import "~/index.css";
import { render } from "../../test/render";
import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { threadEnvironment } from "../state/threads";
import { applyThemePalette, getThemeColorsForMode } from "../themePalette";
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

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");
const PROJECT_ID = ProjectId.make("project-1");
const NOW = DateTime.makeUnsafe("2026-12-02T07:00:00.000Z");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const toSrgb = converter("rgb");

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
  return match[0];
})();

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function parseSrgbWithAlpha(cssColor: string): {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly alpha: number;
} {
  const parsed = parse(cssColor);
  const rgb = parsed === undefined ? undefined : toSrgb(parsed);
  if (
    rgb === undefined ||
    !Number.isFinite(rgb.r) ||
    !Number.isFinite(rgb.g) ||
    !Number.isFinite(rgb.b)
  ) {
    throw new Error(`Unable to parse CSS color "${cssColor}"`);
  }
  return {
    r: clamp01(rgb.r),
    g: clamp01(rgb.g),
    b: clamp01(rgb.b),
    alpha: clamp01(rgb.alpha ?? 1),
  };
}

function relativeLuminance(rgb: {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}): number {
  const linearize = (channel: number) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

/** Porter-Duff source-over of `foregroundCss` onto opaque `backgroundCss`, then WCAG 2.x contrast. */
function compositedColorContrast(foregroundCss: string, backgroundCss: string): number {
  const fg = parseSrgbWithAlpha(foregroundCss);
  const bg = parseSrgbWithAlpha(backgroundCss);
  if (bg.alpha < 0.999) {
    throw new Error(`Expected opaque background color, got "${backgroundCss}" (alpha=${bg.alpha})`);
  }
  const composited = {
    r: fg.r * fg.alpha + bg.r * (1 - fg.alpha),
    g: fg.g * fg.alpha + bg.g * (1 - fg.alpha),
    b: fg.b * fg.alpha + bg.b * (1 - fg.alpha),
  };
  const fgLuminance = relativeLuminance(composited);
  const bgLuminance = relativeLuminance(bg);
  const lighter = Math.max(fgLuminance, bgLuminance);
  const darker = Math.min(fgLuminance, bgLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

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

function makeV2ThreadShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: PROVIDER_INSTANCE_ID,
    modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make(`run-${id}`),
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

interface SeedMachine {
  readonly environmentId: EnvironmentId;
  readonly enabled?: boolean;
  readonly phase?: SupervisorConnectionState["phase"];
  readonly shellStatus?: EnvironmentShellState["status"];
  readonly hasSnapshot?: boolean;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly settings?: ServerSettings | null;
}

function liveEnvironmentInitialValues(machines: ReadonlyArray<SeedMachine>) {
  const catalog: EnvironmentCatalogState = {
    isReady: true,
    entries: new Map(
      machines.map((machine) => [
        machine.environmentId,
        {
          target:
            machine.environmentId === LOCAL
              ? new PrimaryConnectionTarget({
                  environmentId: machine.environmentId,
                  label: machine.environmentId,
                  httpBaseUrl: `https://${machine.environmentId}.example.test`,
                  wsBaseUrl: `wss://${machine.environmentId}.example.test`,
                })
              : new BearerConnectionTarget({
                  environmentId: machine.environmentId,
                  connectionId: machine.environmentId,
                  label: machine.environmentId,
                }),
          profile: Option.none(),
          enabled: machine.enabled ?? true,
        },
      ]),
    ),
  };

  return [
    [environmentCatalog.catalogValueAtom, catalog] as const,
    ...machines.flatMap((machine) => {
      const phase = machine.phase ?? "connected";
      const shellStatus = machine.shellStatus ?? "live";
      const hasSnapshot = machine.hasSnapshot ?? shellStatus !== "empty";
      const snapshot: OrchestrationV2ShellSnapshot | null = hasSnapshot
        ? {
            schemaVersion: 1,
            snapshotSequence: 1,
            projects: [],
            threads: [...(machine.threads ?? [])],
            archivedThreads: [],
          }
        : null;
      const shellState: EnvironmentShellState = {
        ...EMPTY_SHELL_STATE,
        status: shellStatus,
        snapshot: Option.fromNullishOr(snapshot),
        error: Option.none(),
        generation: hasSnapshot ? 1 : 0,
      };

      return [
        [
          environmentCatalog.stateAtom(machine.environmentId),
          AsyncResult.success({
            ...AVAILABLE_CONNECTION_STATE,
            desired: machine.enabled ?? true,
            phase,
          }),
        ] as const,
        [
          environmentShell.stateAtom(machine.environmentId),
          AsyncResult.success(shellState),
        ] as const,
        [threadEnvironment.snapshotAtom(machine.environmentId), snapshot] as const,
        [
          serverEnvironment.settingsValueAtom(machine.environmentId),
          machine.settings === undefined ? DEFAULT_SERVER_SETTINGS : machine.settings,
        ] as const,
      ];
    }),
  ];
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
          initialValues={liveEnvironmentInitialValues([
            { environmentId: LOCAL, threads: [makeV2ThreadShell("showcase-ready")] },
          ])}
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
  it("draws every variant as an aria-hidden currentColor SVG without hardcoded colours and renders language-neutral boot copy", async () => {
    await using screen = await render(
      <div>
        <AllScreensShowcase />
        <BootShellHarness />
      </div>,
    );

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

    const bootShellCard = screen.container.querySelector<HTMLElement>("#boot-shell-card")!;
    const bootShellCopy = screen.container.querySelector<HTMLElement>("#boot-shell-copy")!;
    expect(bootShellCard.getAttribute("aria-label")).toBeNull();
    expect(bootShellCopy.textContent).toBe("T3.CodeShip");
    expect(BOOT_CARD_HTML).not.toContain("Starting");
  });

  it("meets WCAG 2.2 AA after Porter-Duff alpha compositing across default light/dark startup and every built-in theme", async () => {
    expect(compositedColorContrast("rgba(255, 255, 255, 0.01)", "rgb(0, 0, 0)")).toBeLessThan(1.05);
    expect(compositedColorContrast("color(srgb 1 1 1 / 0.01)", "rgb(0, 0, 0)")).toBeLessThan(1.05);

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

    const assertCurrentScreenContrast = (label: string, mode: ThemeAppearance) => {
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
          compositedColorContrast(fg, background),
          `${label} (${mode}) contrast for "${copy.textContent}"`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      const bootShell = screen.container.querySelector<HTMLElement>("#boot-shell")!;
      const bootCopy = screen.container.querySelector<HTMLElement>("#boot-shell-copy")!;
      const bootMark = screen.container.querySelector<SVGElement>("#boot-shell-mark")!;
      const bootBg = getComputedStyle(bootShell).backgroundColor;
      const bootCopyFg = getComputedStyle(bootCopy).color;
      expect(
        compositedColorContrast(bootCopyFg, bootBg),
        `${label} (${mode}) boot splash copy contrast`,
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

      return { primarySvgColor, successSvgColor, bootMarkColor };
    };

    for (const mode of appearances) {
      applyThemePalette(mode, mode);
      root.classList.toggle("dark", mode === "dark");
      delete root.dataset.themeSelected;
      delete root.dataset.themeId;
      root.style.removeProperty("--boot-background");
      root.style.removeProperty("--boot-foreground");
      root.style.removeProperty("--boot-accent");

      expect(root.dataset.themeSelected).toBeUndefined();
      assertCurrentScreenContrast("default-startup", mode);
    }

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

        const colors = assertCurrentScreenContrast(theme.id, mode);
        snapshots.push({
          themeId: theme.id,
          mode,
          ...colors,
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
    const bootCopy = screen.container.querySelector<HTMLElement>("#boot-shell-copy")!;
    expect(bootCopy.textContent).toBe("T3.CodeShip");
    await expect.element(bootCopy).toBeVisible();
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

  it("switches NoActiveThreadState to All clear only when enabled machines are live and all active threads including hidden ones are ready", async () => {
    const runningThread = makeV2ThreadShell("running-thread", {
      activeRunId: RunId.make("run-live"),
      status: "running",
      tags: ["background"],
    });

    {
      await using screen = await render(
        <RegistryProvider
          initialValues={liveEnvironmentInitialValues([{ environmentId: LOCAL, threads: [] }])}
        >
          <NoActiveThreadState />
        </RegistryProvider>,
      );
      await expect.element(screen.getByText("Pick a thread to continue")).toBeVisible();
      expect(
        screen.container.querySelector('svg[data-branded-illustration="new-chat"]'),
      ).not.toBeNull();
    }

    // 1. One visible ready thread + one tag-hidden running thread -> not All clear.
    {
      await using screen = await render(
        <RegistryProvider
          initialValues={liveEnvironmentInitialValues([
            {
              environmentId: LOCAL,
              threads: [makeV2ThreadShell("visible-ready"), runningThread],
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                hideTaggedThreads: true,
                hiddenThreadTags: ["background"],
              },
            },
          ])}
        >
          <NoActiveThreadState />
        </RegistryProvider>,
      );
      await expect.element(screen.getByText("Pick a thread to continue")).toBeVisible();
      expect(
        screen.container.querySelector('svg[data-branded-illustration="all-clear"]'),
      ).toBeNull();
    }

    // 2. One enabled machine all ready + one disabled machine with a running thread -> All clear.
    {
      await using screen = await render(
        <RegistryProvider
          initialValues={liveEnvironmentInitialValues([
            {
              environmentId: LOCAL,
              threads: [makeV2ThreadShell("local-ready")],
            },
            {
              environmentId: REMOTE,
              enabled: false,
              phase: "offline",
              shellStatus: "cached",
              threads: [runningThread],
            },
          ])}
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

    // 3. One enabled machine all ready + another enabled machine offline or still loading -> not All clear.
    for (const remoteState of [
      { phase: "offline" as const, shellStatus: "cached" as const },
      { phase: "connected" as const, shellStatus: "synchronizing" as const },
    ]) {
      await using screen = await render(
        <RegistryProvider
          initialValues={liveEnvironmentInitialValues([
            {
              environmentId: LOCAL,
              threads: [makeV2ThreadShell("local-ready")],
            },
            {
              environmentId: REMOTE,
              threads: [makeV2ThreadShell("remote-ready")],
              ...remoteState,
            },
          ])}
        >
          <NoActiveThreadState />
        </RegistryProvider>,
      );
      await expect.element(screen.getByText("Pick a thread to continue")).toBeVisible();
      expect(
        screen.container.querySelector('svg[data-branded-illustration="all-clear"]'),
      ).toBeNull();
    }

    // 4. All enabled machines connected/loaded and all active threads ready -> All clear.
    {
      await using screen = await render(
        <RegistryProvider
          initialValues={liveEnvironmentInitialValues([
            {
              environmentId: LOCAL,
              threads: [
                makeV2ThreadShell("local-ready"),
                makeV2ThreadShell("local-hidden-ready", { tags: ["background"] }),
              ],
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                hideTaggedThreads: true,
                hiddenThreadTags: ["background"],
              },
            },
            {
              environmentId: REMOTE,
              threads: [makeV2ThreadShell("remote-ready")],
            },
          ])}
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
