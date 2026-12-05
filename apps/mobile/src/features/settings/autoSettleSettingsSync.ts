import type { EnvironmentId, ProjectId, ServerSettings } from "@t3tools/contracts";

export type AutoSettleSettings = Pick<
  ServerSettings,
  | "sidebarAutoSettleAfterDays"
  | "sidebarAutoSettleIdleLandedHours"
  | "sidebarAutoSettleOnMerge"
  | "sidebarAutoSettleScheduledThreads"
>;

interface AutoSettleSyncTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly label: string;
  readonly settings: AutoSettleSettings | null;
}

export function planAutoSettleSettingsSync(
  reference: {
    readonly environmentId: EnvironmentId;
    readonly projectId?: ProjectId | null;
    readonly settings: AutoSettleSettings;
  },
  targets: readonly AutoSettleSyncTarget[],
) {
  const patch: AutoSettleSettings = {
    sidebarAutoSettleAfterDays: reference.settings.sidebarAutoSettleAfterDays,
    sidebarAutoSettleIdleLandedHours: reference.settings.sidebarAutoSettleIdleLandedHours,
    sidebarAutoSettleOnMerge: reference.settings.sidebarAutoSettleOnMerge,
    sidebarAutoSettleScheduledThreads: reference.settings.sidebarAutoSettleScheduledThreads,
  };
  const mismatches = targets.filter(
    (target) =>
      (target.environmentId !== reference.environmentId ||
        target.projectId !== reference.projectId) &&
      target.settings !== null &&
      (target.settings.sidebarAutoSettleAfterDays !== patch.sidebarAutoSettleAfterDays ||
        target.settings.sidebarAutoSettleIdleLandedHours !==
          patch.sidebarAutoSettleIdleLandedHours ||
        target.settings.sidebarAutoSettleOnMerge !== patch.sidebarAutoSettleOnMerge ||
        target.settings.sidebarAutoSettleScheduledThreads !==
          patch.sidebarAutoSettleScheduledThreads),
  );
  return { patch, mismatches };
}
