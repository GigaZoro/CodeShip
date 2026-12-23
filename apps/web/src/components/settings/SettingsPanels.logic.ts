import {
  isProjectScopedSettingKey,
  isStorableInProjectScope,
  type ScopedSettingsPatch,
} from "./scopedSettings";
import type { ProjectScopedServerSettingKey } from "@t3tools/contracts";
import {
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
} from "../chat/threadDetailsItems";
import type { SettingsPath } from "./settingsSearch";
import type {
  BackgroundActivityProfile,
  BackgroundActivitySettings,
  ProviderInstanceConfig,
  PreviewViewportSetting,
  ProviderInstanceId,
  ServerSettings,
  SidebarProjectGroupingMode,
  UnifiedSettings,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, globalIdleCompaction } from "@t3tools/contracts/settings";
import {
  getBackgroundActivityBaseProfile,
  getBackgroundActivityPresetSettings,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import { msg, t, type Message } from "~/i18n";

export function isProjectGroupingEnabled(mode: SidebarProjectGroupingMode): boolean {
  return mode !== "separate";
}

export function projectGroupingModeFromToggle(
  enabled: boolean,
  lastEnabledMode: SidebarProjectGroupingMode = "repository",
): SidebarProjectGroupingMode {
  if (!enabled) return "separate";
  return lastEnabledMode === "repository_path" ? "repository_path" : "repository";
}

const LAST_ENABLED_PROJECT_GROUPING_MODE_KEY = "t3code:last-enabled-project-grouping-mode";

export function readLastEnabledProjectGroupingMode(): SidebarProjectGroupingMode {
  try {
    return localStorage.getItem(LAST_ENABLED_PROJECT_GROUPING_MODE_KEY) === "repository_path"
      ? "repository_path"
      : "repository";
  } catch {
    return "repository";
  }
}

export function rememberEnabledProjectGroupingMode(mode: SidebarProjectGroupingMode): void {
  if (mode === "separate") return;
  try {
    localStorage.setItem(LAST_ENABLED_PROJECT_GROUPING_MODE_KEY, mode);
  } catch {}
}

export function hasChangedBackgroundActivitySettings(
  settings: Pick<
    UnifiedSettings,
    | "backgroundActivity"
    | "backgroundActivityProfile"
    | "automaticGitFetchInterval"
    | "providerHealthRefreshInterval"
  >,
): boolean {
  return (
    !Equal.equals(settings.backgroundActivity, DEFAULT_UNIFIED_SETTINGS.backgroundActivity) ||
    settings.backgroundActivityProfile !== DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile ||
    !Equal.equals(
      settings.automaticGitFetchInterval,
      DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
    ) ||
    !Equal.equals(
      settings.providerHealthRefreshInterval,
      DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
    )
  );
}

type TypographySettings = Pick<
  UnifiedSettings,
  | "fontFamilySans"
  | "fontFamilyComposer"
  | "fontFamilyCode"
  | "fontFamilyTerminal"
  | "fontSizeInterface"
  | "fontSizePrompt"
  | "fontSizeCode"
  | "fontSizeTerminal"
>;

function getChangedTypographySettingLabels(settings: TypographySettings): string[] {
  return [
    ...(settings.fontFamilySans !== DEFAULT_UNIFIED_SETTINGS.fontFamilySans ||
    settings.fontSizeInterface !== DEFAULT_UNIFIED_SETTINGS.fontSizeInterface
      ? [t("Interface font")]
      : []),
    ...(settings.fontFamilyComposer !== DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer ||
    settings.fontSizePrompt !== DEFAULT_UNIFIED_SETTINGS.fontSizePrompt
      ? [t("Prompt font")]
      : []),
    ...(settings.fontFamilyCode !== DEFAULT_UNIFIED_SETTINGS.fontFamilyCode ||
    settings.fontSizeCode !== DEFAULT_UNIFIED_SETTINGS.fontSizeCode
      ? [t("Code font")]
      : []),
    ...(settings.fontFamilyTerminal !== DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal ||
    settings.fontSizeTerminal !== DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal
      ? [t("Terminal font")]
      : []),
  ];
}

export type BrowserDefaultSettings = Pick<
  UnifiedSettings,
  | "browserDefaultViewport"
  | "browserDefaultZoomFactor"
  | "browserDefaultAppearance"
  | "browserRecordingFrameRate"
  | "browserRecordingShowKeyPresses"
  | "browserRecordingShowMousePresses"
  | "browserLinkTarget"
  | "browserSearchEngine"
  | "browserCustomSearchUrl"
  | "browserAutoShowFloatingPreview"
>;

function isSamePreviewViewport(
  left: PreviewViewportSetting,
  right: PreviewViewportSetting,
): boolean {
  if (left._tag !== right._tag) return false;
  if (left._tag === "fill" || right._tag === "fill") return true;
  if (left.width !== right.width || left.height !== right.height) return false;
  return left._tag === "preset" && right._tag === "preset"
    ? left.presetId === right.presetId
    : true;
}

export function getChangedBrowserSettingLabels(settings: BrowserDefaultSettings): string[] {
  return [
    ...(isSamePreviewViewport(
      settings.browserDefaultViewport,
      DEFAULT_UNIFIED_SETTINGS.browserDefaultViewport,
    )
      ? []
      : [t("Browser viewport")]),
    ...(settings.browserDefaultZoomFactor !== DEFAULT_UNIFIED_SETTINGS.browserDefaultZoomFactor
      ? [t("Browser zoom")]
      : []),
    ...(settings.browserDefaultAppearance !== DEFAULT_UNIFIED_SETTINGS.browserDefaultAppearance
      ? [t("Browser appearance")]
      : []),
    ...(settings.browserRecordingFrameRate !== DEFAULT_UNIFIED_SETTINGS.browserRecordingFrameRate
      ? [t("Recording frame rate")]
      : []),
    ...(settings.browserRecordingShowKeyPresses ? [t("Recording key presses")] : []),
    ...(settings.browserRecordingShowMousePresses ? [t("Recording mouse presses")] : []),
    ...(settings.browserLinkTarget !== DEFAULT_UNIFIED_SETTINGS.browserLinkTarget
      ? [t("Open links in")]
      : []),
    ...(settings.browserSearchEngine !== DEFAULT_UNIFIED_SETTINGS.browserSearchEngine ||
    settings.browserCustomSearchUrl !== DEFAULT_UNIFIED_SETTINGS.browserCustomSearchUrl
      ? [t("Search engine")]
      : []),
    ...(settings.browserAutoShowFloatingPreview !==
    DEFAULT_UNIFIED_SETTINGS.browserAutoShowFloatingPreview
      ? [t("Floating preview")]
      : []),
  ];
}

export function resolveBackgroundActivityProfileOption(
  settings: ServerSettings,
): BackgroundActivityProfile | "advanced" {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  const normalized = normalizeBackgroundActivitySettings({
    schemaVersion: 1,
    profile: "custom",
    baseProfile: resolved.profile,
    overrides: {
      automaticGitFetchInterval: resolved.automaticGitFetchInterval,
      providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
      hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
      hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
      pauseWhenHostLocked: resolved.pauseWhenHostLocked,
      pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
      pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
      pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    },
  });
  return normalized.profile === "custom" ? "advanced" : normalized.profile;
}

export function backgroundActivitySharedPolicySettings(
  settings: ServerSettings,
  profile: BackgroundActivityProfile,
): BackgroundActivitySettings {
  const normalized = normalizeServerBackgroundActivitySettings(settings);
  return {
    schemaVersion: 1,
    profile: "custom",
    baseProfile: profile,
    overrides: normalized.profile === "custom" ? normalized.overrides : {},
  };
}

export function buildProviderInstanceUpdatePatch(input: {
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly textGenerationModelSelection?:
    | ServerSettings["textGenerationModelSelection"]
    | undefined;
}): Partial<UnifiedSettings> {
  return {
    providerInstances: {
      ...input.settings.providerInstances,
      [input.instanceId]: input.instance,
    },
    ...(input.textGenerationModelSelection !== undefined
      ? { textGenerationModelSelection: input.textGenerationModelSelection }
      : {}),
  };
}

export const PROVIDER_HEALTH_INTERVAL_STEP_SECONDS = 30;

type BackgroundActivityOverridePatch = Partial<{
  [K in keyof BackgroundActivitySettings["overrides"]]:
    | BackgroundActivitySettings["overrides"][K]
    | undefined;
}>;

export function durationToSeconds(duration: Duration.Duration): number {
  return Math.round(Duration.toMillis(duration) / 1_000);
}

export function normalizeIntervalSeconds(value: number | null, minimum = 0): number {
  if (value === null || !Number.isFinite(value)) {
    return minimum;
  }
  return Math.max(minimum, Math.round(value));
}

export function backgroundActivityOverrideSettings(
  current: BackgroundActivitySettings,
  resolved: ReturnType<typeof resolveServerBackgroundActivitySettings>,
  overrides: BackgroundActivityOverridePatch,
) {
  const nextOverrides: BackgroundActivityOverridePatch = {
    automaticGitFetchInterval: resolved.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
    hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
    hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
    pauseWhenHostLocked: resolved.pauseWhenHostLocked,
    pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
    pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
    pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    ...overrides,
  };
  for (const [key, value] of Object.entries(nextOverrides)) {
    if (value === undefined) {
      delete nextOverrides[key as keyof typeof nextOverrides];
    }
  }
  return {
    backgroundActivity: {
      schemaVersion: 1 as const,
      profile: "custom" as const,
      baseProfile: getBackgroundActivityBaseProfile(current),
      overrides: nextOverrides as BackgroundActivitySettings["overrides"],
    },
  };
}

type RestorableKey = keyof UnifiedSettings;

/** The Defaults sheet on /projects resets its rows as a page of their own. */
export const PROJECT_DEFAULTS_RESTORE_PAGE = "/projects";
type RestorePage = SettingsPath | typeof PROJECT_DEFAULTS_RESTORE_PAGE;

/** One row (or a few related rows) that a page's reset restores. */
interface RestorableSettings {
  readonly page: RestorePage;
  readonly keys: ReadonlyArray<RestorableKey>;
  /** Set for single-row entries, so a project reset can name what it clears. */
  readonly label?: Message;
  readonly changedLabels: (settings: UnifiedSettings) => ReadonlyArray<string>;
  /** Replaces "every key to its default" for entries that restore only part of a key. */
  readonly patch?: (settings: UnifiedSettings) => ScopedSettingsPatch;
}

function entryPatch(entry: RestorableSettings, settings: UnifiedSettings): ScopedSettingsPatch {
  return (
    entry.patch?.(settings) ??
    (Object.fromEntries(
      entry.keys.map((key) => [key, DEFAULT_UNIFIED_SETTINGS[key]] as const),
    ) as ScopedSettingsPatch)
  );
}

type BackgroundIntervalKey = "automaticGitFetchInterval" | "providerHealthRefreshInterval";

/** Whether the interval differs from its profile's preset, which is what clearing its override restores. */
export function isBackgroundIntervalOverridden(
  settings: ServerSettings,
  key: BackgroundIntervalKey,
): boolean {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  return (
    durationToSeconds(resolved[key]) !==
    durationToSeconds(getBackgroundActivityPresetSettings(resolved.profile)[key])
  );
}

function restorable(
  page: RestorePage,
  label: Message,
  keys: ReadonlyArray<RestorableKey>,
): RestorableSettings {
  return {
    page,
    keys,
    label,
    changedLabels: (settings) =>
      keys.some((key) => !Equal.equals(settings[key], DEFAULT_UNIFIED_SETTINGS[key]))
        ? [t(label)]
        : [],
  };
}

/** For a setting that decides what is deleted: a reset never makes it delete sooner. */
function restorableTo<K extends RestorableKey>(
  page: RestorePage,
  label: Message,
  key: K,
  reset: (current: UnifiedSettings[K]) => UnifiedSettings[K],
): RestorableSettings {
  return {
    page,
    keys: [key],
    label,
    changedLabels: (settings) =>
      Equal.equals(settings[key], reset(settings[key])) ? [] : [t(label)],
    patch: (settings) => ({ [key]: reset(settings[key]) }) as ScopedSettingsPatch,
  };
}

const BACKGROUND_ACTIVITY_KEYS = [
  "backgroundActivity",
  "backgroundActivityProfile",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
] as const satisfies ReadonlyArray<RestorableKey>;
const TYPOGRAPHY_KEYS = [
  "fontFamilySans",
  "fontFamilyComposer",
  "fontFamilyCode",
  "fontFamilyTerminal",
  "fontSizeInterface",
  "fontSizePrompt",
  "fontSizeCode",
  "fontSizeTerminal",
] as const satisfies ReadonlyArray<RestorableKey>;
const BROWSER_DEFAULT_KEYS = [
  "browserDefaultViewport",
  "browserDefaultZoomFactor",
  "browserDefaultAppearance",
  "browserRecordingFrameRate",
  "browserRecordingShowKeyPresses",
  "browserRecordingShowMousePresses",
  "browserLinkTarget",
  "browserSearchEngine",
  "browserCustomSearchUrl",
  "browserAutoShowFloatingPreview",
] as const satisfies ReadonlyArray<RestorableKey>;

/** Null keeps forever. */
function longerRetention(days: number | null, defaultDays: number | null): number | null {
  return days === null || defaultDays === null ? null : Math.max(days, defaultDays);
}

const DEFAULT_IDLE_COMPACTION = globalIdleCompaction(DEFAULT_UNIFIED_SETTINGS);

/** Every setting a reset restores, by the page that shows it. Theme lives in local storage and is handled apart. */
export const RESTORABLE_SETTINGS: ReadonlyArray<RestorableSettings> = [
  restorable("/settings/appearance", msg("Contrast"), ["appearanceContrast"]),
  restorable("/settings/appearance", msg("Glass opacity"), ["glassOpacity"]),
  restorable("/settings/chat", msg("Diff colors"), ["diffColorScheme"]),
  restorable("/settings/appearance", msg("HTML preview width"), ["htmlPreviewWidth"]),
  restorable("/settings/chat", msg("Open subagents and side chats in"), ["sideThreadOpenTarget"]),
  restorable("/settings/appearance", msg("Chat width"), ["chatWidth"]),
  restorable("/settings/appearance", msg("Interface density"), ["interfaceDensity"]),
  restorable("/settings/appearance", msg("Status colors"), ["statusColors"]),
  restorable("/settings/appearance", msg("Accent color"), ["accentColor"]),
  restorable("/settings/appearance", msg("Effort display"), ["effortDisplay"]),
  restorable("/settings/chat", msg("Render math"), ["mathRenderingEnabled"]),
  restorable("/settings/chat", msg("Fold finished work"), ["foldFinishedWork"]),
  restorable("/settings/appearance", msg("Identity rail"), [
    "identityRail",
    "machineAccentOverrides",
  ]),
  restorable("/settings/appearance", msg("Motion"), ["motionLevel", "pauseContinuousIndicators"]),
  restorable("/settings/appearance", msg("Environment identification"), [
    "environmentIdentificationMode",
  ]),
  restorable("/settings/appearance", msg("Word wrap"), ["wordWrap"]),
  {
    page: "/settings/appearance",
    keys: TYPOGRAPHY_KEYS,
    changedLabels: getChangedTypographySettingLabels,
  },
  restorable("/settings/general", msg("Time format"), ["timestampFormat"]),
  restorable("/settings/general", msg("Thread notifications"), [
    "notificationMode",
    "notificationSounds",
    "inAppNotificationsEnabled",
  ]),
  restorable("/settings/general", msg("Project grouping"), ["sidebarProjectGroupingMode"]),
  restorable("/settings/general", msg("Working section"), ["sidebarWorkingShelfEnabled"]),
  restorable("/settings/general", msg("Fleet status strip"), ["sidebarFleetStripEnabled"]),
  restorable("/settings/general", msg("Nest child chats"), ["sidebarNestChildChats"]),
  restorable("/settings/general", msg("Unpin confirmation"), ["confirmThreadUnpin"]),
  restorable("/settings/general", msg("Archive confirmation"), ["confirmThreadArchive"]),
  restorable("/settings/general", msg("Delete confirmation"), ["confirmThreadDelete"]),
  restorable("/settings/keybindings", msg("Send shortcut"), ["sendShortcut"]),
  restorable("/settings/general", msg("Confirm before ending terminal sessions"), [
    "confirmTerminalClose",
  ]),
  restorable("/settings/maintenance", msg("Workflows"), ["workflowsEnabled"]),
  restorableTo(
    "/settings/maintenance",
    msg("Skipped runs kept"),
    "workflowSkippedRunsKept",
    (kept) => Math.max(kept, DEFAULT_UNIFIED_SETTINGS.workflowSkippedRunsKept),
  ),
  restorable("/settings/maintenance", msg("Agent feedback"), ["agentFeedback"]),
  restorable("/settings/keybindings", msg("Quit shortcut"), ["confirmQuit"]),
  restorable("/settings/keybindings", msg("Keep running in the tray"), ["closeWindowToTray"]),
  restorable("/settings/chat", msg("Default diff file state"), ["diffFilesCollapsed"]),
  restorable("/settings/chat", msg("Diff whitespace changes"), ["diffIgnoreWhitespace"]),
  restorable("/settings/chat", msg("Diff layout"), ["diffLayout"]),
  restorable("/settings/chat", msg("Open pull requests and changes panels proactively"), [
    "proactivePanelsEnabled",
  ]),
  restorable("/settings/chat", msg("Skill availability"), ["skillAvailability"]),
  restorable("/settings/chat", msg("Show skills in slash menu"), ["showSkillsInSlashMenu"]),
  restorable("/settings/chat", msg("Rich text composer"), ["composerRichTextEnabled"]),
  restorable("/settings/chat", msg("Follow-up behavior"), ["followUpBehavior"]),
  restorable("/settings/threads", msg("Auto-settle inactive threads"), [
    "sidebarAutoSettleAfterDays",
  ]),
  restorable("/settings/threads", msg("Auto-settle finished threads whose work landed"), [
    "sidebarAutoSettleIdleLandedHours",
  ]),
  restorable("/settings/threads", msg("Park idle worktree threads"), ["sidebarAutoParkIdleHours"]),
  restorable("/settings/threads", msg("Keep threads with a PR"), [
    "sidebarAutoSettleKeepPullRequests",
  ]),
  restorable("/settings/threads", msg("Open a PR for unmerged work"), [
    "sidebarAutoSettleOpensPullRequests",
  ]),
  restorable("/settings/threads", msg("Auto-settle finished threads an agent started"), [
    "sidebarAutoSettleScheduledThreads",
  ]),
  restorable("/settings/threads", msg("Auto-settle merged threads"), ["sidebarAutoSettleOnMerge"]),
  restorable("/settings/threads", msg("When a thread hits a usage limit"), [
    "autoResumeLimitedThreads",
    "snoozeLimitedThreads",
    "failoverLimitedThreads",
  ]),
  restorable("/settings/threads", msg("Redeem usage resets automatically"), [
    "redeemUsageResets",
    "maxPlanResetWaitHours",
  ]),
  restorable("/settings/threads", msg("Snooze options"), ["snoozePresets"]),
  restorable("/settings/threads", msg("Response streaming"), ["responseStreamingMode"]),
  restorable("/settings/threads", msg("New thread workspace"), ["defaultThreadEnvMode"]),
  restorable("/settings/maintenance", msg("Provider updates"), [
    "enableProviderUpdateChecks",
    "autoUpdateProviders",
  ]),
  restorable("/settings/maintenance", msg("Install updates automatically"), [
    "installUpdatesAutomatically",
  ]),
  restorable("/settings/maintenance", msg("Automatic update time"), ["automaticUpdateTime"]),
  restorable("/settings/threads", msg("Continue threads after restarts"), [
    "continueThreadsAfterServerUpdate",
  ]),
  restorable("/settings/threads", msg("Retry threads after network errors"), [
    "retryThreadsAfterNetworkErrors",
  ]),
  {
    page: "/settings/maintenance",
    keys: BACKGROUND_ACTIVITY_KEYS,
    changedLabels: (settings) =>
      hasChangedBackgroundActivitySettings(settings) ? [t("Background activity")] : [],
  },
  restorable("/settings/source-control", msg("New worktrees start from remote"), [
    "newWorktreesStartFromOrigin",
  ]),
  restorable("/settings/source-control", msg("Open pull requests in T3.CodeShip"), [
    "pullRequestLinksOpenInApp",
  ]),
  restorable(PROJECT_DEFAULTS_RESTORE_PAGE, msg("Add project base directory"), [
    "addProjectBaseDirectory",
  ]),
  restorable(PROJECT_DEFAULTS_RESTORE_PAGE, msg("Clone into host folders"), ["ghqCloneLayout"]),
  restorable(PROJECT_DEFAULTS_RESTORE_PAGE, msg("Import conversations"), [
    "importAgentConversations",
  ]),
  restorable("/settings/providers", msg("Default for new threads"), ["defaultModelSelection"]),
  restorable("/settings/providers", msg("Use the last picked model"), ["newThreadsUseLastModel"]),
  restorable("/settings/providers", msg("Fallback model"), ["fallbackModelSelection"]),
  restorable("/settings/providers", msg("Scheduled tasks"), ["scheduledTaskModelSelection"]),
  restorable("/settings/providers", msg("Titles and background text"), [
    "textGenerationModelSelection",
  ]),
  restorable("/settings/providers", msg("Thread title instructions"), ["threadTitleInstructions"]),
  restorable("/settings/providers", msg("Commit and pull request writing"), [
    "sourceControlWriterModelSelection",
  ]),
  restorable("/settings/providers", msg("Review guides"), ["reviewGuideModelSelection"]),
  {
    page: "/settings/browser",
    keys: BROWSER_DEFAULT_KEYS,
    changedLabels: getChangedBrowserSettingLabels,
  },
  restorable("/settings/browser", msg("Agent browser access"), ["enableAgentBrowserAccess"]),
  restorable("/settings/browser", msg("Agent terminal access"), ["agentTerminalAccess"]),
  restorable("/settings/general", msg("Language"), ["language"]),
  {
    page: "/settings/general",
    label: msg("Group threads"),
    keys: ["sidebarGroupByProject"],
    changedLabels: (settings) =>
      settings.sidebarGroupByProject === true ? [t("Group threads")] : [],
    patch: () => ({ sidebarGroupByProject: false }),
  },
  restorable("/settings/general", msg("Group threads by machine"), ["sidebarGroupByMachine"]),
  restorable("/settings/general", msg("Two-line folder rows"), ["boringSidebarMultilineRows"]),
  restorable("/settings/general", msg("Show new scheduled tasks in"), [
    "scheduledTaskDefaultPlacement",
  ]),
  restorable("/settings/appearance", msg("Font smoothing"), ["fontSmoothing"]),
  restorable("/settings/chat", msg("Tool calls in chat"), ["toolCallVisibility"]),
  {
    page: "/settings/chat",
    label: msg("Thread details"),
    keys: ["threadDetailsItems"],
    changedLabels: (settings) =>
      isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(settings))
        ? []
        : [t("Thread details")],
    patch: () => RESET_THREAD_DETAILS_ITEMS,
  },
  restorable("/settings/chat", msg("Screen reader announcements"), ["screenReaderAnnouncements"]),
  restorable("/settings/chat", msg("Screen reader window title"), ["screenReaderWindowTitle"]),
  restorable("/settings/chat", msg("Suggest next prompt"), ["promptSuggestionsEnabled"]),
  restorable("/settings/chat", msg("Window capture"), [
    "snapShotEnabled",
    "snapShotIncludeAccessibility",
    "snapShotShortcut",
    "snapShotPlaySound",
    "snapShotSound",
    "snapShotFlash",
    "snapShotAnimations",
  ]),
  restorable("/settings/threads", msg("Permissions"), ["defaultRuntimeMode"]),
  restorable("/settings/threads", msg("Mark stalled threads"), ["stalledThreadAfterMinutes"]),
  {
    page: "/settings/threads",
    keys: ["idleCompaction", "compactIdleThreads"],
    label: msg("Compact idle threads"),
    changedLabels: (settings) =>
      globalIdleCompaction(settings) === DEFAULT_IDLE_COMPACTION
        ? []
        : [t(msg("Compact idle threads"))],
    // Each server gets the field it reads when the patch is planned.
    patch: () => ({ idleCompaction: DEFAULT_IDLE_COMPACTION }),
  },
  restorable("/settings/maintenance", msg("Keep awake while agents work"), [
    "keepAwakeWhileAgentsWork",
  ]),
  restorable("/settings/maintenance", msg("Memory limits for automated starts"), [
    "automatedStartMemoryGuard",
  ]),
  restorableTo("/settings/maintenance", msg("Artifacts and logs"), "storageCleanup", (current) => ({
    ...DEFAULT_UNIFIED_SETTINGS.storageCleanup,
    toolOutputAfterDays: longerRetention(
      current.toolOutputAfterDays,
      DEFAULT_UNIFIED_SETTINGS.storageCleanup.toolOutputAfterDays,
    ),
  })),
  restorable("/settings/source-control", msg("Worktree location"), ["worktreesDirectory"]),
  restorable("/settings/source-control", msg("Fast worktree checkout"), ["fastWorktreeCheckout"]),
  restorable("/settings/source-control", msg("Submodules"), ["worktreeSubmodules"]),
  restorable("/settings/source-control", msg("Automatically pull"), ["defaultAutoPull"]),
  restorable("/settings/source-control", msg("Worktree branch naming"), [
    "branchNamingMode",
    "branchNamePrefix",
    "branchNameInstructions",
  ]),
  restorable("/settings/source-control", msg("Remove agent credits when merging"), [
    "removeAgentCreditsOnMerge",
  ]),
  restorable("/settings/source-control", msg("Default merge method"), ["pullRequestMergeMethod"]),
  restorable("/settings/source-control", msg("Commit and pull request writing"), [
    "sourceControlWritingStyle",
  ]),
  restorable("/settings/source-control", msg("Review guides (beta)"), ["reviewGuidesEnabled"]),
  restorable("/settings/source-control", msg("Review guide instructions"), [
    "reviewGuideInstructions",
  ]),
  {
    page: "/settings/providers",
    label: msg("Delegated tasks"),
    keys: ["delegatedTaskModelSelections"],
    changedLabels: (settings) =>
      Object.values(settings.delegatedTaskModelSelections).some((selection) => selection !== null)
        ? [t("Delegated tasks")]
        : [],
    // Each role clears by name: the server merges this record, so an empty one changes nothing.
    patch: (settings) => ({
      delegatedTaskModelSelections: Object.fromEntries(
        Object.keys(settings.delegatedTaskModelSelections).map((role) => [role, null]),
      ),
    }),
  },
  restorable("/settings/browser", msg("Use devices"), ["enableDeviceSupport"]),
  restorable("/settings/browser", msg("Agents can use devices"), ["enableAgentDeviceAccess"]),
  restorable("/settings/browser", msg("Simlock device hosts (alpha)"), [
    "simlockDeviceHostsEnabled",
  ]),
  restorable("/settings/voice", msg("Dictation shortcut"), ["voiceShortcutMode"]),
  restorable("/settings/voice", msg("Transcription language"), [
    "speechLanguage",
    "speechTranslateToEnglish",
  ]),
  restorable("/settings/voice", msg("Silence filtering"), ["speechSilenceFiltering"]),
  restorable("/settings/voice", msg("Remove filler words"), ["speechRemoveFillerWords"]),
  restorable("/settings/voice", msg("Streaming transcription"), ["speechStreaming"]),
  restorable("/settings/voice", msg("Transcription hardware and model unloading"), [
    "speechAcceleration",
    "speechModelUnloadTimeout",
  ]),
  restorable("/settings/voice", msg("Clean up transcripts"), [
    "speechPostProcessingPrompt",
    "speechPostProcessingModelSelection",
  ]),
  restorable("/settings/voice", msg("Correction cue"), ["speechCorrectionWord"]),
];

/**
 * Null covers every page, for a full reset. Under a project or checkout scope only entries that scope
 * can store remain, so the confirmation and the patch agree and the server write is not dropped whole.
 */
function restorableSettingsFor(
  page: string | null,
  projectScoped: boolean,
): ReadonlyArray<RestorableSettings> {
  const onPage =
    page === null
      ? RESTORABLE_SETTINGS
      : RESTORABLE_SETTINGS.filter((entry) => entry.page === page);
  return projectScoped
    ? onPage.filter((entry) => entry.keys.every(isStorableInProjectScope))
    : onPage;
}

export function hasRestorableSettings(page: string): boolean {
  return page === "/settings/appearance" || restorableSettingsFor(page, false).length > 0;
}

/**
 * Every machine contributes the rows it has changed, and each machine's patch is built from its own
 * values, so one machine's partial restore cannot copy another machine's remaining settings.
 */
export function pageRestorePlan<Id>(
  targets: ReadonlyArray<{ readonly environmentId: Id; readonly settings: UnifiedSettings }>,
  page: string | null,
): { readonly labels: string[]; readonly patches: ReadonlyMap<Id, ScopedSettingsPatch> } {
  const entries = restorableSettingsFor(page, false);
  const labels = new Set(
    entries.flatMap((entry) => targets.flatMap(({ settings }) => entry.changedLabels(settings))),
  );
  const patches = new Map(
    targets.map(({ environmentId, settings }) => [
      environmentId,
      Object.assign(
        {},
        ...entries
          .filter((entry) => entry.changedLabels(settings).length > 0)
          .map((entry) => entryPatch(entry, settings)),
      ) as ScopedSettingsPatch,
    ]),
  );
  return { labels: [...labels], patches };
}

/**
 * Under a project or checkout scope, a reset clears that project's own overrides so it inherits
 * again, rather than pinning defaults as new overrides, and resets this device's settings.
 */
export function projectScopedRestorePlan(
  settings: UnifiedSettings,
  page: string | null,
  overriddenKeys: ReadonlySet<string>,
): {
  readonly labels: string[];
  readonly clearKeys: ProjectScopedServerSettingKey[];
  readonly devicePatch: ScopedSettingsPatch;
} {
  const labels: string[] = [];
  const clearKeys: ProjectScopedServerSettingKey[] = [];
  const deviceEntries: RestorableSettings[] = [];
  for (const entry of restorableSettingsFor(page, true)) {
    const projectKeys = entry.keys.filter(isProjectScopedSettingKey);
    if (projectKeys.length === 0) {
      deviceEntries.push(entry);
      labels.push(...entry.changedLabels(settings));
      continue;
    }
    const overridden = projectKeys.filter((key) => overriddenKeys.has(key));
    if (overridden.length === 0) continue;
    clearKeys.push(...overridden);
    if (entry.label !== undefined) labels.push(t(entry.label));
  }
  const devicePatch = Object.assign(
    {},
    ...deviceEntries.map((entry) => entryPatch(entry, settings)),
  ) as ScopedSettingsPatch;
  return { labels, clearKeys, devicePatch };
}
