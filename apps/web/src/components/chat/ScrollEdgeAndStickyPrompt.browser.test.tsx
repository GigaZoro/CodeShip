import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type ClientSettings,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewResult,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { emulateMediaFeatures } from "../../../test/emulatedMedia";
import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { makeThreadFixture } from "~/test-fixtures";
import { MessagesTimeline } from "./MessagesTimeline";
import type { TimelineNavigation, TimelineViewport } from "./timelineViewport";
import { Sidebar, SidebarContent, SidebarGroup, SidebarProvider } from "../ui/sidebar";
import { ScrollArea } from "../ui/scroll-area";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const diffMockState = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  preview: null as unknown as ResultAtom<ReviewDiffPreviewResult>,
  config: null as Atom.Atom<null> | null,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
}));

vi.mock("~/state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const fallbackConfig = Atom.make(null);
  return {
    serverEnvironment: { configValueAtom: () => diffMockState.config ?? fallbackConfig },
    environmentServerConfigsAtom: Atom.make(new Map()),
    primaryServerKeybindingsAtom: Atom.make([]),
  };
});
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: () => diffMockState.preview,
    branchCommits: () => diffMockState.commits,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: () => diffMockState.status,
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? diffMockState.localRefs : diffMockState.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useQuietThreadShell: () => diffMockState.thread,
  useProject: () => ({ workspaceRoot: "/project", repositoryIdentity: null }),
  useProjects: () => [],
  useServerConfigs: () => new Map(),
  readThreadShell: () => null,
  useThreadCheckpointSummaries: () => [],
  useQuietThreadVisibleTurnItems: () => [],
  useQuietThreadProjection: () => null,
  useAssistantMessageText: () => null,
}));
vi.mock("~/state/filesystem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/filesystem")>();
  return {
    filesystemEnvironment: actual.filesystemEnvironment,
    useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  };
});
vi.mock("~/hooks/useThreadRouteTarget", () => ({
  useThreadRouteRef: () => diffMockState.threadRef,
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  getRenderedAppearance: () => "light",
  subscribeRenderedAppearance: () => () => {},
  useRenderedAppearance: () => "light",
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: () => ({ data: null, error: null, isPending: false }),
  useTurnItemDetail: () => ({ data: null, error: null, isPending: false }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("../DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "../DiffPanel";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-12-02T07:00:00.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

function makeTimelineProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    foldFinishedWork: "never",
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    threadDetailRef: null,
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: false,
    onIsAtEndChange: () => {},
  };
}

function makeMessageEntry(id: string, role: "user" | "assistant", text: string): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  };
}

function makeLongTurnEntries(promptText: string): Entry[] {
  return [
    makeMessageEntry("user-1", "user", promptText),
    ...Array.from({ length: 18 }, (_, index) =>
      makeMessageEntry(
        `assistant-${index}`,
        "assistant",
        `Step ${index + 1}: inspecting layout metrics and verifying scroll range behavior across surfaces.\n\nAdditional details for block ${index + 1} so the timeline overflows comfortably.`,
      ),
    ),
  ];
}

/** The mounted timeline's scroller, once its initial end scroll has landed. */
async function overflowingScroller(listRef: TimelineProps["listRef"]): Promise<HTMLElement> {
  return await vi.waitFor(() => {
    const node = listRef.current?.getScrollableNode() as HTMLElement | undefined;
    expect(node).toBeDefined();
    expect(node!.scrollHeight).toBeGreaterThan(node!.clientHeight + 200);
    expect(node!.scrollTop).toBeGreaterThan(100);
    return node!;
  });
}

async function stickyPromptButton(container: Element): Promise<HTMLButtonElement> {
  return await vi.waitFor(() => {
    const button = container.querySelector<HTMLButtonElement>(
      "[data-sticky-current-prompt] button",
    );
    expect(button).not.toBeNull();
    return button!;
  });
}

function buildUnifiedPatch(lineCount: number): string {
  const added = Array.from(
    { length: lineCount },
    (_, index) => `+export const line${index} = ${index};`,
  ).join("\n");
  return `diff --git a/src/feature.ts b/src/feature.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/feature.ts\n@@ -0,0 +1,${lineCount} @@\n${added}\n`;
}

function setupDiffPanel(patch: string) {
  const cwd = "/project-worktree";
  const reset = () => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({ collapsedFileKeysByScopeKey: {} });
  };
  reset();
  diffMockState.threadRef = {
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-diff"),
  };
  diffMockState.thread = makeThreadFixture({
    ...diffMockState.threadRef,
    id: diffMockState.threadRef.threadId,
    projectId: ProjectId.make("project"),
    branch: "dev",
    worktreePath: cwd,
  });
  const previewResult: ReviewDiffPreviewResult = {
    cwd,
    generatedAt: DateTime.makeUnsafe(CREATED_AT),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: "main",
        headRef: "dev",
        diff: patch,
        diffHash: `hash-${patch.length}`,
        truncated: false,
      },
    ],
  };
  diffMockState.preview = Atom.make(AsyncResult.success(previewResult));
  diffMockState.config = Atom.make(null);
  diffMockState.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: false,
      workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const emptyRefs: VcsListRefsResult = {
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: 0,
    refs: [],
  };
  diffMockState.localRefs = Atom.make(AsyncResult.success(emptyRefs));
  diffMockState.remoteRefs = Atom.make(AsyncResult.success(emptyRefs));
  diffMockState.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));
  const registry = AtomRegistry.make();
  return {
    registry,
    threadRef: diffMockState.threadRef,
    [Symbol.dispose]() {
      registry.dispose();
      reset();
    },
  };
}

function setDarkAppearance(enabled: boolean): Disposable {
  const root = document.documentElement;
  const hadDark = root.classList.contains("dark");
  root.classList.toggle("dark", enabled);
  return {
    [Symbol.dispose]() {
      root.classList.toggle("dark", hadDark);
    },
  };
}

interface ObservedLayoutShift {
  readonly value: number;
  readonly hadRecentInput: boolean;
  readonly sources: ReadonlyArray<{
    readonly rowId: string | null;
    readonly prevY: number;
    readonly currY: number;
    readonly width: number;
    readonly height: number;
  }>;
}

function observeCumulativeLayoutShift() {
  let cls = 0;
  const counted: Array<ObservedLayoutShift> = [];
  const record = (entry: PerformanceEntry) => {
    const shift = entry as PerformanceEntry & {
      hadRecentInput?: boolean;
      value?: number;
      sources?: ReadonlyArray<{
        node: Node | null;
        previousRect: DOMRectReadOnly;
        currentRect: DOMRectReadOnly;
      }>;
    };
    if (!shift.hadRecentInput && typeof shift.value === "number") {
      cls += shift.value;
      counted.push({
        value: shift.value,
        hadRecentInput: Boolean(shift.hadRecentInput),
        sources: (shift.sources ?? []).map((source) => ({
          rowId:
            source.node instanceof HTMLElement
              ? (source.node.closest<HTMLElement>("[data-timeline-row-id]")?.dataset
                  .timelineRowId ?? null)
              : null,
          prevY: Math.round(source.previousRect.y),
          currY: Math.round(source.currentRect.y),
          width: Math.round(source.currentRect.width),
          height: Math.round(source.currentRect.height),
        })),
      });
    }
  };
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      record(entry);
    }
  });
  observer.observe({ type: "layout-shift", buffered: false });
  return {
    takeScore() {
      for (const entry of observer.takeRecords()) {
        record(entry);
      }
      return cls;
    },
    describeCountedShifts() {
      return JSON.stringify(counted);
    },
    [Symbol.dispose]() {
      observer.disconnect();
    },
  };
}

function trackScrollEndAt(
  scroller: HTMLElement,
  targetScrollTop: number,
): { readonly settled: () => boolean } & Disposable {
  let didSettle = false;
  const onScrollEnd = () => {
    if (Math.abs(scroller.scrollTop - targetScrollTop) <= 1) {
      didSettle = true;
    }
  };
  scroller.addEventListener("scrollend", onScrollEnd);
  return {
    settled: () => didSettle,
    [Symbol.dispose]() {
      scroller.removeEventListener("scrollend", onScrollEnd);
    },
  };
}

function srgbPixel(cssColor: string): [number, number, number, number] {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = cssColor;
  context.fillRect(0, 0, 1, 1);
  const data = context.getImageData(0, 0, 1, 1).data;
  return [data[0]!, data[1]!, data[2]!, data[3]!];
}

function relativeLuminance([r, g, b]: [number, number, number, number]): number {
  const channel = (value: number) => {
    const normalized = value / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(foregroundCss: string, backgroundCss: string): number {
  const fg = srgbPixel(foregroundCss);
  const bg = srgbPixel(backgroundCss);
  expect(bg[3]).toBe(255);
  const l1 = Math.max(relativeLuminance(fg), relativeLuminance(bg));
  const l2 = Math.min(relativeLuminance(fg), relativeLuminance(bg));
  return (l1 + 0.05) / (l2 + 0.05);
}

function sizedContainer(height = 320, width = 760): HTMLDivElement {
  const container = document.createElement("div");
  container.style.cssText = `height: ${height}px; width: ${width}px; display: flex; flex-direction: column; overflow: hidden;`;
  return container;
}

describe("CSS scroll-driven edge shadows", () => {
  it("drives the sidebar scroll-edge shadow strictly from CSS scroll state without JS scroll listeners", async () => {
    await page.viewport(1280, 800);
    // Verify ScrollArea scrollEdgeShadow adds zero JS scroll listeners beyond Base UI's viewport.
    let baselineScrollListeners = 0;
    {
      using baselineSpy = vi.spyOn(EventTarget.prototype, "addEventListener");
      await using _baseline = await render(
        <ScrollArea className="h-40 w-60">
          <div style={{ height: 400 }}>Tall content</div>
        </ScrollArea>,
        { container: sizedContainer(160, 240), router: false /* isolated ScrollArea baseline */ },
      );
      baselineScrollListeners = baselineSpy.mock.calls.filter(([type]) => type === "scroll").length;
    }
    {
      using edgeSpy = vi.spyOn(EventTarget.prototype, "addEventListener");
      await using _plainEdge = await render(
        <ScrollArea scrollEdgeShadow className="h-40 w-60">
          <div style={{ height: 400 }}>Tall content</div>
        </ScrollArea>,
        { container: sizedContainer(160, 240), router: false /* isolated ScrollArea check */ },
      );
      const scrollEdgeListeners = edgeSpy.mock.calls.filter(([type]) => type === "scroll").length;
      expect(scrollEdgeListeners).toBe(baselineScrollListeners);
    }

    const sidebarTree = (rowCount: number) => (
      <SidebarProvider defaultOpen className="min-h-0 h-full">
        <Sidebar collapsible="none" className="h-full">
          <SidebarContent>
            <SidebarGroup>
              {Array.from({ length: rowCount }, (_, index) => (
                <div key={index} className="h-9 shrink-0 px-2 text-sm">
                  Thread {index}
                </div>
              ))}
            </SidebarGroup>
          </SidebarContent>
        </Sidebar>
      </SidebarProvider>
    );

    await using screen = await render(sidebarTree(2), {
      container: sizedContainer(260, 300),
      router: false /* isolated sidebar harness */,
    });

    const shadow = screen.container.querySelector<HTMLElement>('[data-scroll-edge-shadow="top"]');
    expect(shadow).not.toBeNull();
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;

    // Non-scrollable content keeps opacity strictly 0.
    expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight);
    expect(getComputedStyle(shadow!).opacity).toBe("0");

    // Scrollable content at scrollTop === 0 keeps opacity strictly 0.
    await screen.rerender(sidebarTree(24));
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight + 100);
      expect(getComputedStyle(shadow!).opacity).toBe("0");
    });

    // Scrolling past the 24px ramp reveals the shadow via CSS scroll timeline.
    viewport.scrollTop = 48;
    await vi.waitFor(() => {
      expect(Number(getComputedStyle(shadow!).opacity)).toBeGreaterThan(0.9);
    });

    // Forced-colors mode disables and hides the decorative scroll-edge shadow.
    await using _forcedColors = await emulateMediaFeatures([
      { name: "forced-colors", value: "active" },
    ]);
    await vi.waitFor(() => {
      expect(getComputedStyle(shadow!).display).toBe("none");
    });
  });

  it("drives the diff pane scroll-edge shadow from CSS scroll state", async () => {
    await page.viewport(1280, 800);
    {
      using shortContext = setupDiffPanel(buildUnifiedPatch(2));
      await using shortScreen = await render(
        <RegistryContext.Provider value={shortContext.registry}>
          <DiffPanel
            mode="embedded"
            composerDraftTarget={shortContext.threadRef}
            workspaceMutationId={null}
            visible
          />
        </RegistryContext.Provider>,
        { container: sizedContainer(360, 720) },
      );

      await expect
        .poll(() => {
          const scroller = shortScreen.container.querySelector<HTMLElement>(
            ".scroll-edge-shadow-target",
          );
          if (!scroller || scroller.clientHeight === 0) return null;
          return scroller.scrollHeight - scroller.clientHeight;
        })
        .toBe(0);
      const shadow = shortScreen.container.querySelector<HTMLElement>(
        '[data-scroll-edge-shadow="top"]',
      )!;
      expect(getComputedStyle(shadow).opacity).toBe("0");
    }

    using tallContext = setupDiffPanel(buildUnifiedPatch(80));
    await using tallScreen = await render(
      <RegistryContext.Provider value={tallContext.registry}>
        <DiffPanel
          mode="embedded"
          composerDraftTarget={tallContext.threadRef}
          workspaceMutationId={null}
          visible
        />
      </RegistryContext.Provider>,
      { container: sizedContainer(260, 720) },
    );

    const getScroller = () =>
      tallScreen.container.querySelector<HTMLElement>(".scroll-edge-shadow-target");
    await expect
      .poll(() => {
        const node = getScroller();
        return node ? node.scrollHeight - node.clientHeight : 0;
      })
      .toBeGreaterThan(80);
    const scroller = getScroller()!;
    const shadow = tallScreen.container.querySelector<HTMLElement>(
      '[data-scroll-edge-shadow="top"]',
    )!;
    expect(getComputedStyle(shadow).opacity).toBe("0");

    scroller.scrollTop = 48;
    await vi.waitFor(() => {
      expect(Number(getComputedStyle(shadow).opacity)).toBeGreaterThan(0.9);
    });

    scroller.scrollTop = 0;
    await vi.waitFor(() => {
      expect(getComputedStyle(shadow).opacity).toBe("0");
    });
  });

  it("drives the raw-patch diff scroll-edge shadow from the single vertical scroller", async () => {
    await page.viewport(1280, 800);
    const rawPatch = Array.from(
      { length: 90 },
      (_, index) => `raw patch line ${index + 1}: non-unified output segment ${"x".repeat(120)}`,
    ).join("\n");
    using rawContext = setupDiffPanel(rawPatch);
    // Use a 700px container (> 72vh at 800px viewport) so any inner max-h-[72vh] trap would steal scrolling.
    await using rawScreen = await render(
      <RegistryContext.Provider value={rawContext.registry}>
        <DiffPanel
          mode="embedded"
          composerDraftTarget={rawContext.threadRef}
          workspaceMutationId={null}
          visible
        />
      </RegistryContext.Provider>,
      { container: sizedContainer(700, 720) },
    );

    const pre = await vi.waitFor(() => {
      const node = rawScreen.container.querySelector<HTMLPreElement>("pre");
      expect(node).not.toBeNull();
      expect(node!.textContent).toContain("raw patch line 1:");
      return node!;
    });
    // Identify the actual vertical scroller from `<pre>` up to the panel container.
    const findVerticalScroller = (start: HTMLElement): HTMLElement | null => {
      let current: HTMLElement | null = start;
      while (current && current !== rawScreen.container) {
        const { overflowY } = getComputedStyle(current);
        if (
          (overflowY === "auto" || overflowY === "scroll") &&
          current.scrollHeight > current.clientHeight + 20
        ) {
          return current;
        }
        current = current.parentElement;
      }
      return null;
    };

    const actualScroller = await vi.waitFor(() => {
      const node = findVerticalScroller(pre);
      expect(node).not.toBeNull();
      return node!;
    });
    const shadow = rawScreen.container.querySelector<HTMLElement>(
      '[data-scroll-edge-shadow="top"]',
    )!;
    expect(actualScroller.classList.contains("scroll-edge-shadow-target")).toBe(true);
    expect(getComputedStyle(shadow).opacity).toBe("0");

    actualScroller.scrollTop = 48;
    await vi.waitFor(() => {
      expect(Number(getComputedStyle(shadow).opacity)).toBeGreaterThan(0);
    });

    actualScroller.scrollTop = 0;
    await vi.waitFor(() => {
      expect(getComputedStyle(shadow).opacity).toBe("0");
    });
  });
});

describe("Timeline scroll-edge shadow and sticky current-prompt header", () => {
  it("shows the sticky prompt header when scrolled during a long turn, jumps back on click, keeps CLS 0, and meets WCAG AA in light and dark", async () => {
    await page.viewport(1280, 800);
    const props = makeTimelineProps();
    const promptText = "Refactor timeline scroll shadows and add a one-line sticky prompt header";
    const entries = makeLongTurnEntries(promptText);

    let idleScrollListeners = 0;
    {
      using addListenerSpy = vi.spyOn(EventTarget.prototype, "addEventListener");
      await using _idleProbe = await render(
        <MessagesTimeline {...props} isWorking={false} timelineEntries={entries} />,
        { container: sizedContainer(300, 760) },
      );
      idleScrollListeners = addListenerSpy.mock.calls.filter(([type]) => type === "scroll").length;
    }

    const workingProps = makeTimelineProps();
    const renderWorking = (isWorking: boolean, resolvedTheme: "light" | "dark" = "light") => (
      <MessagesTimeline
        {...workingProps}
        isWorking={isWorking}
        resolvedTheme={resolvedTheme}
        topFadeEnabled
        timelineEntries={entries}
      />
    );

    using mountSpy = vi.spyOn(EventTarget.prototype, "addEventListener");
    await using screen = await render(renderWorking(true, "light"), {
      container: sizedContainer(300, 760),
    });
    const workingScrollListeners = mountSpy.mock.calls.filter(([type]) => type === "scroll").length;
    mountSpy.mockRestore();
    // Working mode + scroll-edge shadow + sticky prompt add zero extra JS scroll listeners.
    expect(workingScrollListeners).toBe(idleScrollListeners);

    const scroller = await overflowingScroller(workingProps.listRef);
    const shadow = screen.container.querySelector<HTMLElement>('[data-scroll-edge-shadow="top"]');
    expect(shadow).not.toBeNull();

    // Pre-visit 0, 260, and 520 so LegendList mounts and measures row heights across the full 0..520 span before measuring CLS.
    await act(() => {
      // Follow lets go of the initial end scroll in the app; this mount has no follow hook.
      workingProps.listRef.current!.cancelScroll();
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Step 1:");
      expect(workingProps.listRef.current!.getState().scroll).toBe(0);
      expect(screen.container.querySelector("[data-sticky-current-prompt]")).toBeNull();
    });
    await act(() => {
      scroller.scrollTop = 260;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Step 4:");
      expect(workingProps.listRef.current!.getState().scroll).toBe(260);
      expect(screen.container.querySelector("[data-sticky-current-prompt]")).not.toBeNull();
    });
    await act(() => {
      scroller.scrollTop = 520;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Step 7:");
      const state = workingProps.listRef.current!.getState();
      expect(state.scroll).toBe(520);
      for (let index = 0; index <= 7; index += 1) {
        expect(state.sizeAtIndex(index)).toBeGreaterThan(0);
      }
    });
    await act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(scroller.scrollTop).toBe(0);
      expect(workingProps.listRef.current!.getState().scroll).toBe(0);
      expect(getComputedStyle(shadow!).opacity).toBe("0");
      expect(screen.container.querySelector("[data-sticky-current-prompt]")).toBeNull();
    });

    using clsObserver = observeCumulativeLayoutShift();

    // Scroll deep into the working turn: both scroll-edge shadow and sticky prompt appear.
    await act(() => {
      scroller.scrollTop = 520;
      scroller.dispatchEvent(new Event("scroll"));
    });

    const stickyButton = await vi.waitFor(() => {
      expect(Number(getComputedStyle(shadow!).opacity)).toBeGreaterThan(0.9);
      const button = screen.container.querySelector<HTMLButtonElement>(
        "[data-sticky-current-prompt] button",
      );
      expect(button).not.toBeNull();
      return button!;
    });

    expect(stickyButton.textContent).toContain(promptText);
    const fixedHeight = stickyButton.getBoundingClientRect().height;
    expect(Math.round(fixedHeight)).toBe(36);

    // WCAG 2.2 AA contrast (>= 4.5:1) in light appearance.
    const textSpan = stickyButton.querySelector<HTMLElement>("[data-sticky-current-prompt-text]")!;
    const labelSpan = stickyButton.querySelector<HTMLElement>(
      "[data-sticky-current-prompt-label]",
    )!;
    const lightBg = getComputedStyle(stickyButton).backgroundColor;
    expect(contrastRatio(getComputedStyle(textSpan).color, lightBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(getComputedStyle(labelSpan).color, lightBg)).toBeGreaterThanOrEqual(4.5);

    // WCAG 2.2 AA contrast (>= 4.5:1) in dark appearance, and height never shifts.
    {
      using _dark = setDarkAppearance(true);
      await screen.rerender(renderWorking(true, "dark"));
      const darkButton = screen.container.querySelector<HTMLButtonElement>(
        "[data-sticky-current-prompt] button",
      )!;
      expect(Math.round(darkButton.getBoundingClientRect().height)).toBe(36);
      const darkBg = getComputedStyle(darkButton).backgroundColor;
      const darkText = darkButton.querySelector<HTMLElement>("[data-sticky-current-prompt-text]")!;
      const darkLabel = darkButton.querySelector<HTMLElement>(
        "[data-sticky-current-prompt-label]",
      )!;
      expect(contrastRatio(getComputedStyle(darkText).color, darkBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(getComputedStyle(darkLabel).color, darkBg)).toBeGreaterThanOrEqual(4.5);
    }
    await screen.rerender(renderWorking(true, "light"));

    // Clicking the sticky header jumps back to the prompt row and hides the header once visible.
    const activeButton = screen.container.querySelector<HTMLButtonElement>(
      "[data-sticky-current-prompt] button",
    )!;
    {
      using jumpEnd = trackScrollEndAt(scroller, 0);
      await userEvent.click(activeButton);
      // Wait for smooth scroll completion so LegendList clears its imperative scroll target before the next scroll.
      await vi.waitFor(() => {
        expect(jumpEnd.settled()).toBe(true);
        expect(scroller.scrollTop).toBe(0);
        expect(screen.container.querySelector("[data-sticky-current-prompt]")).toBeNull();
      });
    }

    // Scroll back down while working, then finish the turn (isWorking=false): header hides cleanly.
    await act(() => {
      scroller.scrollTop = 520;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(workingProps.listRef.current!.getState().scroll).toBe(520);
      expect(screen.container.querySelector("[data-sticky-current-prompt]")).not.toBeNull();
    });

    const workingRowHeight = workingProps.listRef.current!.getState().sizeAtIndex(1) ?? 0;
    expect(workingRowHeight).toBeGreaterThan(0);
    const beforeFinishScrollTop = scroller.scrollTop;

    await screen.rerender(renderWorking(false, "light"));
    expect(screen.container.querySelector("[data-sticky-current-prompt]")).toBeNull();
    expect(scroller.scrollTop).toBe(beforeFinishScrollTop - workingRowHeight);

    // Cumulative Layout Shift across scroll and sticky header show/hide transitions is strictly 0.
    expect(clsObserver.takeScore(), clsObserver.describeCountedShifts()).toBe(0);

    // Forced-colors mode hides the timeline scroll-edge shadow, preserves a visible focus-visible outline, and activates via Enter.
    await screen.rerender(renderWorking(true, "light"));
    const restoredStickyButton = await vi.waitFor(() => {
      const button = screen.container.querySelector<HTMLButtonElement>(
        "[data-sticky-current-prompt] button",
      );
      expect(button).not.toBeNull();
      return button!;
    });
    {
      await using _forcedColors = await emulateMediaFeatures([
        { name: "forced-colors", value: "active" },
      ]);
      await vi.waitFor(() => {
        expect(getComputedStyle(shadow!).display).toBe("none");
        expect(getComputedStyle(restoredStickyButton).borderTopStyle).toBe("solid");
        expect(getComputedStyle(restoredStickyButton).boxShadow).toBe("none");
      });
      const forcedBg = getComputedStyle(restoredStickyButton).backgroundColor;
      const forcedText = restoredStickyButton.querySelector<HTMLElement>(
        "[data-sticky-current-prompt-text]",
      )!;
      expect(contrastRatio(getComputedStyle(forcedText).color, forcedBg)).toBeGreaterThanOrEqual(
        4.5,
      );

      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      await userEvent.tab();
      expect(document.activeElement).toBe(restoredStickyButton);
      expect(restoredStickyButton.matches(":focus-visible")).toBe(true);
      const focusedStyle = getComputedStyle(restoredStickyButton);
      expect(focusedStyle.outlineStyle).not.toBe("none");
      expect(Number.parseFloat(focusedStyle.outlineWidth)).toBeGreaterThanOrEqual(2);

      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(scroller.scrollTop).toBeLessThan(120);
        expect(screen.container.querySelector("[data-sticky-current-prompt]")).toBeNull();
      });
    }
  });

  it("keeps CLS 0 and preserves reading position when a turn finishes without input or after an interrupted sticky-prompt jump", async () => {
    await page.viewport(1280, 800);
    let viewport: TimelineViewport | null = null;
    const props: Omit<TimelineProps, "timelineEntries"> = {
      ...makeTimelineProps(),
      onViewportAttach: (attached) => {
        viewport = attached;
        return () => {};
      },
    };
    const promptText = "Keep visible assistant rows anchored when the working row disappears";
    const entries = makeLongTurnEntries(promptText);

    const renderWorking = (isWorking: boolean) => (
      <MessagesTimeline
        {...props}
        isWorking={isWorking}
        resolvedTheme="light"
        topFadeEnabled
        timelineEntries={entries}
      />
    );

    await using screen = await render(renderWorking(true), {
      container: sizedContainer(300, 760),
    });

    const scroller = await overflowingScroller(props.listRef);

    const scrollTo = async (offset: number, expectedText: string) => {
      await act(() => {
        scroller.scrollTop = offset;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await vi.waitFor(() => {
        expect(screen.container.textContent).toContain(expectedText);
        expect(props.listRef.current!.getState().scroll).toBe(offset);
      });
    };

    const shadow = screen.container.querySelector<HTMLElement>('[data-scroll-edge-shadow="top"]')!;
    // Follow lets go of the initial end scroll in the app; this mount has no follow hook.
    await act(() => {
      props.listRef.current!.cancelScroll();
    });
    await scrollTo(0, "Step 1:");
    await scrollTo(260, "Step 4:");
    await scrollTo(520, "Step 7:");
    await vi.waitFor(() => {
      const state = props.listRef.current!.getState();
      for (let index = 0; index <= 7; index += 1) {
        expect(state.sizeAtIndex(index)).toBeGreaterThan(0);
      }
    });
    await scrollTo(0, "Step 1:");
    await vi.waitFor(() => {
      expect(scroller.scrollTop).toBe(0);
      expect(getComputedStyle(shadow).opacity).toBe("0");
      expect(screen.container.querySelector("[data-sticky-current-prompt]")).toBeNull();
    });
    await scrollTo(520, "Step 7:");
    await vi.waitFor(() => {
      expect(Number(getComputedStyle(shadow).opacity)).toBeGreaterThan(0.9);
      expect(screen.container.querySelector("[data-sticky-current-prompt]")).not.toBeNull();
    });
    const workingRowHeight = props.listRef.current!.getState().sizeAtIndex(1) ?? 0;
    expect(workingRowHeight).toBeGreaterThan(0);

    const findVisibleAssistantRow = () => {
      const scrollerTop = scroller.getBoundingClientRect().top;
      const scrollerBottom = scroller.getBoundingClientRect().bottom;
      const rows = [
        ...screen.container.querySelectorAll<HTMLElement>(
          '[data-timeline-row-kind="message"][data-message-role="assistant"]',
        ),
      ];
      const match = rows.find((row) => {
        const rect = row.getBoundingClientRect();
        return rect.top >= scrollerTop && rect.bottom <= scrollerBottom;
      });
      expect(match).toBeDefined();
      return {
        rowId: match!.dataset.timelineRowId!,
        relativeTop: Math.round(match!.getBoundingClientRect().top - scrollerTop),
      };
    };

    const assertZeroShiftTurnCompletion = async () => {
      const anchor = findVisibleAssistantRow();
      const beforeScrollTop = scroller.scrollTop;
      using clsObserver = observeCumulativeLayoutShift();
      await screen.rerender(renderWorking(false));
      expect(screen.container.querySelector("[data-sticky-current-prompt]")).toBeNull();
      const afterRow = screen.container.querySelector<HTMLElement>(
        `[data-timeline-row-id="${CSS.escape(anchor.rowId)}"]`,
      );
      expect(afterRow).not.toBeNull();
      expect(
        Math.round(afterRow!.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
      ).toBe(anchor.relativeTop);
      expect(clsObserver.takeScore(), clsObserver.describeCountedShifts()).toBe(0);
      expect(scroller.scrollTop).toBe(beforeScrollTop - workingRowHeight);
    };

    // Baseline: turn completion at scrollTop 520 without prior pointer input (hadRecentInput=false).
    await assertZeroShiftTurnCompletion();

    const assertInterruptedJumpKeepsPosition = async (interrupt: () => void) => {
      await screen.rerender(renderWorking(true));
      await scrollTo(520, "Step 7:");
      const button = await stickyPromptButton(screen.container);
      // Programmatic click starts the animated jump without setting Chrome's 500ms hadRecentInput mask.
      await act(() => {
        button.click();
      });
      await act(() => {
        interrupt();
        scroller.scrollTop = 520;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await vi.waitFor(() => {
        expect(props.listRef.current!.getState().scroll).toBe(520);
        expect(screen.container.querySelector("[data-sticky-current-prompt]")).not.toBeNull();
      });
      await assertZeroShiftTurnCompletion();
    };

    // Case 1: a scroll key heard on the body, where the sticky header's click can leave focus.
    await assertInterruptedJumpKeepsPosition(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "PageDown", bubbles: true, cancelable: true }),
      );
    });

    // Case 2: a press on the trailing overlay scrollbar.
    await assertInterruptedJumpKeepsPosition(() => {
      const scrollerRect = scroller.getBoundingClientRect();
      scroller.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          // Within timelineViewport's 16px overlay-scrollbar hit band, outside a narrow classic gutter.
          clientX: scrollerRect.right - 14,
          clientY: scrollerRect.top + 80,
          pointerType: "mouse",
        }),
      );
    });

    // Case 3: a timeline command, as the composer's PageUp and PageDown send.
    await assertInterruptedJumpKeepsPosition(() => {
      viewport!.navigate({ releasesFollow: true });
    });
  });

  it("finishes an upward jump while an embedded frame has focus, then hears that frame's scrolls again", async () => {
    await page.viewport(1280, 800);
    const navigations: TimelineNavigation[] = [];
    const props: Omit<TimelineProps, "timelineEntries"> = {
      ...makeTimelineProps(),
      onViewportAttach: (viewport) =>
        viewport.subscribe((navigation) => navigations.push(navigation)),
    };
    await using screen = await render(
      <MessagesTimeline
        {...props}
        isWorking
        topFadeEnabled
        timelineEntries={makeLongTurnEntries("Jump past an embedded frame")}
      />,
      { container: sizedContainer(300, 760) },
    );
    const scroller = await overflowingScroller(props.listRef);
    const scrollTo = async (offset: number) => {
      await act(() => {
        scroller.scrollTop = offset;
      });
      await vi.waitFor(() => expect(props.listRef.current!.getState().scroll).toBe(offset));
    };
    await act(() => {
      props.listRef.current!.cancelScroll();
    });
    await scrollTo(520);

    // Focus stands in for the pointer resting on the frame: either one marks its input as unseen.
    const frame = document.createElement("iframe");
    frame.style.cssText = "position: absolute; top: 0; width: 10px; height: 10px";
    scroller.append(frame);
    frame.focus({ preventScroll: true });
    expect(document.activeElement).toBe(frame);

    const button = await stickyPromptButton(screen.container);
    navigations.length = 0;
    {
      using jumpEnd = trackScrollEndAt(scroller, 0);
      await act(() => {
        button.click();
      });
      await vi.waitFor(() => expect(jumpEnd.settled()).toBe(true));
    }
    expect(navigations).toEqual([{ source: "command", releasesFollow: true }]);

    await scrollTo(520);
    navigations.length = 0;
    await scrollTo(400);
    expect(navigations).toEqual([{ source: "scroll" }]);
  });
});
