import { interpolateMessage } from "@t3tools/shared/i18n";
import { isSecretsFeatureEnabled } from "../../env";
import { HOSTED_APP_CHANNEL } from "~/branding";
import { msg, t, type Message } from "~/i18n";
import { isElectron } from "~/env";
import { isMacPlatform, isWindowsPlatform, normalizeSearchText } from "~/lib/utils";
import { STATIC_KEYBINDING_COMMANDS, type KeybindingCommand } from "@t3tools/contracts";
import type { EnvironmentId } from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  sourceControlClients,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";
import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { commandLabel } from "./KeybindingsSettings.logic";
import type { ExtensionsTab } from "../extensions/extensionsSearch";
import type { SettingsScopeSearch } from "./settingsScope";

export type SettingsPath =
  | "/settings/general"
  | "/settings/diagnostics"
  | "/settings/voice"
  | "/settings/appearance"
  | "/settings/chat"
  | "/settings/keybindings"
  | "/settings/providers"
  | "/settings/threads"
  | "/settings/browser"
  | "/settings/source-control"
  | "/settings/connections"
  | "/settings/secrets"
  | "/settings/maintenance";

/** Pages outside Settings that people still look for from its search. */
type SettingsSearchAppPage =
  | "/projects"
  | "/scheduled-tasks"
  | "/extensions"
  | "/usage"
  | "/monitoring"
  | "/machines";

export type ProjectsSheet = "defaults" | "project";

export type SettingsSearchScope = "environment" | "environment-defaults" | "project-defaults";

export interface SettingsSearchItem {
  readonly id: string;
  readonly title: Message;
  readonly titleValues?: Readonly<Record<string, string>>;
  readonly to: SettingsPath | SettingsSearchAppPage;
  readonly extensionsTab?: ExtensionsTab;
  /**
   * On /projects: "defaults" opens the page's Defaults sheet, "project" a project's settings
   * sheet. A setting row that moved off the retired Settings > Projects page names its sheet here.
   */
  readonly projectsSheet?: ProjectsSheet;
  readonly targetId?: string;
  readonly searchTerms?: ReadonlyArray<string>;
  /** Null marks a device setting on a page whose other rows are scoped. */
  readonly scope?: SettingsSearchScope | null;
  readonly desktopOnly?: boolean;
  readonly macOnly?: boolean;
  readonly windowsOnly?: boolean;
  readonly macOrWindowsOnly?: boolean;
  readonly releaseChannelOnly?: boolean;
  readonly secretProvidersOnly?: boolean;
  readonly cloudOnly?: boolean;
  readonly environmentOnly?: boolean;
  readonly providerSettingsOnly?: boolean;
  readonly localBackendManagementOnly?: boolean;
  readonly localEnvironmentOnly?: boolean;
  readonly primaryEnvironmentOnly?: boolean;
  readonly wslAvailableOnly?: boolean;
  readonly managedTunnelOnly?: boolean;
  readonly peerLinksOnly?: boolean;
  readonly fastWorktreeCheckoutOnly?: boolean;
  readonly agentFeedbackOnly?: boolean;
  readonly textGeneratorsOnly?: boolean;
  readonly secondary?: boolean;
  readonly requiresThreadAutoSettlement?: boolean;
}

type SettingsPageSearchItem = SettingsSearchItem & { readonly to: SettingsPath };

export function isSettingsPageSearchItem(item: SettingsSearchItem): item is SettingsPageSearchItem {
  return item.to.startsWith("/settings/");
}

export interface SettingsSearchAvailability {
  readonly localEnvironmentDisabled?: boolean;
  readonly hasCloudPublicConfig: boolean;
  readonly hasEnvironment: boolean;
  readonly hasProviderSettingsEnvironment: boolean;
  readonly canManageLocalBackend: boolean;
  readonly isWslSettingsRowVisible: boolean;
  readonly hasThreadAutoSettlement: boolean;
  readonly managedTunnelActive?: boolean;
  readonly hasPeerLinkHost?: boolean;
  readonly hasFastWorktreeCheckoutEnvironment?: boolean;
  readonly hasAgentFeedbackEnvironment?: boolean;
  /** An environment without a provider allow-list, which hides text generators. */
  readonly hasTextGeneratorsEnvironment?: boolean;
  readonly hasPrimaryEnvironment?: boolean;
  readonly hasSecretProvidersEnvironment?: boolean;
}

export const SETTINGS_SECTION_LABELS: Readonly<Record<SettingsPath, Message>> = {
  "/settings/diagnostics": msg("Diagnostics"),
  "/settings/general": msg("General"),
  "/settings/voice": msg("Voice"),
  "/settings/appearance": msg("Appearance"),
  "/settings/chat": msg("Chat & diffs"),
  "/settings/keybindings": msg("Keybindings"),
  "/settings/providers": msg("Providers & models"),
  "/settings/threads": msg("Threads"),
  "/settings/browser": msg("Browser & devices"),
  "/settings/source-control": msg("Source control & worktrees"),
  "/settings/connections": msg("Machines & access"),
  "/settings/secrets": msg("Secrets"),
  "/settings/maintenance": msg("Maintenance & about"),
};

const SETTINGS_SEARCH_APP_PAGE_LABELS: Readonly<Record<SettingsSearchAppPage, Message>> = {
  "/projects": msg("Projects"),
  "/scheduled-tasks": msg("Scheduled tasks"),
  "/extensions": msg("Extensions"),
  "/usage": msg("Usage"),
  "/monitoring": msg("Monitoring"),
  "/machines": msg("Machines"),
};

export function settingsSearchSectionLabel(to: SettingsSearchItem["to"]): Message {
  return to.startsWith("/settings/")
    ? SETTINGS_SECTION_LABELS[to as SettingsPath]
    : SETTINGS_SEARCH_APP_PAGE_LABELS[to as SettingsSearchAppPage];
}

type SettingsNavGroup = {
  readonly heading: Message;
  readonly headingHidden?: true;
  readonly paths: ReadonlyArray<SettingsPath>;
};

/** Sidebar order. A group with a hidden heading is set apart on screen by space alone. */
const ALL_SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    heading: msg("Preferences"),
    headingHidden: true,
    paths: [
      "/settings/general",
      "/settings/appearance",
      "/settings/chat",
      "/settings/keybindings",
      "/settings/voice",
    ],
  },
  {
    heading: msg("Agents"),
    paths: ["/settings/providers", "/settings/threads", "/settings/browser"],
  },
  {
    heading: msg("Code"),
    paths: ["/settings/source-control"],
  },
  {
    heading: msg("Connections"),
    paths: ["/settings/connections", "/settings/secrets"],
  },
  {
    heading: msg("More"),
    headingHidden: true,
    paths: ["/settings/maintenance"],
  },
];

const SETTINGS_NAV_GROUPS_WITHOUT_SECRETS = ALL_SETTINGS_NAV_GROUPS.map((group) => ({
  ...group,
  paths: group.paths.filter((path) => path !== "/settings/secrets"),
}));

/** Sidebar groups; Secrets shows only when some environment's server enables secret providers. */
export function settingsSearchItemTitle(item: SettingsSearchItem): string {
  return t(item.title, item.titleValues);
}

export function settingsNavGroups(hasSecretProvidersEnvironment: boolean) {
  return isSecretsFeatureEnabled && hasSecretProvidersEnvironment
    ? ALL_SETTINGS_NAV_GROUPS
    : SETTINGS_NAV_GROUPS_WITHOUT_SECRETS;
}

export function keybindingSearchAnchorId<Command extends KeybindingCommand>(command: Command) {
  return `keybinding-${command}` as const;
}

const KEYBINDING_SEARCH_ITEMS = STATIC_KEYBINDING_COMMANDS.toSorted((left, right) =>
  commandLabel(left).localeCompare(commandLabel(right)),
).map((command) => {
  const defaultKeys = DEFAULT_KEYBINDINGS.filter((binding) => binding.command === command).map(
    (binding) => binding.key,
  );
  return {
    id: keybindingSearchAnchorId(command),
    title: commandLabel(command) as Message,
    to: "/settings/keybindings" as const,
    searchTerms: [command, ...defaultKeys],
    secondary: true,
    ...(defaultKeys.length === 0 ? { targetId: "keybindings" } : {}),
  };
});

export function sourceControlHostSettingsSearchId(kind: string) {
  return `source-control-host-${kind}` as const;
}

/** Each host's own settings: its accounts and token, or the fields of its settings form. */
export function sourceControlHostSearchItems(
  definitions: ReadonlyArray<SourceControlDefinition>,
): ReadonlyArray<
  SettingsPageSearchItem & { readonly id: ReturnType<typeof sourceControlHostSettingsSearchId> }
> {
  return definitions.flatMap((definition) => {
    if (!definition.settings) return [];
    const names = [definition.label, ...(definition.searchKeywords ?? [])].join(" ");
    const { credentials } = definition;
    return [
      {
        id: sourceControlHostSettingsSearchId(definition.kind),
        title: credentials ? msg("{provider} accounts and token") : msg("{provider} credentials"),
        titleValues: { provider: definition.label },
        to: "/settings/source-control" as const,
        searchTerms: [
          credentials
            ? `${names} ${credentials.cliName} account login user host switch multiple accounts disable sign in token personal access token pat api key credential`
            : `${names} ${Object.keys(definition.settings.fields).join(" ")} token credentials sign in`,
        ],
        environmentOnly: true,
        scope: "environment" as const,
      },
    ];
  });
}

/** For settings that apply to every host. */
const SOURCE_CONTROL_HOST_LABELS = sourceControlClients.definitions
  .map((definition) => definition.label)
  .join(" ");
const SOURCE_CONTROL_HOST_TERMS = sourceControlClients.definitions
  .flatMap((definition) => [definition.label, ...(definition.searchKeywords ?? [])])
  .join(" ");

export const SETTINGS_SEARCH_ITEMS = [
  {
    id: "storage-worktree-queue",
    title: msg("Worktree queue"),
    to: "/settings/maintenance",
    scope: "environment",
    searchTerms: ["disk storage branch checkout unload resume saved local parked release restore"],
  },
  {
    id: "storage-worktree-keep-when",
    targetId: "storage-worktrees",
    title: msg("Keep worktrees with local changes"),
    to: "/settings/maintenance",
    scope: "project-defaults",
    searchTerms: [
      "any local files uncommitted changes edited tracked files ignored env build output cleanup",
    ],
  },
  {
    id: "storage-delete-now",
    title: msg("Delete now"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: ["storage cleanup run now results report removed kept failed"],
  },
  {
    id: "storage-worktrees",
    title: msg("Worktree cleanup"),
    to: "/settings/maintenance",
    scope: "project-defaults",
    searchTerms: [
      "Delete worktrees with deleted threads",
      "disk storage automatic delete deleted archived threads old inactive merged settled unchanged worktrees retention days project inherit off custom",
    ],
  },
  {
    id: "storage-worktrees-location",
    title: msg("Worktree location"),
    to: "/settings/source-control",
    scope: "environment-defaults",
    searchTerms: ["worktree location folder directory path drive external disk"],
  },
  {
    id: "storage-artifacts",
    title: msg("Artifacts and logs"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [
      "disk storage delete old browser artifacts screenshots captures rotated logs cleanup retention",
    ],
  },
  {
    id: "project-defaults",
    title: msg("Project defaults and overrides"),
    to: "/settings/threads",
    searchTerms: ["model workspace environments projects inheritance checkout"],
  },
  {
    id: "project-overview",
    title: msg("Project overview"),
    to: "/projects",
    projectsSheet: "project",
    searchTerms: [
      "Pin",
      "Pinned projects come first in project pickers.",
      "name icon emoji image checkout remove delete",
    ],
  },
  {
    id: "default-model",
    title: msg("Default for new threads"),
    to: "/settings/providers",
    scope: "project-defaults",
    searchTerms: [
      "model new thread project provider reasoning effort fallback out of usage models role",
    ],
  },
  {
    id: "last-picked-model",
    title: msg("Use the last picked model"),
    to: "/settings/providers",
    scope: "environment-defaults",
    searchTerms: ["remember sticky recent previous model new threads default"],
    environmentOnly: true,
  },
  {
    id: "scheduled-task-model",
    title: msg("Scheduled tasks"),
    to: "/settings/providers",
    scope: "environment-defaults",
    searchTerms: ["scheduled task automation model default all tasks same as default"],
    environmentOnly: true,
  },
  {
    id: "fallback-model",
    title: msg("Fallback model"),
    to: "/settings/providers",
    scope: "environment-defaults",
    searchTerms: ["fallback agent provider out of usage new threads"],
    environmentOnly: true,
  },
  {
    id: "default-permissions",
    title: msg("Permissions"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [
      "new thread default runtime mode supervised approvals auto accept edits full access",
    ],
  },
  {
    id: "color-scheme",
    title: msg("Color scheme"),
    to: "/settings/appearance",
    searchTerms: ["appearance light dark system mode day night schedule"],
    targetId: "appearance",
  },
  {
    id: "theme",
    title: msg("Themes"),
    to: "/settings/appearance",
    searchTerms: ["appearance colors palette custom import"],
    targetId: "appearance",
  },
  {
    id: "device-settings-profile",
    title: msg("Use the same appearance and layout on all my devices"),
    to: "/settings/appearance",
    searchTerms: [
      "sync share follow profile fonts sidebar confirmations diff language this device other devices",
    ],
  },
  {
    // Prefixed because the slider control already owns the `appearance-contrast` id.
    id: "setting-appearance-contrast",
    title: msg("Contrast"),
    to: "/settings/appearance",
    searchTerms: ["colors borders interface"],
  },
  {
    // Prefixed because the slider control already owns the `glass-opacity` id.
    id: "setting-glass-opacity",
    title: msg("Glass opacity"),
    to: "/settings/appearance",
    searchTerms: ["transparent transparency solid menus dialogs composer"],
  },
  {
    id: "diff-color-scheme",
    title: msg("Diff colors"),
    to: "/settings/chat",
    searchTerms: ["red green blue orange additions deletions changes counts palette colorblind"],
  },
  {
    id: "chat-width",
    title: msg("Chat width"),
    to: "/settings/appearance",
    searchTerms: ["wide full width column layout messages composer monitor"],
  },
  {
    id: "calm-preset",
    title: msg("Calm preset"),
    to: "/settings/appearance",
    searchTerms: [
      "quiet calm preset compact density essentials thread details fold finished work status colors",
    ],
  },
  {
    id: "interface-density",
    title: msg("Interface density"),
    to: "/settings/appearance",
    searchTerms: ["compact comfortable spacing tight dense rows sidebar padding"],
  },
  {
    id: "status-colors",
    title: msg("Status colors"),
    to: "/settings/appearance",
    searchTerms: ["colour calm vivid quiet gray grey pulse animation working idle needs you"],
  },
  {
    id: "accent-color",
    title: msg("Accent color"),
    to: "/settings/appearance",
    searchTerms: ["colour hue palette primary buttons highlight focus ring swatch"],
  },
  {
    id: "html-preview-width",
    title: msg("HTML preview width"),
    to: "/settings/appearance",
    searchTerms: [msg("wide full width inline page render chart dashboard artifact centered")],
  },
  {
    id: "thread-details-items",
    title: msg("Thread details"),
    to: "/settings/chat",
    searchTerms: [
      "customize show hide panel card environment editor scripts branch pull request git changes servers automations lineage usage limits 5 hour weekly quota tokens context window",
    ],
  },
  {
    id: "agent-actions",
    title: msg("Ask the agent"),
    to: "/settings/chat",
    searchTerms: [
      "custom actions buttons requests prompts shortcuts commit pull request tests review thread details card command palette",
    ],
  },
  {
    id: "effort-display",
    title: msg("Effort display"),
    to: "/settings/appearance",
    searchTerms: ["reasoning effort thinking bars graph word label level composer"],
  },
  {
    id: "math-rendering",
    title: msg("Render math"),
    to: "/settings/chat",
    searchTerms: ["latex tex katex equations formulas markdown"],
  },
  {
    id: "fold-finished-work",
    title: msg("Fold finished work"),
    to: "/settings/chat",
    searchTerms: ["collapse fold tool calls rows worked for turn summary hide noise"],
  },
  {
    id: "identity-rail",
    title: msg("Identity rail"),
    to: "/settings/appearance",
    searchTerms: ["color line stripe project machine hairline sidebar header wrong chat"],
  },
  {
    id: "motion",
    title: msg("Motion"),
    to: "/settings/appearance",
    searchTerms: ["panel animations speed reduce motion calm expressive off"],
  },
  {
    id: "pause-continuous-indicators",
    title: msg("Pause continuous indicators"),
    to: "/settings/appearance",
    searchTerms: ["stop spinner pulse shimmer loop animation reduce motion"],
  },
  {
    id: "environment-identification",
    title: msg("Environment identification"),
    to: "/settings/appearance",
    searchTerms: ["dev nightly latest channel artwork pill label hide none"],
    targetId: "appearance-interface",
  },
  {
    id: "interface-font",
    title: msg("Interface font"),
    to: "/settings/appearance",
    searchTerms: ["typography family size system sans"],
  },
  {
    id: "prompt-font",
    title: msg("Prompt font"),
    to: "/settings/appearance",
    searchTerms: ["typography family size composer input"],
  },
  {
    id: "code-font",
    title: msg("Code font"),
    to: "/settings/appearance",
    searchTerms: ["typography family size monospace code blocks diffs file previews"],
  },
  {
    id: "terminal-font",
    title: msg("Terminal font"),
    to: "/settings/appearance",
    searchTerms: ["typography family size monospace output"],
  },
  {
    id: "separate-fonts",
    title: msg("Separate fonts"),
    to: "/settings/appearance",
    searchTerms: ["typography advanced prompt code terminal font family size individually"],
  },
  {
    id: "font-smoothing",
    title: msg("Font smoothing"),
    to: "/settings/appearance",
    searchTerms: ["typography text grayscale anti aliasing macos thin"],
    macOnly: true,
  },
  {
    id: "word-wrap",
    title: msg("Word wrap"),
    to: "/settings/appearance",
    searchTerms: ["long lines code blocks diffs file previews"],
  },
  {
    id: "project-grouping",
    title: msg("Project grouping"),
    to: "/settings/general",
    searchTerms: [
      "project grouping merge same repository machines environments paths monorepo sidebar",
    ],
  },
  {
    id: "snooze-options",
    title: msg("Snooze options"),
    to: "/settings/threads",
    searchTerms: ["snooze presets times later tonight tomorrow next week remind"],
    environmentOnly: true,
    scope: "environment-defaults",
  },
  {
    id: "usage-limit-recovery",
    title: msg("When a thread hits a usage limit"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [
      "snooze resume failover switch accounts usage quota rate limit reset wake recover continue",
    ],
  },
  {
    id: "redeem-usage-resets",
    title: msg("Redeem usage resets automatically"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [
      "banked reset claim limit-reset credit claude codex usage plan reset wait hours expire",
    ],
  },
  {
    id: "threadpage-token",
    title: msg("ThreadPage token"),
    to: "/settings/threads",
    scope: "environment",
    searchTerms: ["threadpage thread.page manual steps hands-on machine inbox pending token api"],
  },
  {
    id: "working-shelf",
    title: msg("Working section"),
    to: "/settings/general",
    searchTerms: ["hide fold running monitoring threads inbox sidebar shelf"],
  },
  {
    id: "fleet-strip",
    title: msg("Fleet status strip"),
    to: "/settings/general",
    searchTerms: ["fleet status strip active chats machines icons footer sidebar"],
  },
  {
    id: "nest-child-chats",
    title: msg("Nest child chats"),
    to: "/settings/general",
    searchTerms: ["tree indent fork launched parent children family sidebar group"],
  },
  {
    id: "sidebar-grouping",
    title: msg("Group threads"),
    to: "/settings/general",
    searchTerms: ["group by project folders tree boring legacy classic sidebar"],
  },
  {
    id: "scheduled-task-default-placement",
    title: msg("Show new scheduled tasks in"),
    to: "/settings/general",
    scope: "environment-defaults",
    searchTerms: ["auto pin scheduled tasks automations recurring sidebar placement window"],
  },
  {
    id: "sidebar-group-by-machine",
    title: msg("Group threads by machine"),
    to: "/settings/general",
    searchTerms: ["group by machine device environment folders tree nested projects sidebar"],
  },
  {
    id: "boring-sidebar-multiline",
    title: msg("Two-line folder rows"),
    to: "/settings/general",
    searchTerms: ["beta grouped sidebar folder rows multiline branch pull request details"],
  },

  {
    id: "tool-call-visibility",
    title: msg("Tool calls in chat"),
    to: "/settings/chat",
    searchTerms: [
      "hide tool calls commands edits searches work log activity quiet chat zen final answers only",
    ],
  },
  {
    id: "screen-reader-announcements",
    title: msg("Screen reader announcements"),
    to: "/settings/chat",
    searchTerms: [
      "accessibility a11y screen reader nvda jaws voiceover orca narrator speech announce read aloud messages activity steps",
    ],
  },
  {
    id: "screen-reader-window-title",
    title: msg("Screen reader window title"),
    to: "/settings/chat",
    searchTerms: [
      "accessibility a11y screen reader nvda jaws voiceover orca narrator window title tab title alt tab taskbar thread status order working approval",
    ],
  },
  {
    id: "guest-links",
    title: msg("Guest links"),
    to: "/settings/connections",
    scope: "environment-defaults",
    searchTerms: ["beta share guest invite link teammate watch t3 connect tunnel"],
  },
  {
    id: "linked-environments-beta",
    title: msg("Allow linked environments"),
    to: "/settings/connections",
    scope: "environment-defaults",
    searchTerms: ["beta link another machine vps peer agents work there delegate"],
  },
  {
    id: "follow-shared-settings",
    title: msg("Follow shared settings"),
    to: "/settings/connections",
    scope: "environment-defaults",
    searchTerms: ["sync all machines catch up offline same settings every machine global default"],
  },
  {
    id: "follow-shared-scheduled-tasks",
    title: msg("Follow shared scheduled tasks"),
    to: "/settings/connections",
    scope: "environment-defaults",
    searchTerms: ["sync shared scheduled tasks automations isolate work machine opt out exclude"],
  },
  {
    id: "workflows-beta",
    title: msg("Workflows"),
    to: "/settings/maintenance",
    scope: "environment",
    searchTerms: [msg("beta workflow durable runs automation steps schedule webhook folder")],
  },
  {
    id: "workflow-skipped-runs",
    title: msg("Skipped runs kept"),
    to: "/settings/maintenance",
    // Shown only while workflows are on, so search lands on the switch that turns them on.
    targetId: "workflows-beta",
    scope: "environment",
    searchTerms: [msg("workflow history retention delete old skipped runs webhook")],
  },
  {
    id: "prompt-suggestions-beta",
    title: msg("Suggest next prompt"),
    to: "/settings/chat",
    scope: "environment",
    searchTerms: ["beta tab autocomplete predict next message claude codex ghost text"],
  },
  {
    id: "simlock-hosts",
    title: msg("Simlock device hosts (alpha)"),
    to: "/settings/browser",
    scope: "environment",
    searchTerms: ["beta alpha simlock callstack simulator emulator ios android pool lease gateway"],
  },
  {
    id: "worktree-fast-checkout",
    title: msg("Fast worktree checkout"),
    to: "/settings/source-control",
    scope: "environment",
    fastWorktreeCheckoutOnly: true,
    searchTerms: ["beta fast worktree checkout clone apfs copy-on-write cache macos speed"],
  },
  {
    id: "voice-transcription-destination",
    title: msg("Transcribe with"),
    to: "/settings/voice",
    searchTerms: [
      "send microphone audio dictation destination speech voice stt transcription environment machine consent privacy cloud OpenAI Grok OpenRouter",
    ],
  },
  {
    id: "voice-microphone",
    title: msg("Microphone"),
    to: "/settings/voice",
    searchTerms: ["mic input audio device order priority preferred"],
  },
  {
    id: "dictation-shortcut-mode",
    title: msg("Dictation shortcut"),
    to: "/settings/voice",
    searchTerms: ["speech voice keyboard hotkey hold toggle auto"],
  },
  {
    id: "speech-language",
    title: msg("Transcription language"),
    to: "/settings/voice",
    searchTerms: ["speech voice translate english auto detect"],
  },
  {
    id: "speech-dictionary",
    title: msg("Dictionary"),
    to: "/settings/voice",
    searchTerms: ["Your dictionary", "speech voice transcription vocabulary names glossary alias"],
  },
  {
    id: "speech-project-dictionary",
    title: msg("Project dictionary"),
    to: "/settings/voice",
    scope: "project-defaults",
    searchTerms: [
      "speech voice transcription vocabulary shared dictionary team environment glossary",
    ],
  },
  {
    id: "speech-post-processing-model",
    title: msg("Cleanup model"),
    to: "/settings/voice",
    scope: "environment",
    searchTerms: ["speech voice transcript cleanup provider model post-processing"],
  },
  {
    id: "speech-correction-word",
    title: msg("Correction cue"),
    to: "/settings/voice",
    searchTerms: ["speech voice cleanup sorry scratch that fix mistake"],
  },
  {
    id: "speech-silence-filtering",
    title: msg("Silence filtering"),
    to: "/settings/voice",
    searchTerms: ["voice speech vad silero pauses noise"],
  },
  {
    id: "remove-filler-words",
    title: msg("Remove filler words"),
    to: "/settings/voice",
    searchTerms: ["voice speech transcription hesitation um uh cleanup"],
  },
  {
    id: "speech-post-processing",
    title: msg("Clean up transcripts"),
    to: "/settings/voice",
    searchTerms: ["speech transcription polish clean provider prompt post-processing"],
  },
  {
    id: "speech-models",
    title: msg("Transcription models"),
    to: "/settings/voice",
    searchTerms: [
      "speech voice stt download whisper parakeet canary moonshine accuracy speed benchmark languages",
    ],
  },
  {
    id: "speech-hardware",
    title: msg("Transcription hardware and model unloading"),
    to: "/settings/voice",
    searchTerms: ["speech voice stt advanced gpu cpu acceleration memory unload idle"],
  },
  {
    id: "speech-streaming",
    title: msg("Streaming transcription"),
    to: "/settings/voice",
    searchTerms: ["speech voice stt advanced native live preview batch after stopping slow lag"],
  },
  {
    id: "microphone-test",
    title: msg("Test microphone"),
    to: "/settings/voice",
    searchTerms: ["test mic audio playback loopback record input level"],
  },
  {
    id: "transcription-test",
    title: msg("Test model"),
    to: "/settings/voice",
    searchTerms: ["test voice speech model transcription recognition"],
  },
  {
    id: "auto-settle-inactive-threads",
    title: msg("Auto-settle inactive threads"),
    to: "/settings/threads",
    searchTerms: ["sidebar inactivity days no activity automatically"],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "auto-settle-idle-landed-threads",
    title: msg("Auto-settle finished threads whose work landed"),
    to: "/settings/threads",
    searchTerms: ["idle hours worktree merged landed clean sidebar automatically"],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "stalled-threads",
    title: msg("Mark stalled threads"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: ["stuck hung frozen quiet silent no events no progress working needs you"],
  },
  {
    id: "park-idle-threads",
    title: msg("Park idle worktree threads"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: ["idle worktree repository slot capacity abandoned parked"],
  },
  {
    id: "park-idle-thread-hours",
    title: msg("Hours idle before parking"),
    to: "/settings/threads",
    targetId: "park-idle-threads",
    scope: "environment-defaults",
    searchTerms: ["idle worktree repository slot capacity abandoned parked hours"],
  },
  {
    id: "minutes-before-stalled",
    title: msg("Minutes without events before Stalled"),
    to: "/settings/threads",
    targetId: "stalled-threads",
    scope: "environment-defaults",
    searchTerms: ["stuck hung frozen quiet silent timeout threshold"],
  },
  {
    id: "compact-idle-threads",
    title: msg("Compact idle threads"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: ["claude context compaction idle cache tokens usage summary resume"],
  },
  {
    id: "auto-settle-merged-threads",
    title: msg("Auto-settle merged threads"),
    to: "/settings/threads",
    searchTerms: ["pull request merge closed automatically sidebar"],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "auto-settle-scheduled-threads",
    title: msg("Auto-settle finished threads an agent started"),
    to: "/settings/threads",
    searchTerms: ["schedule automation launched agent chat completed finished pending sidebar"],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "auto-settle-opens-pull-requests",
    title: msg("Open a PR for unmerged work"),
    to: "/settings/threads",
    searchTerms: ["pull request worktree unmerged commit auto-settle sidebar"],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "keep-threads-with-pull-requests",
    title: msg("Keep threads with a PR"),
    to: "/settings/threads",
    targetId: "auto-settle-inactive-threads",
    searchTerms: ["pull request inactivity auto-settle merge close sidebar"],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "days-before-auto-settle",
    title: msg("Days of inactivity before auto-settle"),
    to: "/settings/threads",
    targetId: "auto-settle-inactive-threads",
    searchTerms: ["thread timeout activity sidebar"],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "thread-notifications",
    title: msg("Thread notifications"),
    to: "/settings/general",
    searchTerms: [
      "notification sound alert completion input approval desktop in-app toasts popup volume failed done needs you per-event preview",
    ],
  },
  {
    id: "language",
    title: msg("Language"),
    to: "/settings/general",
    searchTerms: [
      "locale translation interface display ukrainian українська english deutsch german español spanish français french português portuguese brasil brazilian chinese 中文 japanese 日本語 korean 한국어 russian русский sprache idioma langue 语言 言語 언어 язык",
    ],
  },
  {
    id: "time-format",
    title: msg("Time format"),
    to: "/settings/general",
    searchTerms: ["timestamp clock locale system browser os 12 hour 24 hour"],
  },
  {
    id: "response-streaming",
    title: msg("Response streaming"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["output token paragraph buffered wait turn legacy"],
  },
  {
    id: "hide-whitespace-changes",
    title: msg("Hide whitespace changes"),
    to: "/settings/chat",
    searchTerms: ["diff ignore spaces edits default"],
  },
  {
    id: "default-diff-file-state",
    title: msg("Default diff file state"),
    to: "/settings/chat",
    searchTerms: ["collapsed expanded collapse expand files pull request pr code tab"],
  },
  {
    id: "diff-layout",
    title: msg("Diff layout"),
    to: "/settings/chat",
    searchTerms: ["stacked split side by side unified inline view"],
  },
  {
    id: "proactive-panels",
    title: msg("Open pull requests and changes panels proactively"),
    to: "/settings/chat",
    searchTerms: ["proactive automatically open diff pull request pr right panel agent completion"],
  },
  {
    id: "skill-availability",
    title: msg("Skill availability"),
    to: "/settings/chat",
    scope: "project-defaults",
    searchTerms: ["skills shared across models by provider dollar $ slash /"],
  },
  {
    id: "skills-in-slash-menu",
    title: msg("Show skills in slash menu"),
    to: "/settings/chat",
    searchTerms: ["command menu dollar $ slash /"],
  },
  {
    id: "composer-rich-text",
    title: msg("Rich text composer"),
    to: "/settings/chat",
    searchTerms: ["composer rich text tiptap bold italic markdown styled wysiwyg"],
  },
  {
    id: "send-shortcut",
    title: msg("Send shortcut"),
    to: "/settings/keybindings",
    searchTerms: ["enter return command ctrl multiline prompt new line composer"],
  },
  {
    id: "follow-up-behavior",
    title: msg("Follow-up behavior"),
    to: "/settings/chat",
    searchTerms: ["queue steer stop and send restart interrupt running turn default composer"],
  },
  {
    id: "provider-updates",
    title: msg("Provider updates"),
    to: "/settings/maintenance",
    searchTerms: [
      "check notify automatically install update provider cli launch startup model catalog versions installed newer available codex claude cursor grok fx kiro opencode",
    ],
    scope: "environment-defaults",
  },
  {
    id: "side-thread-open-target",
    title: msg("Open subagents and side chats in"),
    to: "/settings/chat",
    searchTerms: [
      msg(
        "subagent side chat linked thread click right panel side panel main view command ctrl middle click",
      ),
    ],
  },
  {
    id: "install-updates-automatically",
    title: msg("Install updates automatically"),
    to: "/settings/maintenance",
    searchTerms: [
      "automatic auto install update release restart idle background service server desktop",
    ],
    scope: "environment-defaults",
  },
  {
    id: "automatic-update-time",
    title: msg("Automatic update time"),
    to: "/settings/maintenance",
    searchTerms: ["automatic update install daily schedule time restart release"],
    scope: "environment-defaults",
  },
  {
    id: "continue-threads-after-server-update",
    title: msg("Continue threads after restarts"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [
      "resume running active interrupted work restart reboot machine crash desktop update automatically",
    ],
  },
  {
    id: "retry-threads-after-network-errors",
    title: msg("Retry threads after network errors"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [
      "resume continue failed work internet connection offline outage power cut wifi dns lost network overloaded overload 529 busy provider automatically",
    ],
  },
  {
    id: "keep-awake-while-agents-work",
    title: msg("Keep awake while agents work"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: ["caffeinate sleep prevent stay awake power laptop lid inhibit"],
  },
  {
    id: "background-activity",
    title: msg("Background activity"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [
      "balanced performance battery saver advanced git fetch provider health refresh host power monitor idle policy",
    ],
  },
  {
    id: "new-threads",
    title: msg("New threads"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: ["default workspace mode draft local worktree"],
  },
  {
    id: "worktree-submodules",
    title: msg("Submodules"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: ["git submodule init recursive top-level none worktree t3.json"],
  },
  {
    id: "start-from-origin",
    title: msg("Start from remote"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: ["new worktrees start remote origin latest fetched branch local"],
  },
  {
    id: "add-project-starts-in",
    title: msg("Add project starts in"),
    to: "/projects",
    projectsSheet: "defaults",
    scope: "environment-defaults",
    searchTerms: ["base directory folder browser path home"],
  },
  {
    id: "import-agent-conversations",
    title: msg("Import conversations"),
    to: "/projects",
    projectsSheet: "defaults",
    scope: "project-defaults",
    searchTerms: [
      "claude code codex pi history sessions transcripts sync existing past old chats bring in",
    ],
  },
  {
    id: "ghq-clone-layout",
    title: msg("Clone into host folders"),
    to: "/projects",
    projectsSheet: "defaults",
    scope: "environment-defaults",
    searchTerms: ["ghq clone destination host owner repository root layout"],
  },
  {
    id: "unpin-confirmation",
    title: msg("Unpin confirmation"),
    to: "/settings/general",
    searchTerms: ["ask before thread pinned section"],
  },
  {
    id: "archive-confirmation",
    title: msg("Archive confirmation"),
    to: "/settings/general",
    searchTerms: ["ask before thread second click inline action"],
  },
  {
    id: "delete-confirmation",
    title: msg("Delete confirmation"),
    to: "/settings/general",
    searchTerms: ["ask before thread chat history"],
  },
  {
    id: "terminal-close-confirmation",
    title: msg("Confirm before ending terminal sessions"),
    to: "/settings/general",
    searchTerms: [
      "terminal close confirmation ask before delete stop process shell console history",
    ],
  },
  {
    id: "quit-confirmation",
    title: msg("Quit shortcut"),
    to: "/settings/keybindings",
    searchTerms: ["confirmation desktop app exit direct hold double click press twice"],
    desktopOnly: true,
  },
  {
    id: "close-window-to-tray",
    title: msg("Keep running in the tray"),
    to: "/settings/keybindings",
    searchTerms: ["close window quit exit system tray notification area background agents"],
    desktopOnly: true,
    windowsOnly: true,
  },
  {
    id: "text-generation-model",
    title: msg("Titles and background text"),
    to: "/settings/providers",
    scope: "project-defaults",
    searchTerms: [
      "text generation model generated thread titles source control content default provider",
    ],
  },
  {
    id: "thread-title-instructions",
    title: msg("Thread title instructions"),
    to: "/settings/providers",
    scope: "project-defaults",
    searchTerms: ["generated thread titles prompt custom style naming rename regenerate"],
  },
  {
    id: "app-version",
    title: msg("Version"),
    to: "/settings/maintenance",
    searchTerms: ["about check for updates download install upgrade release"],
  },
  {
    id: "update-track",
    title: msg("Update track"),
    to: "/settings/maintenance",
    searchTerms: ["release channel stable latest nightly prerelease"],
    releaseChannelOnly: true,
  },
  {
    id: "cli-command",
    title: msg("t3 command"),
    to: "/settings/maintenance",
    searchTerms: ["cli terminal shell path install command line"],
    desktopOnly: true,
  },
  {
    id: "open-at-login",
    title: msg("Open at login"),
    to: "/settings/maintenance",
    searchTerms: ["start launch automatically sign in startup boot login items run"],
    desktopOnly: true,
    macOrWindowsOnly: true,
  },
  {
    id: "mobile-app",
    title: msg("Mobile app"),
    to: "/settings/maintenance",
    searchTerms: ["phone tablet iPhone iPad iOS Android App Store Google Play QR"],
  },
  {
    id: "welcome-page",
    title: msg("Welcome page"),
    to: "/settings/maintenance",
    primaryEnvironmentOnly: true,
    searchTerms: ["onboarding setup first run getting started agents import projects"],
  },
  {
    id: "privacy-policy",
    title: msg("Privacy policy"),
    to: "/settings/maintenance",
    searchTerms: ["telemetry analytics usage data tracking legal opt out"],
  },
  {
    id: "telemetry-export",
    title: msg("OpenTelemetry export"),
    to: "/settings/diagnostics",
    targetId: "telemetry-export",
    scope: "environment",
    searchTerms: ["OTel OTLP telemetry export endpoints logs traces metrics Grafana"],
  },
  {
    id: "ui-feedback",
    title: msg("UI feedback"),
    to: "/settings/diagnostics",
    targetId: "ui-feedback",
    searchTerms: ["annoyance capture screenshot note usage counters clicks export markdown"],
  },
  {
    id: "ui-feedback-reminder",
    title: msg("Evening reminder"),
    to: "/settings/diagnostics",
    targetId: "ui-feedback-reminder",
    searchTerms: ["UI feedback annoy reminder evening daily"],
  },
  {
    id: "diagnostics",
    title: msg("Diagnostics"),
    to: "/settings/diagnostics",
    searchTerms: [
      "logs traces processes resource history failures spans cpu memory",
      "Live Processes",
      "Latest Failures",
      "Most Common Failures",
      "Slowest Spans",
      "Top Span Names",
    ],
  },
  {
    id: "why-did-it-die",
    title: msg("Why did it die?"),
    to: "/settings/diagnostics",
    targetId: "why-did-it-die",
    searchTerms: ["crash stall freeze oom out of memory kill disconnect restart incident"],
  },
  {
    id: "agent-feedback",
    title: msg("Agent feedback"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    agentFeedbackOnly: true,
    searchTerms: [
      msg("report bug problem t3 team send feedback agents tools automatic when i ask"),
    ],
  },
  {
    id: "recent-notices",
    title: msg("Recent notices"),
    to: "/settings/diagnostics",
    targetId: "recent-notices",
    searchTerms: ["toasts notifications activity log emitters noisy"],
  },
  {
    id: "open-source-licenses",
    title: msg("Open source licenses"),
    to: "/settings/maintenance",
    searchTerms: ["Third-party notices"],
  },
  {
    id: "setup-wizard",
    title: msg("Setup wizard"),
    to: "/settings/maintenance",
    searchTerms: ["onboarding welcome first run import projects agents connect run setup again"],
  },
  {
    id: "keybindings",
    title: msg("Keybindings"),
    to: "/settings/keybindings",
    searchTerms: ["keyboard shortcuts hotkeys commands bindings json"],
  },
  ...KEYBINDING_SEARCH_ITEMS,
  {
    id: "snap-shot-enabled",
    title: msg("Window capture"),
    searchTerms: ["snapshots snapshot window capture screenshot attach draft"],
    to: "/settings/chat",
    desktopOnly: true,
  },
  {
    id: "snap-shot-accessibility",
    title: msg("Include app text"),
    to: "/settings/chat",
    desktopOnly: true,
    targetId: "snap-shot-enabled",
    searchTerms: [
      "capture accessibility data text UI structure elements privacy omit agent context",
    ],
  },
  {
    id: "snap-shot-shortcut",
    title: msg("Capture shortcut"),
    to: "/settings/chat",
    desktopOnly: true,
  },
  {
    id: "snap-shot-sound",
    title: msg("Capture sound"),
    to: "/settings/chat",
    desktopOnly: true,
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-flash",
    title: msg("Capture flash"),
    to: "/settings/chat",
    desktopOnly: true,
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-animations",
    title: msg("Capture animations"),
    to: "/settings/chat",
    desktopOnly: true,
    targetId: "snap-shot-enabled",
  },
  {
    id: "providers",
    title: msg("Providers"),
    to: "/settings/providers",
    searchTerms: [
      "ChatGPT account",
      "agents cli codex claude cursor grok fx kiro muse pi acp opencode antigravity google sign in sign out install subscription instances authentication api key models configuration binary path config directory codex_home grok_home pi_coding_agent_dir shadow home endpoint arguments environment variables display name accent color custom favorite hidden auto compact native sessions import resume",
    ],
  },
  {
    id: "account-failover",
    title: msg("Account order"),
    to: "/settings/providers",
    scope: "environment",
    searchTerms: [
      "account order failover switch accounts usage limit quota multiple accounts priority second account",
    ],
    providerSettingsOnly: true,
  },
  {
    id: "delegated-task-models",
    title: msg("Delegated tasks"),
    to: "/settings/providers",
    scope: "environment",
    searchTerms: [
      "delegate subagent child task coordinator implementer implementation research review design test role primary secondary model provider",
    ],
    providerSettingsOnly: true,
  },
  {
    id: "usage-providers",
    title: msg("Usage providers"),
    to: "/settings/providers",
    searchTerms: [
      "usage sources CLIProxyAPI CLI proxy hub quota subscription limits management key add remove",
    ],
    providerSettingsOnly: true,
  },
  {
    id: "text-generators",
    title: msg("Text generators"),
    to: "/settings/providers",
    searchTerms: [
      "model api api key openai openrouter anthropic ollama lm studio custom endpoint base url thread titles commit messages",
    ],
    providerSettingsOnly: true,
    textGeneratorsOnly: true,
  },
  {
    id: "provider-health-check-interval",
    title: msg("Health check interval"),
    to: "/settings/maintenance",
    searchTerms: ["refresh availability versions auth state models background probes seconds off"],
    environmentOnly: true,
    scope: "environment-defaults",
  },
  {
    id: "automated-start-memory-guard",
    title: msg("Wait for memory before automated starts"),
    to: "/settings/maintenance",
    searchTerms: [
      "memory ram out of memory pressure compressor swap scheduled tasks delegated tasks emulator simulator kernel panic crash hold skip",
    ],
    environmentOnly: true,
    scope: "environment",
  },
  {
    id: "automated-start-memory-limits",
    title: msg("Memory limits for automated starts"),
    to: "/settings/maintenance",
    searchTerms: ["memory compressor share percent reserve gib available threshold"],
    environmentOnly: true,
    scope: "environment",
  },
  {
    id: "agent-browser-access",
    title: msg("Agent browser access"),
    to: "/settings/browser",
    scope: "project-defaults",
    searchTerms: ["allow disable enable open drive preview tools sessions project override"],
  },
  {
    id: "agent-terminal-access",
    title: msg("Agent terminal access"),
    to: "/settings/browser",
    scope: "project-defaults",
    searchTerms: [
      "allow disable enable read run type commands terminal output shell dev server logs project override",
    ],
  },
  {
    id: "device-sources",
    title: msg("Device sources"),
    to: "/settings/browser",
    scope: "environment-defaults",
    searchTerms: [
      "device hosts ssh remote mac mini identity key connection eas expo cloud simlock pool gateway local simulators",
    ],
  },
  {
    id: "agent-device-access",
    title: msg("Agents can use devices"),
    to: "/settings/browser",
    scope: "project-defaults",
    targetId: "devices",
    searchTerms: ["allow simulator emulator ios android drive tools sessions"],
  },
  {
    id: "device-hub",
    title: msg("Use devices"),
    to: "/settings/browser",
    scope: "environment-defaults",
    targetId: "devices",
    searchTerms: ["device hub simulator emulator ios android install start version"],
  },
  {
    id: "device-platform-support",
    title: msg("Local simulators"),
    to: "/settings/browser",
    targetId: "device-sources",
    searchTerms: ["simulator support xcode android studio sdk avd runtime"],
  },
  {
    id: "browser-profiles",
    title: msg("Browser profiles"),
    to: "/settings/browser",
    targetId: "browser",
    desktopOnly: true,
  },
  {
    id: "browser-assistants",
    title: msg("Web assistants"),
    to: "/settings/browser",
    searchTerms: ["chatgpt dot dots claude duet openai anthropic assistant agent account"],
    desktopOnly: true,
  },
  {
    id: "browser-default-profile",
    title: msg("Default browser profile"),
    to: "/settings/browser",
    targetId: "browser-profiles",
    desktopOnly: true,
  },
  {
    id: "browser-default-viewport",
    title: msg("Default browser viewport"),
    to: "/settings/browser",
    searchTerms: ["preview size width height device desktop mobile rotate"],
    desktopOnly: true,
  },
  {
    id: "browser-default-zoom",
    title: msg("Default browser zoom"),
    to: "/settings/browser",
    searchTerms: ["preview page scale tabs percent"],
    desktopOnly: true,
  },
  {
    id: "browser-default-appearance",
    title: msg("Default browser appearance"),
    to: "/settings/browser",
    searchTerms: ["preview color scheme light dark system os"],
    desktopOnly: true,
  },
  {
    id: "browser-recording-frame-rate",
    title: msg("Browser recording frame rate"),
    to: "/settings/browser",
    desktopOnly: true,
  },
  {
    id: "browser-recording-key-presses",
    title: msg("Show key presses in recordings"),
    to: "/settings/browser",
    searchTerms: ["browser preview keyboard shortcuts keystrokes overlay capture"],
    desktopOnly: true,
  },
  {
    id: "browser-recording-mouse-presses",
    title: msg("Show mouse presses in recordings"),
    to: "/settings/browser",
    searchTerms: ["browser preview clicks buttons drag overlay capture"],
    desktopOnly: true,
  },
  {
    id: "browser-link-target",
    title: msg("Open links in"),
    to: "/settings/browser",
    searchTerms: ["links default browser in-app browser external open"],
    desktopOnly: true,
  },
  {
    id: "browser-search-engine",
    title: msg("Search engine"),
    to: "/settings/browser",
    searchTerms: ["address bar duckduckgo google bing brave kagi ecosia custom url"],
  },
  {
    id: "pull-request-links-open-in-app",
    title: msg("Open pull requests in T3.CodeShip"),
    to: "/settings/source-control",
    searchTerms: [
      `pr commit links ${SOURCE_CONTROL_HOST_LABELS} browser external click default pull request view panel`,
    ],
    scope: null,
  },
  {
    id: "browser-auto-show-floating-preview",
    title: msg("Auto-show floating preview"),
    to: "/settings/browser",
    searchTerms: ["agent opens browser device simulator pop into view hide"],
    desktopOnly: true,
  },
  {
    id: "automatic-pull",
    title: msg("Automatically pull"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: ["auto pull default branch current checkout fast forward upstream"],
  },
  {
    id: "remove-agent-credits-on-merge",
    title: msg("Remove agent credits when merging"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: [
      `pull request ${SOURCE_CONTROL_HOST_LABELS} squash co-authored-by attribution claude codex generated`,
    ],
  },
  {
    id: "pull-request-merge-method",
    title: msg("Default merge method"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: ["pull request merge squash rebase last selected"],
  },
  {
    id: "issue-trackers",
    title: msg("Issue trackers"),
    to: "/settings/source-control",
    // Trackers connect and bind per machine, so the section works on one machine at a time.
    scope: "environment",
    searchTerms: ["linear jira issues tracker team api key connect bind project"],
  },
  {
    id: "source-control",
    title: msg("Source control"),
    to: "/settings/source-control",
    scope: "environment",
    searchTerms: [
      `version control git ${SOURCE_CONTROL_HOST_TERMS} hosting integrations credentials scan server environment`,
    ],
  },
  {
    id: "git-fetch-interval",
    title: msg("Git fetch interval"),
    to: "/settings/maintenance",
    searchTerms: [
      "automatic remote branch refresh background credentials security keys seconds off",
    ],
    environmentOnly: true,
    scope: "environment-defaults",
  },
  {
    id: "worktree-branch-naming",
    title: msg("Worktree branch naming"),
    to: "/settings/source-control",
    searchTerms: ["static semantic prefix custom prompt instructions feat fix refactor chore"],
    environmentOnly: true,
    scope: "project-defaults",
  },
  ...sourceControlHostSearchItems(sourceControlClients.definitions),
  {
    id: "source-control-writing-style",
    title: msg("Commit and pull request writing"),
    to: "/settings/source-control",
    searchTerms: [
      "repository conventions conventional commits custom instructions commit messages change pr pull request merge request titles descriptions body style prompt write my own",
    ],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "follow-change-request-templates",
    title: msg("Follow pull request templates"),
    to: "/settings/source-control",
    searchTerms: ["repository pr pull request merge request change request description structure"],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "source-control-writer-model",
    title: msg("Commit and pull request writing model"),
    to: "/settings/providers",
    searchTerms: [
      "source control writer model override generated commit change request pr titles descriptions branch bookmark",
    ],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "review-guides",
    title: msg("Review guides (beta)"),
    to: "/settings/source-control",
    searchTerms: ["pull request pr guided review guide tour beta experimental"],
    environmentOnly: true,
  },
  {
    id: "review-guide-model",
    title: msg("Review guides"),
    to: "/settings/providers",
    searchTerms: ["review guide model pull request pr guided review guide brief maintainer"],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "review-guide-instructions",
    title: msg("Review guide instructions"),
    to: "/settings/source-control",
    targetId: "review-guides",
    searchTerms: ["pull request pr guided review guide preferences taste prompt custom"],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "project-actions",
    title: msg("Actions"),
    to: "/projects",
    projectsSheet: "project",
    searchTerms: ["commands scripts setup run dev server checkout worktree t3.json import"],
  },
  {
    id: "project-repositories",
    title: msg("Repositories"),
    to: "/projects",
    projectsSheet: "project",
    searchTerms: [msg("tracked folders multi repo workspace code-workspace rescan add folder")],
  },
  {
    id: "environment-icon",
    title: msg("Environment icon"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: ["machine glyph sidebar mac mini studio laptop desktop server cloud vm"],
  },
  {
    id: "local-environment",
    title: msg("Local environment"),
    to: "/settings/connections",
    searchTerms: ["turn off on disable enable local server agents remote only restart"],
    desktopOnly: true,
  },
  {
    id: "network-access",
    title: msg("Network access"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: ["expose backend remote pairing local machine interfaces host restart"],
    localBackendManagementOnly: true,
  },
  {
    id: "tailscale-https",
    title: msg("Tailscale HTTPS"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: ["serve magicdns endpoint remote secure network"],
    desktopOnly: true,
    localBackendManagementOnly: true,
  },
  {
    id: "wsl-backend",
    title: msg("WSL backend"),
    to: "/settings/connections",
    searchTerms: [
      "windows subsystem linux distro second server projects stop windows backend restart wsl only",
    ],
    desktopOnly: true,
    windowsOnly: true,
    localBackendManagementOnly: true,
    wslAvailableOnly: true,
  },
  {
    id: "t3-connect",
    localEnvironmentOnly: true,
    title: msg("T3 Connect"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: ["managed tunnel cloud other devices remote tunnels limit t3 chat"],
    desktopOnly: true,
    cloudOnly: true,
  },
  {
    id: "mcp-url",
    localEnvironmentOnly: true,
    title: msg("MCP URL"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: [msg("outside agents chatgpt claude codex hosted bot oauth server address copy")],
  },
  {
    id: "connect-device-approval",
    title: msg("Require approval for new devices"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: ["t3 connect devices approve deny trust revoke pairing code security account"],
    cloudOnly: true,
    managedTunnelOnly: true,
  },
  {
    id: "hold-webhooks-while-offline",
    localEnvironmentOnly: true,
    title: msg("Hold webhooks while offline"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: ["webhook automations offline queue mailbox t3 connect"],
    cloudOnly: true,
    managedTunnelOnly: true,
  },
  {
    id: "publish-agent-activity",
    localEnvironmentOnly: true,
    title: msg("Publish agent activity"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: ["mobile push notifications live activities cloud tunnel"],
    cloudOnly: true,
  },
  {
    id: "preview-tunnel",
    title: msg("Preview tunnel"),
    to: "/settings/connections",
    targetId: "connections-environment",
    searchTerms: [
      msg("localhost loopback port forwarding open on this device browser tabs stream security"),
    ],
  },
  {
    id: "connections-environment",
    title: msg("This machine"),
    to: "/settings/connections",
    searchTerms: [
      "connections server backend local remote access administrative permissions scope pairing links qr code authorized clients sessions revoke endpoint",
    ],
  },
  {
    id: "linked-environments",
    peerLinksOnly: true,
    title: msg("Linked environments"),
    to: "/settings/connections",
    targetId: "linked-environments",
    searchTerms: ["link peer another machine vps agents work there handoff pairing code"],
  },
  {
    id: "remote-environments",
    title: msg("Environments"),
    to: "/settings/connections",
    searchTerms: ["add pair backend host code ssh config agent tunnel saved t3 connect"],
  },
  {
    id: "machine-setting-differences",
    title: msg("Differences between machines"),
    to: "/settings/connections",
    searchTerms: [
      "compare machines environments settings mismatch sync same settings everywhere copy value",
    ],
  },
  {
    id: "load-balancing",
    title: msg("Load balancing"),
    to: "/settings/connections",
    searchTerms: [
      "automatic machine environment resources cpu memory capacity preference weight shared projects",
    ],
  },
  {
    id: "pull-request-routing",
    title: msg("Pull request sharing"),
    to: "/settings/connections",
    searchTerms: [
      `pull request routing trusted environments shared credentials permissions read actions source control ${SOURCE_CONTROL_HOST_LABELS}`,
    ],
  },
  {
    id: "secret-providers",
    title: msg("Secret providers"),
    to: "/settings/secrets",
    searchTerms: ["1password vault credentials api key"],
    secretProvidersOnly: true,
  },
  {
    id: "secret-providers-add",
    title: msg("Add secret provider"),
    to: "/settings/secrets",
    targetId: "secret-providers",
    searchTerms: ["new 1password vault op cli account"],
    secretProvidersOnly: true,
  },
  {
    id: "archive",
    title: msg("Archived threads"),
    to: "/settings/threads",
    searchTerms: ["archive restore reopen deleted history projects search open read delete"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export const SETTINGS_SEARCH_APP_PAGES: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "scheduled-tasks-page",
    title: msg("Scheduled tasks"),
    to: "/scheduled-tasks",
    searchTerms: ["automations recurring cron schedule webhook run history"],
  },
  {
    id: "mcp-servers-page",
    title: msg("MCP servers"),
    to: "/extensions",
    extensionsTab: "mcp",
    searchTerms: [
      "mcp model context protocol servers tools connectors turn off disable enable edit",
    ],
  },
  {
    id: "plugins-page",
    title: msg("Plugins"),
    to: "/extensions",
    extensionsTab: "plugins",
    searchTerms: ["plugins marketplace extensions install"],
  },
  {
    id: "skills-page",
    title: msg("Skills"),
    to: "/extensions",
    extensionsTab: "skills",
    searchTerms: ["skills slash commands agents"],
  },
  {
    id: "usage-page",
    title: msg("Usage"),
    to: "/usage",
    searchTerms: ["usage limits tokens cost spend rate limit account failover"],
  },
  {
    id: "monitoring-page",
    title: msg("Monitoring"),
    to: "/monitoring",
    searchTerms: [
      "monitoring process slow weak points time lost steps timeline queue retries failures bottleneck",
    ],
  },
  {
    id: "machines-page",
    title: msg("Machines"),
    to: "/machines",
    searchTerms: ["machines resources cpu ram memory disk space swap load uptime"],
  },
];

export type SettingsSearchItemId = (typeof SETTINGS_SEARCH_ITEMS)[number]["id"];

/** The rows with the one shape every consumer reads, whatever page each lives on. */
const SEARCH_ITEMS: ReadonlyArray<SettingsSearchItem> = SETTINGS_SEARCH_ITEMS;
const SEARCH_ITEMS_BY_ID = new Map(SEARCH_ITEMS.map((item) => [item.id, item] as const));

const SETTINGS_CATEGORY_SCOPES: Readonly<Record<SettingsPath, SettingsSearchScope | null>> = {
  "/settings/diagnostics": null,
  "/settings/general": null,
  "/settings/voice": null,
  "/settings/appearance": null,
  "/settings/chat": null,
  "/settings/keybindings": null,
  "/settings/providers": null,
  "/settings/threads": null,
  "/settings/browser": null,
  "/settings/source-control": "environment-defaults",
  "/settings/connections": null,
  "/settings/secrets": null,
  "/settings/maintenance": null,
};

const RENAMED_SETTINGS_PATHS: Readonly<Record<string, SettingsPath>> = {
  "/settings/integrations": "/settings/browser",
  "/settings/storage": "/settings/maintenance",
  "/settings/beta": "/settings/general",
  "/settings/labs": "/settings/general",
  "/settings/diffs": "/settings/chat",
  "/settings/snap-shot": "/settings/chat",
  "/settings/devices": "/settings/browser",
  "/settings/worktrees": "/settings/source-control",
  "/settings/access": "/settings/connections",
  "/settings/about": "/settings/maintenance",
};
const SPLIT_SETTINGS_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/source-control",
  "/settings/connections",
  "/settings/threads",
  "/settings/maintenance",
  "/settings/chat",
  "/settings/providers",
  "/settings/keybindings",
  "/settings/browser",
  ...Object.keys(RENAMED_SETTINGS_PATHS),
]);
// Section anchors that moved but are not search results themselves.
const MOVED_SECTION_ANCHORS: Readonly<Record<string, SettingsPath>> = {
  "storage-cleanup": "/settings/maintenance",
  "storage-artifacts": "/settings/maintenance",
  recovery: "/settings/threads",
  "diagnostics-section": "/settings/diagnostics",
  "authorized-clients": "/settings/connections",
  "new-thread-models": "/settings/providers",
  "text-generation": "/settings/providers",
  "source-control-models": "/settings/providers",
  "worktree-creation": "/settings/source-control",
  "worktree-branches": "/settings/source-control",
  about: "/settings/maintenance",
  legal: "/settings/maintenance",
  devices: "/settings/browser",
  "device-sources": "/settings/browser",
  "snap-shot": "/settings/chat",
  diffs: "/settings/chat",
  "pull-requests": "/settings/chat",
};

const CONSOLIDATED_SETTING_ANCHORS: Readonly<Record<string, string>> = {
  "usage-limits": "recovery",
  "auto-resume-limited-threads": "usage-limit-recovery",
  "snooze-limited-threads": "usage-limit-recovery",
  "in-app-notifications": "thread-notifications",
  "provider-update-checks": "provider-updates",
  "auto-update-providers": "provider-updates",
};

export const consolidatedSettingsAnchor = (hash: string) =>
  CONSOLIDATED_SETTING_ANCHORS[hash] ?? hash;

/** Where an old settings link now lives. Its anchor finds the page its row moved to. */
export function movedSettingsPath(pathname: string, hash: string): SettingsPath | null {
  if (!SPLIT_SETTINGS_PATHS.has(pathname)) return null;
  hash = consolidatedSettingsAnchor(hash);
  const items = SEARCH_ITEMS.filter(isSettingsPageSearchItem);
  const anchored = hash
    ? (items.find((item) => item.id === hash) ?? items.find((item) => item.targetId === hash))
    : undefined;
  const to =
    anchored?.to ?? MOVED_SECTION_ANCHORS[hash] ?? RENAMED_SETTINGS_PATHS[pathname] ?? null;
  return to === pathname ? null : to;
}

/** The scope a setting's value varies by: its own declaration, else its page's. */
function settingsSearchItemScope(item: SettingsSearchItem): SettingsSearchScope | null {
  if (item.scope !== undefined) return item.scope;
  return Object.hasOwn(SETTINGS_CATEGORY_SCOPES, item.to)
    ? SETTINGS_CATEGORY_SCOPES[item.to as SettingsPath]
    : null;
}

/**
 * What a setting's inline scope pill chooses: one machine, every machine or one, or a project
 * and its machines. Null means the value does not vary and the row shows no pill.
 */
export type SettingScopeAxes = "one-machine" | "machine" | "project";

const SETTING_SCOPE_AXES: Readonly<Record<SettingsSearchScope, SettingScopeAxes>> = {
  environment: "one-machine",
  "environment-defaults": "machine",
  "project-defaults": "project",
};

export function settingScopeAxes(item: SettingsSearchItem): SettingScopeAxes | null {
  const scope = settingsSearchItemScope(item);
  return scope === null ? null : SETTING_SCOPE_AXES[scope];
}

export function settingScopeAxesById(id: SettingsSearchItemId): SettingScopeAxes | null {
  return settingScopeAxes(SEARCH_ITEMS_BY_ID.get(id)!);
}

interface AutoSettlementSearchEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}

export function getThreadAutoSettlementSearchAvailability(
  environments: readonly AutoSettlementSearchEnvironment[],
) {
  return {
    eligibleEnvironmentIds: environments
      .filter(
        (environment) =>
          environment.connection.phase === "connected" && environment.serverConfig !== null,
      )
      .map((environment) => environment.environmentId),
  };
}

export function searchableSetting(id: SettingsSearchItemId): {
  readonly id: string;
  readonly title: string;
} {
  const { id: anchorId, title } = SEARCH_ITEMS_BY_ID.get(id)!;
  return { id: anchorId, title: t(title) };
}

type SettingsPageItemId = Extract<
  (typeof SETTINGS_SEARCH_ITEMS)[number],
  { readonly to: SettingsPath }
>["id"];

export function settingsSearchItemPage(id: SettingsPageItemId): SettingsPath {
  // The id type admits only rows that live on a settings page.
  return SEARCH_ITEMS_BY_ID.get(id)!.to as SettingsPath;
}

export function settingsSearchLocationById(
  id: SettingsSearchItemId,
  context: { readonly projectKey: string | null },
): SettingsSearchLocation {
  return settingsSearchItemLocation(SEARCH_ITEMS_BY_ID.get(id)!, context);
}

/** A page location a settings link can open, as the router takes it. */
export interface SettingsSearchLocation {
  readonly to: SettingsSearchItem["to"];
  readonly search?: { readonly project?: string; readonly defaults?: true };
  readonly hash: string;
}

/**
 * Where a settings row lives now. Rows that left Settings > Projects open a sheet on /projects:
 * the Defaults sheet, or a project's own sheet when `projectKey` says which project. Without one
 * a project row opens the page, where the project's menu leads to its settings.
 */
export function settingsSearchItemLocation(
  item: SettingsSearchItem,
  context: { readonly projectKey: string | null },
): SettingsSearchLocation {
  const hash = item.targetId ?? item.id;
  if (item.projectsSheet === "defaults") return { to: item.to, search: { defaults: true }, hash };
  if (item.projectsSheet === "project" && context.projectKey !== null) {
    return { to: item.to, search: { project: context.projectKey }, hash };
  }
  return { to: item.to, hash };
}

/** Section anchors of the retired Settings > Projects page, by the sheet that took them over. */
const PROJECTS_SECTION_SHEETS: Readonly<Record<string, ProjectsSheet>> = {
  "new-projects": "defaults",
  "agent-conversations": "defaults",
};

/** The sheet an anchor's rows moved into on /projects, or null when the anchor did not move there. */
function projectsAnchorSheet(hash: string): ProjectsSheet | "page" | null {
  const sheet = PROJECTS_SECTION_SHEETS[hash];
  if (sheet !== undefined) return sheet;
  const anchored = SEARCH_ITEMS.find(
    (item) => item.to === "/projects" && (item.id === hash || item.targetId === hash),
  );
  return anchored ? (anchored.projectsSheet ?? "page") : null;
}

/** The /projects location an old Settings > Projects link now opens. */
export function legacyProjectsSettingsLocation(
  { project, machine, checkout }: SettingsScopeSearch,
  hash: string,
) {
  return {
    to: "/projects" as const,
    search:
      project !== undefined
        ? {
            project,
            ...(machine !== undefined ? { machine } : {}),
            ...(checkout !== undefined ? { checkout } : {}),
          }
        : projectsAnchorSheet(hash) === "defaults"
          ? { defaults: true as const }
          : {},
    hash,
    replace: true as const,
  };
}

/** Where an old link to a section of a split settings page lands when its rows moved to /projects. */
export function movedProjectsLocation(pathname: string, hash: string) {
  if (!SPLIT_SETTINGS_PATHS.has(pathname) || projectsAnchorSheet(hash) === null) return null;
  return legacyProjectsSettingsLocation({}, hash);
}

export function filterAvailableSettingsSearchItems(
  availability: SettingsSearchAvailability,
): ReadonlyArray<SettingsSearchItem> {
  return SEARCH_ITEMS.filter(
    (item) =>
      (!item.cloudOnly || availability.hasCloudPublicConfig) &&
      (!item.environmentOnly || availability.hasEnvironment) &&
      (!item.providerSettingsOnly || availability.hasProviderSettingsEnvironment) &&
      (!item.localBackendManagementOnly || availability.canManageLocalBackend) &&
      (!item.localEnvironmentOnly || !availability.localEnvironmentDisabled) &&
      (!item.primaryEnvironmentOnly || availability.hasPrimaryEnvironment === true) &&
      (!item.wslAvailableOnly || availability.isWslSettingsRowVisible) &&
      (!item.requiresThreadAutoSettlement || availability.hasThreadAutoSettlement) &&
      (!item.managedTunnelOnly || availability.managedTunnelActive === true) &&
      (!item.peerLinksOnly || availability.hasPeerLinkHost === true) &&
      (!item.fastWorktreeCheckoutOnly ||
        availability.hasFastWorktreeCheckoutEnvironment === true) &&
      (!item.agentFeedbackOnly || availability.hasAgentFeedbackEnvironment === true) &&
      (!item.textGeneratorsOnly || availability.hasTextGeneratorsEnvironment === true) &&
      (!item.secretProvidersOnly ||
        (isSecretsFeatureEnabled && availability.hasSecretProvidersEnvironment === true)),
  );
}

/** The settings that exist on this platform and app channel. */
export function settingsForThisPlatform<Item extends SettingsSearchItem>(
  items: ReadonlyArray<Item>,
): ReadonlyArray<Item> {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  return items.filter(
    (item) =>
      (!item.secretProvidersOnly || isSecretsFeatureEnabled) &&
      (isElectron || item.desktopOnly !== true) &&
      (!item.releaseChannelOnly || isElectron || HOSTED_APP_CHANNEL !== null) &&
      (!item.macOnly || isMacPlatform(platform)) &&
      (!item.windowsOnly || isWindowsPlatform(platform)) &&
      (!item.macOrWindowsOnly || isMacPlatform(platform) || isWindowsPlatform(platform)),
  );
}

function titleMatchRank(title: string, query: string, queryTokens: ReadonlyArray<string>): number {
  if (title === query) return 5;
  if (title.startsWith(query)) return 4;
  if (title.includes(query)) return 3;
  return queryTokens.every((token) => title.includes(token)) ? 2 : 0;
}

export function searchSettings(
  query: string,
  items: ReadonlyArray<SettingsSearchItem> = [
    ...SETTINGS_SEARCH_APP_PAGES,
    ...SETTINGS_SEARCH_ITEMS,
  ],
): ReadonlyArray<SettingsSearchItem> {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return [];
  const queryTokens = normalizedQuery.split(" ");

  return settingsForThisPlatform(items)
    .flatMap((item, index) => {
      const title = normalizeSearchText(settingsSearchItemTitle(item));
      const englishTitle = normalizeSearchText(
        interpolateMessage(item.title, item.titleValues ?? {}),
      );
      const sectionLabel = settingsSearchSectionLabel(item.to);
      const fields = [
        title,
        englishTitle,
        normalizeSearchText(t(sectionLabel)),
        normalizeSearchText(sectionLabel),
        ...(item.searchTerms ?? []).map(normalizeSearchText),
      ];
      if (!queryTokens.every((token) => fields.some((field) => field.includes(token)))) return [];

      const rank = Math.max(
        titleMatchRank(title, normalizedQuery, queryTokens),
        titleMatchRank(englishTitle, normalizedQuery, queryTokens),
        fields.some((field) => field.includes(normalizedQuery)) ? 1 : 0,
      );
      return [{ item, index, rank }];
    })
    .toSorted(
      (left, right) =>
        Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false) ||
        right.rank - left.rank ||
        left.index - right.index,
    )
    .map(({ item }) => item);
}

// These rows only exist with separate fonts on, so a search jump to one turns them on.
const ADVANCED_TYPOGRAPHY_TARGET_IDS: ReadonlySet<string> = new Set([
  "prompt-font",
  "terminal-font",
]);

export function isAdvancedTypographyTarget(targetId: string): boolean {
  return ADVANCED_TYPOGRAPHY_TARGET_IDS.has(targetId);
}

/**
 * Opens the persisted section a search result lives in before jumping to it, so
 * its row is mounted to scroll to. The terminal reads the same flag, so it must
 * stay on after the jump.
 */
export function revealSettingsSearchTarget(targetId: string): void {
  if (isAdvancedTypographyTarget(targetId)) {
    writeLocalStorageValue(TYPOGRAPHY_ADVANCED_STORAGE_KEY, true, false, Schema.Boolean);
  }
}
