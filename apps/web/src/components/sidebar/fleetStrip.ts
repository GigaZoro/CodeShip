import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isThreadStalled,
  resolveThreadStatus,
  threadWaitingOnCount,
  type ThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { t } from "~/i18n";
import type { SidebarMachine } from "./SidebarFolderHeader";
import { resolveThreadRowStatus, type ThreadRowStatus } from "./threadRowStatus";

export const MAX_FLEET_STRIP_VISIBLE = 12;
export const DEFAULT_FLEET_STRIP_CAPACITY = 5;

const FLEET_STRIP_BUTTON_PX = 24;
const FLEET_STRIP_GAP_PX = 2;
const FLEET_STRIP_PADDING_PX = 16;
const FLEET_STRIP_BADGE_RESERVE_PX = 32;

export type FleetStripStatus = Exclude<ThreadStatus, "ready">;

export interface FleetStripEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly status: FleetStripStatus;
  readonly icon: NonNullable<ThreadRowStatus["icon"]>;
  readonly className: string;
  readonly accessibleLabel: string;
}

function clampFleetStripCapacity(count: number): number {
  return Math.max(1, Math.min(MAX_FLEET_STRIP_VISIBLE, count));
}

export function computeFleetStripCapacity(inlineWidthPx: number, totalCount: number): number {
  if (!Number.isFinite(inlineWidthPx) || inlineWidthPx <= 0) {
    return DEFAULT_FLEET_STRIP_CAPACITY;
  }
  const availablePx = inlineWidthPx - FLEET_STRIP_PADDING_PX;
  const stridePx = FLEET_STRIP_BUTTON_PX + FLEET_STRIP_GAP_PX;
  const maxFitWithoutBadge = clampFleetStripCapacity(
    Math.floor((availablePx + FLEET_STRIP_GAP_PX) / stridePx),
  );
  if (totalCount <= maxFitWithoutBadge) {
    return maxFitWithoutBadge;
  }
  return clampFleetStripCapacity(
    Math.floor((availablePx - FLEET_STRIP_BADGE_RESERVE_PX + FLEET_STRIP_GAP_PX) / stridePx),
  );
}

function fleetStripStatusPriority(status: FleetStripStatus, stalled: boolean): number {
  switch (status) {
    case "approval":
      return 0;
    case "input":
      return 1;
    case "request":
      return 2;
    case "failed":
      return 3;
    case "working":
      return stalled ? 4 : 6;
    case "limited":
      return 5;
    case "waiting":
      return 7;
  }
}

export function formatFleetStripAccessibleLabel(input: {
  readonly title: string;
  readonly statusLabel: string;
  readonly machineLabel: string;
  readonly machineCount: number;
}): string {
  return input.machineCount > 1
    ? t("{title}, {status}, on {machine}", {
        title: input.title,
        status: input.statusLabel,
        machine: input.machineLabel,
      })
    : t("{title}, {status}", {
        title: input.title,
        status: input.statusLabel,
      });
}

export function selectFleetStripEntries(
  machines: readonly SidebarMachine[],
  threads: readonly EnvironmentThreadShell[],
  nowMs: number,
): readonly FleetStripEntry[] {
  const enabledMachines = machines.filter((machine) => machine.enabled);
  const machineById = new Map<EnvironmentId, SidebarMachine>(
    enabledMachines.map((machine) => [machine.environmentId, machine]),
  );
  const machineCount = enabledMachines.length;
  const ranked: Array<{
    readonly entry: FleetStripEntry;
    readonly isLastKnown: boolean;
    readonly priority: number;
  }> = [];

  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const machine = machineById.get(thread.environmentId);
    if (!machine) continue;
    const status = resolveThreadStatus(thread);
    if (status === "ready") continue;
    const stalled = isThreadStalled(thread, nowMs);
    const rowStatus = resolveThreadRowStatus({
      status,
      goalActive: thread.goal?.status === "active",
      isWoke: false,
      isUnread: false,
      waitingOn: threadWaitingOnCount(thread),
      stalled,
      machine: machine.availability,
    });
    if (rowStatus === null || rowStatus.icon === undefined) continue;
    ranked.push({
      isLastKnown: rowStatus.lastKnown !== undefined,
      priority: fleetStripStatusPriority(status, stalled),
      entry: {
        key: scopedThreadKey(scopeThreadRef(machine.environmentId, thread.id)),
        environmentId: machine.environmentId,
        threadId: thread.id,
        title: thread.title,
        status,
        icon: rowStatus.icon,
        className: rowStatus.className,
        accessibleLabel: formatFleetStripAccessibleLabel({
          title: thread.title,
          statusLabel: rowStatus.lastKnown?.label ?? rowStatus.label,
          machineLabel: machine.label,
          machineCount,
        }),
      },
    });
  }

  return ranked
    .toSorted((left, right) => {
      if (left.isLastKnown !== right.isLastKnown) {
        return left.isLastKnown ? 1 : -1;
      }
      if (left.priority !== right.priority) {
        return left.priority - right.priority;
      }
      const titleDelta =
        left.entry.title.localeCompare(right.entry.title, undefined, { sensitivity: "base" }) ||
        left.entry.title.localeCompare(right.entry.title);
      if (titleDelta !== 0) return titleDelta;
      if (left.entry.environmentId !== right.entry.environmentId) {
        return left.entry.environmentId < right.entry.environmentId ? -1 : 1;
      }
      if (left.entry.threadId !== right.entry.threadId) {
        return left.entry.threadId < right.entry.threadId ? -1 : 1;
      }
      return 0;
    })
    .map((item) => item.entry);
}

export function sliceFleetStripEntries(
  entries: readonly FleetStripEntry[],
  maxVisible = MAX_FLEET_STRIP_VISIBLE,
): {
  readonly visibleEntries: readonly FleetStripEntry[];
  readonly overflowCount: number;
} {
  const limit = Math.max(0, maxVisible);
  return {
    visibleEntries: entries.slice(0, limit),
    overflowCount: Math.max(0, entries.length - limit),
  };
}
