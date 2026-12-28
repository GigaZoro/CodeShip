import { t, msg, type Message } from "~/i18n";
import {
  hasUnseenCompletion,
  isThreadWaitingOnWork,
  threadWaitingOnCount,
  resolveThreadStatus,
  THREAD_STATUS_DISPLAY,
  THREAD_STATUS_TONE_SALIENCE,
  type ThreadStatus,
  type ThreadStatusDisplayKey,
  type ThreadStatusInput as ThreadRowStatusInput,
  type ThreadStatusSalience,
  type ThreadStatusTone,
} from "@t3tools/client-runtime/state/thread-status";
export { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";

import { resolveThreadFolders } from "@t3tools/client-runtime/thread-folders";
import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  resolveThreadConnectionStatus,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import { nestChatRows, type ChatNestingAccessors } from "@t3tools/client-runtime/chat-nesting";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import * as React from "react";

import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { defaultAnimateLayoutChanges, type AnimateLayoutChanges } from "@dnd-kit/sortable";
import {
  threadSearchMatchKey,
  threadSearchSubject,
  type ThreadSearchShell,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import {
  threadFolderKeyOf,
  type ContextMenuItem,
  type EnvironmentId,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { SidebarGrouping, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type { AsyncResult } from "effect/reactivity";
import {
  effectiveSnoozed,
  threadWokeAt,
  hasUnseenRunFailure,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  getThreadSortTimestamp,
  planPinnedReorder,
  sortThreads,
  toSortableTimestamp,
  type ThreadSortInput,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  pickableProjectGroups,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { SidebarThreadSummary, Thread } from "../types";
import {
  resolveSidebarProjectScopeKeys,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { cn, normalizeSearchText } from "../lib/utils";
import { isLatestRunSettled } from "../session-logic";
import { THREAD_STATUS_TEXT } from "@t3tools/client-runtime/state/thread-activity-announcement";
import { observeIntersection } from "../lib/observeIntersection";
import { useNowMinute } from "../hooks/useNowMinute";
import { deadlineAfter, deadlineStore, type ClockStore } from "@t3tools/client-runtime/clock";
import { matchesAnyThreadTag } from "@t3tools/client-runtime/state/thread-tag-filter";
import {
  isThreadStalled,
  matchesThreadListStatus,
  threadListDeadlines,
  type ThreadListDeadlineInput,
  type ThreadListStatusFilter,
} from "@t3tools/client-runtime/state/thread-status";
import { threadNeedsYouReason } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { legacyProjectCwdPreferenceKey } from "../uiStateStore";
import { isElectron } from "../env";
import { shouldShowThreadJumpHintsForModifiers } from "../keybindings";
import { isTerminalFocused, subscribeToTerminalFocusChanges } from "../lib/terminalFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { isModelPickerOpen, subscribeToModelPickerVisibility } from "../modelPickerVisibility";
import { shortcutModifierStore } from "../shortcutModifierState";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";

export function shouldNavigateAfterThreadPark(input: {
  readonly threadKey: string;
  readonly currentThreadKey: string | null;
  readonly action: "settle" | "snooze";
  readonly now: string;
  readonly thread: (ThreadSnoozeShell & Pick<SidebarThreadSummary, "settledOverride">) | null;
}): boolean {
  return (
    input.threadKey === input.currentThreadKey &&
    input.thread !== null &&
    (input.action === "settle"
      ? input.thread.settledOverride === "settled"
      : effectiveSnoozed(input.thread, { now: input.now }))
  );
}

/** After parking the open thread, the next one in list order that is not still working, else any. */
export function resolveNextThreadAfterPark(input: {
  readonly orderedKeys: ReadonlyArray<string>;
  readonly currentKey: string;
  readonly isParked: (key: string) => boolean;
  readonly isWorking: (key: string) => boolean;
}): string | null {
  const currentIndex = input.orderedKeys.indexOf(input.currentKey);
  if (currentIndex === -1) return null;
  const candidates = [
    ...input.orderedKeys.slice(currentIndex + 1),
    ...input.orderedKeys.slice(0, currentIndex),
  ].filter((key) => !input.isParked(key));
  return candidates.find((key) => !input.isWorking(key)) ?? candidates[0] ?? null;
}

export const THREAD_JUMP_HINT_SHOW_DELAY_MS = 200;

export function resolveSidebarRowAccessibility(input: {
  readonly title: string;
  readonly statusLabel: string | null;
  readonly projectDisplayName: string | null;
  readonly isActive: boolean;
}): { readonly label: string; readonly current: "page" | undefined } {
  return {
    label: [input.title, input.statusLabel, input.projectDisplayName].filter(Boolean).join(", "),
    current: input.isActive ? "page" : undefined,
  };
}

// Each prewarm retains growing thread detail and a live subscription, multiplying heap and server load.
const SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX = 160;

export function useSidebarRowSubscriptionLease(isActive: boolean): {
  readonly leaseLiveStatus: boolean;
  readonly rowRef: (row: HTMLElement | null) => (() => void) | undefined;
} {
  const [isNearViewport, setIsNearViewport] = React.useState(isActive);
  if (isActive && !isNearViewport) setIsNearViewport(true);
  const canObserve = typeof IntersectionObserver !== "undefined";

  return {
    leaseLiveStatus: isActive || isNearViewport || !canObserve,
    rowRef: (row) => {
      if (row === null || isActive || !canObserve) return undefined;
      // The overscan has to apply to the sidebar's own scroller; a viewport-rooted
      // margin is still clipped by it.
      return observeIntersection(row, (entry) => setIsNearViewport(entry.isIntersecting), {
        root: row.closest('[data-slot="scroll-area-viewport"]'),
        rootMargin: `${SIDEBAR_ROW_SUBSCRIPTION_OVERSCAN_PX}px 0px`,
      });
    },
  };
}

const fileDragClears = new Set<(active: false) => void>();
function clearFileDrags() {
  const clears = [...fileDragClears];
  fileDragClears.clear();
  for (const clear of clears) clear(false);
}

/**
 * A file drag that ends outside every drop target (Escape, or a drop elsewhere)
 * sends no dragleave to the row it last entered, so the window's dragend clears it.
 */
export function setFileDragActive(setActive: (active: boolean) => void, active: boolean) {
  setActive(active);
  if (typeof window === "undefined") return;
  if (!active) {
    if (fileDragClears.delete(setActive) && fileDragClears.size === 0) {
      window.removeEventListener("dragend", clearFileDrags);
    }
    return;
  }
  if (fileDragClears.size === 0) window.addEventListener("dragend", clearFileDrags, { once: true });
  fileDragClears.add(setActive);
}

/**
 * A clock that advances exactly when a snooze ends or a working thread stalls, so a woken
 * thread leaves the shelf, and a stalled one joins Needs you, on time without a per-second clock.
 */
export function useListDeadlineClock(threads: ReadonlyArray<ThreadListDeadlineInput>): number {
  const [clockMs, setClockMs] = React.useState(() => Date.now());
  const wakeTimes: number[] = [];
  let nextWakeAt: number | null = null;
  for (const thread of threads) {
    for (const wakeAt of threadListDeadlines(thread)) {
      if (!(wakeAt > clockMs)) continue;
      wakeTimes.push(wakeAt);
      if (nextWakeAt === null || wakeAt < nextWakeAt) nextWakeAt = wakeAt;
    }
  }
  const woke = useDeadlinePassed(nextWakeAt);
  // Advancing to the latest wake that has passed skips every wake that elapsed
  // meanwhile, e.g. across a laptop sleep. Stepping one wake at a time would
  // re-render once per elapsed wake and hit React's limit.
  if (woke && nextWakeAt !== null) {
    let nextClockMs = nextWakeAt;
    for (const wakeAt of wakeTimes) {
      if (wakeAt > nextClockMs && deadlineStore(wakeAt).getSnapshot()) nextClockMs = wakeAt;
    }
    setClockMs(nextClockMs);
    return nextClockMs;
  }
  return clockMs;
}

// Live status that says the cwd is not a repository means the checkout was removed. A worktree
// thread of a project with tracked folders may sit in a plain task folder, which never is one.
export function withoutRemovedCheckout<
  T extends { readonly branch: string | null; readonly worktreePath: string | null },
>(
  thread: T,
  gitStatus: { readonly isRepo?: boolean | undefined } | null,
  project: { readonly trackedFolders?: ReadonlyArray<unknown> | undefined } | null,
): T {
  if (gitStatus?.isRepo !== false) return thread;
  if (thread.worktreePath !== null && (project?.trackedFolders?.length ?? 0) > 0) return thread;
  return { ...thread, branch: null, worktreePath: null };
}

export function useRetainedValue<T>(key: string | null, value: T | null): T | null {
  const [retained, setRetained] = React.useState<{
    readonly key: string;
    readonly value: T;
  } | null>(null);
  if (key !== null && value !== null && (retained?.key !== key || retained.value !== value)) {
    setRetained({ key, value });
  }
  if (value !== null) return value;
  return key !== null && retained?.key === key ? retained.value : null;
}

/**
 * One timestamp per clock trigger (minute tick, snooze wake, inbox return expiry), so the route
 * reveal and the partition classify snoozes against the same instant even when a wake timer
 * fires late.
 */
export function useSidebarClock(
  threads: ReadonlyArray<ThreadListDeadlineInput>,
  inboxReturns: {
    readonly subscribe: (listener: () => void) => () => void;
    readonly getSnapshot: () => unknown;
  },
): number {
  const wakeClock = useListDeadlineClock(threads);
  const nowMinute = useNowMinute();
  const inboxVersion = React.useSyncExternalStore(inboxReturns.subscribe, inboxReturns.getSnapshot);
  const key = `${nowMinute}:${wakeClock}:${String(inboxVersion)}`;
  const [clock, setClock] = React.useState(() => ({ key, nowMs: Date.now() }));
  if (clock.key === key) return clock.nowMs;
  // oxlint-disable-next-line react/purity -- captures the instant once per clock trigger, not per render
  const next = { key, nowMs: Date.now() };
  setClock(next);
  return next.nowMs;
}

// Sortable owns drag transforms; replaying committed order would animate drops twice.
export const animateSidebarLayoutChanges: AnimateLayoutChanges = (args) =>
  args.isSorting ? defaultAnimateLayoutChanges(args) : false;

// Snoozed rows cannot accept drops without a wake time. Working rows only drag out as chat context.

export type SidebarSection = "pinned" | "active" | "working" | "snoozed" | "settled";

export function resolveSidebarThreadSection(input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
}): SidebarSection {
  if (input.snoozed) return "snoozed";
  if (input.settled) return "settled";
  if (input.pinned) return "pinned";
  return "active";
}

// Keep cached placement on the first connection attempt, matching mobile's threadRouteIsHydrating.
export function isSidebarEnvironmentDisconnected(
  phase: EnvironmentConnectionPhase,
  shellIsLive: boolean,
): boolean {
  return phase !== "connecting" && (phase !== "connected" || !shellIsLive);
}

const SIDEBAR_MARKER_PREFIX = "sidebar-marker-";

export type SidebarListMarker =
  | "pinned-header"
  | "active-placeholder"
  | "settled-placeholder"
  | "pinned-divider"
  | "agents-header"
  | "working-header"
  | "snoozed-header"
  | "settled-header";

export function sidebarMarkerId(marker: SidebarListMarker): string {
  return `${SIDEBAR_MARKER_PREFIX}${marker}`;
}

export type SidebarListItem =
  | { readonly kind: "thread"; readonly key: string; readonly section: SidebarSection }
  | { readonly kind: "marker"; readonly marker: SidebarListMarker };

export function sidebarListItemId(item: SidebarListItem): string {
  return item.kind === "thread" ? item.key : sidebarMarkerId(item.marker);
}

function sectionAtSidebarSlot(
  items: readonly SidebarListItem[],
  index: number,
): SidebarSection | "agents" {
  let section: SidebarSection | "agents" = "pinned";
  for (let i = 0; i < index && i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind !== "marker") continue;
    if (item.marker === "pinned-divider") section = "active";
    else if (item.marker === "agents-header") section = "agents";
    else if (item.marker === "working-header") section = "working";
    else if (item.marker === "snoozed-header") section = "snoozed";
    else if (item.marker === "settled-header") section = "settled";
  }
  return section;
}

type SidebarDropTarget = {
  readonly section: "pinned" | "active" | "settled";
  readonly pinnedOrder: readonly string[];
  readonly activeOrder: readonly string[];
};

export function resolveSidebarDropTarget(
  items: readonly SidebarListItem[],
  activeKey: string,
  overId: string,
  /** The whole pinned order while the Pinned shelf is closed and lists none of it. */
  closedPinnedOrder?: readonly string[],
): SidebarDropTarget | null {
  const activeIndex = items.findIndex((item) => sidebarListItemId(item) === activeKey);
  const overIndex = items.findIndex((item) => sidebarListItemId(item) === overId);
  if (activeIndex === -1 || overIndex === -1 || items[activeIndex]?.kind !== "thread") return null;
  const moved = items.filter((_, index) => index !== activeIndex);
  moved.splice(overIndex, 0, items[activeIndex]!);
  const section = sectionAtSidebarSlot(moved, overIndex);
  if (section === "agents" || section === "working" || section === "snoozed") return null;
  const pinnedOrder: string[] = [];
  const activeOrder: string[] = [];
  let currentSection: SidebarSection = "pinned";
  for (const item of moved) {
    if (item.kind === "marker") {
      if (item.marker === "pinned-divider") currentSection = "active";
      else if (
        item.marker === "agents-header" ||
        item.marker === "working-header" ||
        item.marker === "snoozed-header" ||
        item.marker === "settled-header"
      )
        break;
    } else if (currentSection === "pinned") pinnedOrder.push(item.key);
    else activeOrder.push(item.key);
  }
  if (closedPinnedOrder !== undefined) {
    // A closed shelf shows no slot, so a pin keeps its place and a newcomer goes last.
    return {
      section,
      pinnedOrder: closedPinnedOrder.includes(activeKey)
        ? closedPinnedOrder
        : [...closedPinnedOrder, activeKey],
      activeOrder,
    };
  }
  return { section, pinnedOrder, activeOrder };
}

type SidebarThreadDropPlan =
  | { readonly kind: "none" }
  | {
      readonly kind: "reorder-pinned";
      readonly order: readonly string[];
      readonly assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
    }
  | {
      readonly kind: "pin";
      readonly order: readonly string[];
      readonly orderKey: string | undefined;
      readonly extraAssignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
    }
  | {
      readonly kind: "move-active";
      readonly order: readonly string[] | null;
      readonly assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
      readonly unpin: boolean;
      readonly unsettle: boolean;
      readonly unsnooze: boolean;
    }
  | { readonly kind: "settle" };

export type SidebarDropVerb = "pin" | "unpin" | "settle" | "unsettle" | "wake";

export function resolveSidebarDropVerb(
  from: SidebarSection,
  to: SidebarSection | null,
): SidebarDropVerb | null {
  if (to === null || to === from || to === "working" || to === "snoozed") return null;
  if (to === "pinned") return "pin";
  if (to === "settled") return "settle";
  if (from === "pinned") return "unpin";
  if (from === "settled") return "unsettle";
  return "wake";
}

export function resolveSidebarSweepKeys(
  orderedKeys: readonly string[],
  originKey: string,
  targetKey: string,
  canApply: (key: string) => boolean,
): string[] {
  const origin = orderedKeys.indexOf(originKey);
  const target = orderedKeys.indexOf(targetKey);
  if (origin === -1 || target === -1) return [];
  return orderedKeys.slice(Math.min(origin, target), Math.max(origin, target) + 1).filter(canApply);
}

export function sidebarThreadKeyAtY(list: HTMLElement, y: number): string | null {
  const viewport = list.closest('[data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
  const visibleY = viewport ? Math.min(Math.max(y, viewport.top), viewport.bottom - 1) : y;
  let key: string | null = null;
  for (const row of list.querySelectorAll<HTMLElement>("li[data-thread-item]")) {
    if (key !== null && row.getBoundingClientRect().top > visibleY) break;
    key = row.dataset.threadItem ?? null;
  }
  return key;
}

const SIDEBAR_DRAG_AUTOSCROLL_ZONE_PX = 48;
const SIDEBAR_DRAG_AUTOSCROLL_MAX_PX = 16;

/**
 * Pixels per frame to scroll a list while a drag holds the pointer near its top or bottom edge,
 * faster the closer it is and fastest past the edge; zero away from both.
 */
export function sidebarDragAutoScrollDelta(
  y: number,
  bounds: { readonly top: number; readonly bottom: number },
): number {
  const zone = Math.min(SIDEBAR_DRAG_AUTOSCROLL_ZONE_PX, (bounds.bottom - bounds.top) / 4);
  const speed = (distance: number) =>
    Math.ceil(SIDEBAR_DRAG_AUTOSCROLL_MAX_PX * (1 - Math.max(0, distance) / zone));
  if (y - bounds.top < zone) return -speed(y - bounds.top);
  if (bounds.bottom - y < zone) return speed(bounds.bottom - y);
  return 0;
}

/** A dragged folder lands before the first sibling whose middle is below the pointer, else last. */
export function resolveSidebarFolderDropSlot<
  TSibling extends { readonly top: number; readonly bottom: number },
>(
  siblings: readonly TSibling[],
  y: number,
): { readonly sibling: TSibling; readonly placement: "before" | "after" } | null {
  const next = siblings.find((sibling) => y < (sibling.top + sibling.bottom) / 2);
  if (next) return { sibling: next, placement: "before" };
  const last = siblings.at(-1);
  return last ? { sibling: last, placement: "after" } : null;
}

export function resolveSidebarReorderableThreadKeys(input: {
  readonly threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId" | "id">>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<EnvironmentServerConfig, "environment">>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
}) {
  const connectedEnvironmentIds = new Set(input.connectedEnvironmentIds);
  const draggableThreadKeys = new Set<string>();
  const activeReorderableThreadKeys = new Set<string>();

  for (const thread of input.threads) {
    // Config is cached for offline rendering, so its presence does not make a row writable.
    if (
      !connectedEnvironmentIds.has(thread.environmentId) ||
      !input.serverConfigs.has(thread.environmentId)
    ) {
      continue;
    }

    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    activeReorderableThreadKeys.add(threadKey);
    draggableThreadKeys.add(threadKey);
  }

  return { draggableThreadKeys, activeReorderableThreadKeys };
}

/**
 * The orders drops plan against, from the Pinned and Active lists the sidebar draws. With chats
 * nested (`nesting` set), `topLevelKeys` holds the rows not under a parent in their own list.
 */
export function sidebarDropOrders<T>(
  pinned: ReadonlyArray<T>,
  active: ReadonlyArray<T>,
  nesting: ChatNestingAccessors<T> | null,
  keyOf: (thread: T) => string,
): {
  readonly pinnedKeys: string[];
  readonly activeKeys: string[];
  readonly topLevelKeys: ReadonlySet<string> | undefined;
} {
  const topLevelKeys =
    nesting === null
      ? undefined
      : new Set(
          [pinned, active].flatMap((list) =>
            nestChatRows(list, nesting, { openState: new Map() }).map((row) => row.key),
          ),
        );
  return { pinnedKeys: pinned.map(keyOf), activeKeys: active.map(keyOf), topLevelKeys };
}

export function planSidebarThreadDrop(input: {
  readonly activeKey: string;
  readonly activeSection: SidebarSection;
  readonly activePinned?: boolean;
  readonly activeSettled?: boolean;
  readonly supportsSettlement?: boolean;
  readonly target: SidebarDropTarget;
  readonly pinnedOrder: readonly string[];
  readonly pinnedKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly reorderableKeys?: ReadonlySet<string>;
  readonly activeOrder: readonly string[];
  readonly activeKeysById: ReadonlyMap<string, string | null | undefined>;
  readonly activeReorderableKeys?: ReadonlySet<string>;
  readonly activeTimeOrdered?: boolean;
  /** With chats nested, the rows not under a parent; a child follows its parent, so only these order. */
  readonly topLevelKeys?: ReadonlySet<string> | undefined;
}): SidebarThreadDropPlan {
  const {
    activeKey,
    activeSection,
    activePinned = activeSection === "pinned",
    activeSettled = activeSection === "settled",
    pinnedKeysById,
    reorderableKeys,
    activeKeysById,
    activeReorderableKeys,
    topLevelKeys,
  } = input;
  if (activeSection === "working") return { kind: "none" };
  if (topLevelKeys?.has(activeKey) === false && input.target.section === activeSection) {
    return { kind: "none" };
  }
  const topLevel = (order: readonly string[]) =>
    topLevelKeys === undefined
      ? order
      : order.filter((key) => key === activeKey || topLevelKeys.has(key));
  const target: SidebarDropTarget = {
    section: input.target.section,
    pinnedOrder: topLevel(input.target.pinnedOrder),
    activeOrder: topLevel(input.target.activeOrder),
  };
  const pinnedOrder = topLevel(input.pinnedOrder);
  const activeOrder = topLevel(input.activeOrder);
  if (input.supportsSettlement === false && (target.section === "settled" || activeSettled)) {
    return { kind: "none" };
  }
  const arrange = (
    order: readonly string[],
    keysById: ReadonlyMap<string, string | null | undefined>,
    writable: ReadonlySet<string> | undefined,
  ) => {
    if (!writable) return planPinnedReorder({ orderedIds: order, keysById, movedId: activeKey });
    if (!writable.has(activeKey)) return null;
    const assignments = planPinnedReorder({
      orderedIds: order.filter((key) => writable.has(key) || keysById.get(key) != null),
      keysById,
      movedId: activeKey,
    });
    if (assignments.some(({ id }) => !writable.has(id))) return null;

    // Keyless Active rows sort before keyed rows; keyless Pinned rows sort after them.
    // Materializing any row across a frozen keyless boundary cannot persist that position.
    const assignedIds = new Set(assignments.map(({ id }) => id));
    let hasFrozenKeylessBefore = false;
    let hasAssignedBefore = false;
    for (const id of order) {
      const isFrozenKeyless = !writable.has(id) && keysById.get(id) == null;
      const isAssigned = assignedIds.has(id);
      if (
        (target.section === "active" && isFrozenKeyless && hasAssignedBefore) ||
        (target.section === "pinned" && isAssigned && hasFrozenKeylessBefore)
      ) {
        return null;
      }

      hasFrozenKeylessBefore ||= isFrozenKeyless;
      hasAssignedBefore ||= isAssigned;
    }

    return assignments;
  };
  switch (target.section) {
    case "active": {
      if (input.activeTimeOrdered) {
        return activeSection === "active"
          ? { kind: "none" }
          : {
              kind: "move-active",
              order: null,
              assignments: [],
              unpin: activePinned,
              unsettle: activeSettled,
              unsnooze: activeSection === "snoozed",
            };
      }
      const order = target.activeOrder;
      if (
        activeSection === "active" &&
        order.length === activeOrder.length &&
        order.every((key, index) => key === activeOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, activeKeysById, activeReorderableKeys);
      if (assignments === null) return { kind: "none" };
      return {
        kind: "move-active",
        order,
        assignments,
        unpin: activePinned,
        unsettle: activeSettled,
        unsnooze: activeSection === "snoozed",
      };
    }
    case "settled":
      return activeSection === "settled" ? { kind: "none" } : { kind: "settle" };
    case "pinned": {
      const order = target.pinnedOrder;
      if (
        activeSection === "pinned" &&
        order.length === pinnedOrder.length &&
        order.every((key, index) => key === pinnedOrder[index])
      ) {
        return { kind: "none" };
      }
      const assignments = arrange(order, pinnedKeysById, reorderableKeys);
      if (assignments === null) return { kind: "none" };
      if (activeSection === "pinned") {
        return assignments.length === 0
          ? { kind: "none" }
          : { kind: "reorder-pinned", order, assignments };
      }
      return {
        kind: "pin",
        order,
        orderKey: assignments.find((assignment) => assignment.id === activeKey)?.orderKey,
        extraAssignments: activePinned
          ? assignments
          : assignments.filter((assignment) => assignment.id !== activeKey),
      };
    }
  }
}

export function applySidebarThreadDrop<
  T extends Pick<
    SidebarThreadSummary,
    | "pinnedAt"
    | "pinOrderKey"
    | "activeOrderKey"
    | "snoozedAt"
    | "snoozedUntil"
    | "settledAt"
    | "settledReason"
    | "settledOverride"
    | "unsettledAt"
  >,
>(thread: T, section: "pinned" | "active" | "settled", now: string, orderKey?: string): T {
  const wasSettled = thread.settledOverride === "settled";
  const awake = { ...thread, snoozedAt: null, snoozedUntil: null };
  if (section === "settled") {
    return {
      ...awake,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      settledOverride: "settled",
      settledAt: wasSettled ? (thread.settledAt ?? now) : now,
      settledReason: wasSettled ? thread.settledReason : "user",
      unsettledAt: null,
    };
  }
  const resumed = wasSettled
    ? {
        ...awake,
        settledOverride: "active" as const,
        settledAt: null,
        settledReason: null,
        unsettledAt: now,
      }
    : awake;
  return {
    ...resumed,
    pinnedAt: section === "pinned" ? (thread.pinnedAt ?? now) : null,
    pinOrderKey: section === "pinned" ? (orderKey ?? thread.pinOrderKey) : null,
    ...(section === "active" && orderKey !== undefined ? { activeOrderKey: orderKey } : {}),
  };
}

type ScopedSidebarProject = {
  id: string;
  environmentId: string;
  title: string;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
};

type ScopedSidebarThread = ThreadSortInput & {
  environmentId: string;
  projectId: string;
  archivedAt: string | null;
};

type ThreadTraversalDirection = "previous" | "next";

/** Exclude only successful deletions from shared-worktree checks. */
export async function deleteSelectedThreadEntries<
  TEntry extends { readonly threadKey: string },
>(input: {
  entries: readonly TEntry[];
  delete: (
    entry: TEntry,
    deletedThreadKeys: ReadonlySet<string>,
  ) => Promise<AtomCommandResult<unknown, unknown> | null>;
}) {
  const deletedThreadKeys = new Set<string>();
  let firstFailure: AsyncResult.Failure<unknown, unknown> | null = null;

  for (const entry of input.entries) {
    const result = await input.delete(entry, deletedThreadKeys);
    if (result === null) continue;
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) break;
      firstFailure ??= result;
      continue;
    }
    deletedThreadKeys.add(entry.threadKey);
  }

  return { deletedThreadKeys, firstFailure };
}

/**
 * `delegatedUnderParent` holds the tasks linked environments run for a thread
 * the sidebar lists, by thread key; they show under that thread, as subagents do.
 */
export function filterSidebarV2VisibleThreads<
  T extends Pick<SidebarThreadSummary, "archivedAt" | "environmentId" | "id" | "lineage"> & {
    projectId: string;
  },
>(
  threads: readonly T[],
  scopedProjectKeys: ReadonlySet<string> | null,
  delegatedUnderParent: ReadonlySet<string>,
  scheduledTasks?: {
    readonly hiddenKeys: ReadonlySet<string>;
    readonly needsYouKeys: ReadonlySet<string>;
  },
): T[] {
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      ) &&
      (scopedProjectKeys === null ||
        scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)) &&
      (scheduledTasks === undefined ||
        !scheduledTasks.hiddenKeys.has(`${thread.environmentId}:${thread.id}`) ||
        scheduledTasks.needsYouKeys.has(`${thread.environmentId}:${thread.id}`)),
  );
}

export function buildBulkTitleRegenerationContextMenuItem(input: {
  supportedCount: number;
  actionableCount: number;
}): ContextMenuItem<"regenerate-title"> | null {
  if (input.supportedCount === 0) return null;
  if (input.actionableCount === 0) {
    return {
      id: "regenerate-title",
      label: t(msg("Regenerating… ({count})"), { count: input.supportedCount }),
      disabled: true,
    };
  }
  return {
    id: "regenerate-title",
    label: t(msg("Regenerate titles ({count})"), { count: input.actionableCount }),
  };
}

export function buildBulkPinContextMenuItem(input: {
  unpinnedCount: number;
}): ContextMenuItem<"pin"> | null {
  if (input.unpinnedCount === 0) return null;
  return { id: "pin", label: t("Pin ({count})", { count: input.unpinnedCount }) };
}

export function buildBulkUnpinContextMenuItem(input: {
  pinnedCount: number;
}): ContextMenuItem<"unpin"> | null {
  if (input.pinnedCount === 0) return null;
  return { id: "unpin", label: t(msg("Unpin ({count})"), { count: input.pinnedCount }) };
}

export interface ThreadStatusPill {
  /** Marked with `msg`; translate where it is shown. */
  label: Message;
  colorClass: string;
  dotClass: string;
  pulse: boolean;
  /** For the waiting pill: the child threads and tasks the run waits on. */
  waitingOn?: number;
}

type ThreadStatusInput = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "connectionPhase"
> & {
  lastVisitedAt?: string | null | undefined;
  pendingBackgroundTasks?: SidebarThreadSummary["pendingBackgroundTasks"] | undefined;
  undeliveredResults?: SidebarThreadSummary["undeliveredResults"] | undefined;
  blockedOnThreadWait?: boolean | undefined;
};

// Read at event time: subscribing Sidebar to terminal or modifier state re-renders every row.
export function threadShortcutContext(routeThreadRef: ScopedThreadRef | null) {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen:
      routeThreadRef !== null &&
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        routeThreadRef,
      ).terminalOpen,
    previewFocus: isPreviewFocused(),
    previewOpen:
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, routeThreadRef) ===
      "preview",
    modelPickerOpen: isModelPickerOpen(),
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

/** Whether the current modifier combination, including none, has been held unchanged for `delayMs`. */
function createModifierHoldStore(delayMs: number): ClockStore<boolean> {
  const listeners = new Set<() => void>();
  let held = false;
  let stopDeadline = () => {};
  let stopModifiers: (() => void) | null = null;

  const setHeld = (next: boolean) => {
    if (held === next) return;
    held = next;
    for (const listener of listeners) listener();
  };
  const onModifiersChange = () => {
    stopDeadline();
    const deadline = deadlineStore(deadlineAfter(delayMs));
    stopDeadline = deadline.subscribe(() => setHeld(true));
    // A deadline another subscriber already passed never notifies a late joiner.
    setHeld(deadline.getSnapshot());
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      if (stopModifiers === null) {
        stopModifiers = shortcutModifierStore.subscribe(onModifiersChange);
        onModifiersChange();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopModifiers?.();
        stopModifiers = null;
        stopDeadline();
        stopDeadline = () => {};
        held = false;
      };
    },
    getSnapshot: () => held,
  };
}

const threadJumpModifierHold = createModifierHoldStore(THREAD_JUMP_HINT_SHOW_DELAY_MS);

function subscribeToThreadJumpHintInputs(listener: () => void): () => void {
  const unsubscribeHold = threadJumpModifierHold.subscribe(listener);
  // The snapshot reads the modifiers; the hold stays silent when it is true across a change.
  const unsubscribeModifiers = shortcutModifierStore.subscribe(listener);
  const unsubscribeFocus = subscribeToTerminalFocusChanges(listener);
  const unsubscribeTerminals = useTerminalUiStateStore.subscribe(listener);
  const unsubscribeRightPanels = useRightPanelStore.subscribe(listener);
  const unsubscribeModelPicker = subscribeToModelPickerVisibility(listener);
  return () => {
    unsubscribeHold();
    unsubscribeModifiers();
    unsubscribeFocus();
    unsubscribeTerminals();
    unsubscribeRightPanels();
    unsubscribeModelPicker();
  };
}

/**
 * Thread jump hints appear once the jump modifier has been held for a moment,
 * so a quick shortcut never flashes them, and hide as soon as it is released.
 * The snapshot is the visibility itself, so a quick shortcut never re-renders the caller.
 */
export function useThreadJumpHintsVisible(
  keybindings: ResolvedKeybindingsConfig,
  routeThreadRef: ScopedThreadRef | null,
): boolean {
  return React.useSyncExternalStore(
    subscribeToThreadJumpHintInputs,
    () =>
      threadJumpModifierHold.getSnapshot() &&
      shouldShowThreadJumpHintsForModifiers(shortcutModifierStore.getSnapshot(), keybindings, {
        platform: navigator.platform,
        context: threadShortcutContext(routeThreadRef),
      }),
  );
}

export function resolveThreadLastVisitedAt(
  serverLastVisitedAt: string | null | undefined,
  localLastVisitedAt: string | undefined,
): string | undefined {
  // Server visits override local watermarks, including mark-unread rewinds; use local values only on older
  // servers.
  if (serverLastVisitedAt === undefined) return localLastVisitedAt;
  return serverLastVisitedAt ?? undefined;
}

/** A snooze that woke after the user last looked, which rows flag as Woke until they do. */
export function hasUnseenWake(input: {
  readonly wokeAt: string | null;
  readonly lastVisitedAt: string | undefined;
  readonly settled: boolean;
}): boolean {
  if (input.wokeAt === null || input.settled) return false;
  const wokeAt = Date.parse(input.wokeAt);
  if (Number.isNaN(wokeAt)) return false;
  const lastVisitedAt = input.lastVisitedAt === undefined ? NaN : Date.parse(input.lastVisitedAt);
  return Number.isNaN(lastVisitedAt) || lastVisitedAt < wokeAt;
}

/**
 * A woken snooze the user has not opened since, by the server's visits alone, so streaming never
 * re-renders a list over local ones. Older servers keep no visits, and every wake would look unseen.
 */
export function hasUnseenServerWake(
  thread: ThreadSnoozeShell & { readonly lastVisitedAt?: string | null | undefined },
  now: string,
): boolean {
  return (
    thread.lastVisitedAt !== undefined &&
    hasUnseenWake({
      wokeAt: threadWokeAt(thread, { now }),
      lastVisitedAt: thread.lastVisitedAt ?? undefined,
      settled: false,
    })
  );
}

// Suppress trailing double-click navigation; keyboard and synthetic clicks use detail 0.
export function isTrailingDoubleClick(detail: number): boolean {
  return detail > 1;
}

function nodeClosest(node: object | null, selector: string): unknown {
  if (node === null || !("closest" in node) || typeof node.closest !== "function") return null;
  return node.closest(selector);
}

export function isSidebarNestedLinkClick(target: EventTarget | null): boolean {
  if (target == null || typeof target !== "object") return false;
  if (nodeClosest(target, "a[href]") !== null) return true;
  const parent =
    "parentElement" in target &&
    target.parentElement !== null &&
    typeof target.parentElement === "object"
      ? target.parentElement
      : null;
  return nodeClosest(parent, "a[href]") !== null;
}

export const SIDEBAR_WORKSTREAMS_KEY = "t3code:sidebar-workstreams";

/** Workstreams temporarily replace the saved folders, including for the New thread shortcut. */
export function visibleSidebarGrouping(saved: SidebarGrouping, workstreams: boolean) {
  return workstreams ? { project: false, machine: false } : saved;
}

/** Project folders already show where a new thread lands. Elsewhere the "New thread in" picker opens unless exactly one project is open, or there are none. */
export function newThreadAsksForProject(
  grouping: SidebarGrouping,
  openProjectGroupCount: number,
  projectGroupCount: number,
): boolean {
  return !grouping.project && openProjectGroupCount !== 1 && projectGroupCount > 0;
}

/**
 * A sidebar filtered to one project already says where the next thread belongs,
 * so New skips the picker there. A project grouped across environments keeps the
 * viewed thread's environment when that thread belongs to the group.
 */
export function resolveScopedNewThreadProjectRef<
  TRef extends { readonly environmentId: string; readonly projectId: string },
>(input: {
  shiftKey: boolean;
  scopedProjectGroups: readonly {
    readonly environmentId: string;
    readonly id: string;
    readonly memberProjectRefs: readonly TRef[];
  }[];
  viewed: { readonly environmentId: string; readonly projectId: string } | null | undefined;
}): TRef | null {
  const [group, ...otherGroups] = input.scopedProjectGroups;
  if (input.shiftKey || !group || otherGroups.length > 0) return null;
  const memberAt = (environmentId: string, projectId: string) =>
    group.memberProjectRefs.find(
      (ref) => ref.environmentId === environmentId && ref.projectId === projectId,
    );
  return (
    (input.viewed && memberAt(input.viewed.environmentId, input.viewed.projectId)) ??
    memberAt(group.environmentId, group.id) ??
    null
  );
}

export function orderItemsByPreferredIds<TItem, TId>(input: {
  items: readonly TItem[];
  preferredIds: readonly TId[];
  getId: (item: TItem) => TId;
  getPreferenceIds?: (item: TItem) => readonly TId[];
}): TItem[] {
  const { getId, getPreferenceIds, items, preferredIds } = input;
  if (preferredIds.length === 0) {
    return [...items];
  }

  const indexesByPreferenceId = new Map<TId, number[]>();
  for (const [index, item] of items.entries()) {
    const preferenceIds = getPreferenceIds?.(item) ?? [getId(item)];
    for (const preferenceId of new Set(preferenceIds)) {
      const indexes = indexesByPreferenceId.get(preferenceId);
      if (indexes) {
        indexes.push(index);
      } else {
        indexesByPreferenceId.set(preferenceId, [index]);
      }
    }
  }

  const emittedIndexes = new Set<number>();
  const ordered = preferredIds.flatMap((id) => {
    const index = indexesByPreferenceId
      .get(id)
      ?.find((candidate) => !emittedIndexes.has(candidate));
    if (index === undefined) {
      return [];
    }
    emittedIndexes.add(index);
    return [items[index]!];
  });
  const remaining = items.filter((_, index) => !emittedIndexes.has(index));
  return [...ordered, ...remaining];
}

export function resolveAdjacentThreadId<T>(input: {
  threadIds: readonly T[];
  currentThreadId: T | null;
  direction: ThreadTraversalDirection;
}): T | null {
  const { currentThreadId, direction, threadIds } = input;

  if (threadIds.length === 0) {
    return null;
  }

  if (currentThreadId === null) {
    return direction === "previous" ? (threadIds.at(-1) ?? null) : (threadIds[0] ?? null);
  }

  const currentIndex = threadIds.indexOf(currentThreadId);
  if (currentIndex === -1) {
    return null;
  }

  if (direction === "previous") {
    return currentIndex > 0 ? (threadIds[currentIndex - 1] ?? null) : null;
  }

  return currentIndex < threadIds.length - 1 ? (threadIds[currentIndex + 1] ?? null) : null;
}

export function shouldRecedeSidebarThread(input: {
  status: ThreadStatus;
  isUnread: boolean;
  isWoke: boolean;
  isActive: boolean;
  isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}

/** Sidebar row status: a failure the user has already opened settles to ready, like Done. */
export function resolveSidebarRowStatus(
  thread: ThreadStatusInput & ThreadRowStatusInput,
): ThreadStatus {
  const status = resolveThreadStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** What the window title says the open thread is doing, in the words its announcer uses. */
export function resolveWindowTitleThreadStatus(
  thread: ThreadRowStatusInput,
  resolve: typeof t = t,
): string | null {
  // A guest waiting doesn't hide that the agent is still working.
  switch (resolveThreadStatus({ ...thread, pendingGuestMessageCount: 0 })) {
    case "approval":
      return resolve(THREAD_STATUS_TEXT.approval);
    case "input":
      return resolve(THREAD_STATUS_TEXT.input);
    case "working":
      return resolve(THREAD_STATUS_TEXT.working);
    case "waiting":
      // Waiting on a child thread is still this turn, so it must not read as finished.
      return thread.runtime?.status === "running" ? resolve(THREAD_STATUS_TEXT.working) : null;
    default:
      return null;
  }
}
/**
 * The dot on a closed boring-sidebar folder: the most urgent state among its
 * hidden threads. Waiting threads stay quiet, like their rows.
 */
export function resolveSidebarFolderDot(
  threads: ReadonlyArray<ThreadStatusInput & ThreadRowStatusInput>,
): "attention" | "failed" | "unread" | "working" | null {
  const statuses = new Set(threads.map(resolveSidebarRowStatus));
  if (
    statuses.has("input") ||
    statuses.has("approval") ||
    statuses.has("request") ||
    statuses.has("limited")
  ) {
    return "attention";
  }
  if (statuses.has("failed")) return "failed";
  // Rows show Done only for ready threads, so the dot follows the same rule.
  const hasUnread = threads.some(
    (thread) => resolveSidebarRowStatus(thread) === "ready" && hasUnseenCompletion(thread),
  );
  if (hasUnread) return "unread";
  if (statuses.has("working")) return "working";
  return null;
}

/**
 * Whether a thread past an open folder's preview stays listed. Only work that needs the user or is
 * running does: an unread completion folds, since every scheduled run ends unread and would
 * otherwise keep a busy folder from ever folding.
 */
export function keepsSidebarFolderPreviewPlace(thread: ThreadRowStatusInput): boolean {
  const status = resolveThreadStatus(thread);
  return status !== "ready" && status !== "waiting";
}

/** How many threads an open folder lists before the rest fold behind "Show more". */
export const SIDEBAR_FOLDER_PREVIEW_COUNT = 5;

/**
 * An open folder's rows: its first `limit` rows, plus any later one `keep` holds, so folding the
 * rest never hides work that needs the user. A single leftover row stays listed, since a "Show 1
 * more" row would take its place. `familyOf` folds a nested parent with its chats as one row;
 * `revealTo` and the overflow count chats.
 */
export function capSidebarFolderThreads<T>(
  threads: readonly T[],
  limit: number,
  keep: (thread: T) => boolean,
  revealTo?: number,
  familyOf?: (thread: T) => unknown,
): { readonly visible: readonly T[]; readonly overflow: readonly T[] } {
  const all = { visible: threads, overflow: [] };
  const families = new Map<unknown, T[]>();
  for (const thread of threads) {
    const family = familyOf === undefined ? thread : familyOf(thread);
    const members = families.get(family);
    if (members === undefined) families.set(family, [thread]);
    else members.push(thread);
  }
  if (families.size <= limit + 1) return all;
  let visibleCount = 0;
  const overflow: T[][] = [];
  for (const [index, members] of [...families.values()].entries()) {
    if (index < limit || members.some(keep)) visibleCount += members.length;
    else overflow.push(members);
  }
  if (overflow.length <= 1) return all;
  let reveal = revealTo === undefined ? 0 : revealTo - visibleCount;
  let revealed = 0;
  while (reveal > 0 && revealed < overflow.length) {
    reveal -= overflow[revealed]!.length;
    revealed += 1;
  }
  if (revealed >= overflow.length - 1) return all;
  const folded = overflow.slice(revealed).flat();
  const foldedSet = new Set(folded);
  return { visible: threads.filter((thread) => !foldedSet.has(thread)), overflow: folded };
}

const NO_BOXED_THREAD_KEYS: ReadonlySet<string> = new Set();

/**
 * The rows a thread selection may hold, in list order. Needs you rows drawn in the Needs you box
 * show no selection, Later ones may be folded away, so no range or bulk action reaches them.
 */
export function resolveSidebarSelectableThreads(input: {
  readonly orderedThreadKeys: readonly string[];
  readonly listedThreadKeys: { readonly has: (key: string) => boolean };
  readonly boxedThreadKeys: readonly string[];
}): { readonly orderedKeys: readonly string[]; readonly has: (key: string) => boolean } {
  const boxed =
    input.boxedThreadKeys.length === 0 ? NO_BOXED_THREAD_KEYS : new Set(input.boxedThreadKeys);
  return {
    orderedKeys:
      boxed.size === 0
        ? input.orderedThreadKeys
        : input.orderedThreadKeys.filter((key) => !boxed.has(key)),
    has: (key) => input.listedThreadKeys.has(key) && !boxed.has(key),
  };
}

/**
 * Keys the old per-project sidebar saved folder open state under, most
 * specific first, for `resolveProjectExpanded`. Project folders read and write
 * the same keys, so a legacy user's closed folders stay closed after regrouping.
 */
export function sidebarFolderExpansionKeys(group: {
  readonly projectKey: string;
  readonly memberProjects: ReadonlyArray<{
    readonly physicalProjectKey: string;
    readonly workspaceRoot: string;
  }>;
}): string[] {
  return [
    group.projectKey,
    ...group.memberProjects.map((member) => member.physicalProjectKey),
    ...group.memberProjects.map((member) => legacyProjectCwdPreferenceKey(member.workspaceRoot)),
  ];
}

interface SidebarProjectGroupRefs {
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
  }>;
}

/**
 * Project folders. Folders follow `groups` order and threads keep their
 * input order. A project with no threads gets a folder only when `keepEmpty` says so.
 * A thread whose project is in no group has no folder and is left out.
 */
export function groupSidebarThreadsByProject<
  TGroup extends SidebarProjectGroupRefs,
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "projectId">,
>(
  groups: readonly TGroup[],
  threads: readonly TThread[],
  keepEmpty: (group: TGroup) => boolean,
): Array<{ group: TGroup; threads: TThread[] }> {
  const folders = groups.map((group) => ({ group, threads: [] as TThread[] }));
  const folderByProject = new Map<string, (typeof folders)[number]>();
  for (const folder of folders) {
    for (const ref of folder.group.memberProjectRefs) {
      folderByProject.set(`${ref.environmentId}:${ref.projectId}`, folder);
    }
  }
  for (const thread of threads) {
    folderByProject.get(`${thread.environmentId}:${thread.projectId}`)?.threads.push(thread);
  }
  return folders.filter((folder) => folder.threads.length > 0 || keepEmpty(folder.group));
}

/** A user folder's key in the folder open-state map, outside the project and machine key spaces. */
export function sidebarUserFolderKey(folderKey: string): string {
  return `folder:${folderKey}`;
}

/** Saved names determine order, but only active work earns a sidebar row. */
export function partitionSidebarUserFolders<
  T extends { readonly folder?: string | null | undefined },
>(input: {
  readonly saved: ReadonlyArray<string>;
  readonly active: readonly T[];
  readonly folderActive: readonly T[];
  readonly settled: readonly T[];
  readonly settledFolder?: string | undefined;
}) {
  const entries = resolveThreadFolders(
    input.saved,
    input.folderActive.map((thread) => thread.folder),
  );
  const folders = entries.map((entry) => ({ entry, threads: [] as T[] }));
  const byKey = new Map(folders.map((folder) => [folder.entry.key, folder]));
  for (const thread of input.folderActive) {
    const key = threadFolderKeyOf(thread.folder);
    if (key !== null) byKey.get(key)?.threads.push(thread);
  }
  return {
    folders: folders.filter((folder) => folder.threads.length > 0),
    active: input.active.filter((thread) => threadFolderKeyOf(thread.folder) === null),
    settled:
      input.settledFolder === undefined
        ? input.settled
        : input.settled.filter(
            (thread) => threadFolderKeyOf(thread.folder) === input.settledFolder,
          ),
  };
}

/** Shares the folder open-state map with project folders, outside their key space. */
export function sidebarMachineFolderKey(environmentId: EnvironmentId): string {
  return `machine:${environmentId}`;
}

/** An offline machine starts closed, since its threads cannot change until it is back. */
export function resolveSidebarMachineFolderExpanded(
  folderExpandedByKey: Readonly<Record<string, boolean>>,
  machine: { readonly environmentId: EnvironmentId; readonly disconnected: boolean },
): boolean {
  return (
    folderExpandedByKey[sidebarMachineFolderKey(machine.environmentId)] ?? !machine.disconnected
  );
}

/** This machine first, then by name. Connection state never moves a machine. */
export function sortSidebarMachines<
  TMachine extends { readonly environmentId: EnvironmentId; readonly label: string },
>(machines: readonly TMachine[], primaryEnvironmentId: EnvironmentId | null): TMachine[] {
  const rank = (machine: TMachine) => (machine.environmentId === primaryEnvironmentId ? 0 : 1);
  return machines.toSorted(
    (left, right) =>
      rank(left) - rank(right) ||
      left.label.localeCompare(right.label) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

/**
 * Machine folders, in `machines` order. Threads keep their input order. A machine
 * with no threads gets a folder only when `keepEnvironmentIds` has it.
 */
export function groupSidebarThreadsByMachine<
  TMachine extends { readonly environmentId: EnvironmentId },
  TThread extends Pick<SidebarThreadSummary, "environmentId">,
>(
  machines: readonly TMachine[],
  threads: readonly TThread[],
  keepEnvironmentIds: ReadonlySet<EnvironmentId>,
): Array<{ machine: TMachine; threads: TThread[] }> {
  const folders = machines.map((machine) => ({ machine, threads: [] as TThread[] }));
  const folderByEnvironment = new Map(
    folders.map((folder) => [folder.machine.environmentId, folder] as const),
  );
  for (const thread of threads) {
    folderByEnvironment.get(thread.environmentId)?.threads.push(thread);
  }
  return folders.filter(
    (folder) => folder.threads.length > 0 || keepEnvironmentIds.has(folder.machine.environmentId),
  );
}

/** A project folder inside a machine folder keeps its own open state. */
export function sidebarMachineProjectFolderKey(
  environmentId: EnvironmentId,
  projectKey: string,
): string {
  return `${sidebarMachineFolderKey(environmentId)}:project:${projectKey}`;
}

/**
 * Machine folders holding project folders. A project on several machines gets a folder
 * on each, with that machine's threads and `member`, its project there. A machine is
 * left out when it has no project folder, unless `keepEnvironmentIds` has it.
 */
export function groupSidebarThreadsByMachineAndProject<
  TMachine extends { readonly environmentId: EnvironmentId },
  TGroup extends SidebarProjectGroupRefs & {
    readonly id: string;
    readonly memberProjects: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: string;
    }>;
  },
  TThread extends Pick<SidebarThreadSummary, "environmentId" | "projectId">,
>(input: {
  readonly machines: readonly TMachine[];
  readonly groups: readonly TGroup[];
  readonly threads: readonly TThread[];
  readonly keepEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly keepEmptyProjects: (group: TGroup) => boolean;
}): Array<{
  machine: TMachine;
  projects: Array<{ group: TGroup; member: TGroup["memberProjects"][number]; threads: TThread[] }>;
}> {
  return input.machines.flatMap((machine) => {
    const memberByGroup = new Map<TGroup, TGroup["memberProjects"][number]>();
    for (const group of input.groups) {
      const members = group.memberProjects.filter(
        (member) => member.environmentId === machine.environmentId,
      );
      const member = members.find((candidate) => candidate.id === group.id) ?? members[0];
      if (member) memberByGroup.set(group, member);
    }
    const projects = groupSidebarThreadsByProject(
      [...memberByGroup.keys()],
      input.threads.filter((thread) => thread.environmentId === machine.environmentId),
      input.keepEmptyProjects,
    ).map((folder) => ({ ...folder, member: memberByGroup.get(folder.group)! }));
    return projects.length > 0 || input.keepEnvironmentIds.has(machine.environmentId)
      ? [{ machine, projects }]
      : [];
  });
}

/**
 * The `environmentId:projectId` keys the sidebar lists: the chosen projects, or
 * every project, narrowed to the chosen machines. Null when nothing is chosen.
 */
export function resolveSidebarScopedProjectKeys(input: {
  readonly projectGroups: ReadonlyArray<SidebarProjectGroupRefs>;
  readonly chosenProjectGroups: ReadonlyArray<SidebarProjectGroupRefs>;
  readonly chosenEnvironmentIds: ReadonlySet<EnvironmentId>;
}): ReadonlySet<string> | null {
  const { chosenProjectGroups, chosenEnvironmentIds } = input;
  if (chosenProjectGroups.length === 0 && chosenEnvironmentIds.size === 0) return null;
  const groups = chosenProjectGroups.length === 0 ? input.projectGroups : chosenProjectGroups;
  return new Set(
    groups.flatMap((group) =>
      group.memberProjectRefs.flatMap((ref) =>
        chosenEnvironmentIds.size === 0 || chosenEnvironmentIds.has(ref.environmentId)
          ? [`${ref.environmentId}:${ref.projectId}`]
          : [],
      ),
    ),
  );
}

/** What the sidebar's project and machine pickers narrow its list to. */
export function resolveSidebarChosenScope<
  TMachine extends { readonly environmentId: EnvironmentId },
>(input: {
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly projectScopeKeys: ReadonlyArray<string>;
  readonly machineScopeIds: ReadonlyArray<string>;
  readonly machines: ReadonlyArray<TMachine>;
  readonly settings: ProjectGroupingSettings;
  readonly canClearMissingScope: boolean;
}) {
  // A scope whose project is gone reads as all projects once every snapshot has
  // loaded. The stored keys are left alone, so the scope returns with its project.
  // An archived project's scope reads as all projects, matching the menu.
  const archivedProjectKeys = new Set(
    input.projectGroups.filter((project) => project.archived).map((project) => project.projectKey),
  );
  const projectScopeKeys = resolveSidebarProjectScopeKeys({
    groups: input.projectGroups,
    keys: input.projectScopeKeys,
    settings: input.settings,
    canClearMissingScope: input.canClearMissingScope,
  }).filter((key) => !archivedProjectKeys.has(key));
  const projectGroups = pickableProjectGroups(input.projectGroups).filter((project) =>
    projectScopeKeys.includes(project.projectKey),
  );
  // A machine that is gone no longer narrows the scope.
  const machines = input.machines.filter((machine) =>
    input.machineScopeIds.includes(machine.environmentId),
  );
  return {
    projectScopeKeys,
    projectGroups,
    machines,
    scopedProjectKeys: resolveSidebarScopedProjectKeys({
      projectGroups: input.projectGroups,
      chosenProjectGroups: projectGroups,
      chosenEnvironmentIds: new Set(machines.map((machine) => machine.environmentId)),
    }),
  };
}

export type SidebarV2TopStatusKind =
  | "approval"
  | "done"
  | "failed"
  | "limited"
  | "input"
  | "request"
  | "waiting"
  | "woke"
  | "working";

export function firstValidTimestampMs(
  ...candidates: ReadonlyArray<string | null | undefined>
): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

export { sortActiveThreadsByOrderKey as sortThreadsForSidebar } from "@t3tools/client-runtime/state/thread-sort";
export {
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";

export { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
export { sortPinnedThreadsByOrderKey as sortPinnedThreadsForSidebar } from "@t3tools/client-runtime/state/thread-sort";

const EMPTY_CONTENT_MATCH_KEYS: ReadonlySet<string> = new Set<string>();

/**
 * Sidebar search results: title, branch, and pull request matches ranked as
 * the command palette ranks them, then threads listed only because their
 * messages match, in `contentMatchKeys` order.
 */
export function searchSidebarThreads<
  T extends ThreadSearchShell & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  },
>(
  threads: readonly T[],
  query: string,
  contentMatchKeys: ReadonlySet<string> = EMPTY_CONTENT_MATCH_KEYS,
  now = Date.now(),
): { readonly titleMatches: T[]; readonly contentMatches: T[] } {
  const normalizedQuery = foldSearchQuery(query);
  if (normalizedQuery.length === 0) return { titleMatches: [], contentMatches: [] };
  const titleMatches = rankSearchItems(threads, (thread, options) =>
    scoreThreadSearch(normalizedQuery, threadSearchSubject(thread, null), now, {
      ...options,
      picks: false,
    }),
  ).map(({ item }) => item);
  const listed = new Set(titleMatches);
  // In the order the server ranked their messages, as the palette lists them.
  const threadByKey = new Map(
    threads.map((thread) => [
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread,
    ]),
  );
  const contentMatches = [...contentMatchKeys].flatMap((key) => {
    const thread = threadByKey.get(key);
    return thread && !listed.has(thread) ? [thread] : [];
  });
  return { titleMatches, contentMatches };
}

export function pullRequestMatchesSearchQuery(
  pullRequest: Parameters<typeof threadPullRequestSearchTerms>[0],
  query: string,
): boolean {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return false;
  const haystack = normalizeSearchText(threadPullRequestSearchTerms(pullRequest).join(" "));
  return normalizedQuery.split(" ").every((token) => haystack.includes(token));
}

export const ADD_PROJECT_SCOPE_ITEM_VALUE = "add-project";

export function filterSidebarProjectScopeItems<TItem extends { readonly value: string }>(input: {
  items: readonly TItem[];
  query: string;
  matches: (item: TItem, query: string) => boolean;
}): readonly TItem[] {
  const query = input.query.trim();
  if (query.length === 0) return input.items;
  return input.items.filter(
    (item) =>
      item.value !== "all" &&
      item.value !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
      input.matches(item, query),
  );
}

interface SidebarProjectScopeMenuState {
  readonly open: boolean;
  readonly query: string;
}

type SidebarProjectScopeMenuAction =
  | { readonly type: "query-changed"; readonly query: string }
  | { readonly type: "open-changed"; readonly open: boolean }
  | { readonly type: "project-settings-opened" };

export function reduceSidebarProjectScopeMenuState(
  state: SidebarProjectScopeMenuState,
  action: SidebarProjectScopeMenuAction,
): SidebarProjectScopeMenuState {
  switch (action.type) {
    case "query-changed":
      return { ...state, query: action.query };
    case "open-changed":
      return { open: action.open, query: "" };
    case "project-settings-opened":
      return { open: false, query: "" };
  }
}

export function resolveWorkingStartedAt(
  thread: Pick<SidebarThreadSummary, "latestRun" | "runtime">,
): string | null {
  return resolveThreadWorkingStartedAt(thread);
}

/** Vivid pill colours for each status tone; rows and mobile keep their own palettes. */
const PILL_TONE_CLASSES: Record<
  ThreadStatusTone,
  Pick<ThreadStatusPill, "colorClass" | "dotClass">
> = {
  attention: {
    colorClass: "text-amber-600 dark:text-amber-300/90",
    dotClass: "bg-amber-500 dark:bg-amber-300/90",
  },
  question: {
    colorClass: "text-indigo-600 dark:text-indigo-300/90",
    dotClass: "bg-indigo-500 dark:bg-indigo-300/90",
  },
  guest: { colorClass: "text-guest-foreground", dotClass: "bg-guest" },
  active: {
    colorClass: "text-sky-600 dark:text-sky-300/80",
    dotClass: "bg-sky-500 dark:bg-sky-300/80",
  },
  muted: {
    colorClass: "text-sidebar-muted-foreground",
    dotClass: "bg-sidebar-muted-foreground",
  },
  error: {
    colorClass: "text-red-600 dark:text-red-300/90",
    dotClass: "bg-red-500 dark:bg-red-300/90",
  },
  success: {
    colorClass: "text-emerald-600 dark:text-emerald-300/90",
    dotClass: "bg-emerald-500 dark:bg-emerald-300/90",
  },
  plan: {
    colorClass: "text-violet-600 dark:text-violet-300/90",
    dotClass: "bg-violet-500 dark:bg-violet-300/90",
  },
};

/** Calm greys every pill but what needs the user; an idle dot is hollow, a live one solid. */
const CALM_PILL_SALIENCE_CLASSES: Record<
  ThreadStatusSalience,
  Pick<ThreadStatusPill, "colorClass" | "dotClass">
> = {
  calm: { colorClass: "calm:text-calm-quiet", dotClass: "calm:bg-calm-quiet" },
  attention: { colorClass: "calm:text-calm-attention", dotClass: "calm:bg-calm-attention" },
  alarm: { colorClass: "calm:text-calm-alarm", dotClass: "calm:bg-calm-alarm" },
};

/**
 * Calm paints these tones the same grey without a pulse, and narrow pills hide their label, so the
 * dot's shape tells them apart: live is a solid circle, waiting hollow, done a square, plan a diamond.
 */
const CALM_HOLLOW_DOT_CLASS =
  "calm:bg-transparent calm:ring-1 calm:ring-inset calm:ring-calm-quiet";
const CALM_DOT_SHAPE_CLASSES: Partial<Record<ThreadStatusTone, string>> = {
  success: "calm:rounded-[1px]",
  plan: "calm:rotate-45 calm:rounded-[1px]",
};

function statusPill(key: ThreadStatusDisplayKey, pulse = false): ThreadStatusPill {
  const { label, tone } = THREAD_STATUS_DISPLAY[key];
  const vivid = PILL_TONE_CLASSES[tone];
  const calm = CALM_PILL_SALIENCE_CLASSES[THREAD_STATUS_TONE_SALIENCE[tone]];
  const calmDot =
    tone === "muted" ? CALM_HOLLOW_DOT_CLASS : cn(calm.dotClass, CALM_DOT_SHAPE_CLASSES[tone]);
  return {
    label,
    colorClass: `${vivid.colorClass} ${calm.colorClass}`,
    dotClass: `${vivid.dotClass} ${calmDot}`,
    pulse,
  };
}

export function resolveThreadStatusPill(input: {
  thread: ThreadStatusInput;
  /** A working thread quiet past its stall limit (`useThreadStall`). */
  stalled?: boolean;
}): ThreadStatusPill | null {
  const { thread } = input;

  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return statusPill("approval");
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return statusPill("input");
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return statusPill("request");
  }

  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) {
    return {
      label:
        connectionStatus === "connecting"
          ? msg("Connecting")
          : connectionStatus === "reconnecting"
            ? msg("Reconnecting")
            : msg("Offline"),
      colorClass: "text-sidebar-muted-foreground",
      dotClass: "bg-sidebar-muted-foreground",
      pulse: false,
    };
  }

  if (
    (thread.runtime?.status === "running" && thread.blockedOnThreadWait !== true) ||
    thread.runtime?.status === "waiting"
  ) {
    return input.stalled === true ? statusPill("stalled") : statusPill("working", true);
  }
  if (thread.runtime?.status === "preparing" || thread.runtime?.status === "starting") {
    return input.stalled === true ? statusPill("stalled") : statusPill("starting", true);
  }
  if (isThreadWaitingOnWork(thread)) {
    return { ...statusPill("waiting"), waitingOn: threadWaitingOnCount(thread) };
  }
  if (thread.runtime?.status === "queued") {
    return statusPill("waiting");
  }
  // A failed run goes to the inbox even while background work holds the thread.
  if (hasUnseenRunFailure(thread)) {
    return statusPill(thread.runtime?.lastErrorClass === "usage_limit" ? "limited" : "failed");
  }
  // Only a failed or usage-limited run still holds work here; once its failure was seen, the work shows.
  if (threadWaitingOnCount(thread) > 0) {
    return { ...statusPill("waiting"), waitingOn: threadWaitingOnCount(thread) };
  }
  const hasPlanReadyPrompt =
    !thread.hasPendingUserInput &&
    thread.interactionMode === "plan" &&
    isLatestRunSettled(thread.latestRun, thread.runtime) &&
    thread.hasActionableProposedPlan;
  if (hasPlanReadyPrompt) {
    return statusPill("plan");
  }
  if (hasUnseenCompletion(thread)) {
    return statusPill("done");
  }
  return null;
}

export function getFallbackThreadIdAfterDelete<
  T extends Pick<
    Thread,
    "id" | "projectId" | "createdAt" | "updatedAt" | "settledOverride" | "lineage"
  > &
    ThreadSortInput &
    ThreadSnoozeShell &
    Pick<Thread, "environmentId">,
>(input: {
  threads: readonly T[];
  deletedThreadId: T["id"];
  sortOrder: SidebarThreadSortOrder;
  now: string;
  deletedThreadIds?: ReadonlySet<T["id"]>;
  delegatedUnderParent: ReadonlySet<string>;
}): T["id"] | null {
  const { deletedThreadId, deletedThreadIds, sortOrder, now, threads, delegatedUnderParent } =
    input;
  const deletedThread = threads.find((thread) => thread.id === deletedThreadId);
  if (!deletedThread) {
    return null;
  }

  return (
    sortThreads(
      threads.filter(
        (thread) =>
          thread.projectId === deletedThread.projectId &&
          thread.id !== deletedThreadId &&
          !deletedThreadIds?.has(thread.id) &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now }) &&
          !isShownUnderParent(
            { environmentId: thread.environmentId, threadId: thread.id },
            thread.lineage,
            delegatedUnderParent,
          ),
      ),
      sortOrder,
    )[0]?.id ?? null
  );
}

/**
 * Projects by their latest thread activity, for choosing where a new thread starts. Project lists
 * never use this: they keep the saved order, so activity does not move them.
 */
export function sortProjectsByRecentActivity<
  TProject extends ScopedSidebarProject,
  TThread extends ScopedSidebarThread,
>(projects: readonly TProject[], threads: readonly TThread[]): TProject[] {
  const scopedKey = (environmentId: string, projectId: string) =>
    `${environmentId}\u0000${projectId}`;
  const latestThreadAtByProject = new Map<string, number>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const key = scopedKey(thread.environmentId, thread.projectId);
    latestThreadAtByProject.set(
      key,
      Math.max(
        latestThreadAtByProject.get(key) ?? Number.NEGATIVE_INFINITY,
        getThreadSortTimestamp(thread, "updated_at"),
      ),
    );
  }
  return projects
    .map((project) => ({
      project,
      timestamp:
        latestThreadAtByProject.get(scopedKey(project.environmentId, project.id)) ??
        toSortableTimestamp(project.updatedAt ?? project.createdAt) ??
        Number.NEGATIVE_INFINITY,
    }))
    .sort(
      (left, right) =>
        (right.timestamp === left.timestamp ? 0 : right.timestamp > left.timestamp ? 1 : -1) ||
        left.project.title.localeCompare(right.project.title) ||
        left.project.environmentId.localeCompare(right.project.environmentId) ||
        left.project.id.localeCompare(right.project.id),
    )
    .map(({ project }) => project);
}

function sidebarThreadKey(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export function matchesSidebarThreadFilters(
  thread: EnvironmentThreadShell,
  filters: {
    readonly statusFilter: ThreadListStatusFilter;
    readonly tagFilter: ReadonlySet<string>;
    readonly locallyUnreadKeys: ReadonlySet<string>;
    readonly now: string;
  },
) {
  return (
    matchesAnyThreadTag(thread.source.tags, filters.tagFilter) &&
    (filters.statusFilter === "all" ||
      matchesThreadListStatus(thread, filters.statusFilter, {
        woke: hasUnseenServerWake(thread, filters.now),
        locallyUnread: filters.locallyUnreadKeys.has(sidebarThreadKey(thread)),
        stalled: isThreadStalled(thread, Date.parse(filters.now)),
      }))
  );
}

/**
 * Whether the sections list the thread as an ordinary row in some project scope. A thread that
 * waits on the user lives in the Needs you box, and a scheduled task's thread is hidden, so
 * neither ever mounts a section row.
 */
export function sidebarSectionsListThread(
  thread: EnvironmentThreadShell,
  filters: {
    readonly statusFilter: ThreadListStatusFilter;
    readonly tagFilter: ReadonlySet<string>;
    readonly locallyUnreadKeys: ReadonlySet<string>;
    readonly hiddenTaskThreadKeys: ReadonlySet<string>;
    readonly nowMs: number;
  },
) {
  const now = new Date(filters.nowMs).toISOString();
  return (
    matchesSidebarThreadFilters(thread, { ...filters, now }) &&
    !filters.hiddenTaskThreadKeys.has(sidebarThreadKey(thread)) &&
    threadNeedsYouReason(thread, { now }) === null
  );
}

/** The tree row a nested row lists under: on the Working shelf, a parent's copy when it has one. */
export function sidebarNestedParentRowId(
  parentKey: string,
  onWorkingShelf: boolean,
  workingCopyKeys: ReadonlySet<string>,
): string {
  return onWorkingShelf && workingCopyKeys.has(parentKey) ? `copy:${parentKey}` : parentKey;
}
