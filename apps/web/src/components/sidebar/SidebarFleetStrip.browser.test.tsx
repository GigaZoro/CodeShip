import "~/index.css";

import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FleetStripView } from "./SidebarFleetStrip";
import type { SidebarMachine } from "./SidebarFolderHeader";
import { selectFleetStripEntries } from "./fleetStrip";

const NOW = DateTime.makeUnsafe("2026-12-02T05:00:00.000Z");
const NOW_MS = DateTime.toEpochMillis(NOW);
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const DEFAULT_ENV_ID = EnvironmentId.make("env-local");

function makeMachine(overrides: Partial<SidebarMachine> = {}): SidebarMachine {
  const environmentId = overrides.environmentId ?? DEFAULT_ENV_ID;
  return {
    environmentId,
    name: "Local",
    label: "Local",
    machineKind: "desktop",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
    ...overrides,
  };
}

interface MakeThreadShellInput extends Omit<Partial<OrchestrationV2ThreadShell>, "id" | "title"> {
  readonly id: string;
  readonly title: string;
  readonly environmentId?: EnvironmentId;
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
}

function makeThreadShell(input: MakeThreadShellInput): EnvironmentThreadShell {
  const {
    id,
    title,
    environmentId = DEFAULT_ENV_ID,
    hasPendingApprovals,
    hasPendingUserInput,
    ...rawOverrides
  } = input;
  const threadId = ThreadId.make(id);
  const raw: OrchestrationV2ThreadShell = {
    id: threadId,
    projectId: PROJECT_ID,
    title,
    providerInstanceId: PROVIDER_ID,
    modelSelection: { instanceId: PROVIDER_ID, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make("run-1"),
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...rawOverrides,
  };
  const shell = presentThreadShell(environmentId, raw, null);
  return {
    ...shell,
    ...(hasPendingApprovals === undefined ? {} : { hasPendingApprovals }),
    ...(hasPendingUserInput === undefined ? {} : { hasPendingUserInput }),
  };
}

describe("FleetStripView", () => {
  it("renders plain-word accessible names in status order with aria-current on the open chat", async () => {
    const envLaptop = EnvironmentId.make("env-1");
    const envMini = EnvironmentId.make("env-2");
    const laptop = makeMachine({ environmentId: envLaptop, label: "Laptop" });
    const mini = makeMachine({ environmentId: envMini, label: "Mac mini" });

    const multiEntries = selectFleetStripEntries(
      [laptop, mini],
      [
        makeThreadShell({
          id: "t-working",
          environmentId: envLaptop,
          title: "Refactor parser",
          status: "running",
          activeRunId: RunId.make("run-w"),
        }),
        makeThreadShell({
          id: "t-approval",
          environmentId: envMini,
          title: "Deploy prod",
          hasPendingApprovals: true,
        }),
        makeThreadShell({
          id: "t-failed",
          environmentId: envMini,
          title: "Sync schema",
          status: "failed",
        }),
      ],
      NOW_MS,
    );

    const onOpen = vi.fn();
    await using screen = await render(
      <div style={{ width: "260px" }}>
        <FleetStripView
          entries={multiEntries}
          currentThreadKey={multiEntries[1]!.key}
          onOpen={onOpen}
        />
      </div>,
      // FleetStripView takes onOpen directly and reads no router hooks.
      { router: false },
    );

    const toolbar = screen.getByRole("toolbar", { name: "Active chats" });
    await expect.element(toolbar).toBeVisible();

    const buttons = Array.from(screen.container.querySelectorAll("button"));
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Deploy prod, Approval, on Mac mini",
      "Sync schema, Failed, on Mac mini",
      "Refactor parser, Working, on Laptop",
    ]);
    expect(buttons[0]?.getAttribute("aria-current")).toBeNull();
    expect(buttons[1]?.getAttribute("aria-current")).toBe("page");
    expect(buttons[2]?.getAttribute("aria-current")).toBeNull();

    const singleEntries = selectFleetStripEntries(
      [laptop],
      [
        makeThreadShell({
          id: "t-single",
          environmentId: envLaptop,
          title: "Check logs",
          status: "running",
          activeRunId: RunId.make("run-s"),
        }),
      ],
      NOW_MS,
    );
    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={singleEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    await expect.element(screen.getByRole("button", { name: "Check logs, Working" })).toBeVisible();
  });

  it("supports roving tabindex, Arrow/Home/End navigation, modifier guards, Enter and pointer click activation, and 24px targets", async () => {
    const machine = makeMachine();
    const entries = selectFleetStripEntries(
      [machine],
      [
        makeThreadShell({
          id: "t-1",
          title: "First chat",
          hasPendingApprovals: true,
        }),
        makeThreadShell({
          id: "t-2",
          title: "Second chat",
          status: "failed",
        }),
        makeThreadShell({
          id: "t-3",
          title: "Third chat",
          status: "running",
          activeRunId: RunId.make("run-3"),
        }),
      ],
      NOW_MS,
    );

    const onOpen = vi.fn();
    await using screen = await render(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={entries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
      // FleetStripView takes onOpen directly and reads no router hooks.
      { router: false },
    );

    const buttons = Array.from(screen.container.querySelectorAll("button"));
    expect(buttons).toHaveLength(3);
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);

    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      expect(rect.width).toBeGreaterThanOrEqual(24);
      expect(rect.height).toBeGreaterThanOrEqual(24);
    }

    await userEvent.tab();
    expect(document.activeElement).toBe(buttons[0]);

    const keyEvents: Array<{ key: string; shiftKey: boolean; defaultPrevented: boolean }> = [];
    const listenerAbort = new AbortController();
    using _disposeKeyListener = {
      [Symbol.dispose]() {
        listenerAbort.abort();
      },
    };
    window.addEventListener(
      "keydown",
      (event) => {
        if (
          event.key === "Shift" ||
          event.key === "Alt" ||
          event.key === "Control" ||
          event.key === "Meta"
        ) {
          return;
        }
        keyEvents.push({
          key: event.key,
          shiftKey: event.shiftKey,
          defaultPrevented: event.defaultPrevented,
        });
      },
      { signal: listenerAbort.signal },
    );

    // Modified navigation keys (Alt/Ctrl/Meta/Shift + Arrow/End) must not hijack browser shortcuts or preventDefault.
    await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
    expect(document.activeElement).toBe(buttons[0]);
    await userEvent.keyboard("{Control>}{ArrowRight}{/Control}");
    expect(document.activeElement).toBe(buttons[0]);
    await userEvent.keyboard("{Meta>}{ArrowRight}{/Meta}");
    expect(document.activeElement).toBe(buttons[0]);

    keyEvents.length = 0;
    await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);
    expect(keyEvents).toEqual([
      { key: "ArrowRight", shiftKey: true, defaultPrevented: false },
      { key: "End", shiftKey: true, defaultPrevented: false },
    ]);

    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(buttons[0]);

    keyEvents.length = 0;
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, 0, -1]);
    expect(keyEvents).toEqual([{ key: "ArrowRight", shiftKey: false, defaultPrevented: true }]);

    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(buttons[2]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, -1, 0]);

    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);

    await userEvent.keyboard("{ArrowRight}");
    await userEvent.keyboard("{Enter}");
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenNthCalledWith(1, entries[1]);

    await userEvent.click(buttons[2]!);
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen).toHaveBeenNthCalledWith(2, entries[2]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, -1, 0]);
  });

  it("recovers focus when the focused button disappears and preserves focus on the tracked thread across reorders", async () => {
    const machine = makeMachine();
    const initialEntries = selectFleetStripEntries(
      [machine],
      [
        makeThreadShell({
          id: "t-1",
          title: "Alpha chat",
          hasPendingApprovals: true,
        }),
        makeThreadShell({
          id: "t-2",
          title: "Bravo chat",
          status: "failed",
        }),
        makeThreadShell({
          id: "t-3",
          title: "Charlie chat",
          status: "running",
          activeRunId: RunId.make("run-3"),
        }),
      ],
      NOW_MS,
    );

    const onOpen = vi.fn();
    await using screen = await render(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={initialEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
      // FleetStripView takes onOpen directly and reads no router hooks.
      { router: false },
    );

    const readButtons = () => Array.from(screen.container.querySelectorAll("button"));

    await userEvent.tab();
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(readButtons()[1]);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Bravo chat, Failed");

    // Reorder entries so Bravo moves from index 1 to index 2 while Charlie becomes Approval (index 0).
    const reorderedEntries = selectFleetStripEntries(
      [machine],
      [
        makeThreadShell({
          id: "t-3",
          title: "Charlie chat",
          hasPendingApprovals: true,
        }),
        makeThreadShell({
          id: "t-1",
          title: "Alpha chat",
          hasPendingUserInput: true,
        }),
        makeThreadShell({
          id: "t-2",
          title: "Bravo chat",
          status: "failed",
        }),
      ],
      NOW_MS,
    );

    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={reorderedEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );

    const reorderedButtons = readButtons();
    expect(reorderedButtons.map((button) => button.tabIndex)).toEqual([-1, -1, 0]);
    expect(document.activeElement).toBe(reorderedButtons[2]);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Bravo chat, Failed");

    // Remove the currently focused last item (Bravo, index 2) -> clamps to index 1 (Alpha), not document.body.
    const withoutBravo = reorderedEntries.slice(0, 2);
    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={withoutBravo} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );

    const afterLastRemoved = readButtons();
    expect(afterLastRemoved).toHaveLength(2);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(afterLastRemoved[1]);
    expect(afterLastRemoved.map((button) => button.tabIndex)).toEqual([-1, 0]);

    // Move focus to index 0 (Charlie), then remove Charlie -> clamps to index 0 (Alpha).
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(afterLastRemoved[0]);

    const onlyAlpha = [withoutBravo[1]!];
    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={onlyAlpha} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );

    const afterFirstRemoved = readButtons();
    expect(afterFirstRemoved).toHaveLength(1);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(afterFirstRemoved[0]);
    expect(afterFirstRemoved[0]?.tabIndex).toBe(0);
  });

  it("fits buttons and +N without clipping at 208px and 260px, uses valid overflow ARIA, and keeps zero layout shift or animations", async () => {
    const machine = makeMachine();
    const fourteenEntries = selectFleetStripEntries(
      [machine],
      Array.from({ length: 14 }, (_, index) =>
        makeThreadShell({
          id: `t-${String(index).padStart(2, "0")}`,
          title: `Chat ${String(index).padStart(2, "0")}`,
          status: "running",
          activeRunId: RunId.make(`run-${index}`),
        }),
      ),
      NOW_MS,
    );
    const threeEntries = fourteenEntries.slice(0, 3);
    const oneEntry = fourteenEntries.slice(0, 1);

    const onOpen = vi.fn();
    await using screen = await render(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={[]} currentThreadKey={null} onOpen={onOpen} />
      </div>,
      // FleetStripView takes onOpen directly and reads no router hooks.
      { router: false },
    );

    const readStripBox = () => {
      const strip = screen.container.firstElementChild?.firstElementChild;
      if (!(strip instanceof HTMLElement)) {
        throw new Error("Expected strip root element");
      }
      const rect = strip.getBoundingClientRect();
      return { strip, rect, width: rect.width, height: rect.height };
    };

    const expectNoHorizontalClipping = () => {
      const { strip, rect: stripRect } = readStripBox();
      expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
      const buttons = Array.from(strip.querySelectorAll("button"));
      expect(buttons.length).toBeGreaterThan(0);
      for (const button of buttons) {
        const rect = button.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(stripRect.left);
        expect(rect.right).toBeLessThanOrEqual(stripRect.right);
      }
      const overflowBadge = strip.lastElementChild;
      expect(overflowBadge?.tagName).toBe("SPAN");
      if (!(overflowBadge instanceof HTMLElement)) {
        throw new Error("Expected overflow badge span");
      }
      const badgeRect = overflowBadge.getBoundingClientRect();
      expect(badgeRect.left).toBeGreaterThanOrEqual(stripRect.left);
      expect(badgeRect.right).toBeLessThanOrEqual(stripRect.right);
    };

    await expect.element(screen.getByText("No active chats")).toBeVisible();
    const emptyBox = readStripBox();
    expect(emptyBox.height).toBeGreaterThan(0);
    expect(emptyBox.strip.getAnimations({ subtree: true })).toEqual([]);

    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={threeEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    const threeBox = readStripBox();
    expect(threeBox.height).toBe(emptyBox.height);
    expect(threeBox.width).toBe(emptyBox.width);
    expect(threeBox.strip.getAnimations({ subtree: true })).toEqual([]);

    // Default sidebar width (260px): 8 buttons + "+6" fit completely inside the strip.
    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={fourteenEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    expect(screen.container.querySelectorAll("button")).toHaveLength(8);
    await expect.element(screen.getByText("+6")).toBeVisible();
    await expect.element(screen.getByText("6 more active chats")).toBeInTheDocument();
    expect(screen.container.querySelectorAll("span[aria-label]")).toHaveLength(0);
    expectNoHorizontalClipping();
    const defaultOverflowBox = readStripBox();
    expect(defaultOverflowBox.height).toBe(emptyBox.height);
    expect(defaultOverflowBox.width).toBe(emptyBox.width);
    expect(defaultOverflowBox.strip.getAnimations({ subtree: true })).toEqual([]);

    // Narrow sidebar width (13rem = 208px): 6 buttons + "+8" fit completely inside the strip.
    await screen.rerender(
      <div style={{ width: "208px" }}>
        <FleetStripView entries={fourteenEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("button")).toHaveLength(6);
    });
    await expect.element(screen.getByText("+8")).toBeVisible();
    await expect.element(screen.getByText("8 more active chats")).toBeInTheDocument();
    expectNoHorizontalClipping();
    const narrowBox = readStripBox();
    expect(narrowBox.height).toBe(emptyBox.height);
    expect(narrowBox.width).toBe(208);

    // Wide sidebar width (400px): caps at 12 buttons + "+2".
    await screen.rerender(
      <div style={{ width: "400px" }}>
        <FleetStripView entries={fourteenEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("button")).toHaveLength(12);
    });
    await expect.element(screen.getByText("+2")).toBeVisible();
    await expect.element(screen.getByText("2 more active chats")).toBeInTheDocument();
    expectNoHorizontalClipping();

    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={oneEntry} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    const oneBox = readStripBox();
    expect(oneBox.height).toBe(emptyBox.height);
    expect(oneBox.width).toBe(emptyBox.width);
    expect(oneBox.strip.getAnimations({ subtree: true })).toEqual([]);
  });

  it("keeps buttons and +N inside the strip at 20px root font size and with 4-digit overflow counts", async () => {
    const previousRootFontSize = document.documentElement.style.fontSize;
    using _restoreRootFontSize = {
      [Symbol.dispose]() {
        document.documentElement.style.fontSize = previousRootFontSize;
      },
    };

    const machine = makeMachine();
    const thousandSevenEntries = selectFleetStripEntries(
      [machine],
      Array.from({ length: 1007 }, (_, index) =>
        makeThreadShell({
          id: `t-${String(index).padStart(4, "0")}`,
          title: `Chat ${String(index).padStart(4, "0")}`,
          status: "running",
          activeRunId: RunId.make(`run-${index}`),
        }),
      ),
      NOW_MS,
    );
    const fourteenEntries = thousandSevenEntries.slice(0, 14);

    const onOpen = vi.fn();
    await using screen = await render(
      <div style={{ width: "228px" }}>
        <FleetStripView entries={thousandSevenEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
      // FleetStripView takes onOpen directly and reads no router hooks.
      { router: false },
    );

    const expectStripContainsAllItems = () => {
      const strip = screen.container.firstElementChild?.firstElementChild;
      if (!(strip instanceof HTMLElement)) {
        throw new Error("Expected strip root element");
      }
      const stripRect = strip.getBoundingClientRect();
      expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
      const buttons = Array.from(strip.querySelectorAll("button"));
      expect(buttons.length).toBeGreaterThan(0);
      for (const button of buttons) {
        const rect = button.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(stripRect.left);
        expect(rect.right).toBeLessThanOrEqual(stripRect.right);
      }
      const overflowBadge = strip.lastElementChild;
      if (!(overflowBadge instanceof HTMLElement) || overflowBadge.tagName !== "SPAN") {
        throw new Error("Expected overflow badge span");
      }
      const badgeRect = overflowBadge.getBoundingClientRect();
      expect(badgeRect.left).toBeGreaterThanOrEqual(stripRect.left);
      expect(badgeRect.right).toBeLessThanOrEqual(stripRect.right);
      return { strip, stripRect, buttons };
    };

    // At 228px (16px root) with 1,007 active chats, capacity drops to 6 so "+1001" fits inside.
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("button")).toHaveLength(6);
    });
    await expect.element(screen.getByText("+1001")).toBeVisible();
    const wideBadgeCheck = expectStripContainsAllItems();
    expect(wideBadgeCheck.stripRect.width).toBe(228);

    // Rerender at 13rem with 14 chats: at 16px root, 13rem = 208px -> 6 buttons + "+8".
    // At 260px with 16px root -> 8 buttons + "+6"; switching root font size live to 20px shrinks to 6 + "+8".
    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={fourteenEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("button")).toHaveLength(8);
    });
    document.documentElement.style.fontSize = "20px";
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("button")).toHaveLength(6);
    });
    await expect.element(screen.getByText("+8")).toBeVisible();
    expectStripContainsAllItems();

    // Also verify a 13rem (260px @ 20px root) container rendered with 20px root font size active.
    await screen.rerender(
      <div style={{ width: "13rem" }}>
        <FleetStripView entries={fourteenEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("button")).toHaveLength(6);
    });
    await expect.element(screen.getByText("+8")).toBeVisible();
    const largeFontCheck = expectStripContainsAllItems();
    expect(largeFontCheck.stripRect.width).toBe(260);
    for (const button of largeFontCheck.buttons) {
      const rect = button.getBoundingClientRect();
      expect(rect.width).toBe(30);
      expect(rect.height).toBe(30);
    }
  });
});
