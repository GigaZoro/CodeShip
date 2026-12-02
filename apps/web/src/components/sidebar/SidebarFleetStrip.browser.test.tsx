import "~/index.css";

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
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
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_ID = ProviderInstanceId.make("codex");

function makeMachine(overrides: Partial<SidebarMachine> = {}): SidebarMachine {
  const environmentId = overrides.environmentId ?? EnvironmentId.make("env-local");
  return {
    environmentId,
    label: "Local",
    machineKind: "desktop",
    disconnected: false,
    availability: "live",
    enabled: true,
    lastSeenAt: null,
    ...overrides,
  };
}

function makeRawThread(
  overrides: Omit<Partial<OrchestrationV2ThreadShell>, "id"> & {
    readonly id: string;
    readonly title: string;
  },
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(overrides.id);
  return {
    projectId: PROJECT_ID,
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
    ...overrides,
    id: threadId,
  };
}

describe("FleetStripView", () => {
  it("renders plain-word accessible names in status order with aria-current on the open chat", async () => {
    const laptop = makeMachine({ environmentId: EnvironmentId.make("env-1"), label: "Laptop" });
    const mini = makeMachine({ environmentId: EnvironmentId.make("env-2"), label: "Mac mini" });

    const multiEntries = selectFleetStripEntries(
      [laptop, mini],
      [
        [
          makeRawThread({
            id: "t-working",
            title: "Refactor parser",
            status: "running",
            activeRunId: RunId.make("run-w"),
          }),
        ],
        [
          makeRawThread({
            id: "t-approval",
            title: "Deploy prod",
            pendingRuntimeRequest: {
              requestId: RuntimeRequestId.make("req-a"),
              kind: "command_approval",
              title: "Deploy",
            } as never,
          }),
          makeRawThread({
            id: "t-failed",
            title: "Sync schema",
            status: "failed",
          }),
        ],
      ],
    );

    const onOpen = vi.fn();
    await using screen = await render(
      <FleetStripView
        entries={multiEntries}
        currentThreadKey={multiEntries[1]!.key}
        onOpen={onOpen}
      />,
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
        [
          makeRawThread({
            id: "t-single",
            title: "Check logs",
            status: "running",
            activeRunId: RunId.make("run-s"),
          }),
        ],
      ],
    );
    await screen.rerender(
      <FleetStripView entries={singleEntries} currentThreadKey={null} onOpen={onOpen} />,
    );
    await expect.element(screen.getByRole("button", { name: "Check logs, Working" })).toBeVisible();
  });

  it("supports roving tabindex, Arrow/Home/End navigation, Enter activation, and 24px targets", async () => {
    const machine = makeMachine();
    const entries = selectFleetStripEntries(
      [machine],
      [
        [
          makeRawThread({
            id: "t-1",
            title: "First chat",
            pendingRuntimeRequest: {
              requestId: RuntimeRequestId.make("req-1"),
              kind: "command_approval",
              title: "Approve",
            } as never,
          }),
          makeRawThread({
            id: "t-2",
            title: "Second chat",
            status: "failed",
          }),
          makeRawThread({
            id: "t-3",
            title: "Third chat",
            status: "running",
            activeRunId: RunId.make("run-3"),
          }),
        ],
      ],
    );

    const onOpen = vi.fn();
    await using screen = await render(
      <FleetStripView entries={entries} currentThreadKey={null} onOpen={onOpen} />,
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

    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(buttons[0]);

    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, 0, -1]);

    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(buttons[2]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, -1, 0]);

    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);

    await userEvent.keyboard("{ArrowRight}");
    await userEvent.keyboard("{Enter}");
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(entries[1]);
  });

  it("shows overflow count when more than 12 active chats exist and keeps zero layout shift or animations", async () => {
    const machine = makeMachine();
    const fourteenEntries = selectFleetStripEntries(
      [machine],
      [
        Array.from({ length: 14 }, (_, index) =>
          makeRawThread({
            id: `t-${String(index).padStart(2, "0")}`,
            title: `Chat ${String(index).padStart(2, "0")}`,
            status: "running",
            activeRunId: RunId.make(`run-${index}`),
          }),
        ),
      ],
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
      return { strip, width: rect.width, height: rect.height };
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

    await screen.rerender(
      <div style={{ width: "260px" }}>
        <FleetStripView entries={fourteenEntries} currentThreadKey={null} onOpen={onOpen} />
      </div>,
    );
    await expect.element(screen.getByLabelText("2 more active chats")).toHaveTextContent("+2");
    expect(screen.container.querySelectorAll("button")).toHaveLength(12);
    const overflowBox = readStripBox();
    expect(overflowBox.height).toBe(emptyBox.height);
    expect(overflowBox.width).toBe(emptyBox.width);
    expect(overflowBox.strip.getAnimations({ subtree: true })).toEqual([]);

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
});
