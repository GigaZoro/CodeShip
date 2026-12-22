import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type ScheduledTaskListResult,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";

import { controlsLosingClicks, hasMinimumTarget } from "../../../test/hitArea";
import { render } from "../../../test/render";
import { applyThemePalette, themeColorContrast } from "../../themePalette";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { useComposerDraftStore } from "../../composerDraftStore";
import { snoozeWakeLabel } from "../Sidebar.snooze";
import { makeThreadFixture } from "../../test-fixtures";
import { useThreadOutboxStore } from "../../threadOutboxStore";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { TooltipProvider } from "../ui/tooltip";
import { SortableThreadRow, type SidebarProviderEntry } from "./SidebarThreadRow";
import { publishStatusMoment } from "./statusMomentStore";
import { threadRowToneClass } from "./threadRowStatus";

const localEnvId = EnvironmentId.make("local-env");
const remoteEnvId = EnvironmentId.make("remote-env");
const projectId = ProjectId.make("project-1");
const providerInstanceId = ProviderInstanceId.make("codex-default");

const mockConnectionByEnvironmentId = new Map<
  EnvironmentId,
  {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly connectionState: "connected" | "offline" | "reconnecting";
    readonly lastSeenAt: number | null;
  }
>();

const mockServerConfigs = new Map<EnvironmentId, object>([
  [localEnvId, {}],
  [remoteEnvId, {}],
]);

const scheduledTasksAtom = Atom.make(AsyncResult.success<ScheduledTaskListResult>({ tasks: [] }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scheduledTasksLive: () => scheduledTasksAtom,
    },
  };
});

vi.mock(import("../../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useServerConfigs: (() => mockServerConfigs) as never,
  };
});

vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentConnectionSummary: ((environmentId: EnvironmentId) =>
      mockConnectionByEnvironmentId.get(environmentId) ?? null) as never,
  };
});

let grantOperate = false;

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: (environmentId, scope) =>
      actual.useEnvironmentScope(environmentId, scope) || grantOperate,
  };
});

const testProject: EnvironmentProject = {
  environmentId: localEnvId,
  id: projectId,
  title: "CodeShip",
  workspaceRoot: "/repo/codeship",
  faviconPath: null,
  projectIcon: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-11-27T00:00:00.000Z",
  updatedAt: "2026-11-27T00:00:00.000Z",
};

const testProviderEntry: SidebarProviderEntry = {
  instanceId: providerInstanceId,
  driverKind: ProviderDriverKind.make("codex"),
  enabled: true,
  displayName: "Codex",
  accentColor: undefined,
  acpRegistryAgentId: undefined,
  acpRegistryIconUrl: undefined,
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: null,
    },
  ],
};

const providerEntries = new Map<string, SidebarProviderEntry>([
  [providerInstanceId, testProviderEntry],
]);

function makeScheduledTask(threadId: ThreadId): ScheduledTask {
  return {
    id: ScheduledTaskId.make("scheduled-1"),
    title: "Daily check",
    prompt: "Run daily check",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId,
    threadId,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    placement: "chat",
    pinOrderKey: null,
    group: null,
  };
}

function makePrLink(number: number, title: string): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "org/repo",
    number,
    url: `https://github.com/org/repo/pull/${number}`,
    source: "manual",
    linkedAt: "2026-11-27T00:00:00.000Z",
    snapshot: {
      title,
      state: "open",
      isDraft: false,
      headBranch: "feat/row-markers",
      baseBranch: "main",
      updatedAt: "2026-11-27T00:00:00.000Z",
      syncedAt: "2026-11-27T00:00:00.000Z",
    },
    stack: null,
  };
}

function setup() {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());

  mockConnectionByEnvironmentId.clear();
  stack.defer(() => mockConnectionByEnvironmentId.clear());

  registry.set(scheduledTasksAtom, AsyncResult.success<ScheduledTaskListResult>({ tasks: [] }));

  const initialDrafts = useComposerDraftStore.getState();
  stack.defer(() => useComposerDraftStore.setState(initialDrafts, true));
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });

  const initialOutbox = useThreadOutboxStore.getState();
  stack.defer(() => useThreadOutboxStore.setState(initialOutbox, true));
  useThreadOutboxStore.setState({ messages: [] });

  return { registry, [Symbol.dispose]: () => stack.dispose() };
}

function makeShell(
  environmentId: EnvironmentId,
  overrides: Partial<ReturnType<typeof makeThreadFixture>["source"]> = {},
) {
  const base = makeThreadFixture({
    environmentId,
    projectId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  }).source;
  return presentThreadShell(environmentId, {
    ...base,
    ...overrides,
  });
}

function makeRowProps(
  overrides: Partial<Parameters<typeof SortableThreadRow>[0]> & {
    thread: ReturnType<typeof makeShell>;
  },
): Parameters<typeof SortableThreadRow>[0] {
  return {
    sortableId: null,
    copy: false,
    sortableDisabled: true,
    contextDrag: false,
    variant: "card",
    inMachineFolder: false,
    inProjectFolder: false,
    variantAction: "settle",
    settlementSupported: true,
    snoozeSupported: false,
    pinningSupported: true,
    isPinned: false,
    dropVerb: null,
    dragOverPinned: false,
    sweepAction: null,
    snoozeWakeLabelText: null,
    wokeAt: null,
    isActive: false,
    isRouteThread: false,
    readOpensPullRequestsInRightPanel: () => false,
    jumpLabel: null,
    currentEnvironmentId: localEnvId,
    environmentLabel: "Remote box",
    environmentMachine: "server",
    scratchMachineLabel: null,
    project: testProject,
    projectDisplayName: "CodeShip",
    providerEntryByInstanceId: providerEntries,
    timestampFormat: "24-hour",
    onThreadClick: vi.fn(),
    onThreadActivate: vi.fn(),
    onStartRename: vi.fn(),
    onRenameTitleChange: vi.fn(),
    onCommitRename: vi.fn(),
    onCancelRename: vi.fn(),
    isRenaming: false,
    renamingTitle: "",
    onContextMenu: vi.fn(),
    onSettle: vi.fn(),
    onActionSweepStart: vi.fn(),
    onUnsettle: vi.fn(),
    onSnooze: vi.fn(),
    onUnsnooze: vi.fn(),
    onPin: vi.fn(),
    onUnpin: vi.fn(),
    onAcknowledgeWoke: vi.fn(),
    ...overrides,
  };
}

describe("SidebarThreadRow marker priority", () => {
  it("renders at most one marker on a multi-marker row and moves overflow markers to ThreadHoverCard in priority order", async () => {
    using env = setup();
    const threadId = ThreadId.make("thread-all-markers");
    const thread = makeShell(remoteEnvId, {
      id: threadId,
      title: "Deploy release",
      pinnedAt: DateTime.makeUnsafe("2026-11-27T01:00:00.000Z"),
      tags: ["ops", "urgent"],
      color: "red",
      notificationLevel: "muted",
      pullRequests: [makePrLink(42, "Deploy release")],
      pendingRuntimeRequest: {
        requestId: RuntimeRequestId.make("req-1"),
        kind: "command",
        title: "Run deploy",
        detail: null,
        createdAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
      } as never,
      status: "running",
      latestRunId: RunId.make("run-all-markers"),
      activeRunId: RunId.make("run-all-markers"),
    });
    mockConnectionByEnvironmentId.set(remoteEnvId, {
      environmentId: remoteEnvId,
      environmentLabel: "Remote box",
      connectionState: "offline",
      lastSeenAt: Date.parse("2026-11-27T00:00:00.000Z"),
    });
    useComposerDraftStore
      .getState()
      .setPrompt(scopeThreadRef(remoteEnvId, threadId), "Unsent follow-up");
    useThreadOutboxStore.setState({
      messages: [
        {
          id: "queued-1",
          environmentId: remoteEnvId,
          threadId,
          prompt: "Next step",
          attachments: [],
          createdAt: "2026-11-27T00:00:00.000Z",
        },
      ] as never,
    });
    env.registry.set(
      scheduledTasksAtom,
      AsyncResult.success<ScheduledTaskListResult>({ tasks: [makeScheduledTask(threadId)] }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <TooltipProvider delay={0}>
          <ul>
            <SortableThreadRow {...makeRowProps({ thread, isPinned: true })} />
          </ul>
        </TooltipProvider>
      </RegistryContext.Provider>,
    );

    const row = screen.getByTestId("sidebar-row-card");
    await expect.element(row).toBeVisible();

    const rowMarkers = Array.from(row.element().querySelectorAll("[data-row-marker]")).map((node) =>
      node.getAttribute("data-row-marker"),
    );
    expect(rowMarkers).toEqual(["needsYou"]);

    await userEvent.hover(row);
    await vi.waitFor(() => {
      const hoverCard = document.querySelector('[data-slot="tooltip-popup"]');
      expect(hoverCard).not.toBeNull();
      const hoverMarkers = Array.from(hoverCard!.querySelectorAll("[data-hover-marker]")).map(
        (node) => node.getAttribute("data-hover-marker"),
      );
      expect(hoverMarkers).toEqual([
        "pr",
        "machineOffline",
        "draft",
        "queued",
        "scheduled",
        "pinned",
        "machine",
        "project",
        "tags",
        "color",
        "notifications",
        "provider",
      ]);
    });
  });

  it("opens ThreadHoverCard with all overflow markers on keyboard focus and dismisses on Escape", async () => {
    using env = setup();
    const threadId = ThreadId.make("thread-focus-markers");
    const thread = makeShell(remoteEnvId, {
      id: threadId,
      title: "Keyboard focus row",
      pinnedAt: DateTime.makeUnsafe("2026-11-27T01:00:00.000Z"),
      tags: ["ops", "urgent"],
      color: "red",
      notificationLevel: "muted",
      pullRequests: [makePrLink(42, "Keyboard focus row")],
      pendingRuntimeRequest: {
        requestId: RuntimeRequestId.make("req-focus"),
        kind: "command",
        title: "Run deploy",
        detail: null,
        createdAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
      } as never,
      status: "running",
      latestRunId: RunId.make("run-focus-markers"),
      activeRunId: RunId.make("run-focus-markers"),
    });
    mockConnectionByEnvironmentId.set(remoteEnvId, {
      environmentId: remoteEnvId,
      environmentLabel: "Remote box",
      connectionState: "offline",
      lastSeenAt: Date.parse("2026-11-27T00:00:00.000Z"),
    });
    useComposerDraftStore
      .getState()
      .setPrompt(scopeThreadRef(remoteEnvId, threadId), "Unsent follow-up");
    useThreadOutboxStore.setState({
      messages: [
        {
          id: "queued-focus",
          environmentId: remoteEnvId,
          threadId,
          prompt: "Next step",
          attachments: [],
          createdAt: "2026-11-27T00:00:00.000Z",
        },
      ] as never,
    });
    env.registry.set(
      scheduledTasksAtom,
      AsyncResult.success<ScheduledTaskListResult>({ tasks: [makeScheduledTask(threadId)] }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <SharedTooltipProvider>
          <ul>
            <SortableThreadRow {...makeRowProps({ thread, isPinned: true })} />
          </ul>
        </SharedTooltipProvider>
      </RegistryContext.Provider>,
    );

    const row = screen.getByTestId("sidebar-row-card");
    await userEvent.keyboard("{Tab}");
    await expect.element(row).toHaveFocus();

    await vi.waitFor(() => {
      const hoverCard = document.querySelector('[data-slot="tooltip-popup"]');
      expect(hoverCard).not.toBeNull();
      expect(row.element().getAttribute("aria-describedby")).toContain(hoverCard!.id);
      const hoverMarkers = Array.from(hoverCard!.querySelectorAll("[data-hover-marker]")).map(
        (node) => node.getAttribute("data-hover-marker"),
      );
      expect(hoverMarkers).toEqual([
        "pr",
        "machineOffline",
        "draft",
        "queued",
        "scheduled",
        "pinned",
        "machine",
        "project",
        "tags",
        "color",
        "notifications",
        "provider",
      ]);
    });

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
    });
    await expect.element(row).toHaveFocus();
  });

  it("enforces PR over offline machine, and offline machine over draft", async () => {
    using env = setup();
    const prThreadId = ThreadId.make("thread-pr-offline");
    const offlineThreadId = ThreadId.make("thread-offline-draft");
    mockConnectionByEnvironmentId.set(remoteEnvId, {
      environmentId: remoteEnvId,
      environmentLabel: "Remote box",
      connectionState: "offline",
      lastSeenAt: Date.parse("2026-11-27T00:00:00.000Z"),
    });
    useComposerDraftStore
      .getState()
      .setPrompt(scopeThreadRef(remoteEnvId, offlineThreadId), "Draft text");

    const prThread = makeShell(remoteEnvId, {
      id: prThreadId,
      title: "PR thread",
      pullRequests: [makePrLink(7, "PR thread")],
    });
    const offlineThread = makeShell(remoteEnvId, {
      id: offlineThreadId,
      title: "Offline draft thread",
    });

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <TooltipProvider delay={0}>
          <ul>
            <SortableThreadRow {...makeRowProps({ thread: prThread })} />
            <SortableThreadRow {...makeRowProps({ thread: offlineThread })} />
          </ul>
        </TooltipProvider>
      </RegistryContext.Provider>,
    );

    const rows = screen.container.querySelectorAll('[data-testid="sidebar-row-card"]');
    expect(rows).toHaveLength(2);
    expect(
      Array.from(rows[0]!.querySelectorAll("[data-row-marker]")).map((node) =>
        node.getAttribute("data-row-marker"),
      ),
    ).toEqual(["pr"]);
    expect(
      Array.from(rows[1]!.querySelectorAll("[data-row-marker]")).map((node) =>
        node.getAttribute("data-row-marker"),
      ),
    ).toEqual(["machineOffline"]);
  });

  it.each([
    { variant: "card" as const, testId: null },
    { variant: "slim" as const, testId: "sidebar-row-slim" },
    { variant: "folder" as const, testId: "sidebar-row-folder" },
  ])(
    "draws the identity rail on a $variant row and clears its forced-colors tag only when not indented",
    async ({ variant, testId }) => {
      using env = setup();
      __resetClientSettingsPersistenceForTests();
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, identityRail: "machine" });
      onTestFinished(() => __resetClientSettingsPersistenceForTests());
      const thread = makeShell(localEnvId, {
        id: ThreadId.make(`thread-rail-${variant}`),
        title: `${variant} rail`,
      });

      await using screen = await render(
        <RegistryContext.Provider value={env.registry}>
          <TooltipProvider delay={0}>
            <ul>
              <SortableThreadRow {...makeRowProps({ thread, variant })} />
            </ul>
          </TooltipProvider>
        </RegistryContext.Provider>,
      );

      expect(screen.container.querySelectorAll("[data-identity-rail]")).toHaveLength(1);
      if (testId === null) {
        // The card pads its inner content, not the row.
        expect(screen.container.querySelector(".forced-colors\\:ps-6")).not.toBeNull();
        return;
      }
      const row = screen.container.querySelector(`[data-testid="${testId}"]`);
      expect(row).not.toBeNull();
      expect(row?.classList.contains("forced-colors:ps-6")).toBe(variant !== "folder");
    },
  );

  it("draws no identity rail while the setting is off", async () => {
    using env = setup();
    __resetClientSettingsPersistenceForTests();
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, identityRail: "off" });
    onTestFinished(() => __resetClientSettingsPersistenceForTests());
    const thread = makeShell(localEnvId, { id: ThreadId.make("thread-rail-off") });

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <TooltipProvider delay={0}>
          <ul>
            <SortableThreadRow {...makeRowProps({ thread })} />
          </ul>
        </TooltipProvider>
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector("[data-identity-rail]")).toBeNull();
  });

  it("suppresses the machine badge when grouped by machine and the project badge when grouped by project", async () => {
    using env = setup();
    const thread = makeShell(remoteEnvId, {
      id: ThreadId.make("thread-grouped"),
      title: "Grouped row",
      tags: ["backend"],
    });

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <TooltipProvider delay={0}>
          <ul>
            <SortableThreadRow
              {...makeRowProps({
                thread,
                variant: "folder",
                inMachineFolder: true,
                inProjectFolder: false,
              })}
            />
            <SortableThreadRow
              {...makeRowProps({
                thread,
                variant: "folder",
                inMachineFolder: true,
                inProjectFolder: true,
              })}
            />
          </ul>
        </TooltipProvider>
      </RegistryContext.Provider>,
    );

    const rows = screen.container.querySelectorAll('[data-testid="sidebar-row-folder"]');
    expect(rows).toHaveLength(2);
    // Grouped by machine only -> machine badge suppressed, next priority marker is project.
    expect(
      Array.from(rows[0]!.querySelectorAll("[data-row-marker]")).map((node) =>
        node.getAttribute("data-row-marker"),
      ),
    ).toEqual(["project"]);
    // Grouped by machine + project -> both badges suppressed, next priority marker is tags.
    expect(
      Array.from(rows[1]!.querySelectorAll("[data-row-marker]")).map((node) =>
        node.getAttribute("data-row-marker"),
      ),
    ).toEqual(["tags"]);
  });

  it.each([
    { variant: "folder" as const, testId: "sidebar-row-folder" },
    { variant: "line" as const, testId: "sidebar-row-line" },
  ])(
    "plays the status moment on a $variant row whose status stands in for its marker",
    async ({ variant, testId }) => {
      using env = setup();
      const thread = makeShell(localEnvId, {
        id: ThreadId.make(`thread-${variant}-moment`),
        title: `${variant} failed`,
        status: "failed",
        latestRunId: RunId.make(`run-${variant}-moment`),
        lastError: "Process exited",
      });

      await using screen = await render(
        <RegistryContext.Provider value={env.registry}>
          <TooltipProvider delay={0}>
            <ul>
              <SortableThreadRow {...makeRowProps({ thread, variant })} />
            </ul>
          </TooltipProvider>
        </RegistryContext.Provider>,
      );

      const marker = screen.container.querySelector<HTMLElement>(
        `[data-testid="${testId}"] [data-row-marker="failed"]`,
      );
      expect(marker).not.toBeNull();
      publishStatusMoment({
        key: scopedThreadKey(scopeThreadRef(localEnvId, thread.id)),
        kind: "failed",
        seq: 1,
      });
      await vi.waitFor(() => expect(marker!.dataset.statusMoment).toBe("failed"));
    },
  );

  it("renders failed directly in the marker slot on slim rows that have no status slot", async () => {
    using env = setup();
    const thread = makeShell(localEnvId, {
      id: ThreadId.make("thread-slim-failed"),
      title: "Slim failed",
      status: "failed",
      latestRunId: RunId.make("run-failed"),
      lastError: "Process exited",
    });

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <TooltipProvider delay={0}>
          <ul>
            <SortableThreadRow
              {...makeRowProps({
                thread,
                variant: "slim",
                variantAction: "unsettle",
              })}
            />
          </ul>
        </TooltipProvider>
      </RegistryContext.Provider>,
    );

    const row = screen.getByTestId("sidebar-row-slim");
    await expect.element(row).toBeVisible();
    expect(
      Array.from(row.element().querySelectorAll("[data-row-marker]")).map((node) =>
        node.getAttribute("data-row-marker"),
      ),
    ).toEqual(["failed"]);
  });

  it("keeps the unseen marker on an auto-settled slim row nobody opened", async () => {
    using env = setup();
    const thread = makeShell(localEnvId, {
      id: ThreadId.make("thread-slim-unseen"),
      title: "Settled unseen",
      status: "completed",
      latestRunId: RunId.make("run-unseen"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-11-27T02:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-11-27T01:00:00.000Z"),
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-11-27T02:00:00.000Z"),
      settledReason: "agent_started_complete",
    });

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <TooltipProvider delay={0}>
          <ul>
            <SortableThreadRow
              {...makeRowProps({ thread, variant: "slim", variantAction: "unsettle" })}
            />
          </ul>
        </TooltipProvider>
      </RegistryContext.Provider>,
    );

    await expect
      .element(screen.getByRole("img", { name: "Finished, not yet opened" }))
      .toBeInTheDocument();
  });
});

describe("SidebarThreadRow receded working rows", () => {
  // Paints the row's resting surface, then the text at the opacity it inherits, as Chromium would.
  function paintedContrast(text: HTMLElement, sidebar: HTMLElement): number {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context === null) throw new Error("No 2D canvas context");
    const pixel = () => {
      const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
      return `rgb(${r} ${g} ${b})`;
    };
    const chain: HTMLElement[] = [];
    for (let node: HTMLElement | null = text; node && node !== sidebar; node = node.parentElement) {
      chain.unshift(node);
    }
    context.fillStyle = getComputedStyle(sidebar).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    let opacity = 1;
    for (const node of chain) {
      const style = getComputedStyle(node);
      opacity *= Number(style.opacity);
      context.globalAlpha = opacity;
      context.fillStyle = style.backgroundColor;
      context.fillRect(0, 0, 1, 1);
    }
    const surface = pixel();
    context.globalAlpha = opacity;
    context.fillStyle = getComputedStyle(text).color;
    context.fillRect(0, 0, 1, 1);
    return themeColorContrast(pixel(), surface);
  }

  // A status span also holds its elapsed time, so text is matched on an element's own text nodes.
  function ownText(node: HTMLElement): string {
    return Array.from(node.childNodes)
      .filter((child) => child.nodeType === Node.TEXT_NODE)
      .map((child) => child.textContent ?? "")
      .join("")
      .trim();
  }

  function visibleTextElements(row: HTMLElement): HTMLElement[] {
    return Array.from(row.querySelectorAll<HTMLElement>("*")).filter((node) => {
      // A project's monogram stands in for its logo, which WCAG exempts as a logotype.
      if (!ownText(node) || node.closest('[data-slot="project-monogram"]')) return false;
      const box = node.getBoundingClientRect();
      return box.width > 1 && box.height > 1 && node.checkVisibility({ opacityProperty: true });
    });
  }

  function textElement(row: HTMLElement, text: string): HTMLElement {
    const element = visibleTextElements(row).find((node) => ownText(node) === text);
    if (element === undefined) throw new Error(`No visible "${text}" in ${row.dataset.testid}`);
    return element;
  }

  it("keeps every resting text of a working row at AA in Calm and Vivid, light and dark", async () => {
    using env = setup();
    const root = document.documentElement;
    const style = document.createElement("style");
    style.textContent = stylesheet;
    document.head.append(style);
    using _style = {
      [Symbol.dispose]: () => {
        style.remove();
        delete root.dataset.statusColors;
        root.classList.remove("dark");
        applyThemePalette("system", "light");
      },
    };
    const thread = makeShell(localEnvId, {
      id: ThreadId.make("thread-receded-working"),
      title: "Refactor the settings panel",
      status: "running",
      latestRunId: RunId.make("run-receded-working"),
      activeRunId: RunId.make("run-receded-working"),
    });
    // A draft row rests on its warning tint instead of the sidebar.
    const draftThread = makeShell(localEnvId, {
      id: ThreadId.make("thread-receded-draft"),
      title: "Write the release notes",
      status: "running",
      latestRunId: RunId.make("run-receded-draft"),
      activeRunId: RunId.make("run-receded-draft"),
    });
    useComposerDraftStore
      .getState()
      .setPrompt(scopeThreadRef(localEnvId, draftThread.id), "Unsent follow-up");
    // Naming can run while the thread works.
    const regeneratingThread = makeShell(localEnvId, {
      id: ThreadId.make("thread-receded-regenerating"),
      title: "Rename the upload queue",
      status: "running",
      latestRunId: RunId.make("run-receded-regenerating"),
      activeRunId: RunId.make("run-receded-regenerating"),
      titleRegeneration: {
        requestId: CommandId.make("command-receded-regenerating"),
        startedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
      },
    });
    const wakeLabel = snoozeWakeLabel("2026-11-27T03:00:00.000Z", {
      now: "2026-11-27T00:00:00.000Z",
    });
    // Quiet past its stall limit, so it still works but reads as Stalled.
    const stalledThread = {
      ...makeShell(localEnvId, {
        id: ThreadId.make("thread-receded-stalled"),
        title: "Investigate the flaky upload",
        status: "running",
        latestRunId: RunId.make("run-receded-stalled"),
        activeRunId: RunId.make("run-receded-stalled"),
        updatedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
      }),
      stalledAfterMs: 60_000,
    };

    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <TooltipProvider delay={0}>
          <div data-testid="sidebar" className="bg-sidebar">
            <span data-testid="receded-probe" className="text-sidebar-receded-foreground" />
            <span data-testid="attention-probe" className={threadRowToneClass("attention")} />
            <ul>
              <SortableThreadRow {...makeRowProps({ thread })} />
              <SortableThreadRow {...makeRowProps({ thread, variant: "folder" })} />
              <SortableThreadRow {...makeRowProps({ thread: draftThread, variant: "folder" })} />
              <SortableThreadRow {...makeRowProps({ thread: draftThread })} />
              <SortableThreadRow {...makeRowProps({ thread: stalledThread })} />
              <SortableThreadRow {...makeRowProps({ thread: regeneratingThread })} />
              {/* Slim rows live on the Settled and Snoozed shelves. */}
              <SortableThreadRow
                {...makeRowProps({ thread, variant: "slim", variantAction: "unsettle" })}
              />
              <SortableThreadRow
                {...makeRowProps({
                  thread: draftThread,
                  variant: "slim",
                  variantAction: "unsettle",
                })}
              />
              <SortableThreadRow
                {...makeRowProps({
                  thread,
                  variant: "slim",
                  variantAction: "unsnooze",
                  snoozeWakeLabelText: wakeLabel,
                })}
              />
              <SortableThreadRow {...makeRowProps({ thread, variant: "line" })} />
            </ul>
          </div>
        </TooltipProvider>
      </RegistryContext.Provider>,
    );
    await expect
      .element(
        screen.getByRole("button", { name: "Investigate the flaky upload, Stalled, CodeShip" }),
      )
      .toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-draft-indicator-thread-receded-draft").first())
      .toBeInTheDocument();
    const sidebar = screen.getByTestId("sidebar").element() as HTMLElement;
    const recededProbe = screen.getByTestId("receded-probe").element() as HTMLElement;
    const attentionProbe = screen.getByTestId("attention-probe").element() as HTMLElement;
    const rows = Array.from(
      sidebar.querySelectorAll<HTMLElement>(
        [
          '[data-testid="sidebar-row-card"]',
          '[data-testid="sidebar-row-folder"]',
          '[data-testid="sidebar-row-slim"]',
          '[data-testid="sidebar-row-line"]',
        ].join(", "),
      ),
    );
    const [workingCard, , , , stalledCard, regeneratingCard, settledSlim, , snoozedSlim] = rows;
    if (
      workingCard === undefined ||
      stalledCard === undefined ||
      regeneratingCard === undefined ||
      settledSlim === undefined ||
      snoozedSlim === undefined
    ) {
      throw new Error("Rows missing");
    }
    const titledRows = [
      ["card", workingCard, thread.title],
      ["regenerating", regeneratingCard, regeneratingThread.title],
      ["settled", settledSlim, thread.title],
      ["snoozed", snoozedSlim, thread.title],
    ] as const;

    const checked: string[] = [];
    const failures: string[] = [];
    for (const statusColors of ["calm", "vivid"] as const) {
      for (const appearance of ["light", "dark"] as const) {
        root.dataset.statusColors = statusColors;
        root.classList.toggle("dark", appearance === "dark");
        applyThemePalette("system", appearance);
        const mode = `${statusColors} ${appearance}`;
        const recededColor = getComputedStyle(recededProbe).color;
        for (const [name, row, title] of titledRows) {
          if (getComputedStyle(textElement(row, title)).color !== recededColor) {
            failures.push(`${mode} ${name}: the resting title is not in the receded color`);
          }
        }
        const attentionColor = getComputedStyle(attentionProbe).color;
        if (getComputedStyle(textElement(stalledCard, "Stalled")).color !== attentionColor) {
          failures.push(`${mode}: Stalled lost its attention color`);
        }
        for (const row of rows) {
          for (const text of visibleTextElements(row)) {
            const label = `${mode} ${row.dataset.testid}: "${ownText(text)}"`;
            checked.push(label);
            const ratio = paintedContrast(text, sidebar);
            if (ratio < 4.5) failures.push(`${label} ${ratio.toFixed(2)}`);
          }
        }
      }
    }
    expect(checked.some((label) => label.includes('"Working"'))).toBe(true);
    expect(checked.some((label) => label.includes('"Stalled"'))).toBe(true);
    expect(checked.some((label) => label.includes('card: "Write the release notes"'))).toBe(true);
    expect(checked.some((label) => label.includes('slim: "Write the release notes"'))).toBe(true);
    expect(checked.some((label) => label.includes(`"${wakeLabel}"`))).toBe(true);
    expect(checked.some((label) => label.includes("sidebar-row-slim"))).toBe(true);
    expect(checked.some((label) => label.includes("sidebar-row-line"))).toBe(true);
    expect(failures).toEqual([]);
  });
});

it("gives a row's own controls a target of at least 24 px", async () => {
  using env = setup();
  grantOperate = true;
  using _grant = { [Symbol.dispose]: () => void (grantOperate = false) };
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const pinned = makeShell(localEnvId, { id: ThreadId.make("thread-pinned"), title: "Pinned" });
  const plain = makeShell(localEnvId, { id: ThreadId.make("thread-plain"), title: "Plain" });
  await using screen = await render(
    <RegistryContext.Provider value={env.registry}>
      <TooltipProvider delay={0}>
        <SharedTooltipProvider>
          <ul className="flex w-72 flex-col gap-2 p-4">
            <SortableThreadRow {...makeRowProps({ thread: pinned, isPinned: true })} />
            <SortableThreadRow {...makeRowProps({ thread: plain })} />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>
    </RegistryContext.Provider>,
  );
  const unpin = screen.getByRole("button", { name: "Unpin thread" });
  await userEvent.hover(screen.getByText("Pinned", { exact: true }));
  await vi.waitFor(() => expect(hasMinimumTarget(unpin.element())).toBe(true));

  await userEvent.hover(screen.getByText("Plain", { exact: true }));
  const pin = screen.getByRole("button", { name: "Pin thread" });
  const settle = screen.getByRole("button", { name: "Settle thread" }).last();
  await vi.waitFor(() => {
    expect(hasMinimumTarget(pin.element())).toBe(true);
    expect(hasMinimumTarget(settle.element())).toBe(true);
    expect(controlsLosingClicks(settle.element().parentElement!)).toEqual([]);
  });
});
