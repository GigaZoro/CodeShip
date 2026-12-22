import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { SettingScope, supportsCapabilities } from "../settings/SettingScope";
import { ThreadPageTokenSettings } from "./ThreadPageTokenSettings";
import { useAtomValue } from "@effect/atom-react";
import {
  AutomaticUpdateTimeSetting,
  InstallUpdatesAutomaticallySetting,
  ProviderUpdatesSettings,
  UsageLimitRecoverySettings,
  UsageResetRedeemerSettings,
} from "./RecoverySettings";
import { NotificationSettings } from "./NotificationSettings";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import { CheckIcon } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Schema } from "effect";
import { useRef, useState } from "react";
import {
  DEFAULT_SERVER_SETTINGS,
  type DesktopUpdateChannel,
  type EnvironmentId,
  IDLE_COMPACTION_MODES,
  globalIdleCompaction,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import { idleCompactionModeLabel } from "@t3tools/shared/claudeCompaction";
import { managedUpdatesDenial, managedUpdatesMessage } from "@t3tools/shared/managedPolicyMessages";
import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MAX_SIDEBAR_AUTO_PARK_IDLE_HOURS,
  MAX_STALLED_THREAD_AFTER_MINUTES,
  MIN_SIDEBAR_AUTO_PARK_IDLE_HOURS,
  MIN_STALLED_THREAD_AFTER_MINUTES,
  type ResponseStreamingMode,
  type QuitConfirmationMode,
  offersSidebarMachineGrouping,
  resolveSidebarGrouping,
  ScreenReaderAnnouncements,
  ToolCallVisibility,
} from "@t3tools/contracts/settings";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { resolvePastedPath } from "@t3tools/shared/path";
import { APP_VERSION, HOSTED_APP_CHANNEL, HOSTED_APP_CHANNEL_LABEL } from "../../branding";
import { AboutVersionTitle } from "./AboutVersionTitle";
import { CliCommandSettingsRow } from "./CliCommandSettingsRow";
import { LoginItemSettingsRow } from "./LoginItemSettingsRow";
import { MobileAppSettingsRow } from "./MobileAppSettingsRow";
import {
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  getDesktopUpdateInstallConfirmationMessage,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdatePendingAction,
} from "../../components/desktopUpdate.logic";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "@t3tools/shared/desktopAutoUpdate";
import { isElectron } from "../../env";
import { buildHostedChannelSelectionUrl, type HostedAppChannel } from "../../hostedPairing";
import {
  readAppearanceModePreference,
  readAppearanceSchedule,
  readThemeHalves,
  readThemePreference,
  useTheme,
} from "../../hooks/useTheme";
import { DEFAULT_APPEARANCE_SCHEDULE, type AppearanceSchedule } from "../../themePalette";
import {
  useScopedSettings,
  useRunScopedSettingsPlan,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import {
  getClientSettings,
  mergeEnvironmentSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  planPerEnvironmentSettingsPatch,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  planScopedSettingsUndo,
  scopedIdleCompaction,
} from "./scopedSettings";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { SnoozePresetsRow } from "./SnoozePresetsSettings";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { managedTelemetryOffMessage, usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import { isMacPlatform, isWindowsPlatform } from "../../lib/utils";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { scheduledTaskPlacementOptions } from "@t3tools/client-runtime/scheduled-task-pins";
import { ScopedSwitch } from "./ScopedSwitch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  autoSettleDaysField,
  cancelAutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  failAutoSettleDaysField,
  isProjectGroupingEnabled,
  projectGroupingModeFromToggle,
  readLastEnabledProjectGroupingMode,
  rememberEnabledProjectGroupingMode,
  PROJECT_DEFAULTS_RESTORE_PAGE,
  pageRestorePlan,
  projectScopedRestorePlan,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { msg, t, tn, type Message } from "~/i18n";
import {
  ACTIVE_TURN_COMPOSER_ACTIONS,
  alternateComposerDispatchAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { searchableSetting } from "./settingsSearch";
import { settingsBreadcrumbLabel } from "./SettingsBreadcrumb";
import { LanguageSettingsRow } from "./LanguageSettingsRow";
import {
  AutomatedStartMemoryGuardRow,
  AutomatedStartMemoryLimitsRow,
  BackgroundActivitySettingsRow,
  GitFetchIntervalRow,
  ProviderHealthIntervalRow,
} from "./BackgroundActivitySettings";
import { AdvancedSettings } from "./AdvancedSettings";
import { AgentActionsSettings } from "./AgentActionsSettings";
import { ThreadDetailsItemsRow } from "./ThreadDetailsItemsRow";
import { SnapShotSettings } from "./SnapShotSettings";
import { useOpenSetupWizard } from "../../onboarding/setupRerun";
import {
  BoringSidebarMultilineRow,
  PromptSuggestionsRow,
  WorkflowsRow,
  WorkflowSkippedRunsRow,
  AgentFeedbackRow,
} from "./OptInFeatureRows";
import { StorageCleanupSections } from "./StorageSettings";
import { UpdateTrackSwitchDialog } from "./UpdateTrackSwitchDialog";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentSessionStatesAtom } from "~/state/session";
import { canUpdateServer } from "../ServerUpdateAction";
import { checkLocalUpdate, downloadLocalUpdate } from "../sidebar/SidebarUpdatePill";
import { useUpdateEverythingRun } from "../sidebar/updateEverythingRun";
import { awaitsTrackSwitch, channelSwitchLabel } from "../sidebar/updateEverything.logic";
import { isHostedByThisApp } from "../sidebar/useUpdateEverything";
import { SafeUpdateDialog, useThisAppRunningThreads } from "../sidebar/SafeUpdateDialog";
import { installLocalUpdate, installLocalUpdateWhenIdle } from "../sidebar/SidebarUpdatePill";
import {
  usePendingLocalInstall,
  usePendingLocalInstallTurns,
  usePendingLocalInstallWork,
} from "../sidebar/localInstallWait";
import { PendingLocalInstallDialog } from "../sidebar/PendingLocalInstallDialog";
import { restartHoldTooltip, waitingOnWorkLabel } from "../restartHold.logic";

const UNMERGED_WORK = ["vcsUnmergedWork"] as const;

const RESPONSE_STREAMING_MODE_LABELS: Record<ResponseStreamingMode, Message> = {
  turn: msg("Wait for the full response"),
  paragraph: msg("Show finished paragraphs"),
};

const RESPONSE_STREAMING_MODE_DESCRIPTIONS: Record<ResponseStreamingMode, Message> = {
  turn: msg("Text appears once the agent finishes its turn."),
  paragraph: msg("Each paragraph or code block appears as soon as it is complete."),
};

const SIDEBAR_PROJECT_GROUPING_LABELS = { none: msg("None"), project: msg("By project") } as const;

const TIMESTAMP_FORMAT_LABELS = {
  locale: msg("System default"),
  "12-hour": msg("12-hour"),
  "24-hour": msg("24-hour"),
} as const;

const QUIT_CONFIRMATION_MODE_LABELS: Record<QuitConfirmationMode, Message> = {
  direct: msg("Direct"),
  hold: msg("Hold"),
  "double-click": msg("Double press"),
};

function AboutVersionSection() {
  const updateState = useDesktopUpdateState();
  const [switchChannel, setSwitchChannel] = useState<DesktopUpdateChannel | null>(null);
  const [isUpdateActionPending, setIsUpdateActionPending] = useState(false);
  const [isConfirmingSafeUpdate, setIsConfirmingSafeUpdate] = useState(false);
  const [isShowingPendingInstall, setIsShowingPendingInstall] = useState(false);
  const pendingInstall = usePendingLocalInstall();
  const pendingWork = usePendingLocalInstallWork();
  const pendingTurns = usePendingLocalInstallTurns();
  const thisAppThreads = useThisAppRunningThreads(
    resolveDesktopUpdatePendingAction(updateState) === "install",
  );
  const { environments } = useEnvironments();
  const sessionStates = useAtomValue(
    environmentSessionStatesAtom(
      environmentIdsKey(environments.map(({ environmentId }) => environmentId)),
    ),
  );
  // A second run would replace the first run's progress and local download.
  const updateRun = useUpdateEverythingRun();

  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const selectedUpdateChannel = updateState?.channel ?? "latest";
  // The desktop updates this machine, whose policy the primary environment reports.
  const primaryPolicy = usePrimaryManagedPolicy();
  const updatesDenial = hasDesktopBridge ? managedUpdatesDenial(primaryPolicy) : undefined;
  const nightlyDeniedBy =
    hasDesktopBridge && primaryPolicy?.limits?.updates?.allowNightly === false
      ? primaryPolicy.organization
      : undefined;
  const selectedHostedAppChannel = hasDesktopBridge ? null : HOSTED_APP_CHANNEL;
  // A switch that failed part way leaves this app or a server on the other track.
  // With its updater off, a switch cannot move this app, so it is not counted.
  const appOffTrack =
    updateState?.enabled !== false && desktopUpdateChannelOf(APP_VERSION) !== selectedUpdateChannel;
  const unswitchedMachines =
    (appOffTrack ? 1 : 0) +
    environments.filter(
      (environment, index) =>
        environment.connection.phase === "connected" &&
        canUpdateServer(sessionStates[index]!) &&
        awaitsTrackSwitch(
          {
            serverConfig: environment.serverConfig,
            hostedByThisApp: isHostedByThisApp(environment),
          },
          selectedUpdateChannel,
        ),
    ).length;

  const handleButtonClick = async () => {
    const bridge = window.desktopBridge;
    if (!bridge) return;

    const action = updateState ? resolveDesktopUpdateButtonAction(updateState) : "none";

    if (pendingInstall !== null) {
      setIsShowingPendingInstall(true);
      return;
    }

    if (action === "download") {
      void downloadLocalUpdate(bridge, { notifyDownloaded: false });
      return;
    }

    if (action === "check") {
      if (isUpdateActionPending) return;
      setIsUpdateActionPending(true);
      void checkLocalUpdate(bridge).finally(() => setIsUpdateActionPending(false));
      return;
    }

    if (action === "install") {
      if (isUpdateActionPending) return;
      if (thisAppThreads.busy) {
        setIsConfirmingSafeUpdate(true);
        return;
      }
      setIsUpdateActionPending(true);
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          getDesktopUpdateInstallConfirmationMessage(
            updateState ?? { availableVersion: null, downloadedVersion: null },
          ),
          { initialFocus: "confirm" },
        );
      } catch (error) {
        setIsUpdateActionPending(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Could not confirm update"),
            description:
              error instanceof Error
                ? (thrownErrorMessage(error) ?? error.message)
                : t("Update confirmation failed."),
          }),
        );
        return;
      }
      if (!confirmed) {
        setIsUpdateActionPending(false);
        return;
      }
      void installLocalUpdate(bridge).finally(() => setIsUpdateActionPending(false));
      return;
    }
  };

  const confirmSafeUpdate = () => {
    const bridge = window.desktopBridge;
    setIsConfirmingSafeUpdate(false);
    if (!bridge) return;
    setIsUpdateActionPending(true);
    void installLocalUpdate(bridge).finally(() => setIsUpdateActionPending(false));
  };

  const confirmSafeUpdateWhenIdle = () => {
    const bridge = window.desktopBridge;
    setIsConfirmingSafeUpdate(false);
    if (bridge) void installLocalUpdateWhenIdle(bridge);
  };

  // Updates are checked automatically, so the button appears only for an update to act on.
  const pendingAction = resolveDesktopUpdatePendingAction(updateState);
  const isDownloading = updateState?.status === "downloading";
  const showUpdateButton = pendingAction !== "none" || isDownloading;
  const buttonTooltip =
    pendingInstall !== null
      ? restartHoldTooltip(pendingWork, pendingTurns)
      : updateState
        ? getDesktopUpdateButtonTooltip(updateState)
        : null;
  // The updater holds a found update until its background recheck finishes.
  const buttonDisabled =
    updateState?.status === "checking" || isDesktopUpdateButtonDisabled(updateState);
  const buttonLabel =
    pendingInstall !== null
      ? waitingOnWorkLabel(pendingWork.length, pendingTurns.length)
      : isDownloading
        ? t("Downloading…")
        : pendingAction === "install"
          ? t("Install")
          : pendingAction === "check"
            ? t("Check again")
            : t("Download");
  const description = showUpdateButton
    ? pendingAction === "check"
      ? (buttonTooltip ?? t("Update available."))
      : t("Update available.")
    : (getDesktopUpdateDisabledReason(updateState, updatesDenial) ??
      t("Current version of the application."));

  return (
    <>
      <SettingsRow
        id={searchableSetting("app-version").id}
        title={<AboutVersionTitle />}
        description={description}
        managed={updatesDenial}
        control={
          showUpdateButton ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={buttonDisabled || isUpdateActionPending}
                    onClick={handleButtonClick}
                  >
                    {buttonLabel}
                  </Button>
                }
              />
              {buttonTooltip ? (
                <TooltipPopup>
                  <span className="whitespace-pre-line">{buttonTooltip}</span>
                </TooltipPopup>
              ) : null}
            </Tooltip>
          ) : undefined
        }
      />
      {hasDesktopBridge ? (
        <SettingsRow
          {...searchableSetting("update-track")}
          description={
            nightlyDeniedBy !== undefined ? (
              selectedUpdateChannel === "nightly" ? (
                t(
                  "{policy} Nightly builds are not available; switch to Stable to keep getting updates.",
                  { policy: managedUpdatesMessage(nightlyDeniedBy) },
                )
              ) : (
                t("{policy} Nightly builds are not available.", {
                  policy: managedUpdatesMessage(nightlyDeniedBy),
                })
              )
            ) : unswitchedMachines > 0 ? (
              <>
                {tn(unswitchedMachines, "{count} machine still runs", "{count} machines still run")}{" "}
                {channelSwitchLabel(selectedUpdateChannel === "nightly" ? "latest" : "nightly")}.{" "}
                {/* The dialog moves what it can and says why it skips the rest. */}
                <Button
                  size="xs"
                  variant="link"
                  disabled={updateRun !== null}
                  onClick={() => setSwitchChannel(selectedUpdateChannel)}
                >
                  {t("Review")}
                </Button>
              </>
            ) : (
              t(
                "Switches this app and every connected machine whose database the target release supports.",
              )
            )
          }
          managed={updatesDenial}
          control={
            <Select
              value={selectedUpdateChannel}
              onValueChange={(value) => {
                if (value !== selectedUpdateChannel) {
                  setSwitchChannel(value as DesktopUpdateChannel);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-40"
                aria-label={t("Update track")}
                disabled={switchChannel !== null || updateRun !== null}
              >
                <SelectValue>{channelSwitchLabel(selectedUpdateChannel)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  {t("Stable")}
                </SelectItem>
                <SelectItem
                  hideIndicator
                  value="nightly"
                  disabled={nightlyDeniedBy !== undefined && selectedUpdateChannel !== "nightly"}
                >
                  {t("Nightly")}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : selectedHostedAppChannel ? (
        <SettingsRow
          {...searchableSetting("update-track")}
          description={t("Switches the hosted app release channel.")}
          control={
            <Select
              value={selectedHostedAppChannel}
              onValueChange={(value) => {
                if (value === selectedHostedAppChannel) return;
                window.location.assign(
                  buildHostedChannelSelectionUrl({ channel: value as HostedAppChannel }),
                );
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={t("Update track")}>
                <SelectValue>{HOSTED_APP_CHANNEL_LABEL}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  {t("Latest")}
                </SelectItem>
                <SelectItem hideIndicator value="nightly">
                  {t("Nightly")}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      {hasDesktopBridge ? <CliCommandSettingsRow /> : null}
      {hasDesktopBridge ? <LoginItemSettingsRow /> : null}
      {switchChannel === null ? null : (
        <UpdateTrackSwitchDialog channel={switchChannel} onClose={() => setSwitchChannel(null)} />
      )}
      {hasDesktopBridge ? (
        <SafeUpdateDialog
          open={isConfirmingSafeUpdate}
          onOpenChange={setIsConfirmingSafeUpdate}
          version={updateState ? getDesktopUpdateDownloadedVersion(updateState) : null}
          environmentIds={thisAppThreads.key}
          onConfirm={confirmSafeUpdate}
          onConfirmWhenIdle={confirmSafeUpdateWhenIdle}
        />
      ) : null}
      {hasDesktopBridge ? (
        <PendingLocalInstallDialog
          open={isShowingPendingInstall}
          onOpenChange={setIsShowingPendingInstall}
        />
      ) : null}
    </>
  );
}

function isDefaultAppearanceSchedule(schedule: AppearanceSchedule): boolean {
  return (
    schedule.dayStart === DEFAULT_APPEARANCE_SCHEDULE.dayStart &&
    schedule.nightStart === DEFAULT_APPEARANCE_SCHEDULE.nightStart
  );
}

/** Restores one page's settings, or every page's when `page` is null, on every machine in scope. */
export function useSettingsRestore(page: string | null, onRestored?: () => void) {
  const {
    theme,
    setTheme,
    setAppearanceMode,
    appearanceSchedule,
    setAppearanceSchedule,
    followSystem,
    setFollowSystem,
    setThemeHalf,
    clearThemeHalves,
    themeHalves,
  } = useTheme();
  const clientSettings = useClientSettings();
  const runPlan = useRunScopedSettingsPlan();
  const { scope, environments, environment, targets, target } = useSettingsScope();
  const projectScope = scope.kind === "project" || scope.kind === "checkout" ? scope : null;
  const projectPlan = projectScope
    ? projectScopedRestorePlan(
        mergeEnvironmentSettings(target?.settings ?? DEFAULT_SERVER_SETTINGS, clientSettings),
        page,
        new Set(
          projectScope.members.flatMap((member) => {
            const overrides = environments.find(
              (environment) => environment.environmentId === member.environmentId,
            )?.serverConfig?.settings.projectSettingsOverrides?.[member.id];
            return overrides ? Object.keys(overrides) : [];
          }),
        ),
      )
    : null;
  const machinePlan = projectPlan
    ? null
    : pageRestorePlan<EnvironmentId | null>(
        (targets.length > 0
          ? targets
          : [{ environmentId: null, settings: DEFAULT_SERVER_SETTINGS }]
        ).map((candidate) => ({
          environmentId: candidate.environmentId,
          settings: mergeEnvironmentSettings(candidate.settings, clientSettings),
        })),
        page,
      );
  const includesTheme = page === null || page === "/settings/appearance";
  const scheduleChanged = !isDefaultAppearanceSchedule(appearanceSchedule);
  const themeChanged =
    includesTheme &&
    (theme !== "system" || !followSystem || themeHalves !== null || scheduleChanged);

  const changedSettingLabels = [
    ...(includesTheme && theme !== "system" ? [t("Theme")] : []),
    ...(includesTheme && !followSystem ? [t("Follow system")] : []),
    ...(includesTheme && themeHalves !== null ? [t("Theme mix")] : []),
    ...(includesTheme && scheduleChanged ? [t("Day and night times")] : []),
    ...(projectPlan ? projectPlan.labels : (machinePlan?.labels ?? [])),
  ];

  const settingsPlans = () =>
    projectPlan
      ? [
          ...(projectPlan.clearKeys.length > 0
            ? [planScopedSettingsClear(scope, environments, projectPlan.clearKeys)]
            : []),
          planScopedSettingsPatch(scope, environments, projectPlan.devicePatch),
        ]
      : machinePlan
        ? [
            planPerEnvironmentSettingsPatch(
              scope,
              environments,
              machinePlan.patches,
              environment?.environmentId ?? null,
            ),
          ]
        : [];

  const section =
    page === PROJECT_DEFAULTS_RESTORE_PAGE
      ? t("Project defaults")
      : page === "/settings/providers"
        ? t("Models")
        : page === null
          ? null
          : t(settingsBreadcrumbLabel(page) ?? msg("Settings"));
  const restoreDefaults = async () => {
    if (changedSettingLabels.length === 0) return;
    const plans = settingsPlans();
    const machines = [
      ...new Set(plans.flatMap((plan) => plan.serverWrites.map(({ label }) => label))),
      ...(themeChanged || plans.some((plan) => plan.hasClientWrite) ? [t("this device")] : []),
    ];
    const api = readLocalApi();
    const confirmed = await (api ?? ensureLocalApi()).dialogs.confirm(
      [
        section === null
          ? t("Restore every setting to its default?")
          : t("Reset {section} to defaults?", { section }),
        t("This will reset: {settings}.", { settings: changedSettingLabels.join(", ") }),
        ...(machines.length > 0
          ? [t("Applies to: {machines}.", { machines: machines.join(", ") })]
          : []),
      ].join("\n"),
      { variant: "destructive" },
    );
    if (!confirmed) return;

    let undoTheme: (() => void) | null = null;
    if (includesTheme) {
      // Reset only dirty theme keys so storage failures cannot block other settings; re-read after
      // confirmation for safe rollback.
      let previousTheme = theme;
      try {
        previousTheme = readThemePreference();
      } catch {}
      const liveHalves = readThemeHalves();
      const previousAppearanceMode = readAppearanceModePreference(previousTheme);
      const needsThemeReset = previousTheme !== "system";
      const needsMixReset = liveHalves !== null;
      const needsFollowSystemReset = previousAppearanceMode !== "system";
      const previousSchedule = readAppearanceSchedule();
      const needsScheduleReset = !isDefaultAppearanceSchedule(previousSchedule);
      const notifyThemeRestoreFailure = () => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Couldn’t restore theme settings"),
            description: t("Try again."),
          }),
        );
      };
      // Restore the base preference before the mix because restoring the base clears the mix.
      const previousHalves = liveHalves;
      const rollbackThemeState = () => {
        if (needsThemeReset) setTheme(previousTheme);
        if (previousHalves?.light) setThemeHalf("light", previousHalves.light);
        if (previousHalves?.dark) setThemeHalf("dark", previousHalves.dark);
      };
      if (needsThemeReset && !setTheme("system")) {
        notifyThemeRestoreFailure();
        return;
      }
      if (needsMixReset && !clearThemeHalves()) {
        rollbackThemeState();
        notifyThemeRestoreFailure();
        return;
      }
      if (needsFollowSystemReset && !setFollowSystem(true)) {
        rollbackThemeState();
        notifyThemeRestoreFailure();
        return;
      }
      if (needsScheduleReset && !setAppearanceSchedule(DEFAULT_APPEARANCE_SCHEDULE)) {
        rollbackThemeState();
        if (needsFollowSystemReset) setAppearanceMode(previousAppearanceMode);
        notifyThemeRestoreFailure();
        return;
      }
      if (needsThemeReset || needsMixReset || needsFollowSystemReset || needsScheduleReset) {
        undoTheme = () => {
          rollbackThemeState();
          if (needsScheduleReset) setAppearanceSchedule(previousSchedule);
          if (needsFollowSystemReset) setAppearanceMode(previousAppearanceMode);
        };
      }
    }
    const previousClient = getClientSettings();
    const undoPlans = plans.map((plan) =>
      planScopedSettingsUndo(plan, previousClient, environments),
    );
    for (const plan of plans) runPlan(plan);
    onRestored?.();
    const toastId = toastManager.add({
      type: "success",
      title: page === null ? t("Settings restored to defaults") : t("Page reset to defaults"),
      ...(machines.length > 0
        ? { description: t("Applies to: {machines}.", { machines: machines.join(", ") }) }
        : {}),
      actionProps: {
        children: t("Undo"),
        onClick: () => {
          toastManager.close(toastId);
          undoTheme?.();
          for (const plan of undoPlans) runPlan(plan);
          onRestored?.();
        },
      },
    });
  };

  return {
    changedSettingLabels,
    restoreDefaults,
    section,
  };
}

const IDLE_LANDED_HOUR_CHOICES = [1, 3, 6, 12, 24, 72] as const;
const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

const PARK_IDLE_DEFAULT_HOURS = DEFAULT_UNIFIED_SETTINGS.sidebarAutoParkIdleHours ?? 12;
const STALLED_THREAD_DEFAULT_MINUTES = DEFAULT_UNIFIED_SETTINGS.stalledThreadAfterMinutes ?? 10;

function AutoSettleDaysInput({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (days: number, options: { onFailed: () => void }) => void;
}) {
  const [stored, setField] = useState(() => autoSettleDaysField(value));
  const field = syncAutoSettleDaysField(stored, value);
  if (field !== stored) setField(field);

  const commit = () => {
    const next = commitAutoSettleDaysField(field);
    setField(next.field);
    if (next.submit === null) return;
    const { revision } = next.field;
    onCommit(next.submit, {
      onFailed: () => setField((current) => failAutoSettleDaysField(current, revision)),
    });
  };

  return (
    <Input
      size="sm"
      type="number"
      min={MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      max={MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS}
      className="w-full sm:w-24"
      value={field.draft}
      onChange={(event) => setField(editAutoSettleDaysField(field, event.target.value))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") commit();
        if (event.key === "Escape" && field.dirty) {
          // An unhandled Escape closes the settings page, and the blur that follows would save.
          event.preventDefault();
          event.stopPropagation();
          setField(cancelAutoSettleDaysField(field));
        }
      }}
      aria-label={t("Days of inactivity before auto-settle")}
    />
  );
}

function WholeNumberInput({
  value,
  min,
  max,
  label,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [draftSource, setDraftSource] = useState(value);
  if (draftSource !== value) {
    setDraftSource(value);
    setDraft(String(value));
  }
  return (
    <Input
      size="sm"
      type="number"
      min={min}
      max={max}
      className="w-full sm:w-24"
      value={draft}
      onChange={(event) => {
        setDraft(event.target.value);
        const parsed = Number(event.target.value);
        if (Number.isInteger(parsed) && parsed >= min && parsed <= max) {
          onCommit(parsed);
        }
      }}
      onBlur={() => setDraft(String(value))}
      aria-label={label}
    />
  );
}

export function GeneralSettingsPanel() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const sidebarGrouping = resolveSidebarGrouping(settings);
  const machineCount = useEnvironments().environments.length;
  const lastEnabledProjectGroupingMode = useRef<SidebarProjectGroupingMode>(
    readLastEnabledProjectGroupingMode(),
  );

  return (
    <SettingsPageContainer>
      <SettingsSection id="notifications" title={t("Notifications")}>
        <NotificationSettings />
      </SettingsSection>

      <SettingsSection id="sidebar" title={t("Sidebar")}>
        <SettingScope setting="scheduled-task-default-placement">
          <ScheduledTaskPlacementRow />
        </SettingScope>
        <SettingsRow
          {...searchableSetting("sidebar-grouping")}
          devicePreference
          description={t(
            "Put active threads in a folder for each project. Working threads show in their folder and in Working; Pinned, Snoozed, and Settled stay shared.",
          )}
          resetAction={
            sidebarGrouping.project ? (
              <SettingResetButton
                label={t("thread grouping")}
                onClick={() => updateSettings({ sidebarGroupByProject: false })}
              />
            ) : null
          }
          control={
            <Select
              value={sidebarGrouping.project ? "project" : "none"}
              onValueChange={(value) =>
                updateSettings({ sidebarGroupByProject: value === "project" })
              }
            >
              <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={t("Group threads")}>
                <SelectValue>
                  {t(SIDEBAR_PROJECT_GROUPING_LABELS[sidebarGrouping.project ? "project" : "none"])}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {(["none", "project"] as const).map((value) => (
                  <SelectItem hideIndicator key={value} value={value}>
                    {t(SIDEBAR_PROJECT_GROUPING_LABELS[value])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        {offersSidebarMachineGrouping(machineCount, sidebarGrouping) ? (
          <SettingsRow
            {...searchableSetting("sidebar-group-by-machine")}
            description={t(
              "Put active threads in a folder for each machine. Grouped by project too, each machine's folder holds its project folders.",
            )}
            control={
              <Switch
                checked={sidebarGrouping.machine}
                onCheckedChange={(checked) => updateSettings({ sidebarGroupByMachine: checked })}
                aria-label={t("Group threads by machine")}
              />
            }
          />
        ) : null}
        <SettingsRow
          {...searchableSetting("project-grouping")}
          description={
            sidebarGrouping.machine
              ? t(
                  "Show the same repository as one project in filters and the project picker, and let new threads switch between its machines. Machine folders still list it under each machine.",
                )
              : t(
                  "Show the same repository on different machines or paths as one project, in folders, filters, and the project picker.",
                )
          }
          resetAction={
            settings.sidebarProjectGroupingMode !==
            DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode ? (
              <SettingResetButton
                label={t("combining matching projects")}
                onClick={() =>
                  updateSettings({
                    sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={isProjectGroupingEnabled(settings.sidebarProjectGroupingMode)}
              onCheckedChange={(checked) => {
                if (!checked && settings.sidebarProjectGroupingMode !== "separate") {
                  lastEnabledProjectGroupingMode.current = settings.sidebarProjectGroupingMode;
                  rememberEnabledProjectGroupingMode(settings.sidebarProjectGroupingMode);
                }
                updateSettings({
                  sidebarProjectGroupingMode: projectGroupingModeFromToggle(
                    checked,
                    lastEnabledProjectGroupingMode.current,
                  ),
                });
              }}
              aria-label={t("Project grouping")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("working-shelf")}
          description={t(
            "Fold working and monitoring threads into a Working section. They return to the top of the inbox when they need you.",
          )}
          resetAction={
            settings.sidebarWorkingShelfEnabled !==
            DEFAULT_UNIFIED_SETTINGS.sidebarWorkingShelfEnabled ? (
              <SettingResetButton
                label={t("working section")}
                onClick={() =>
                  updateSettings({
                    sidebarWorkingShelfEnabled: DEFAULT_UNIFIED_SETTINGS.sidebarWorkingShelfEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.sidebarWorkingShelfEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ sidebarWorkingShelfEnabled: Boolean(checked) })
              }
              aria-label={t("Working section")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("fleet-strip")}
          description={t(
            "Show one status icon per active chat across all machines at the bottom of the sidebar.",
          )}
          resetAction={
            settings.sidebarFleetStripEnabled !==
            DEFAULT_UNIFIED_SETTINGS.sidebarFleetStripEnabled ? (
              <SettingResetButton
                label={t("fleet status strip")}
                onClick={() =>
                  updateSettings({
                    sidebarFleetStripEnabled: DEFAULT_UNIFIED_SETTINGS.sidebarFleetStripEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.sidebarFleetStripEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ sidebarFleetStripEnabled: Boolean(checked) })
              }
              aria-label={t("Fleet status strip")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("nest-child-chats")}
          description={t(
            "List forks and launched chats under the chat they came from. Children start folded.",
          )}
          resetAction={
            settings.sidebarNestChildChats !== DEFAULT_UNIFIED_SETTINGS.sidebarNestChildChats ? (
              <SettingResetButton
                label={t("child chat nesting")}
                onClick={() =>
                  updateSettings({
                    sidebarNestChildChats: DEFAULT_UNIFIED_SETTINGS.sidebarNestChildChats,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.sidebarNestChildChats}
              onCheckedChange={(checked) =>
                updateSettings({ sidebarNestChildChats: Boolean(checked) })
              }
              aria-label={t("Nest child chats")}
            />
          }
        />
        <BoringSidebarMultilineRow />
      </SettingsSection>

      <SettingsSection id="confirmations" title={t("Confirmations")}>
        <SettingsRow
          {...searchableSetting("terminal-close-confirmation")}
          description={t("Ending a session stops its running process and clears its history.")}
          resetAction={
            settings.confirmTerminalClose !== DEFAULT_UNIFIED_SETTINGS.confirmTerminalClose ? (
              <SettingResetButton
                label={t("confirmation before ending terminal sessions")}
                onClick={() =>
                  updateSettings({
                    confirmTerminalClose: DEFAULT_UNIFIED_SETTINGS.confirmTerminalClose,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmTerminalClose}
              onCheckedChange={(checked) =>
                updateSettings({ confirmTerminalClose: Boolean(checked) })
              }
              aria-label={t("Confirm before ending terminal sessions")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("unpin-confirmation")}
          description={t("Ask before unpinning a thread from the pinned section.")}
          resetAction={
            settings.confirmThreadUnpin !== DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin ? (
              <SettingResetButton
                label={t("unpin confirmation")}
                onClick={() =>
                  updateSettings({
                    confirmThreadUnpin: DEFAULT_UNIFIED_SETTINGS.confirmThreadUnpin,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadUnpin}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadUnpin: Boolean(checked) })
              }
              aria-label={t("Confirm thread unpinning")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("archive-confirmation")}
          description={t(
            "Require a second click on the inline archive action before a thread is archived.",
          )}
          resetAction={
            settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive ? (
              <SettingResetButton
                label={t("archive confirmation")}
                onClick={() =>
                  updateSettings({
                    confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadArchive}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadArchive: Boolean(checked) })
              }
              aria-label={t("Confirm thread archiving")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("delete-confirmation")}
          description={t("Ask before deleting a thread and its chat history.")}
          resetAction={
            settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete ? (
              <SettingResetButton
                label={t("delete confirmation")}
                onClick={() =>
                  updateSettings({
                    confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.confirmThreadDelete}
              onCheckedChange={(checked) =>
                updateSettings({ confirmThreadDelete: Boolean(checked) })
              }
              aria-label={t("Confirm thread deletion")}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="display" title={t("Display")}>
        <LanguageSettingsRow />
        <SettingsRow
          {...searchableSetting("time-format")}
          description={t("System default follows your browser or OS clock preference.")}
          resetAction={
            settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat ? (
              <SettingResetButton
                label={t("time format")}
                onClick={() =>
                  updateSettings({
                    timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.timestampFormat}
              onValueChange={(value) => {
                if (value === "locale" || value === "12-hour" || value === "24-hour") {
                  updateSettings({ timestampFormat: value });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-40"
                aria-label={t("Timestamp format")}
              >
                <SelectValue>{t(TIMESTAMP_FORMAT_LABELS[settings.timestampFormat])}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="locale">
                  {t(TIMESTAMP_FORMAT_LABELS.locale)}
                </SelectItem>
                <SelectItem hideIndicator value="12-hour">
                  {t(TIMESTAMP_FORMAT_LABELS["12-hour"])}
                </SelectItem>
                <SelectItem hideIndicator value="24-hour">
                  {t(TIMESTAMP_FORMAT_LABELS["24-hour"])}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export function QuitShortcutRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!isElectron) return null;
  return (
    <SettingsRow
      {...searchableSetting("quit-confirmation")}
      description={t("Hold mode also quits on two quick presses.")}
      resetAction={
        settings.confirmQuit !== DEFAULT_UNIFIED_SETTINGS.confirmQuit ? (
          <SettingResetButton
            label={t("quit shortcut behavior")}
            onClick={() => updateSettings({ confirmQuit: DEFAULT_UNIFIED_SETTINGS.confirmQuit })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.confirmQuit}
          onValueChange={(value) => {
            if (value === "direct" || value === "hold" || value === "double-click") {
              updateSettings({ confirmQuit: value });
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-40"
            aria-label={t("Quit shortcut behavior")}
          >
            <SelectValue>{t(QUIT_CONFIRMATION_MODE_LABELS[settings.confirmQuit])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(QUIT_CONFIRMATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem hideIndicator key={value} value={value}>
                {t(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function CloseWindowToTrayRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!isElectron || !isWindowsPlatform(navigator.platform)) return null;
  return (
    <SettingsRow
      {...searchableSetting("close-window-to-tray")}
      description={t(
        "Closing the window hides it in the notification area, so agents and scheduled tasks keep running. Quit from the tray icon or the File menu.",
      )}
      resetAction={
        settings.closeWindowToTray !== DEFAULT_UNIFIED_SETTINGS.closeWindowToTray ? (
          <SettingResetButton
            label={t("tray behavior")}
            onClick={() =>
              updateSettings({ closeWindowToTray: DEFAULT_UNIFIED_SETTINGS.closeWindowToTray })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.closeWindowToTray}
          onCheckedChange={(checked) => updateSettings({ closeWindowToTray: Boolean(checked) })}
          aria-label={t("Keep running in the tray when the window closes")}
        />
      }
    />
  );
}

export function SendShortcutRow() {
  // oxlint-disable-next-line t3code/no-untranslated-text -- keyboard key names
  const modifierLabel = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  const sendShortcutOptions = [
    { value: "enter", label: t("Enter") },
    {
      value: "mod-enter-multiline",
      label: t("{modifier} + Enter for multiline prompts", { modifier: modifierLabel }),
    },
    { value: "mod-enter", label: t("{modifier} + Enter always", { modifier: modifierLabel }) },
  ] as const;
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("send-shortcut")}
      description={t("Choose when Enter sends a prompt or inserts a new line")}
      resetAction={
        settings.sendShortcut !== DEFAULT_UNIFIED_SETTINGS.sendShortcut ? (
          <SettingResetButton
            label={t("send shortcut")}
            onClick={() => updateSettings({ sendShortcut: DEFAULT_UNIFIED_SETTINGS.sendShortcut })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.sendShortcut}
          onValueChange={(value) => {
            const option = sendShortcutOptions.find((option) => option.value === value);
            if (option) updateSettings({ sendShortcut: option.value });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto min-w-0 max-w-full"
            aria-label={t("Send shortcut")}
          >
            <SelectValue>
              {sendShortcutOptions.find((option) => option.value === settings.sendShortcut)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {sendShortcutOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                <span className="flex items-center justify-between gap-4">
                  {option.label}
                  {settings.sendShortcut === option.value && <CheckIcon aria-hidden="true" />}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const FOLD_FINISHED_WORK_OPTIONS = ["always", "older", "never"] as const;

const FOLD_FINISHED_WORK_LABEL = {
  always: msg("Always"),
  older: msg("Older turns"),
  never: msg("Never"),
} as const;

const FOLLOW_UP_BEHAVIOR_LABEL = {
  steer: msg("Steer"),
  queue: msg("Queue"),
  restart: msg("Stop and send"),
} as const;

const FOLLOW_UP_ALTERNATE_LABEL = {
  steer: msg("steer"),
  queue: msg("queue"),
  restart: msg("stop and send"),
} as const;

export function ChatSettingsPanel() {
  // oxlint-disable-next-line t3code/no-untranslated-text -- keyboard key names
  const modifierLabel = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const followUpAlternateLabel = t(
    FOLLOW_UP_ALTERNATE_LABEL[alternateComposerDispatchAction(settings.followUpBehavior)],
  );

  return (
    <SettingsPageContainer>
      <SettingsSection id="composer" title={t("Composer")}>
        <SettingsRow
          {...searchableSetting("composer-rich-text")}
          description={t("Show formatted Markdown as you type.")}
          resetAction={
            settings.composerRichTextEnabled !==
            DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled ? (
              <SettingResetButton
                label={t("rich text composer")}
                onClick={() =>
                  updateSettings({
                    composerRichTextEnabled: DEFAULT_UNIFIED_SETTINGS.composerRichTextEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.composerRichTextEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ composerRichTextEnabled: Boolean(checked) })
              }
              aria-label={t("Rich text composer")}
            />
          }
        />
        <SettingScope setting="skill-availability">
          {({ settings, updateSettings }) => (
            <SettingsRow
              {...searchableSetting("skill-availability")}
              serverScoped
              settingKeys={["skillAvailability"]}
              description={t(
                "Share skills from enabled providers on this environment. Skills requiring tools the selected model cannot use may not work.",
              )}
              resetAction={
                settings.skillAvailability !== DEFAULT_UNIFIED_SETTINGS.skillAvailability ? (
                  <SettingResetButton
                    label={t("skill availability")}
                    onClick={() =>
                      updateSettings({
                        skillAvailability: DEFAULT_UNIFIED_SETTINGS.skillAvailability,
                      })
                    }
                  />
                ) : null
              }
              control={
                <Select
                  value={settings.skillAvailability}
                  onValueChange={(value) => {
                    if (value === "provider" || value === "shared") {
                      updateSettings({ skillAvailability: value });
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full sm:w-48"
                    aria-label={t("Skill availability")}
                  >
                    <SelectValue>
                      {settings.skillAvailability === "shared"
                        ? t("Shared across models")
                        : t("By provider")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="provider">{t("By provider")}</SelectItem>
                    <SelectItem value="shared">{t("Shared across models")}</SelectItem>
                  </SelectPopup>
                </Select>
              }
            />
          )}
        </SettingScope>
        <AdvancedSettings targetIds={[searchableSetting("skills-in-slash-menu").id]}>
          <SettingsRow
            {...searchableSetting("skills-in-slash-menu")}
            description={t(
              "Also include skills in the / command menu. Skills always appear when you type $.",
            )}
            resetAction={
              settings.showSkillsInSlashMenu !== DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu ? (
                <SettingResetButton
                  label={t("skills in slash menu")}
                  onClick={() =>
                    updateSettings({
                      showSkillsInSlashMenu: DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.showSkillsInSlashMenu}
                onCheckedChange={(checked) =>
                  updateSettings({ showSkillsInSlashMenu: Boolean(checked) })
                }
                aria-label={t("Show skills in slash menu")}
              />
            }
          />
        </AdvancedSettings>
        <SettingScope setting="prompt-suggestions-beta">
          <PromptSuggestionsRow />
        </SettingScope>
      </SettingsSection>

      <SettingsSection id="messages" title={t("Messages")}>
        <SettingsRow
          {...searchableSetting("math-rendering")}
          description={t(
            "Typeset LaTeX math, such as $x^2$ or \\[x^2\\], in messages and Markdown previews. The composer keeps TeX source editable.",
          )}
          resetAction={
            settings.mathRenderingEnabled !== DEFAULT_UNIFIED_SETTINGS.mathRenderingEnabled ? (
              <SettingResetButton
                label={t("math rendering")}
                onClick={() =>
                  updateSettings({
                    mathRenderingEnabled: DEFAULT_UNIFIED_SETTINGS.mathRenderingEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.mathRenderingEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ mathRenderingEnabled: Boolean(checked) })
              }
              aria-label={t("Render math")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("fold-finished-work")}
          description={t(
            "Hide a finished turn's tool rows under one summary row. The turn still running never folds.",
          )}
          resetAction={
            settings.foldFinishedWork !== DEFAULT_UNIFIED_SETTINGS.foldFinishedWork ? (
              <SettingResetButton
                label={t("fold finished work")}
                onClick={() =>
                  updateSettings({ foldFinishedWork: DEFAULT_UNIFIED_SETTINGS.foldFinishedWork })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.foldFinishedWork}
              onValueChange={(value) => {
                if (value === "always" || value === "older" || value === "never") {
                  updateSettings({ foldFinishedWork: value });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto min-w-0"
                aria-label={t("Fold finished work")}
              >
                <SelectValue>{t(FOLD_FINISHED_WORK_LABEL[settings.foldFinishedWork])}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {FOLD_FINISHED_WORK_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {t(FOLD_FINISHED_WORK_LABEL[option])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="thread-details" title={t("Thread")}>
        <ThreadDetailsItemsRow />
        <AgentActionsSettings />
      </SettingsSection>

      <SettingsSection id="follow-ups" title={t("Follow-ups")}>
        <SettingsRow
          {...searchableSetting("follow-up-behavior")}
          description={t(
            "What a message you send while the agent works does: steer the turn, queue until it ends, or stop and send.",
          )}
          status={
            settings.sendShortcut === "mod-enter-multiline"
              ? t(
                  "Press {modifier} + Enter for single-line prompts or {modifier} + Shift + Enter for multiline prompts to {alternate} instead for one message.",
                  { modifier: modifierLabel, alternate: followUpAlternateLabel },
                )
              : settings.sendShortcut === "mod-enter"
                ? t("Press {modifier} + Shift + Enter to {alternate} instead for one message.", {
                    modifier: modifierLabel,
                    alternate: followUpAlternateLabel,
                  })
                : t("Press {modifier} + Enter to {alternate} instead for one message.", {
                    modifier: modifierLabel,
                    alternate: followUpAlternateLabel,
                  })
          }
          resetAction={
            settings.followUpBehavior !== DEFAULT_UNIFIED_SETTINGS.followUpBehavior ? (
              <SettingResetButton
                label={t("follow-up behavior")}
                onClick={() =>
                  updateSettings({
                    followUpBehavior: DEFAULT_UNIFIED_SETTINGS.followUpBehavior,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.followUpBehavior}
              onValueChange={(value) => {
                if (value === "queue" || value === "steer" || value === "restart") {
                  updateSettings({ followUpBehavior: value });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto min-w-0"
                aria-label={t("Follow-up behavior")}
              >
                <SelectValue>{t(FOLLOW_UP_BEHAVIOR_LABEL[settings.followUpBehavior])}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {ACTIVE_TURN_COMPOSER_ACTIONS.map((action) => (
                  <SelectItem key={action} value={action}>
                    {t(FOLLOW_UP_BEHAVIOR_LABEL[action])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <DiffsSettingsSections />

      <SettingsSection id="side-threads" title={t("Subagents and side chats")}>
        <SettingsRow
          {...searchableSetting("side-thread-open-target")}
          description={
            settings.sideThreadOpenTarget === "panel"
              ? t(
                  "Where a click opens a subagent, a side chat, or a thread on a linked environment. {modifier}-click or middle-click opens it in the main view instead.",
                  { modifier: modifierLabel },
                )
              : t(
                  "Where a click opens a subagent, a side chat, or a thread on a linked environment. {modifier}-click or middle-click opens it in the side panel instead.",
                  { modifier: modifierLabel },
                )
          }
          resetAction={
            settings.sideThreadOpenTarget !== DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget ? (
              <SettingResetButton
                label={t("where subagents and side chats open")}
                onClick={() =>
                  updateSettings({
                    sideThreadOpenTarget: DEFAULT_UNIFIED_SETTINGS.sideThreadOpenTarget,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.sideThreadOpenTarget}
              onValueChange={(value) => {
                if (value === "panel" || value === "main") {
                  updateSettings({ sideThreadOpenTarget: value });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto min-w-0"
                aria-label={t("Open subagents and side chats in")}
              >
                <SelectValue>
                  {settings.sideThreadOpenTarget === "panel" ? t("Side panel") : t("Main view")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="panel">{t("Side panel")}</SelectItem>
                <SelectItem value="main">{t("Main view")}</SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="activity" title={t("Activity")}>
        <ToolCallVisibilityRow />
      </SettingsSection>

      <SettingsSection id="screen-reader" title={t("Screen reader")}>
        <ScreenReaderAnnouncementsRow />
        <ScreenReaderWindowTitleRow />
      </SettingsSection>

      {/* Window capture runs in the desktop app only. */}
      {isElectron ? <SnapShotSettings /> : null}
    </SettingsPageContainer>
  );
}

const TOOL_CALL_VISIBILITY_LABELS: Record<ToolCallVisibility, Message> = {
  showAll: msg("Show all"),
  hideSuccessful: msg("Hide successful"),
  hideAll: msg("Hide all"),
  zen: msg("Zen"),
};

const isToolCallVisibility = Schema.is(ToolCallVisibility);

function ToolCallVisibilityRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("tool-call-visibility")}
      description={t(
        "Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show.",
      )}
      resetAction={
        settings.toolCallVisibility !== DEFAULT_UNIFIED_SETTINGS.toolCallVisibility ? (
          <SettingResetButton
            label={t("tool calls in chat")}
            onClick={() =>
              updateSettings({ toolCallVisibility: DEFAULT_UNIFIED_SETTINGS.toolCallVisibility })
            }
          />
        ) : null
      }
      control={
        <Select
          value={settings.toolCallVisibility}
          onValueChange={(value) => {
            if (isToolCallVisibility(value)) updateSettings({ toolCallVisibility: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={t("Tool calls in chat")}>
            <SelectValue>{t(TOOL_CALL_VISIBILITY_LABELS[settings.toolCallVisibility])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {ToolCallVisibility.literals.map((value) => (
              <SelectItem key={value} value={value}>
                {t(TOOL_CALL_VISIBILITY_LABELS[value])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const SCREEN_READER_ANNOUNCEMENTS_LABELS: Record<ScreenReaderAnnouncements, Message> = {
  status: msg("Status only"),
  messages: msg("Status and messages"),
  everything: msg("Everything"),
};

const isScreenReaderAnnouncements = Schema.is(ScreenReaderAnnouncements);

function ScreenReaderAnnouncementsRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("screen-reader-announcements")}
      description={t(
        "What a screen reader hears from the open thread: a turn starting, needing you, and ending. Status and messages adds what the agent writes before its last message. Everything adds each step.",
      )}
      resetAction={
        settings.screenReaderAnnouncements !==
        DEFAULT_UNIFIED_SETTINGS.screenReaderAnnouncements ? (
          <SettingResetButton
            label={t("screen reader announcements")}
            onClick={() =>
              updateSettings({
                screenReaderAnnouncements: DEFAULT_UNIFIED_SETTINGS.screenReaderAnnouncements,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={settings.screenReaderAnnouncements}
          onValueChange={(value) => {
            if (isScreenReaderAnnouncements(value)) {
              updateSettings({ screenReaderAnnouncements: value });
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-48"
            aria-label={t("Screen reader announcements")}
          >
            <SelectValue>
              {t(SCREEN_READER_ANNOUNCEMENTS_LABELS[settings.screenReaderAnnouncements])}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {ScreenReaderAnnouncements.literals.map((value) => (
              <SelectItem key={value} value={value}>
                {t(SCREEN_READER_ANNOUNCEMENTS_LABELS[value])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function ScreenReaderWindowTitleRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("screen-reader-window-title")}
      description={t(
        "Start the window title with the thread's status, like Needs approval, and its name, so screen readers read them first when you switch apps. Taskbars, shared screens, and time trackers see it too.",
      )}
      resetAction={
        settings.screenReaderWindowTitle !== DEFAULT_UNIFIED_SETTINGS.screenReaderWindowTitle ? (
          <SettingResetButton
            label={t("screen reader window title")}
            onClick={() =>
              updateSettings({
                screenReaderWindowTitle: DEFAULT_UNIFIED_SETTINGS.screenReaderWindowTitle,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.screenReaderWindowTitle}
          onCheckedChange={(checked) => updateSettings({ screenReaderWindowTitle: checked })}
          aria-label={t("Screen reader window title")}
        />
      }
    />
  );
}

function DiffColorsSettingsRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("diff-color-scheme")}
      description={t("Choose colors for additions and deletions, including change counts.")}
      resetAction={
        settings.diffColorScheme !== DEFAULT_UNIFIED_SETTINGS.diffColorScheme ? (
          <SettingResetButton
            label={t("diff colors")}
            onClick={() =>
              updateSettings({ diffColorScheme: DEFAULT_UNIFIED_SETTINGS.diffColorScheme })
            }
          />
        ) : null
      }
      control={
        <div className="w-full sm:w-40">
          <Select
            value={settings.diffColorScheme}
            onValueChange={(value) => {
              if (value === "red-green" || value === "blue-orange")
                updateSettings({ diffColorScheme: value });
            }}
          >
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={t("Diff colors")}>
              <span
                aria-hidden="true"
                className={
                  settings.diffColorScheme === "blue-orange"
                    ? "flex shrink-0 flex-row-reverse gap-1"
                    : "flex shrink-0 gap-1"
                }
              >
                <span className="size-2 rounded-full bg-diff-deletion" />
                <span className="size-2 rounded-full bg-diff-addition" />
              </span>
              <SelectValue>
                {settings.diffColorScheme === "blue-orange" ? t("Blue & orange") : t("Red & green")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="red-green">{t("Red & green (default)")}</SelectItem>
              <SelectItem value="blue-orange">{t("Blue & orange")}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
      }
    />
  );
}

function DiffsSettingsSections() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <>
      <SettingsSection id="diffs" title={t("Diffs")}>
        <DiffColorsSettingsRow />
        <SettingsRow
          {...searchableSetting("diff-layout")}
          description={t(
            "Switch between stacked and split views with the layout toggle in the diff panel toolbar.",
          )}
        />
        <SettingsRow
          {...searchableSetting("hide-whitespace-changes")}
          description={t("Set whether the diff panel ignores whitespace-only edits by default.")}
          resetAction={
            settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace ? (
              <SettingResetButton
                label={t("diff whitespace changes")}
                onClick={() =>
                  updateSettings({
                    diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.diffIgnoreWhitespace}
              onCheckedChange={(checked) =>
                updateSettings({ diffIgnoreWhitespace: Boolean(checked) })
              }
              aria-label={t("Hide whitespace changes by default")}
            />
          }
        />
        <SettingsRow
          {...searchableSetting("default-diff-file-state")}
          description={t(
            "Start with files expanded or collapsed when opening diffs or a pull request's Code tab.",
          )}
          resetAction={
            settings.diffFilesCollapsed !== DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed ? (
              <SettingResetButton
                label={t("default diff file state")}
                onClick={() =>
                  updateSettings({
                    diffFilesCollapsed: DEFAULT_UNIFIED_SETTINGS.diffFilesCollapsed,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={settings.diffFilesCollapsed ? "collapsed" : "expanded"}
              onValueChange={(value) => {
                if (value === "expanded" || value === "collapsed") {
                  updateSettings({ diffFilesCollapsed: value === "collapsed" });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-40"
                aria-label={t("Default diff file state")}
              >
                <SelectValue>
                  {settings.diffFilesCollapsed ? t("Collapsed") : t("Expanded")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="expanded">
                  {t("Expanded")}
                </SelectItem>
                <SelectItem hideIndicator value="collapsed">
                  {t("Collapsed")}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="pull-requests" title={t("Pull requests")}>
        <SettingsRow
          {...searchableSetting("proactive-panels")}
          description={t(
            "Open linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines.",
          )}
          resetAction={
            settings.proactivePanelsEnabled !== DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled ? (
              <SettingResetButton
                label={t("proactive panels")}
                onClick={() =>
                  updateSettings({
                    proactivePanelsEnabled: DEFAULT_UNIFIED_SETTINGS.proactivePanelsEnabled,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={settings.proactivePanelsEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ proactivePanelsEnabled: Boolean(checked) })
              }
              aria-label={t("Open pull requests and changes panels proactively")}
            />
          }
        />
      </SettingsSection>
    </>
  );
}

function CompactIdleThreadsRow() {
  return (
    <SettingScope setting="compact-idle-threads">
      <ScopedCompactIdleThreadsRow />
    </SettingScope>
  );
}

function ScopedCompactIdleThreadsRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const idleCompaction = scopedIdleCompaction(targets.length > 0 ? targets : [{ settings }]);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["idleCompaction", "compactIdleThreads"]}
      mixed={idleCompaction.mixed}
      {...searchableSetting("compact-idle-threads")}
      description={t(
        "When to compact an idle Claude thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Each Claude provider can override this.",
      )}
      resetAction={
        globalIdleCompaction(settings) !== globalIdleCompaction(DEFAULT_UNIFIED_SETTINGS) ? (
          <SettingResetButton
            label={t("compact idle threads")}
            onClick={() =>
              updateSettings({ idleCompaction: globalIdleCompaction(DEFAULT_UNIFIED_SETTINGS) })
            }
          />
        ) : null
      }
      control={
        <Select
          value={idleCompaction.mixed ? null : globalIdleCompaction(settings)}
          onValueChange={(value) => {
            const mode = IDLE_COMPACTION_MODES.find((candidate) => candidate.value === value);
            if (mode) updateSettings({ idleCompaction: mode.value });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-56"
            aria-label={t("Compact idle threads")}
          >
            <SelectValue>
              {(value: string | null) => {
                if (value === null) return t("Mixed");
                const mode = IDLE_COMPACTION_MODES.find((candidate) => candidate.value === value);
                return mode ? idleCompactionModeLabel(mode.value) : undefined;
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {IDLE_COMPACTION_MODES.map((mode) => (
              <SelectItem
                hideIndicator
                key={mode.value}
                value={mode.value}
                // A server from before modes has only the on/off switch, so it cannot store "Never".
                disabled={mode.value === "off" && !idleCompaction.neverAvailable}
              >
                {idleCompactionModeLabel(mode.value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function ScheduledTaskPlacementRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("scheduled-task-default-placement")}
      serverScoped
      settingKeys={["scheduledTaskDefaultPlacement"]}
      description={t("Where new scheduled tasks appear. Change a task's place from its menu.")}
      resetAction={
        settings.scheduledTaskDefaultPlacement !==
        DEFAULT_UNIFIED_SETTINGS.scheduledTaskDefaultPlacement ? (
          <SettingResetButton
            label={t("new scheduled task placement")}
            onClick={() =>
              updateSettings({
                scheduledTaskDefaultPlacement:
                  DEFAULT_UNIFIED_SETTINGS.scheduledTaskDefaultPlacement,
              })
            }
          />
        ) : null
      }
      control={<ScheduledTaskPlacementSelect />}
    />
  );
}

function ScheduledTaskPlacementSelect() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["scheduledTaskDefaultPlacement"]);
  return (
    <Select
      value={mixed ? null : settings.scheduledTaskDefaultPlacement}
      onValueChange={(value) => {
        const option = scheduledTaskPlacementOptions().find(
          (candidate) => candidate.value === value,
        );
        if (option) updateSettings({ scheduledTaskDefaultPlacement: option.value });
      }}
    >
      <SelectTrigger
        size="sm"
        className="w-full sm:w-auto sm:min-w-44 sm:max-w-full"
        aria-label={t("Show new scheduled tasks in")}
      >
        <SelectValue>
          {(value: string | null) =>
            value === null
              ? t("Mixed")
              : scheduledTaskPlacementOptions().find((option) => option.value === value)?.label
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {scheduledTaskPlacementOptions().map((option) => (
          <SelectItem hideIndicator key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function ThreadsSettingsPanel() {
  const { connectedEnvironments, scope } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const hasServerTargets = connectedEnvironments.length > 0;

  return (
    <SettingsPageContainer>
      <ProjectDefaultsSettings category="general" />
      {!isProjectScope ? (
        <SettingsSection id="snooze" title={t("Snooze")}>
          <SnoozePresetsRow />
        </SettingsSection>
      ) : null}

      <SettingsSection id="recovery" title={t("Recovery")}>
        <UsageLimitRecoverySettings />
        <UsageResetRedeemerSettings />
        <SettingScope setting="retry-threads-after-network-errors">
          {({ settings, updateSettings }) => (
            <SettingsRow
              {...searchableSetting("retry-threads-after-network-errors")}
              serverScoped
              settingKeys={["retryThreadsAfterNetworkErrors"]}
              description={t(
                "Automatically resume threads stopped by a lost internet connection or an overloaded provider once it is back.",
              )}
              control={
                <ScopedSwitch
                  settingKeys={["retryThreadsAfterNetworkErrors"]}
                  checked={settings.retryThreadsAfterNetworkErrors}
                  onCheckedChange={(checked) =>
                    updateSettings({ retryThreadsAfterNetworkErrors: Boolean(checked) })
                  }
                  aria-label={t("Retry threads after network errors")}
                />
              }
            />
          )}
        </SettingScope>
        <SettingScope setting="continue-threads-after-server-update">
          {({ settings, updateSettings, connectedEnvironments }) => (
            <SettingsRow
              {...searchableSetting("continue-threads-after-server-update")}
              serverScoped
              settingKeys={["continueThreadsAfterServerUpdate"]}
              description={t(
                "Automatically resume interrupted threads after an update, crash, or machine restart on the selected environments.",
              )}
              status={
                connectedEnvironments.length === 0
                  ? t("All selected connected environments must support restart continuation.")
                  : undefined
              }
              resetAction={
                connectedEnvironments.length > 0 &&
                settings.continueThreadsAfterServerUpdate !==
                  DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate ? (
                  <SettingResetButton
                    label={t("continue threads after restarts")}
                    onClick={() =>
                      updateSettings({
                        continueThreadsAfterServerUpdate:
                          DEFAULT_UNIFIED_SETTINGS.continueThreadsAfterServerUpdate,
                      })
                    }
                  />
                ) : null
              }
              control={
                <ScopedSwitch
                  settingKeys={["continueThreadsAfterServerUpdate"]}
                  checked={settings.continueThreadsAfterServerUpdate}
                  disabled={connectedEnvironments.length === 0}
                  onCheckedChange={(checked) =>
                    updateSettings({ continueThreadsAfterServerUpdate: Boolean(checked) })
                  }
                  aria-label={t("Continue threads after restarts")}
                />
              }
            />
          )}
        </SettingScope>
      </SettingsSection>

      {hasServerTargets ? (
        <SettingsSection id="auto-settle" title={t("Auto-settle")}>
          <SettingScope setting="auto-settle-scheduled-threads">
            {({ settings, updateSettings }) => (
              <SettingsRow
                serverScoped
                settingKeys={["sidebarAutoSettleScheduledThreads"]}
                {...searchableSetting("auto-settle-scheduled-threads")}
                description={t(
                  "Settle threads a scheduled task or another chat started once they finish cleanly with nothing pending. Writing in one keeps it active.",
                )}
                resetAction={
                  settings.sidebarAutoSettleScheduledThreads !==
                  DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleScheduledThreads ? (
                    <SettingResetButton
                      label={t("Auto-settle finished threads an agent started")}
                      onClick={() =>
                        updateSettings({
                          sidebarAutoSettleScheduledThreads:
                            DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleScheduledThreads,
                        })
                      }
                    />
                  ) : null
                }
                control={
                  <ScopedSwitch
                    settingKeys={["sidebarAutoSettleScheduledThreads"]}
                    checked={settings.sidebarAutoSettleScheduledThreads}
                    onCheckedChange={(checked) =>
                      updateSettings({ sidebarAutoSettleScheduledThreads: Boolean(checked) })
                    }
                    aria-label={t("Auto-settle finished threads an agent started")}
                  />
                }
              />
            )}
          </SettingScope>
          <SettingScope setting="auto-settle-merged-threads">
            {({ settings, updateSettings }) => (
              <SettingsRow
                serverScoped
                settingKeys={["sidebarAutoSettleOnMerge"]}
                {...searchableSetting("auto-settle-merged-threads")}
                description={t(
                  "Settle a thread when its pull request merges. Closed pull requests still settle automatically.",
                )}
                resetAction={
                  settings.sidebarAutoSettleOnMerge !==
                  DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge ? (
                    <SettingResetButton
                      label={t("auto-settle on merge")}
                      onClick={() =>
                        updateSettings({
                          sidebarAutoSettleOnMerge:
                            DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleOnMerge,
                        })
                      }
                    />
                  ) : null
                }
                control={
                  <ScopedSwitch
                    settingKeys={["sidebarAutoSettleOnMerge"]}
                    checked={settings.sidebarAutoSettleOnMerge}
                    onCheckedChange={(checked) =>
                      updateSettings({ sidebarAutoSettleOnMerge: Boolean(checked) })
                    }
                    aria-label={t("Auto-settle merged threads")}
                  />
                }
              />
            )}
          </SettingScope>

          <SettingScope setting="auto-settle-inactive-threads">
            {({ settings, updateSettings, connectedEnvironments }) => (
              <>
                <SettingsRow
                  serverScoped
                  settingKeys={["sidebarAutoSettleAfterDays"]}
                  {...searchableSetting("auto-settle-inactive-threads")}
                  description={t(
                    "Sidebar threads with no activity for this long settle automatically.",
                  )}
                  resetAction={
                    settings.sidebarAutoSettleAfterDays !==
                    DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays ? (
                      <SettingResetButton
                        label={t("auto-settle")}
                        onClick={() =>
                          updateSettings({
                            sidebarAutoSettleAfterDays:
                              DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleAfterDays,
                          })
                        }
                      />
                    ) : null
                  }
                  control={
                    <ScopedSwitch
                      settingKeys={["sidebarAutoSettleAfterDays"]}
                      checked={settings.sidebarAutoSettleAfterDays !== null}
                      onCheckedChange={(checked) =>
                        updateSettings({
                          sidebarAutoSettleAfterDays: checked ? AUTO_SETTLE_DEFAULT_DAYS : null,
                        })
                      }
                      aria-label={t("Auto-settle inactive threads")}
                    />
                  }
                />
                {settings.sidebarAutoSettleAfterDays !== null ? (
                  <SettingsRow
                    serverScoped
                    settingKeys={["sidebarAutoSettleAfterDays"]}
                    title={searchableSetting("days-before-auto-settle").title}
                    description={t("Any new activity un-settles a thread automatically.")}
                    control={
                      <AutoSettleDaysInput
                        value={settings.sidebarAutoSettleAfterDays}
                        onCommit={(days, options) =>
                          updateSettings({ sidebarAutoSettleAfterDays: days }, options)
                        }
                      />
                    }
                  />
                ) : null}
                {settings.sidebarAutoSettleAfterDays !== null &&
                connectedEnvironments.every(
                  (target) =>
                    target.serverConfig?.environment.capabilities.threadAutoSettlementScope ===
                    true,
                ) ? (
                  <SettingsRow
                    serverScoped
                    settingKeys={["sidebarAutoSettleKeepPullRequests"]}
                    title={t("Keep threads with a PR")}
                    description={t(
                      "Inactivity does not settle threads with a pull request. Merge and close still do.",
                    )}
                    control={
                      <ScopedSwitch
                        settingKeys={["sidebarAutoSettleKeepPullRequests"]}
                        checked={settings.sidebarAutoSettleKeepPullRequests}
                        onCheckedChange={(checked) =>
                          updateSettings({ sidebarAutoSettleKeepPullRequests: checked })
                        }
                        aria-label={t("Keep threads with a PR")}
                      />
                    }
                  />
                ) : null}
              </>
            )}
          </SettingScope>
          <SettingScope setting="auto-settle-idle-landed-threads">
            {({ settings, updateSettings }) => (
              <SettingsRow
                serverScoped
                settingKeys={["sidebarAutoSettleIdleLandedHours"]}
                {...searchableSetting("auto-settle-idle-landed-threads")}
                description={t(
                  "A finished thread in a worktree settles once it has been idle this long and its work is on the default branch or it has no changes. Threads with unmerged work stay.",
                )}
                resetAction={
                  settings.sidebarAutoSettleIdleLandedHours !==
                  DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleIdleLandedHours ? (
                    <SettingResetButton
                      label={t("idle auto-settle")}
                      onClick={() =>
                        updateSettings({
                          sidebarAutoSettleIdleLandedHours:
                            DEFAULT_UNIFIED_SETTINGS.sidebarAutoSettleIdleLandedHours,
                        })
                      }
                    />
                  ) : null
                }
                control={
                  <Select
                    value={String(settings.sidebarAutoSettleIdleLandedHours ?? "off")}
                    onValueChange={(value) =>
                      updateSettings({
                        sidebarAutoSettleIdleLandedHours: value === "off" ? null : Number(value),
                      })
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full sm:w-36"
                      aria-label={t("Hours idle before auto-settle")}
                    >
                      <SelectValue>
                        {settings.sidebarAutoSettleIdleLandedHours === null
                          ? t("Off")
                          : tn(
                              settings.sidebarAutoSettleIdleLandedHours,
                              "{count} hour",
                              "{count} hours",
                            )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem hideIndicator value="off">
                        {t("Off")}
                      </SelectItem>
                      {IDLE_LANDED_HOUR_CHOICES.map((hours) => (
                        <SelectItem hideIndicator key={hours} value={String(hours)}>
                          {tn(hours, "{count} hour", "{count} hours")}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
            )}
          </SettingScope>
          {/* Servers that check worktrees for unmerged work are the ones that read this setting. */}
          <SettingScope setting="auto-settle-opens-pull-requests" requires={UNMERGED_WORK}>
            {({ settings, updateSettings, connectedEnvironments }) =>
              connectedEnvironments.length > 0 &&
              connectedEnvironments.every((target) =>
                supportsCapabilities(target, UNMERGED_WORK),
              ) ? (
                <SettingsRow
                  serverScoped
                  settingKeys={["sidebarAutoSettleOpensPullRequests"]}
                  {...searchableSetting("auto-settle-opens-pull-requests")}
                  description={t(
                    "Before a thread you wrote in settles on its own, commit its worktree's unmerged changes and open a pull request. A thread you never wrote in, such as a scheduled run or a subagent, stays active instead. Off keeps every such thread active.",
                  )}
                  control={
                    <ScopedSwitch
                      settingKeys={["sidebarAutoSettleOpensPullRequests"]}
                      // Nothing settles on its own here, so there is nothing to open a PR before.
                      disabled={
                        settings.sidebarAutoSettleAfterDays === null &&
                        !settings.sidebarAutoSettleOnMerge &&
                        !settings.sidebarAutoSettleScheduledThreads
                      }
                      checked={settings.sidebarAutoSettleOpensPullRequests}
                      onCheckedChange={(checked) =>
                        updateSettings({ sidebarAutoSettleOpensPullRequests: checked })
                      }
                      aria-label={t("Open a PR for unmerged work")}
                    />
                  }
                />
              ) : null
            }
          </SettingScope>
        </SettingsSection>
      ) : null}

      <SettingsSection id="thread-behavior" title={t("Behavior")}>
        <CompactIdleThreadsRow />
        <SettingScope setting="stalled-threads">
          {({ settings, updateSettings }) => (
            <>
              <SettingsRow
                serverScoped
                settingKeys={["stalledThreadAfterMinutes"]}
                {...searchableSetting("stalled-threads")}
                description={t(
                  "Mark a working thread Stalled when its agent sends nothing for this long. Stalled threads you started appear in Needs you.",
                )}
                resetAction={
                  settings.stalledThreadAfterMinutes !==
                  DEFAULT_UNIFIED_SETTINGS.stalledThreadAfterMinutes ? (
                    <SettingResetButton
                      label={t("stalled threads")}
                      onClick={() =>
                        updateSettings({
                          stalledThreadAfterMinutes:
                            DEFAULT_UNIFIED_SETTINGS.stalledThreadAfterMinutes,
                        })
                      }
                    />
                  ) : null
                }
                control={
                  <ScopedSwitch
                    settingKeys={["stalledThreadAfterMinutes"]}
                    checked={settings.stalledThreadAfterMinutes !== null}
                    onCheckedChange={(checked) =>
                      updateSettings({
                        stalledThreadAfterMinutes: checked ? STALLED_THREAD_DEFAULT_MINUTES : null,
                      })
                    }
                    aria-label={t("Mark stalled threads")}
                  />
                }
              />
              {settings.stalledThreadAfterMinutes !== null ? (
                <SettingsRow
                  serverScoped
                  settingKeys={["stalledThreadAfterMinutes"]}
                  title={searchableSetting("minutes-before-stalled").title}
                  description={t("The next event from the agent clears the Stalled state.")}
                  control={
                    <WholeNumberInput
                      value={settings.stalledThreadAfterMinutes}
                      min={MIN_STALLED_THREAD_AFTER_MINUTES}
                      max={MAX_STALLED_THREAD_AFTER_MINUTES}
                      label={t("Minutes without events before Stalled")}
                      onCommit={(minutes) => updateSettings({ stalledThreadAfterMinutes: minutes })}
                    />
                  }
                />
              ) : null}
            </>
          )}
        </SettingScope>
        <SettingScope setting="park-idle-threads">
          {({ settings, updateSettings }) => (
            <>
              <SettingsRow
                serverScoped
                settingKeys={["sidebarAutoParkIdleHours"]}
                {...searchableSetting("park-idle-threads")}
                description={t(
                  "A thread in a worktree that is left open and idle is settled as parked once a remote holds its commits, so it stops holding a repository slot. Its folder and files stay as they are. Unsettle it to continue.",
                )}
                resetAction={
                  settings.sidebarAutoParkIdleHours !==
                  DEFAULT_UNIFIED_SETTINGS.sidebarAutoParkIdleHours ? (
                    <SettingResetButton
                      label={t("parking")}
                      onClick={() =>
                        updateSettings({
                          sidebarAutoParkIdleHours:
                            DEFAULT_UNIFIED_SETTINGS.sidebarAutoParkIdleHours,
                        })
                      }
                    />
                  ) : null
                }
                control={
                  <ScopedSwitch
                    settingKeys={["sidebarAutoParkIdleHours"]}
                    checked={settings.sidebarAutoParkIdleHours !== null}
                    onCheckedChange={(checked) =>
                      updateSettings({
                        sidebarAutoParkIdleHours: checked ? PARK_IDLE_DEFAULT_HOURS : null,
                      })
                    }
                    aria-label={t("Park idle worktree threads")}
                  />
                }
              />
              {settings.sidebarAutoParkIdleHours !== null ? (
                <SettingsRow
                  serverScoped
                  settingKeys={["sidebarAutoParkIdleHours"]}
                  title={searchableSetting("park-idle-thread-hours").title}
                  description={t(
                    "Threads with a running turn, scheduled work, an open command, a pending result or a shared worktree never park.",
                  )}
                  control={
                    <WholeNumberInput
                      value={settings.sidebarAutoParkIdleHours}
                      min={MIN_SIDEBAR_AUTO_PARK_IDLE_HOURS}
                      max={MAX_SIDEBAR_AUTO_PARK_IDLE_HOURS}
                      label={t("Hours idle before parking")}
                      onCommit={(hours) => updateSettings({ sidebarAutoParkIdleHours: hours })}
                    />
                  }
                />
              ) : null}
            </>
          )}
        </SettingScope>
        <SettingScope setting="response-streaming">
          {({ settings, updateSettings, mixed }) => (
            <SettingsRow
              serverScoped
              settingKeys={["responseStreamingMode"]}
              {...searchableSetting("response-streaming")}
              description={
                mixed(["responseStreamingMode"])
                  ? t("The selected targets use different streaming modes.")
                  : t(RESPONSE_STREAMING_MODE_DESCRIPTIONS[settings.responseStreamingMode])
              }
              resetAction={
                settings.responseStreamingMode !==
                DEFAULT_UNIFIED_SETTINGS.responseStreamingMode ? (
                  <SettingResetButton
                    label={t("response streaming")}
                    onClick={() =>
                      updateSettings({
                        responseStreamingMode: DEFAULT_UNIFIED_SETTINGS.responseStreamingMode,
                      })
                    }
                  />
                ) : null
              }
              control={
                <Select
                  value={mixed(["responseStreamingMode"]) ? null : settings.responseStreamingMode}
                  onValueChange={(value) => {
                    if (value === "turn" || value === "paragraph") {
                      updateSettings({ responseStreamingMode: value });
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full sm:w-56"
                    aria-label={t("Response streaming")}
                  >
                    <SelectValue>
                      {(value: ResponseStreamingMode | null) =>
                        value === null ? t("Mixed") : t(RESPONSE_STREAMING_MODE_LABELS[value])
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem hideIndicator value="turn">
                      {t(RESPONSE_STREAMING_MODE_LABELS.turn)}
                    </SelectItem>
                    <SelectItem hideIndicator value="paragraph">
                      {t(RESPONSE_STREAMING_MODE_LABELS.paragraph)}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              }
            />
          )}
        </SettingScope>
        <SettingsRow
          {...searchableSetting("archive")}
          description={t("Threads you archived, with restore and delete.")}
          control={
            <Button render={<Link to="/archived" />} size="sm" variant="outline">
              {t("View archived")}
            </Button>
          }
        />
      </SettingsSection>
      {!isProjectScope ? <ThreadPageTokenSettings /> : null}
    </SettingsPageContainer>
  );
}

/** Where Add Project starts and how clones are laid out, at the top of the Projects page. */
export function NewProjectsSettingsSection() {
  return (
    <SettingScope setting="add-project-starts-in">
      <NewProjectsSettings />
    </SettingScope>
  );
}

function NewProjectsSettings() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedAddProjectBaseDirectory = useScopedSettingsMixed(["addProjectBaseDirectory"]);
  return (
    <SettingsSection id="new-projects" title={t("New projects")}>
      <SettingsRow
        serverScoped
        settingKeys={["addProjectBaseDirectory"]}
        {...searchableSetting("add-project-starts-in")}
        description={t('Leave empty to use "~/" when the Add Project browser opens.')}
        resetAction={
          settings.addProjectBaseDirectory !== DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory ? (
            <SettingResetButton
              label={t("add project base directory")}
              onClick={() =>
                updateSettings({
                  addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
                })
              }
            />
          ) : null
        }
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-72"
            value={mixedAddProjectBaseDirectory ? "" : settings.addProjectBaseDirectory}
            onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
            normalizeDraft={resolvePastedPath}
            placeholder={mixedAddProjectBaseDirectory ? t("Mixed") : "~/"}
            spellCheck={false}
            aria-label={t("Add project base directory")}
          />
        }
      >
        {/* Clones land under the folder above, so the option reads as part of it. */}
        <SettingsRow
          serverScoped
          settingKeys={["ghqCloneLayout"]}
          {...searchableSetting("ghq-clone-layout")}
          className="px-0 pt-1 pb-2 sm:px-0"
          description={t("Clones go to github.com/owner/repo under the folder above, like ghq.")}
          resetAction={
            settings.ghqCloneLayout !== DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout ? (
              <SettingResetButton
                label={t("clone into host folders")}
                onClick={() =>
                  updateSettings({ ghqCloneLayout: DEFAULT_UNIFIED_SETTINGS.ghqCloneLayout })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["ghqCloneLayout"]}
              checked={settings.ghqCloneLayout}
              onCheckedChange={(checked) => updateSettings({ ghqCloneLayout: Boolean(checked) })}
              aria-label={t("Clone into host folders")}
            />
          }
        />
      </SettingsRow>
    </SettingsSection>
  );
}

function ResetAllSettingsRow() {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(null);
  return (
    <SettingsRow
      title={t("Reset all settings")}
      description={t(
        "Restore every setting on these pages to its default. Each page also has its own reset.",
      )}
      control={
        <Button
          size="sm"
          variant="destructive-outline"
          aria-label={t("Reset all settings")}
          disabled={changedSettingLabels.length === 0}
          onClick={() => void restoreDefaults()}
        >
          {t("Reset all")}
        </Button>
      }
    />
  );
}

export function MaintenanceSettingsPanel() {
  const openSetupWizard = useOpenSetupWizard();
  const primaryPolicy = usePrimaryManagedPolicy();
  // The Welcome page sets up this computer, so it needs one.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const telemetryOff = managedTelemetryOffMessage(primaryPolicy);
  const { scope, environment, connectedEnvironments } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const isEnvironmentScope = scope.environmentIds.length === 1 && environmentId !== null;
  const hasServerTargets = connectedEnvironments.length > 0;
  // The App, Legal, and setup sections belong to this device, so only the server sections step aside.
  const serverUnavailableMessage =
    scope.kind === "unavailable"
      ? scope.message
      : !hasServerTargets
        ? scope.kind === "environment"
          ? t("Reconnect {environment} to change its settings.", { environment: scope.label })
          : t("Connect an environment to change its settings.")
        : null;

  return (
    <SettingsPageContainer>
      {serverUnavailableMessage !== null ? (
        <p role="status" className="text-sm text-muted-foreground">
          {serverUnavailableMessage}
        </p>
      ) : (
        <>
          <SettingsSection id="updates" title={t("Updates")}>
            <ProviderUpdatesSettings />
            <InstallUpdatesAutomaticallySetting />
            <AutomaticUpdateTimeSetting />
          </SettingsSection>

          <SettingsSection id="background" title={t("Background activity")}>
            <BackgroundActivitySettingsRow />
            <SettingScope setting="workflows-beta">
              <WorkflowsRow />
              <WorkflowSkippedRunsRow />
            </SettingScope>
            <SettingScope setting="keep-awake-while-agents-work">
              {({ settings, updateSettings, connectedEnvironments }) => (
                <SettingsRow
                  serverScoped
                  settingKeys={["keepAwakeWhileAgentsWork"]}
                  {...searchableSetting("keep-awake-while-agents-work")}
                  description={t(
                    "Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep.",
                  )}
                  resetAction={
                    connectedEnvironments.length > 0 &&
                    settings.keepAwakeWhileAgentsWork !==
                      DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork ? (
                      <SettingResetButton
                        label={t("keep awake while agents work")}
                        onClick={() =>
                          updateSettings({
                            keepAwakeWhileAgentsWork:
                              DEFAULT_UNIFIED_SETTINGS.keepAwakeWhileAgentsWork,
                          })
                        }
                      />
                    ) : null
                  }
                  control={
                    <ScopedSwitch
                      settingKeys={["keepAwakeWhileAgentsWork"]}
                      checked={settings.keepAwakeWhileAgentsWork}
                      onCheckedChange={(checked) =>
                        updateSettings({ keepAwakeWhileAgentsWork: Boolean(checked) })
                      }
                      aria-label={t("Keep awake while agents work")}
                    />
                  }
                />
              )}
            </SettingScope>
            <SettingScope setting="agent-feedback" requires={["agentFeedback"]}>
              <AgentFeedbackRow />
            </SettingScope>
            <AutomatedStartMemoryGuardRow />
            <AdvancedSettings
              targetIds={[
                searchableSetting("provider-health-check-interval").id,
                searchableSetting("git-fetch-interval").id,
                searchableSetting("automated-start-memory-limits").id,
              ]}
            >
              <ProviderHealthIntervalRow />
              <GitFetchIntervalRow />
              <AutomatedStartMemoryLimitsRow />
            </AdvancedSettings>
          </SettingsSection>

          <StorageCleanupSections />

          <SettingsSection id="diagnostics-section" title={t("Diagnostics")}>
            <SettingsRow
              {...searchableSetting("diagnostics")}
              description={
                isEnvironmentScope
                  ? t("Inspect processes, resource use, and logs on this environment.")
                  : t("Inspect processes, resource use, and logs on one environment at a time.")
              }
              control={
                <Button
                  render={
                    <Link
                      to="/settings/diagnostics"
                      search={{ machine: environmentId ?? undefined }}
                    />
                  }
                  size="sm"
                  variant="outline"
                >
                  {t("View diagnostics")}
                </Button>
              }
            />
          </SettingsSection>
        </>
      )}

      <SettingsSection id="setup" title={t("Setup")}>
        <SettingsRow
          {...searchableSetting("setup-wizard")}
          description={t("Connect machines, set up agents, and import projects again.")}
          control={
            <Button size="sm" variant="outline" onClick={() => openSetupWizard()}>
              {t("Run setup again")}
            </Button>
          }
        />
      </SettingsSection>

      <SettingsSection title={t("Restore defaults")}>
        <ResetAllSettingsRow />
      </SettingsSection>

      <SettingsSection id="about" title={t("App")}>
        {primaryPolicy ? (
          <SettingsRow
            title={t("Organization")}
            description={t(
              "This environment is managed by {organization}. Some settings and features follow its policy.",
              { organization: primaryPolicy.organization },
            )}
            control={
              primaryPolicy.supportUrl ? (
                <Button
                  render={
                    <a href={primaryPolicy.supportUrl} target="_blank" rel="noreferrer noopener" />
                  }
                  size="sm"
                  variant="outline"
                >
                  {t("Get help")}
                </Button>
              ) : null
            }
          />
        ) : null}
        {isElectron || HOSTED_APP_CHANNEL ? (
          <AboutVersionSection />
        ) : (
          <>
            <SettingsRow
              id={searchableSetting("app-version").id}
              title={<AboutVersionTitle />}
              description={t("Current version of the application.")}
            />
          </>
        )}
        <MobileAppSettingsRow />
        {primaryEnvironmentId === null ? null : (
          <SettingsRow
            {...searchableSetting("welcome-page")}
            description={t("See your agents, import projects, and set up your phone.")}
            control={
              <Button size="sm" variant="outline" render={<Link to="/welcome" />}>
                {t("Open")}
              </Button>
            }
          />
        )}
      </SettingsSection>

      <SettingsSection id="legal" title={t("Legal")}>
        <SettingsRow
          {...searchableSetting("privacy-policy")}
          description={
            telemetryOff === undefined
              ? t(
                  "How we handle your data, including the anonymous usage data T3.CodeShip collects.",
                )
              : t("How we handle your data. {telemetryOff}", { telemetryOff })
          }
          control={
            <Button
              render={<a href={PRIVACY_POLICY_URL} target="_blank" rel="noreferrer noopener" />}
              size="sm"
              variant="outline"
            >
              {t("View policy")}
            </Button>
          }
        />
        <SettingsRow
          {...searchableSetting("open-source-licenses")}
          description={t(
            "Notices for dependencies, assets, and optional tools used by T3.CodeShip.",
          )}
          control={
            <Button
              render={<Link to="/settings/open-source-licenses" />}
              size="sm"
              variant="outline"
            >
              {t("View licenses")}
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
