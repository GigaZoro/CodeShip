import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  resolveThreadStatus,
  threadWaitingOnCount,
  type ThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";

import { t } from "~/i18n";
import type { SidebarMachine } from "./SidebarFolderHeader";
import { resolveThreadRowStatus, type ThreadRowStatus } from "./threadRowStatus";

export const MAX_FLEET_STRIP_VISIBLE = 12;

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

const FLEET_STRIP_STATUS_ORDER: Readonly<Record<FleetStripStatus, number>> = {
  approval: 0,
  input: 1,
  request: 2,
  failed: 3,
  limited: 4,
  working: 5,
  waiting: 6,
};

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
  threadsByMachine: readonly (readonly OrchestrationV2ThreadShell[])[],
): readonly FleetStripEntry[] {
  const entries: FleetStripEntry[] = [];
  const machineCount = machines.length;

  for (let index = 0; index < machines.length; index += 1) {
    const machine = machines[index]!;
    const rawThreads = threadsByMachine[index] ?? [];
    for (const raw of rawThreads) {
      if (raw.archivedAt !== null || raw.deletedAt !== null) continue;
      const thread = presentThreadShell(machine.environmentId, raw, null);
      const status = resolveThreadStatus(thread);
      if (status === "ready") continue;
      const rowStatus = resolveThreadRowStatus({
        status,
        goalActive: thread.goal?.status === "active",
        isWoke: false,
        isUnread: false,
        waitingOn: threadWaitingOnCount(thread),
        machine: machine.availability,
      });
      if (rowStatus === null || rowStatus.icon === undefined) continue;
      entries.push({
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
      });
    }
  }

  return entries.toSorted((left, right) => {
    const statusDelta =
      FLEET_STRIP_STATUS_ORDER[left.status] - FLEET_STRIP_STATUS_ORDER[right.status];
    if (statusDelta !== 0) return statusDelta;
    const titleDelta =
      left.title.localeCompare(right.title, undefined, { sensitivity: "base" }) ||
      left.title.localeCompare(right.title);
    if (titleDelta !== 0) return titleDelta;
    if (left.environmentId !== right.environmentId) {
      return left.environmentId < right.environmentId ? -1 : 1;
    }
    if (left.threadId !== right.threadId) {
      return left.threadId < right.threadId ? -1 : 1;
    }
    return 0;
  });
}

export function sliceFleetStripEntries(entries: readonly FleetStripEntry[]): {
  readonly visibleEntries: readonly FleetStripEntry[];
  readonly overflowCount: number;
} {
  return {
    visibleEntries: entries.slice(0, MAX_FLEET_STRIP_VISIBLE),
    overflowCount: Math.max(0, entries.length - MAX_FLEET_STRIP_VISIBLE),
  };
}
