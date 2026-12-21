import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadActionMenuItems,
  threadActionMenuCommand,
  type ThreadActionMenuId,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("keeps exporting available to a read-only connection", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canOperate: false });
    const exportItem = items.find((item) => item.id === "export-markdown");
    expect(exportItem).toBeDefined();
    expect(exportItem?.disabled).not.toBe(true);
  });

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });
});

describe("threadActionMenuCommand", () => {
  it("names the command a row's key runs, for the row and every choice it lists", () => {
    const ids: ThreadActionMenuId[] = [
      "settle",
      "unsettle",
      "pin",
      "unpin",
      "regenerate-title",
      "snooze",
      "snooze:hour",
      "notifications",
      "notifications:muted",
      "color:none",
      "archive",
      "go-to-parent",
      "find",
    ];
    expect(ids.map(threadActionMenuCommand)).toEqual([
      "thread.settle",
      "thread.settle",
      "thread.pin",
      "thread.pin",
      "thread.regenerateTitle",
      "thread.snooze",
      "thread.snooze",
      "thread.notifications",
      "thread.notifications",
      "thread.color",
      "thread.archive",
      "thread.goToParent",
      "chat.find",
    ]);
  });

  it("names no command for rows no key runs", () => {
    const ids: ThreadActionMenuId[] = [
      "unsnooze",
      "later:back",
      "tag:add:x",
      "folder:new",
      "delete",
    ];
    expect(ids.map(threadActionMenuCommand)).toEqual(ids.map(() => undefined));
  });
});
