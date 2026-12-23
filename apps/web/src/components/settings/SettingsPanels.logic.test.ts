import { ClientSettingsSchema, DEFAULT_UNIFIED_SETTINGS, ServerSettings } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";
import {
  backgroundActivitySharedPolicySettings,
  getChangedBrowserSettingLabels,
  hasChangedBackgroundActivitySettings,
  pageRestorePlan,
  projectScopedRestorePlan,
  RESTORABLE_SETTINGS,
} from "./SettingsPanels.logic";

describe("background activity settings restore", () => {
  it("detects legacy interval values even when the structured setting is at its default", () => {
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: Duration.seconds(45),
        providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
      }),
    ).toBe(true);
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
        providerHealthRefreshInterval: Duration.minutes(7),
      }),
    ).toBe(true);
    expect(hasChangedBackgroundActivitySettings(DEFAULT_UNIFIED_SETTINGS)).toBe(false);
  });

  it("preserves advanced overrides when the shared policy changes", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "balanced",
            overrides: {
              automaticGitFetchInterval,
              pauseWhenOnBattery: true,
            },
          },
        },
        "performance",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval,
        pauseWhenOnBattery: true,
      },
    });
  });

  it("materializes legacy advanced overrides before changing the shared policy", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          automaticGitFetchInterval,
        },
        "battery-saver",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "battery-saver",
      overrides: {
        automaticGitFetchInterval,
      },
    });
  });
});

describe("getChangedBrowserSettingLabels", () => {
  it("counts a retained custom search URL so restore clears it", () => {
    expect(
      getChangedBrowserSettingLabels({
        ...DEFAULT_UNIFIED_SETTINGS,
        browserCustomSearchUrl: "https://search.example/?q=%s",
      }),
    ).toEqual(["Search engine"]);
  });
});

/** Settings a reset leaves alone, with the reason. */
const KEPT_ON_RESET: Partial<Record<keyof typeof DEFAULT_UNIFIED_SETTINGS, string>> = {
  usageModelFilter: "a filter on the Usage page, cleared there",
  browserProfiles: "the user's own list or content",
  browserAssistants: "the user's own list or content",
  customAgentActions: "the user's own list or content",
  defaultProjectScripts: "the user's own list or content",
  projectScriptOverrides: "the user's own list or content",
  speechCustomWords: "the user's own list or content",
  speechProjectCustomWords: "the user's own list or content",
  threadFolders: "the user's own list or content",
  hiddenThreadTags: "the user's own list or content",
  favorites: "the user's own list or content",
  browserDefaultProfileId: "names a profile, device or download that exists on this machine",
  voiceMicrophone: "names a profile, device or download that exists on this machine",
  voiceMicrophones: "names a profile, device or download that exists on this machine",
  speechModelId: "names a profile, device or download that exists on this machine",
  environmentIcon: "names a profile, device or download that exists on this machine",
  previousWorktreesDirectories: "names a profile, device or download that exists on this machine",
  providerInstances: "accounts, sources and credentials",
  providerInstanceFailoverOrder: "accounts, sources and credentials",
  textGenerators: "accounts, sources and credentials",
  secretProviders: "accounts, sources and credentials",
  sourceControlHosts: "accounts, sources and credentials",
  offeredSourceControlProviders: "accounts, sources and credentials",
  usageLimitSources: "accounts, sources and credentials",
  cloudSpeechCredentials: "accounts, sources and credentials",
  threadPage: "accounts, sources and credentials",
  observability: "accounts, sources and credentials",
  requireConnectDeviceApproval: "decides which machines, devices or guests connect and share",
  enablePreviewTunnel: "decides which machines, devices or guests connect and share",
  guestSharingEnabled: "decides which machines, devices or guests connect and share",
  linkedEnvironmentsEnabled: "decides which machines, devices or guests connect and share",
  followSharedSettings: "decides which machines, devices or guests connect and share",
  followSharedScheduledTasks: "decides which machines, devices or guests connect and share",
  followDeviceSettingsProfile: "decides which machines, devices or guests connect and share",
  deviceSettingsProfile: "decides which machines, devices or guests connect and share",
  deviceSettingsProfileBase: "decides which machines, devices or guests connect and share",
  deviceHosts: "decides which machines, devices or guests connect and share",
  easDeviceHosts: "decides which machines, devices or guests connect and share",
  simlockDeviceHosts: "decides which machines, devices or guests connect and share",
  loadBalancingEnabled: "decides which machines, devices or guests connect and share",
  loadBalancingWeights: "decides which machines, devices or guests connect and share",
  projectSettingsOverrides: "belongs to one project or repository",
  projectAgentBrowserAccessOverrides: "belongs to one project or repository",
  projectAutoPullOverrides: "belongs to one project or repository",
  pullRequestMergeMethodOverrides: "belongs to one project or repository",
  sidebarProjectGroupingOverrides: "belongs to one project or repository",
  providerModelPreferences: "set where it is used, not on a settings page",
  persistComposerContextStrip: "set where it is used, not on a settings page",
  sidebarThreadSortOrder: "set where it is used, not on a settings page",
  hideTaggedThreads: "set where it is used, not on a settings page",
  usagePriceOverrides: "set where it is used, not on a settings page",
  usageModelAliases: "set where it is used, not on a settings page",
  onboardingCompletedAt: "internal state or file-only, no control shows it",
  deviceOnboardingCompleted: "internal state or file-only, no control shows it",
  projectSettingsFolded: "internal state or file-only, no control shows it",
  boringSidebarEnabled: "internal state or file-only, no control shows it",
  runLoopGuard: "internal state or file-only, no control shows it",
  sidebarAutoParkHandoffCommand: "internal state or file-only, no control shows it",
  storageCleanup: "decides what is deleted and when, changed on its own row",
  worktreeCleanup: "decides what is deleted and when, changed on its own row",
  workflowSkippedRunsKept: "decides what is deleted and when, changed on its own row",
  sidebarAutoSettleAfterDays:
    "decides when a chat ends and its files can go, changed on its own row",
  sidebarAutoSettleIdleLandedHours:
    "decides when a chat ends and its files can go, changed on its own row",
  sidebarAutoSettleKeepPullRequests:
    "decides when a chat ends and its files can go, changed on its own row",
  sidebarAutoSettleOpensPullRequests:
    "decides when a chat ends and its files can go, changed on its own row",
  sidebarAutoSettleScheduledThreads:
    "decides when a chat ends and its files can go, changed on its own row",
  sidebarAutoSettleOnMerge: "decides when a chat ends and its files can go, changed on its own row",
  sidebarAutoParkIdleHours: "decides when a chat ends and its files can go, changed on its own row",
  usageHistoryRetentionDays: "internal state or file-only, no control shows it",
  defaultTheme: "the theme reset handles the look",
  defaultThemeSetAt: "the theme reset handles the look",
  defaultAppearance: "the theme reset handles the look",
  defaultAppearanceSetAt: "the theme reset handles the look",
};

describe("page reset", () => {
  const changed = {
    ...DEFAULT_UNIFIED_SETTINGS,
    sendShortcut: "mod-enter",
    diffLayout: "split",
    skillAvailability: "shared",
  } as const;

  const onOneMachine = (settings: typeof DEFAULT_UNIFIED_SETTINGS, page: string | null) => {
    const plan = pageRestorePlan([{ environmentId: "laptop", settings }], page);
    return { labels: plan.labels, patch: plan.patches.get("laptop") ?? {} };
  };

  it("lists and restores only the settings its page shows", () => {
    expect(onOneMachine(changed, "/settings/keybindings")).toEqual({
      labels: ["Send shortcut"],
      patch: { sendShortcut: DEFAULT_UNIFIED_SETTINGS.sendShortcut },
    });
    const chat = onOneMachine(changed, "/settings/chat");
    expect(chat.labels).toEqual(["Diff layout", "Skill availability"]);
    expect(chat.patch.skillAvailability).toBe("provider");
    expect(onOneMachine(DEFAULT_UNIFIED_SETTINGS, "/settings/keybindings").patch).toEqual({});
    expect(
      Object.keys(
        onOneMachine(
          { ...changed, confirmQuit: "direct", closeWindowToTray: false },
          "/settings/keybindings",
        ).patch,
      ).toSorted(),
    ).toEqual(["closeWindowToTray", "confirmQuit", "sendShortcut"]);
  });

  it("under a project scope clears that project's overrides instead of pinning defaults", () => {
    const changedMachineWide = {
      ...DEFAULT_UNIFIED_SETTINGS,
      snoozeLimitedThreads: !DEFAULT_UNIFIED_SETTINGS.snoozeLimitedThreads,
    };
    const plan = projectScopedRestorePlan(
      changedMachineWide,
      "/settings/threads",
      new Set(["defaultRuntimeMode", "pullRequestMergeMethod"]),
    );
    // Machine-wide rows can't be reset from a project; only the project's own overrides clear.
    expect(plan.clearKeys).toEqual(["defaultRuntimeMode"]);
    expect(plan.labels).toEqual(["Permissions"]);
    expect(plan.devicePatch).toEqual({});

    const chat = projectScopedRestorePlan(
      changed,
      "/settings/chat",
      new Set(["skillAvailability"]),
    );
    expect(chat.clearKeys).toEqual(["skillAvailability"]);
    expect(chat.labels).toContain("Skill availability");
    expect(chat.devicePatch).not.toHaveProperty("skillAvailability");

    const keybindings = projectScopedRestorePlan(changed, "/settings/keybindings", new Set());
    expect(keybindings.clearKeys).toEqual([]);
    expect(keybindings.labels).toEqual(["Send shortcut"]);
    expect(Object.keys(keybindings.devicePatch).toSorted()).toEqual([
      "closeWindowToTray",
      "confirmQuit",
      "sendShortcut",
    ]);
  });

  it("resets background policy and both intervals only from Maintenance", () => {
    const custom = {
      ...DEFAULT_UNIFIED_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1,
        profile: "custom",
        baseProfile: "balanced",
        overrides: {
          automaticGitFetchInterval: Duration.seconds(42),
          providerHealthRefreshInterval: Duration.seconds(91),
          pauseWhenOnBattery: true,
        },
      },
    } as typeof DEFAULT_UNIFIED_SETTINGS;
    for (const page of ["/settings/source-control", "/settings/providers"]) {
      expect(onOneMachine(custom, page)).toEqual({ labels: [], patch: {} });
    }
    const maintenance = onOneMachine(custom, "/settings/maintenance");
    expect(maintenance.labels).toEqual(["Background activity"]);
    expect(maintenance.patch.backgroundActivity).toEqual(
      DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
    );
    expect(maintenance.patch.automaticGitFetchInterval).toEqual(
      DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
    );
    expect(maintenance.patch.providerHealthRefreshInterval).toEqual(
      DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
    );
  });

  it("lists a setting changed on any machine and restores each machine from its own values", () => {
    const plan = pageRestorePlan(
      [
        { environmentId: "laptop", settings: DEFAULT_UNIFIED_SETTINGS },
        { environmentId: "server", settings: changed },
      ],
      "/settings/chat",
    );
    expect(plan.labels).toEqual(["Diff layout", "Skill availability"]);
    expect(plan.patches.get("laptop")).toEqual({});
    expect(plan.patches.get("server")).toEqual({
      diffLayout: DEFAULT_UNIFIED_SETTINGS.diffLayout,
      skillAvailability: DEFAULT_UNIFIED_SETTINGS.skillAvailability,
    });
  });

  it("resets restart and network recovery from Threads, not Maintenance", () => {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      continueThreadsAfterServerUpdate: false,
      retryThreadsAfterNetworkErrors: false,
    };
    expect(onOneMachine(settings, "/settings/maintenance")).toEqual({ labels: [], patch: {} });
    expect(onOneMachine(settings, "/settings/threads")).toEqual({
      labels: ["Continue threads after restarts", "Retry threads after network errors"],
      patch: { continueThreadsAfterServerUpdate: true, retryThreadsAfterNetworkErrors: true },
    });
  });

  it.each(["off", "beforeCacheExpires"] as const)(
    "restores idle compaction from %s, whichever field holds it",
    (mode) => {
      for (const held of [
        { idleCompaction: mode, compactIdleThreads: mode === "beforeCacheExpires" },
        { compactIdleThreads: mode },
      ]) {
        expect(onOneMachine({ ...DEFAULT_UNIFIED_SETTINGS, ...held }, "/settings/threads")).toEqual(
          { labels: ["Compact idle threads"], patch: { idleCompaction: "onReturn" } },
        );
      }
      expect(
        onOneMachine(
          { ...DEFAULT_UNIFIED_SETTINGS, idleCompaction: "onReturn" },
          "/settings/threads",
        ).labels,
      ).toEqual([]);
    },
  );

  it("restores a changed setting whose row the reset list used to miss", () => {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      keepAwakeWhileAgentsWork: false,
      automatedStartMemoryGuard: {
        ...DEFAULT_UNIFIED_SETTINGS.automatedStartMemoryGuard,
        enabled: !DEFAULT_UNIFIED_SETTINGS.automatedStartMemoryGuard.enabled,
      },
    };
    for (const page of ["/settings/maintenance", null]) {
      expect(onOneMachine(settings, page)).toEqual({
        labels: ["Keep awake while agents work", "Memory limits for automated starts"],
        patch: {
          keepAwakeWhileAgentsWork: true,
          automatedStartMemoryGuard: DEFAULT_UNIFIED_SETTINGS.automatedStartMemoryGuard,
        },
      });
    }
  });

  // A settled or parked chat loses its tool output and worktree later, and Undo does not reopen it.
  it("never changes what is deleted, or when a chat settles or parks", () => {
    const chosen = {
      storageCleanup: { ...DEFAULT_UNIFIED_SETTINGS.storageCleanup, toolOutputAfterDays: null },
      worktreeCleanup: { mode: "off" },
      workflowSkippedRunsKept: 10_000,
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleIdleLandedHours: null,
      sidebarAutoSettleKeepPullRequests: true,
      sidebarAutoSettleOpensPullRequests: false,
      sidebarAutoSettleScheduledThreads: false,
      sidebarAutoSettleOnMerge: false,
      sidebarAutoParkIdleHours: null,
    } as const satisfies Partial<typeof DEFAULT_UNIFIED_SETTINGS>;
    // By name, so a new rule of this kind has to be added to the list above.
    const deciding = Object.keys(ServerSettings.fields).filter((key) =>
      /^sidebarAuto(Settle|Park)|Cleanup$|Kept$/.test(key),
    );
    expect(deciding.filter((key) => key !== "sidebarAutoParkHandoffCommand").toSorted()).toEqual(
      Object.keys(chosen).toSorted(),
    );

    const settings = { ...DEFAULT_UNIFIED_SETTINGS, ...chosen };
    for (const page of ["/settings/threads", "/settings/maintenance", null]) {
      expect(onOneMachine(settings, page)).toEqual({ labels: [], patch: {} });
      const project = projectScopedRestorePlan(settings, page, new Set(deciding));
      expect(project).toMatchObject({ labels: [], clearKeys: [] });
      expect(deciding.filter((key) => key in project.devicePatch)).toEqual([]);
    }
  });

  it("knows for every setting whether a reset restores or keeps it", () => {
    const restored = new Set<string>(RESTORABLE_SETTINGS.flatMap((entry) => entry.keys));
    const kept = Object.keys(KEPT_ON_RESET);
    expect(kept.filter((key) => restored.has(key))).toEqual([]);
    // A new setting goes in RESTORABLE_SETTINGS when a settings page shows it, else in KEPT_ON_RESET.
    expect(
      // The schemas, not the defaults: an optional setting has no default value.
      Object.keys({ ...ServerSettings.fields, ...ClientSettingsSchema.fields }).filter(
        (key) => !restored.has(key) && !kept.includes(key),
      ),
    ).toEqual([]);
  });

  it("covers every page when resetting everything", () => {
    expect(onOneMachine(changed, null).labels).toEqual(
      expect.arrayContaining(["Send shortcut", "Diff layout"]),
    );
  });
});
