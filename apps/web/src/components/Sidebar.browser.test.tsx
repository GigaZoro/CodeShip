import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { afterObserverSteps } from "../../test/observerSteps";
import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { useWorkstreamLabels } from "../state/issues";
import { useManualSteps } from "../state/manualSteps";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { environmentThreadDetails } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SIDEBAR_WORKSTREAMS_KEY, THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import {
  resolveThreadSidebarMinimumWidth,
  THREAD_SIDEBAR_NAV_RAIL_WIDTH,
} from "./threadSidebarWidth";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { NEEDS_YOU_DETAILS_SLOT_CLASS } from "./sidebar/needsYouColumn";
import { useAway } from "./sidebar/whileAwayPresence";
import { SidebarProvider, useSidebar } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../state/issues", { spy: true });
vi.mock("../state/manualSteps", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("./sidebar/whileAwayPresence", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function isolateComposerDrafts(): Disposable {
  const initial = useComposerDraftStore.getState();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  return { [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true) };
}

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "ungrouped", count: 2, shift: false, picker: true },
    { mode: "workstreams", count: 2, shift: false, picker: true },
    // Project folders already show where a new thread lands.
    { mode: "project-grouped", count: 2, shift: false, picker: false },
    { mode: "project-grouped", count: 2, shift: true, picker: false },
    { mode: "project-grouped", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarGroupByProject: scenario.mode !== "ungrouped",
    });
    if (scenario.mode === "workstreams") {
      localStorage.setItem(SIDEBAR_WORKSTREAMS_KEY, "true");
      stack.defer(() => localStorage.removeItem(SIDEBAR_WORKSTREAMS_KEY));
    }
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={null}
        />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          needsYouPanelTarget={null}
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    using _drafts = isolateComposerDrafts();
    const drafts = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    drafts.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    drafts.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          needsYouPanelTarget={null}
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using _drafts = isolateComposerDrafts();
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={null}
        />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar
            routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
            needsYouPanelTarget={null}
          />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          needsYouPanelTarget={null}
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          needsYouPanelTarget={null}
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

function MobileSheetProbe() {
  const { openMobile, setOpenMobile } = useSidebar();
  return (
    <button type="button" onClick={() => setOpenMobile(true)}>
      {openMobile ? "Sheet open" : "Sheet closed"}
    </button>
  );
}

async function usePhoneViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("sidebar thread menu on a phone", () => {
  it("closes the sheet when New thread on branch starts the thread", async () => {
    await using _viewport = await usePhoneViewport();
    const activeProject = project("active");
    const thread = makeThreadFixture({
      environmentId: EnvironmentId.make("local"),
      id: ThreadId.make("thread-branch"),
      projectId: activeProject.id,
      title: "Branch thread",
      branch: "feature/login",
    });
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue("new-thread-on-branch");
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={null}
        />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await expect.element(screen.getByRole("button", { name: "Sheet open" })).toBeInTheDocument();
    await userEvent.click(screen.getByText("Branch thread").first(), { button: "right" });
    await vi.waitFor(() => expect(startThread).toHaveBeenCalledTimes(1));
    expect(startThread.mock.lastCall?.[1]).toMatchObject({ branch: "feature/login" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });

  it("closes the sheet when Add project opens the picker, as New thread does", async () => {
    await using _viewport = await usePhoneViewport();
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={null}
        />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await userEvent.click(screen.getByRole("button", { name: "Add project" }));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });
});

describe("sidebar selection menu", () => {
  it("counts only the selected threads Settle will settle", async () => {
    const activeProject = project("active");
    const activeThread = threadShell(activeProject.id, 0);
    const settledThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("thread-1"),
      title: "Thread 1",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const settledRef = { environmentId: activeProject.environmentId, threadId: settledThread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, settledThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: settledRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: settledRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={null}
        />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    selection.toggleThread(
      scopedThreadKey(scopeThreadRef(activeProject.environmentId, activeThread.id)),
    );
    selection.toggleThread(scopedThreadKey(settledRef));
    await userEvent.click(screen.getByText("Thread 0").first(), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const settleItem = show.mock.lastCall?.[0].find((item: { id: string }) => item.id === "settle");
    expect(settleItem?.label).toBe("Settle (1)");
    selection.clearSelection();
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
            environment: { capabilities: { threadFolders: false } },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={null}
        />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

it("opens a folded child with one click on the agent count and can fold it again", async () => {
  using stack = new DisposableStack();
  const previous = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarNestChildChats: true });
  const owner = project("active");
  const parent = threadShell(owner.id, 78);
  const child = { ...threadShell(owner.id, 79), launchedFrom: { threadId: parent.id } };
  vi.mocked(useProjects).mockReturnValue([owner]);
  vi.mocked(useQuietThreadShells).mockReturnValue([parent, child]);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar
        routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        needsYouPanelTarget={null}
      />
    </SidebarProvider>,
    { router: "/" },
  );
  const row = screen.getByRole("button", { name: /^Thread 79/ });
  await expect.element(row).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /Show child chats.*1 agent/ }));
  await expect.element(row).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /Hide child chats/ }));
  await expect.element(row).not.toBeInTheDocument();
});

it("keeps persistent automation failures reachable without a details column", async () => {
  const activeProject = project("active");
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  const updatedAt = "2024-01-01T04:05:00.000Z";
  vi.mocked(useQuietThreadShells).mockReturnValue([
    {
      ...threadShell(activeProject.id, 0),
      createdBy: "agent",
      updatedAt,
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "Background upload failed",
        updatedAt,
      },
    },
  ]);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar
        routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        needsYouPanelTarget={null}
      />
    </SidebarProvider>,
    { router: "/" },
  );
  await userEvent.click(screen.getByRole("button", { name: /^Needs you/ }));
  const repairs = screen.getByRole("region", { name: "Automation could not fix these problems" });
  await userEvent.click(repairs.getByText(/Background upload failed/));
  await expect.element(repairs.getByRole("button", { name: "Thread 0" })).toBeVisible();
});

// regression: AB#13518 Needs you rows and automation failures filled the sidebar above the chats
// regression: without a details column the box took up to 60% of the sidebar under the chats
it("leaves the thread list its height without a details column, and opens Needs you from the header", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const activeProject = project("active");
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  const updatedAt = "2024-01-01T04:05:00.000Z";
  const failed = Array.from({ length: 12 }, (_, index) => ({
    ...threadShell(activeProject.id, index),
    createdBy: "agent" as const,
    updatedAt,
    runtime: {
      status: "failed" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: `Background upload ${index} failed: ${"the remote closed the stream. ".repeat(8)}`,
      updatedAt,
    },
  }));
  const waiting = Array.from({ length: 12 }, (_, index) => ({
    ...threadShell(activeProject.id, 20 + index),
    hasPendingApprovals: true,
  }));
  // The newest chat leads the list, so it is the row the user expects to see first.
  const newest = {
    ...threadShell(activeProject.id, 99),
    title: "Regular chat",
    createdAt: "2026-02-01T00:00:00.000Z",
  };
  vi.mocked(useQuietThreadShells).mockReturnValue([...failed, ...waiting, newest]);
  await using screen = await render(
    <SidebarProvider style={{ height: 600, minHeight: 600 }}>
      <Sidebar
        routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        needsYouPanelTarget={null}
      />
    </SidebarProvider>,
    { router: "/" },
  );
  const chat = screen.getByRole("button", { name: /^Regular chat/ });
  await expect.element(chat).toBeVisible();
  const row = chat.element().getBoundingClientRect();
  const list = chat
    .element()
    .closest('[data-slot="scroll-area-viewport"]')!
    .getBoundingClientRect();
  expect(row.top).toBeGreaterThanOrEqual(list.top);
  expect(row.bottom).toBeLessThanOrEqual(list.bottom);
  // Nothing of the box sits in the sidebar: the list runs to the footer.
  const dialog = screen.getByRole("dialog", { name: "Needs you" });
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(screen.getByRole("region", { name: "Needs you" })).not.toBeInTheDocument();
  expect(list.height).toBeGreaterThan(600 * 0.6);
  await userEvent.click(screen.getByRole("button", { name: "Needs you (12)" }));
  await expect.element(dialog).toBeVisible();
  // Floating mode labels the dialog once instead of nesting a duplicate Needs you region.
  await expect.element(screen.getByRole("region", { name: "Needs you" })).not.toBeInTheDocument();
  await afterPopoverTransition(dialog.element());
  // It floats over the list, within the sidebar's width and the window.
  const box = dialog.element().querySelector("section")!.getBoundingClientRect();
  expect(box.width).toBeLessThanOrEqual(list.width);
  expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
  // Pressing ? in the floating box shows the key list in-flow below the scrollers, never over rows.
  const firstRow = dialog.getByRole("button", { name: /Approval needed/ }).first();
  (firstRow.element() as HTMLElement).focus();
  await userEvent.keyboard("?");
  const legend = dialog.getByRole("paragraph");
  await expect.element(legend).toBeVisible();
  const restScroller = dialog.element().querySelector<HTMLElement>("[data-needs-you-rest]")!;
  expect(restScroller.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    legend.element().getBoundingClientRect().top + 0.5,
  );
  // Pressing Escape from a row closes the popover and returns focus to its header button.
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  const trigger = screen.getByRole("button", { name: "Needs you (12)" });
  await expect.element(trigger).toHaveFocus();
  // Opening a thread from the popover closes it so the chat and sidebar stay unobstructed.
  await userEvent.click(trigger);
  await expect.element(dialog).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: /Approval needed/ }).first());
  await expect.element(dialog).not.toBeInTheDocument();
});

it("keeps system items reachable without a details column", async () => {
  using stack = new DisposableStack();
  stack.defer(() => vi.mocked(useManualSteps).mockReset());
  vi.mocked(useProjects).mockReturnValue([project("active")]);
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useManualSteps).mockReturnValue({
    state: {
      view: { status: "not-connected" },
      refreshing: false,
      memoryStarvations: [
        {
          environmentId: EnvironmentId.make("local"),
          machine: "Mac",
          since: "2024-01-01T04:05:00.000Z",
          latestAt: "2024-01-01T05:10:00.000Z",
          shortage: { kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" },
          holder: null,
        },
      ],
    },
    refresh: () => {},
  });
  await using screen = await render(
    <SidebarProvider>
      <Sidebar
        routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        needsYouPanelTarget={null}
      />
    </SidebarProvider>,
    { router: "/" },
  );
  await userEvent.click(screen.getByRole("button", { name: "Needs you (1)" }));
  const link = screen.getByRole("link", { name: "Open scheduled tasks on Mac" });
  await expect.element(link).toBeVisible();
  await userEvent.click(link);
  await expect.element(screen.getByRole("dialog", { name: "Needs you" })).not.toBeInTheDocument();
});

it("moves an open Needs you popover cleanly into the Details column slot when one appears", async () => {
  const activeProject = project("active");
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    { ...threadShell(activeProject.id, 1), hasPendingApprovals: true },
  ]);
  const slot = document.createElement("div");
  slot.dataset.needsYouSlot = "";
  document.body.append(slot);
  using _slot = { [Symbol.dispose]: () => slot.remove() };
  function Host() {
    const [target, setTarget] = useState<HTMLElement | null>(null);
    return (
      <SidebarProvider>
        <button type="button" onClick={() => setTarget(slot)}>
          Attach details slot
        </button>
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={target}
        />
      </SidebarProvider>
    );
  }
  await using screen = await render(<Host />, { router: "/" });
  await userEvent.click(screen.getByRole("button", { name: "Needs you (1)" }));
  await expect.element(page.getByRole("dialog", { name: "Needs you" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Attach details slot" }));
  await expect
    .element(screen.getByRole("button", { name: "Needs you (1)" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog", { name: "Needs you" })).not.toBeInTheDocument();
  await vi.waitFor(() => {
    const regions = document.querySelectorAll('[role="region"][aria-label="Needs you"]');
    expect(regions).toHaveLength(1);
    expect(regions[0]?.closest("[data-needs-you-slot]")).toBe(slot);
  });
});

// regression: touchBackdrop used z-[130] while panel popovers used z-(--z-sheet), so on touch
// screens every tap inside the Needs you popover hit the backdrop and closed it.
it("keeps an open Needs you popover tappable above its touch backdrop", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = `${appCss}\n[data-slot="popover-backdrop"] { display: block !important; }`;
  document.head.append(style);
  stack.defer(() => style.remove());
  const activeProject = project("active");
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    { ...threadShell(activeProject.id, 1), hasPendingApprovals: true },
  ]);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar
        routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
        needsYouPanelTarget={null}
      />
    </SidebarProvider>,
    { router: "/" },
  );
  await userEvent.click(screen.getByRole("button", { name: "Needs you (1)" }));
  const dialog = screen.getByRole("dialog", { name: "Needs you" });
  const row = dialog.getByRole("button", { name: /Approval needed/ });
  await expect.element(row).toBeVisible();
  await afterPopoverTransition(dialog.element());
  const rect = row.element().getBoundingClientRect();
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  expect(hit?.closest('[data-slot="popover-popup"]')).not.toBeNull();
});

/** The thread list's widths in the app's sidebar, without its nav rail: the 16rem default and the floor. */
const THREAD_LIST_WIDTH = {
  default: 16 * 16,
  narrowest: resolveThreadSidebarMinimumWidth(0) - THREAD_SIDEBAR_NAV_RAIL_WIDTH,
};

/**
 * The sidebar as AppSidebarLayout hosts it: a thread list column of `width` in a desktop window as
 * wide as the one in the report, restored after.
 */
async function renderSidebarColumn(props: { width: number; height: number }) {
  await using stack = new AsyncDisposableStack();
  const before = { width: window.innerWidth, height: window.innerHeight };
  stack.defer(() => page.viewport(before.width, before.height));
  await page.viewport(1000, props.height);
  const screen = stack.use(
    await render(
      <SidebarProvider style={{ height: props.height, minHeight: props.height }}>
        <div className="flex min-w-0 flex-col" style={{ width: props.width }}>
          <Sidebar
            routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
            needsYouPanelTarget={null}
          />
        </div>
      </SidebarProvider>,
      { router: "/" },
    ),
  );
  const cleanup = stack.move();
  return Object.assign(screen, { [Symbol.asyncDispose]: () => cleanup.disposeAsync() });
}

/** Every part the Needs you box can hold, as the sidebar reads it from its hooks. */
function mockFullNeedsYouBox(props: { readonly signIns: number; readonly recovered: boolean }) {
  const stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  stack.defer(() => vi.mocked(useManualSteps).mockReset());
  stack.defer(() => vi.mocked(useServerConfigs).mockReset());
  stack.defer(() => vi.mocked(useAway).mockReset());
  const activeProject = project("active");
  const environmentId = activeProject.environmentId;
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [
        environmentId,
        {
          scratchWorkspaceRoot: null,
          shellThreadFamilies: false,
          environment: { capabilities: { threadFolders: false } },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
  );
  const updatedAt = "2024-01-01T04:05:00.000Z";
  const failedRuntime = (lastError: string) => ({
    status: "failed" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError,
    updatedAt,
  });
  const waiting = Array.from({ length: 7 }, (_, index) => ({
    ...threadShell(activeProject.id, index),
    hasPendingApprovals: true,
  }));
  const failedByUser = {
    ...threadShell(activeProject.id, 10),
    title: "Failed run",
    updatedAt,
    runtime: failedRuntime("The provider stopped"),
  };
  const repairs = Array.from({ length: 10 }, (_, index) => ({
    ...threadShell(activeProject.id, 20 + index),
    createdBy: "agent" as const,
    updatedAt,
    runtime: failedRuntime(`Background job ${index} failed`),
  }));
  const finished = {
    ...threadShell(activeProject.id, 40),
    title: "Finished run",
    latestRun: {
      runId: "run-finished" as never,
      status: "completed" as const,
      assistantMessageId: null,
      requestedAt: "2024-01-01T03:50:00.000Z",
      startedAt: "2024-01-01T03:50:00.000Z",
      completedAt: "2024-01-01T04:00:00.000Z",
    },
    lastVisitedAt: "2024-01-01T03:00:00.000Z",
  };
  // Continued on its own once its usage limit reset, while the user was away.
  const recovered = {
    ...threadShell(activeProject.id, 50),
    title: "Recovered run",
    limitRecovery: {
      runId: "run-limited" as never,
      resetAt: "2024-01-01T04:00:00.000Z",
      autoResume: true,
    },
    latestRun: {
      runId: "run-resumed" as never,
      status: "running" as const,
      assistantMessageId: null,
      requestedAt: "2024-01-01T04:01:00.000Z",
      startedAt: "2024-01-01T04:01:00.000Z",
      completedAt: null,
    },
  };
  vi.mocked(useQuietThreadShells).mockReturnValue([
    ...waiting,
    failedByUser,
    ...repairs,
    finished,
    ...(props.recovered ? [recovered] : []),
  ]);
  vi.mocked(useAway).mockReturnValue({
    since: Date.parse("2024-01-01T03:30:00.000Z"),
    until: Date.parse("2024-01-01T05:00:00.000Z"),
  });
  const signIn = (account: string) => ({
    environmentId,
    step: {
      id: `login-expired:${account}`,
      kind: "login-expired",
      machine: "Mac",
      instanceId: account,
      driver: "claudeAgent",
      accountName: account,
    },
  });
  const steps = Array.from({ length: 10 }, (_, index) => ({
    threadId: `step-${index}`,
    title: `Link machine ${index}`,
    step: `Link machine ${index}`,
    kind: "hands-on",
    machine: "Mac",
    updatedAt,
    url: "https://thread.page",
  }));
  const detected = ["work", "home"].slice(0, props.signIns).map(signIn);
  vi.mocked(useManualSteps).mockReturnValue({
    state: {
      view: {
        status: "listed",
        groups: [{ machine: "Mac", steps, detected }],
        classes: [],
        count: steps.length + detected.length,
        reviewEnvironmentId: null,
        chatHosts: [],
        readFailures: [],
        coverage: { read: 0, total: 0, oldestReadAt: null },
      },
      refreshing: false,
      memoryStarvations: [],
    },
    refresh: () => {},
  } as unknown as ReturnType<typeof useManualSteps>);
  return stack;
}

/** The chat's details column: a canvas of `height` whose slot hosts the box, restored after. */
async function renderDetailsSlot(props: { height: number }) {
  const canvas = document.createElement("div");
  canvas.style.cssText = `position: relative; width: 720px; height: ${props.height}px`;
  const slot = document.createElement("div");
  slot.className = NEEDS_YOU_DETAILS_SLOT_CLASS;
  slot.dataset.needsYouSlot = "";
  canvas.append(slot);
  await using stack = new AsyncDisposableStack();
  document.body.append(canvas);
  stack.defer(() => canvas.remove());
  const screen = stack.use(
    await render(
      <SidebarProvider>
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={slot}
        />
      </SidebarProvider>,
      { router: "/" },
    ),
  );
  const cleanup = stack.move();
  return Object.assign(screen, { [Symbol.asyncDispose]: () => cleanup.disposeAsync() });
}

const scrollsInside = (element: Element) =>
  ["auto", "scroll"].includes(getComputedStyle(element).overflowY) &&
  element.scrollHeight > element.clientHeight + 0.5;

/** Waits for a popover's scale-in transition so bounding rects measure the settled layout. */
async function afterPopoverTransition(element: Element) {
  const popup = element.closest('[data-slot="popover-popup"]');
  if (!popup) return;
  await Promise.allSettled(popup.getAnimations().map((animation) => animation.finished));
}

/** Wholly in view: inside the box and inside every scroller between them. */
function whollyInView(element: Element, box: Element) {
  const { top, bottom } = element.getBoundingClientRect();
  for (let frame = element.parentElement; frame !== null; frame = frame.parentElement) {
    if (frame !== box && getComputedStyle(frame).overflowY === "visible") continue;
    const rect = frame.getBoundingClientRect();
    if (top < rect.top - 0.5 || bottom > rect.bottom + 0.5) return false;
    if (frame === box) return true;
  }
  return false;
}

// regression: AB#14028 in a small window the box scrolled inside itself and its actions outgrew
// their rows. Every part the box can hold is filled at each host's width and height: under the
// chat it caps at 40% (up to 60% for its floors), over the thread list it fits below the header.
it.each([
  { size: "small", height: 528, width: "default", signIns: 2, recovered: false },
  { size: "laptop", height: 772, width: "default", signIns: 2, recovered: false },
  { size: "small", height: 528, width: "narrowest", signIns: 2, recovered: false },
  { size: "small", height: 528, width: "narrowest", signIns: 2, recovered: true },
  { size: "small", height: 528, width: "narrowest", signIns: 1, recovered: true },
  // The chat's column in those windows, below its header.
  { size: "small", height: 500, width: "details", signIns: 1, recovered: true },
  { size: "laptop", height: 744, width: "details", signIns: 2, recovered: false },
] as const)(
  "fits a full Needs you box in a $size window at the $width width, $signIns sign-ins, recovered $recovered",
  async ({ size, height, width, signIns, recovered }) => {
    using _box = mockFullNeedsYouBox({ signIns, recovered });
    const errors: string[] = [];
    const recordError = (event: ErrorEvent) => errors.push(event.message);
    window.addEventListener("error", recordError);
    using _errors = { [Symbol.dispose]: () => window.removeEventListener("error", recordError) };
    await using _screen =
      width === "details"
        ? await renderDetailsSlot({ height })
        : await renderSidebarColumn({ width: THREAD_LIST_WIDTH[width], height });
    const container =
      width === "details"
        ? page.getByRole("region", { name: "Needs you" })
        : page.getByRole("dialog", { name: "Needs you" });
    if (width !== "details") {
      if (width === "narrowest") {
        // At 13rem the decorative search icon yields so "Search" stays unclipped beside 4 buttons.
        const search = page.getByRole("combobox", { name: "Search threads" }).element();
        expect(search.getBoundingClientRect().width).toBeGreaterThanOrEqual(50);
      }
      await userEvent.click(page.getByRole("button", { name: /^Needs you/ }));
    }
    const box =
      width === "details" ? container.element() : container.element().querySelector("section")!;
    await expect.element(container.getByRole("button", { name: "Caught up" })).toBeInTheDocument();
    await expect.element(container.getByText("Finished run", { exact: true })).toBeInTheDocument();
    if (recovered) await expect.element(container.getByText("1 recovered")).toBeInTheDocument();
    // The box as it settles: what it measures in one frame it applies in the next.
    await afterObserverSteps(box);
    await afterPopoverTransition(box);
    if (width === "details") {
      expect(box.closest("[data-needs-you-slot]")).not.toBeNull();
      expect(box.getBoundingClientRect().height).toBeLessThanOrEqual(
        height * (size === "laptop" ? 0.4 : 0.6),
      );
    } else expect(box.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
    expect(box.scrollHeight).toBeLessThanOrEqual(box.clientHeight + 0.5);
    const nested = [...box.querySelectorAll("*")].filter(
      (element) =>
        scrollsInside(element) &&
        [...box.querySelectorAll("*")].some(
          (outer) => outer !== element && outer.contains(element) && scrollsInside(outer),
        ),
    );
    expect(nested).toEqual([]);
    // The first thread's title line, and the System heading with its first action whole: the
    // batch row, or else the first row with all its text.
    expect(whollyInView(container.getByText("Thread 0", { exact: true }).element(), box)).toBe(
      true,
    );
    expect(
      whollyInView(container.getByRole("button", { name: /^System items/ }).element(), box),
    ).toBe(true);
    expect(
      whollyInView(
        signIns > 1
          ? container.getByRole("button", { name: /^Sign in to all/ }).element()
          : box.querySelector("[data-system-row]")!,
        box,
      ),
    ).toBe(true);

    const titleSize = Number.parseFloat(
      getComputedStyle(container.getByText("Thread 0", { exact: true }).element()).fontSize,
    );
    const actions = [...box.querySelectorAll<HTMLElement>('[data-slot="inline-button"]')];
    expect(actions.map((action) => action.textContent)).toEqual(
      expect.arrayContaining(["Settle", "Caught up", "Settle all", "Open"]),
    );
    for (const action of actions) {
      expect(Number.parseFloat(getComputedStyle(action).fontSize)).toBeLessThanOrEqual(titleSize);
    }
    // Measuring the floors must not resize what it watches in that frame, or the browser reports
    // a loop.
    expect(errors).toEqual([]);
  },
);

// regression: AB#13543 a long answer to a question ran past the box's right edge, cut off mid-word.
// regression: AB#14028 the answers were 16px targets, and long approval labels ran out of the box.
it.each([
  {
    kind: "question",
    requests: {
      approvals: [],
      userInputs: [
        {
          requestId: RuntimeRequestId.make("request-schema"),
          createdAt: "2024-01-01T04:00:00.000Z",
          questions: [
            {
              id: "schema",
              header: "Schema",
              question: "Which schemas should the tool use?",
              multiSelect: false,
              options: [
                {
                  label: "Strict schemas that reject unknown fields (Recommended)",
                  description: "Strict",
                },
                { label: "Loose", description: "Loose" },
              ],
            },
          ],
          responseCapability: "live",
          dismissible: false,
        },
      ],
    },
    longest: /^Strict schemas/,
  },
  {
    kind: "approval",
    requests: {
      approvals: [
        {
          requestId: RuntimeRequestId.make("request-command"),
          requestKind: "command",
          createdAt: "2024-01-01T04:00:00.000Z",
          detail: "pnpm install",
          options: [
            { decision: "decline", label: "No, and tell the agent what to do differently" },
            { decision: "acceptForSession", label: "Yes, and do not ask again this session" },
            { decision: "accept", label: "Yes, run this command once" },
          ],
          responseCapability: "live",
        },
      ],
      userInputs: [],
    },
    longest: /^No, and tell the agent/,
  },
] satisfies ReadonlyArray<{ kind: string; requests: PendingThreadRequests; longest: RegExp }>)(
  "wraps a $kind's long answers inside the Needs you box at the narrowest list, each a 24px target",
  async ({ kind, requests, longest }) => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      {
        ...threadShell(activeProject.id, 0),
        title: "Asking",
        ...(kind === "question" ? { hasPendingUserInput: true } : { hasPendingApprovals: true }),
      },
    ]);
    const pending = vi
      .spyOn(environmentThreadDetails, "pendingRequestsAtom")
      .mockReturnValue(Atom.make(requests));
    stack.defer(() => pending.mockRestore());
    await using screen = await renderSidebarColumn({
      width: THREAD_LIST_WIDTH.narrowest,
      height: 772,
    });
    await userEvent.click(screen.getByRole("button", { name: "Needs you (1)" }));
    const dialog = screen.getByRole("dialog", { name: "Needs you" });
    const answer = dialog.getByRole("button", { name: longest });
    await expect.element(answer).toBeVisible();
    const box = dialog.element().querySelector("section")!;
    await afterObserverSteps(box);
    await afterPopoverTransition(box);
    expect(box.getBoundingClientRect().width).toBeLessThan(THREAD_LIST_WIDTH.narrowest);
    expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    // The label runs onto more lines instead of past the edge.
    expect(answer.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(
      2 * Number.parseFloat(getComputedStyle(answer.element()).lineHeight),
    );
    const actions = [
      ...box.querySelectorAll<HTMLElement>('[data-sidebar-row] [data-slot="inline-button"]'),
    ].filter((action) => action.closest("li")?.textContent?.includes("Asking"));
    expect(actions.length).toBeGreaterThanOrEqual(2);
    const edges = box.getBoundingClientRect();
    for (const action of actions) {
      const { left, right, width, height } = action.getBoundingClientRect();
      expect([action.textContent, width >= 24, height >= 24]).toEqual([
        action.textContent,
        true,
        true,
      ]);
      expect([action.textContent, left >= edges.left, right <= edges.right]).toEqual([
        action.textContent,
        true,
        true,
      ]);
      expect(whollyInView(action, box)).toBe(true);
    }
  },
);

describe("sidebar filter menu", () => {
  it("shows the label limit even when every chat has a fallback stream", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    stack.defer(() => localStorage.removeItem(SIDEBAR_WORKSTREAMS_KEY));
    stack.defer(() => vi.mocked(useWorkstreamLabels).mockReset());
    vi.mocked(useWorkstreamLabels).mockReturnValue({ labels: new Map(), limited: true });
    const owner = project("active");
    vi.mocked(useProjects).mockReturnValue([owner]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...threadShell(owner.id, 78), kind: "landing" },
    ]);
    await using screen = await renderSidebarColumn({ width: 320, height: 800 });
    await userEvent.click(
      screen.getByRole("combobox", { name: /^Filter (and group threads|threads by project)/ }),
    );
    await userEvent.click(page.getByRole("switch", { name: "Group by workstream" }));
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: /^Landing\b/ })).toBeVisible();
    expect(screen.getByText("Unclassified", { exact: true }).query()).toBeNull();
    expect(screen.getByText("Checking labels for up to 32 issues.").query()).not.toBeNull();
  });

  it("groups only unfiled active families by workstream and returns to the original view", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    stack.defer(() => localStorage.removeItem(SIDEBAR_WORKSTREAMS_KEY));
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarGroupByProject: false,
      sidebarNestChildChats: true,
    });
    const owner = project("active");
    const parent = { ...threadShell(owner.id, 78), kind: "landing" as const };
    const child = { ...threadShell(owner.id, 79), launchedFrom: { threadId: parent.id } };
    const orphan = {
      ...threadShell(owner.id, 82),
      launchedFrom: { threadId: ThreadId.make("unloaded") },
    };
    stack.defer(() => vi.mocked(useServerConfigs).mockReset());
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          owner.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
            environment: { capabilities: { threadFolders: true, issues: true } },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([owner]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      parent,
      child,
      { ...threadShell(owner.id, 80), folder: "My work", kind: "landing" },
      {
        ...threadShell(owner.id, 81),
        settledAt: "2026-01-01T00:00:00.000Z",
        settledOverride: "settled",
      },
      orphan,
    ]);
    await using screen = await renderSidebarColumn({ width: 320, height: 800 });
    const filter = screen.getByRole("combobox", {
      name: /^Filter (and group threads|threads by project)/,
    });
    const toggle = async () => {
      await userEvent.click(filter);
      await userEvent.click(page.getByRole("switch", { name: "Group by workstream" }));
      await userEvent.keyboard("{Escape}");
    };
    await toggle();
    const landing = screen.getByRole("button", { name: /^Landing\b/ });
    await expect.element(landing).toBeVisible();
    // A child's labels cannot classify its family or spend the root's limited lookup budget.
    const targets = () => vi.mocked(useWorkstreamLabels).mock.lastCall?.[0].map((row) => row.id);
    expect(targets()).toEqual(expect.arrayContaining([parent.id, orphan.id]));
    expect(targets()).toHaveLength(2);
    await expect.element(screen.getByText("Unclassified", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^Thread 82/ })).toBeVisible();
    await userEvent.click(landing);
    await expect
      .element(screen.getByRole("button", { name: /^Thread 78/ }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("My work", { exact: true })).toBeVisible();
    await userEvent.click(landing);
    await userEvent.click(screen.getByRole("button", { name: /Show child chats.*1 agent/ }));
    await expect.element(screen.getByRole("button", { name: /^Thread 79/ })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Hide child chats/ }));
    await toggle();
    await expect.element(landing).not.toBeInTheDocument();
    expect(targets()).toEqual([]);
    await expect.element(screen.getByRole("button", { name: /^Thread 78/ })).toBeVisible();
    await expect.element(screen.getByText("My work", { exact: true })).toBeVisible();
  });

  it("opens the archived threads page without the command palette", async () => {
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(activeProject.id, 0)]);
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar
          routeReveal={{ observedKey: null, pendingKey: null, widenedKey: null }}
          needsYouPanelTarget={null}
        />
      </SidebarProvider>,
      { router: "/" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    await userEvent.click(screen.getByRole("combobox", { name: "Filter threads by project" }));
    await userEvent.click(page.getByRole("button", { name: "Archived threads" }));

    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/archived" });
    expect(openCommandPalette).not.toHaveBeenCalled();
  });
});
