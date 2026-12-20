import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  browserAssistantKey,
  buildRemoteOpenUrl,
  type DiscoveredLocalServer,
  type EditorId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { commandForProjectScript } from "@t3tools/shared/projectScripts";
import type { useNavigate } from "@tanstack/react-router";
import {
  BookmarkIcon,
  BotIcon,
  CableIcon,
  CloudUploadIcon,
  CpuIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  FolderGitIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  GitCommitHorizontalIcon,
  GlobeIcon,
  HistoryIcon,
  MicIcon,
  PlayIcon,
  ServerIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  SquareArrowOutUpRightIcon,
  SquareIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import {
  BROWSER_ASSISTANTS,
  browserAssistantLabel,
  useBrowserAssistants,
  useOpenBrowserAssistant,
} from "~/browser/browserAssistants";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { queueAfterCommandPaletteClose } from "~/commandPaletteStore";
import type { ComposerHandleRef } from "~/composerHandleContext";
import { editorLabelForPlatform } from "~/editorLabels";
import { usePreferredEditor } from "~/editorPreferences";
import { t } from "~/i18n";
import { announce } from "~/lib/announce";
import {
  openRemoteEditorUrl,
  useRemoteCapableEditors,
  useRemoteOpenHint,
  useRemoteOpenState,
} from "~/remoteOpen";
import { useEnvironment } from "~/state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { shellEnvironment } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  keepPaletteGitTargetAlive,
  PRIMARY_GIT_TARGET_KEY,
  type ChatPaletteTarget,
  type GitActionsPaletteCatalog,
  type GitActionsPaletteTarget,
  useChatPaletteTarget,
  useGitActionsPaletteCatalog,
  useGitActionsPaletteTargets,
} from "./chat/chatPaletteTarget";
import {
  COMPOSER_NON_RESTING_CONTROLS,
  type ComposerNonRestingControlId,
} from "./chat/composerRunChip";
import { useThreadServerOperations } from "./chat/useThreadServerOperations";
import { editorIconOptions } from "./editorIcons";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";

const GIT_ACTIONS_ROOT_GROUP = "git-actions:root";
export const GIT_ACTIONS_REPO_GROUP_PREFIX = "git-actions:repo:";
const THREAD_SERVERS_LIST_GROUP = "thread-servers:list";
export const THREAD_SERVER_GROUP_PREFIX = "thread-servers:server:";

export interface ComposerControlPaletteInput {
  readonly composer: {
    readonly toggleModelPicker: () => void;
    readonly openControl: (command: "composer.effort" | "composer.mode") => void;
    readonly triggerStash: () => void;
    readonly canStash: () => boolean;
    readonly hasDraftToStash: () => boolean;
    readonly toggleDictation: () => void;
    readonly canDictate: () => boolean;
  };
  readonly target: Pick<
    ChatPaletteTarget,
    | "canPickBranch"
    | "canPickWorkspace"
    | "canUsePreviousWorktree"
    | "offersWorkspaceModes"
    | "envLocked"
    | "canChangeEnvironment"
    | "openHostControl"
    | "openWorkspaceControl"
    | "openBranchPicker"
    | "usePreviousWorktree"
  > | null;
  readonly canPickBranchOverride?: boolean;
  readonly runAfterClose?: (action: () => void) => void;
}

/**
 * Palette rows for every non-resting composer control (`COMPOSER_NON_RESTING_CONTROLS`), each
 * carrying its shortcut so controls folded off the resting footer remain keyboard-reachable.
 */
export function buildComposerControlPaletteItems(
  input: ComposerControlPaletteInput,
): ReadonlyArray<CommandPaletteActionItem> {
  const { composer, target } = input;
  const defer = input.runAfterClose ?? queueAfterCommandPaletteClose;
  const hasDraftToStash = composer.hasDraftToStash();
  const canStash = composer.canStash();
  const canDictate = composer.canDictate();
  const canPickHost = target !== null && !target.envLocked && target.canChangeEnvironment;
  const canPickWorkspace = target !== null && target.canPickWorkspace;
  const canPickBranch = target !== null && (input.canPickBranchOverride ?? target.canPickBranch);
  const canUsePreviousWorktree = target !== null && target.canUsePreviousWorktree;

  const builders: Readonly<
    Record<
      ComposerNonRestingControlId,
      (
        shortcutCommand: (typeof COMPOSER_NON_RESTING_CONTROLS)[number]["shortcutCommand"],
      ) => CommandPaletteActionItem
    >
  > = {
    model: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-model",
      title: t("Choose model"),
      searchTerms: ["model", "provider", "switch model", "composer", "run"],
      icon: <CpuIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        defer(() => composer.toggleModelPicker());
      },
    }),
    effort: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-effort",
      title: t("Change reasoning effort"),
      searchTerms: ["effort", "reasoning", "thinking", "speed", "fast", "composer"],
      icon: <SlidersHorizontalIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        defer(() => composer.openControl("composer.effort"));
      },
    }),
    mode: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-mode",
      title: t("Change permissions"),
      searchTerms: ["permissions", "mode", "approval", "full access", "auto", "composer"],
      icon: <ShieldIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        defer(() => composer.openControl("composer.mode"));
      },
    }),
    host: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-host",
      title: t("Choose machine"),
      description:
        target === null || canPickHost
          ? undefined
          : target.envLocked
            ? t("Machine is fixed after the first message")
            : t("No other machines available for this project"),
      disabled: !canPickHost,
      searchTerms: ["machine", "host", "environment", "remote", "local", "composer"],
      icon: <ServerIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        if (!canPickHost || !target) return;
        defer(() => target.openHostControl());
      },
    }),
    workspace: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-workspace",
      title: t("Change workspace mode"),
      description:
        target === null || canPickWorkspace
          ? undefined
          : target.envLocked
            ? t("Workspace mode is fixed after the first message")
            : t("Available in Git repositories"),
      disabled: !canPickWorkspace,
      searchTerms: ["workspace", "worktree", "local", "isolation", "composer"],
      icon: <FolderGit2Icon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        if (!canPickWorkspace || !target) return;
        defer(() => target.openWorkspaceControl());
      },
    }),
    branch: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-branch",
      title: t("Switch branch"),
      description:
        target === null || canPickBranch ? undefined : t("Available in Git repositories"),
      disabled: !canPickBranch,
      searchTerms: ["branch", "git", "checkout", "composer"],
      icon: <GitBranchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        if (!canPickBranch || !target) return;
        defer(() => target.openBranchPicker());
      },
    }),
    previousWorktree: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-previous-worktree",
      title: t("Use previous worktree"),
      description:
        target === null || canUsePreviousWorktree
          ? undefined
          : target.envLocked
            ? t("Only available before the first message")
            : !target.offersWorkspaceModes
              ? t("Available in Git repositories")
              : t("No previous worktree to reuse"),
      disabled: !canUsePreviousWorktree,
      searchTerms: ["worktree", "previous", "reuse", "last", "composer"],
      icon: <HistoryIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        if (!canUsePreviousWorktree || !target) return;
        defer(() => target.usePreviousWorktree());
      },
    }),
    stash: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-stash",
      title: hasDraftToStash ? t("Stash prompt") : t("Open stashed prompts"),
      description: canStash ? undefined : t("Type a prompt to stash it"),
      disabled: !canStash,
      searchTerms: ["stash", "save draft", "drafts", "prompt", "composer"],
      icon: <BookmarkIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        if (!canStash) return;
        defer(() => composer.triggerStash());
      },
    }),
    dictation: (shortcutCommand) => ({
      kind: "action",
      value: "action:composer-dictation",
      title: t("Start or finish dictation"),
      description: canDictate ? undefined : t("Enable voice dictation in Settings"),
      disabled: !canDictate,
      searchTerms: ["dictation", "voice", "microphone", "speech", "speak", "composer"],
      icon: <MicIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand,
      run: async () => {
        if (!canDictate) return;
        defer(() => composer.toggleDictation());
      },
    }),
  };

  return COMPOSER_NON_RESTING_CONTROLS.map((control) =>
    builders[control.id](control.shortcutCommand),
  );
}

function buildSingleTargetGitActionItems(
  target: GitActionsPaletteTarget,
  defer: (action: () => void) => void = queueAfterCommandPaletteClose,
): CommandPaletteActionItem[] {
  const keyPrefix = target.targetKey === PRIMARY_GIT_TARGET_KEY ? "" : `${target.targetKey}:`;

  if (!target.isRepo) {
    return [
      {
        kind: "action",
        value: `action:git-action:${keyPrefix}init`,
        title: t("Initialize Git"),
        searchTerms: ["git", "init", "repository", "initialize"],
        icon: <GitBranchPlusIcon className={ITEM_ICON_CLASS} />,
        disabled: !target.canWriteSourceControl || target.isBusy,
        run: async () => {
          keepPaletteGitTargetAlive(target.targetKey);
          target.initializeGit();
        },
      },
    ];
  }

  const items: CommandPaletteActionItem[] = target.menuItems.map((item) => ({
    kind: "action",
    value: `action:git-action:${keyPrefix}${item.id}`,
    title: item.label,
    ...(item.disabledReason ? { description: item.disabledReason } : {}),
    disabled: item.disabled,
    searchTerms: ["git", item.id, item.label.toLowerCase()],
    icon:
      item.icon === "pr" ? (
        <PullRequestGlyph.pullRequest className={ITEM_ICON_CLASS} />
      ) : (
        <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />
      ),
    run: async () => {
      if (item.disabled) return;
      keepPaletteGitTargetAlive(target.targetKey);
      defer(() => target.runMenuItem(item));
    },
  }));

  if (target.canPublishRepository) {
    items.push({
      kind: "action",
      value: `action:git-action:${keyPrefix}publish`,
      title: t("Publish repository..."),
      disabled: target.isBusy,
      searchTerms: ["git", "publish", "remote", "github", "repository"],
      icon: <CloudUploadIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        keepPaletteGitTargetAlive(target.targetKey);
        defer(() => target.openPublishDialog());
      },
    });
  }

  if (target.statusError) {
    items.push({
      kind: "action",
      value: `action:git-action:${keyPrefix}error`,
      title: target.statusError,
      disabled: true,
      searchTerms: ["git", "error"],
      icon: <TriangleAlertIcon className={ITEM_ICON_CLASS} />,
      run: async () => {},
    });
  }

  return items;
}

function buildGitActionsItem(input: {
  readonly catalog: GitActionsPaletteCatalog | null;
  readonly targetsByKey: ReadonlyMap<string, GitActionsPaletteTarget>;
  readonly defer?: (action: () => void) => void;
}): CommandPaletteActionItem | CommandPaletteSubmenuItem | null {
  const { catalog, targetsByKey } = input;
  const defer = input.defer ?? queueAfterCommandPaletteClose;
  const primaryTarget = targetsByKey.get(PRIMARY_GIT_TARGET_KEY) ?? null;

  if (catalog === null) {
    if (primaryTarget === null) return null;
    if (!primaryTarget.isRepo) {
      return buildSingleTargetGitActionItems(primaryTarget, defer)[0]!;
    }
    return {
      kind: "submenu",
      value: "action:git-actions",
      title: t("Git actions"),
      searchTerms: [
        "git",
        "commit",
        "push",
        "pull",
        "pr",
        "pull request",
        "publish",
        "source control",
      ],
      icon: <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <GitCommitHorizontalIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: GIT_ACTIONS_ROOT_GROUP,
          label: t("Git actions"),
          items: buildSingleTargetGitActionItems(primaryTarget, defer),
        },
      ],
    };
  }

  if (catalog.offersPrimaryGit && catalog.repositories.length === 0) {
    if (primaryTarget !== null && !primaryTarget.isRepo) {
      return buildSingleTargetGitActionItems(primaryTarget, defer)[0]!;
    }
    const items =
      primaryTarget !== null
        ? buildSingleTargetGitActionItems(primaryTarget, defer)
        : [
            {
              kind: "action" as const,
              value: "action:git-action:loading",
              title: t("Loading Git actions..."),
              disabled: true,
              searchTerms: ["git", "loading"],
              icon: <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />,
              run: async () => {},
            },
          ];
    return {
      kind: "submenu",
      value: "action:git-actions",
      title: t("Git actions"),
      searchTerms: [
        "git",
        "commit",
        "push",
        "pull",
        "pr",
        "pull request",
        "publish",
        "source control",
      ],
      icon: <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <GitCommitHorizontalIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: GIT_ACTIONS_ROOT_GROUP,
          label: t("Git actions"),
          items,
        },
      ],
    };
  }

  if (!catalog.offersPrimaryGit && catalog.repositories.length === 0) {
    return {
      kind: "action",
      value: "action:git-actions",
      title: t("Git actions"),
      ...(catalog.emptyReason ? { description: catalog.emptyReason } : {}),
      disabled: true,
      searchTerms: ["git", "repositories", "source control"],
      icon: <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />,
      run: async () => {},
    };
  }

  const groups: CommandPaletteGroup[] = [];
  if (catalog.offersPrimaryGit) {
    groups.push({
      value: GIT_ACTIONS_ROOT_GROUP,
      label: catalog.primaryName || t("Git actions"),
      items:
        primaryTarget !== null
          ? buildSingleTargetGitActionItems(primaryTarget, defer)
          : [
              {
                kind: "action",
                value: "action:git-action:loading",
                title: t("Loading Git actions..."),
                disabled: true,
                searchTerms: ["git", "loading"],
                icon: <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />,
                run: async () => {},
              },
            ],
    });
  }

  const repositorySubmenus: CommandPaletteSubmenuItem[] = catalog.repositories.map((repo) => {
    const repoTarget = targetsByKey.get(repo.key) ?? null;
    const repoItems =
      repoTarget !== null
        ? buildSingleTargetGitActionItems(repoTarget, defer)
        : [
            {
              kind: "action" as const,
              value: `action:git-action:${repo.key}:loading`,
              title: t("Loading Git actions..."),
              disabled: true,
              searchTerms: ["git", "loading", repo.name],
              icon: <FolderGitIcon className={ITEM_ICON_CLASS} />,
              run: async () => {},
            },
          ];
    return {
      kind: "submenu",
      value: `action:git-repo:${repo.key}`,
      title: repo.name,
      description: repo.cwd,
      searchTerms: ["git", "repository", repo.name.toLowerCase(), repo.cwd],
      icon: <FolderGitIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <FolderGitIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: `${GIT_ACTIONS_REPO_GROUP_PREFIX}${repo.key}`,
          label: repo.name,
          items: repoItems,
        },
      ],
    };
  });

  groups.push({
    value: catalog.offersPrimaryGit ? "git-actions:repositories" : GIT_ACTIONS_ROOT_GROUP,
    label: t("Repositories"),
    items: repositorySubmenus,
  });

  return {
    kind: "submenu",
    value: "action:git-actions",
    title: t("Git actions"),
    searchTerms: [
      "git",
      "commit",
      "push",
      "pull",
      "pr",
      "pull request",
      "publish",
      "repositories",
      "source control",
      ...catalog.repositories.map((repo) => repo.name.toLowerCase()),
    ],
    icon: <GitCommitHorizontalIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <GitCommitHorizontalIcon className={ADDON_ICON_CLASS} />,
    groups,
  };
}

function serverSubmenuGroupValue(server: Pick<DiscoveredLocalServer, "pid" | "port">): string {
  return `${THREAD_SERVER_GROUP_PREFIX}${server.pid ?? "none"}:${server.port}`;
}

function serverPaletteActions(input: {
  readonly server: DiscoveredLocalServer;
  readonly canOpen: boolean;
  readonly canStop: boolean;
  readonly canForward: boolean;
  readonly forwarded: boolean;
  readonly openPreview: (server: DiscoveredLocalServer) => Promise<void>;
  readonly openExternal: (server: DiscoveredLocalServer) => Promise<void>;
  readonly toggleForward: (server: DiscoveredLocalServer, forwarded: boolean) => Promise<void>;
  readonly stop: (server: DiscoveredLocalServer) => Promise<void>;
}): CommandPaletteSubmenuItem {
  const { server } = input;
  const title = `localhost:${server.port}`;
  const items: CommandPaletteActionItem[] = [
    {
      kind: "action",
      value: `thread-server:preview:${server.port}`,
      title: t("Open in preview"),
      description: server.url,
      disabled: !input.canOpen,
      searchTerms: ["preview", "open", "server", String(server.port), server.processName ?? ""],
      icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
      run: () => input.openPreview(server),
    },
    {
      kind: "action",
      value: `thread-server:browser:${server.port}`,
      title: t("Open in browser"),
      description: server.url,
      searchTerms: ["browser", "external", "open", "server", String(server.port)],
      icon: <ExternalLinkIcon className={ITEM_ICON_CLASS} />,
      run: () => input.openExternal(server),
    },
  ];
  if (input.canForward) {
    items.push({
      kind: "action",
      value: `thread-server:forward:${server.port}`,
      title: input.forwarded ? t("Stop forwarding") : t("Forward port"),
      searchTerms: ["forward", "port", "tunnel", String(server.port)],
      icon: <CableIcon className={ITEM_ICON_CLASS} />,
      run: () => input.toggleForward(server, input.forwarded),
    });
  }
  if (input.canStop && server.pid !== null) {
    items.push({
      kind: "action",
      value: `thread-server:stop:${server.port}`,
      title: t("Stop server"),
      searchTerms: ["stop", "kill", "server", String(server.port), server.processName ?? ""],
      icon: <SquareIcon className={ITEM_ICON_CLASS} />,
      run: () => input.stop(server),
    });
  }
  return {
    kind: "submenu",
    value: `thread-server:${server.pid ?? "none"}:${server.port}`,
    title,
    ...(server.processName ? { description: server.processName } : {}),
    searchTerms: [title, String(server.port), server.processName ?? "", "server", "localhost"],
    icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <GlobeIcon className={ADDON_ICON_CLASS} />,
    groups: [
      {
        value: serverSubmenuGroupValue(server),
        label: title,
        items,
      },
    ],
  };
}

/**
 * Resolves live groups for the active Git actions view (either the root list or a specific tracked
 * repository's submenu) without substituting the parent list for a child repository view.
 */
export function resolveLiveGitActionsGroups(
  currentView: Pick<CommandPaletteSubmenuItem, "groups"> | null,
  gitActionsItem: CommandPaletteActionItem | CommandPaletteSubmenuItem | null,
): ReadonlyArray<CommandPaletteGroup> | null {
  const groupValue = currentView?.groups[0]?.value;
  if (!groupValue) return null;
  if (groupValue === GIT_ACTIONS_ROOT_GROUP) {
    if (gitActionsItem?.kind === "submenu") return gitActionsItem.groups;
    if (gitActionsItem?.kind === "action") {
      return [{ value: GIT_ACTIONS_ROOT_GROUP, label: t("Git actions"), items: [gitActionsItem] }];
    }
    return currentView.groups;
  }
  if (groupValue.startsWith(GIT_ACTIONS_REPO_GROUP_PREFIX)) {
    if (gitActionsItem?.kind === "submenu") {
      for (const group of gitActionsItem.groups) {
        for (const item of group.items) {
          if (item.kind === "submenu" && item.groups[0]?.value === groupValue) {
            return item.groups;
          }
        }
      }
    }
    return currentView.groups;
  }
  return null;
}

/**
 * Resolves live groups for either the Thread servers list (`THREAD_SERVERS_LIST_GROUP`) or an
 * individual server submenu (`THREAD_SERVER_GROUP_PREFIX`), handling servers that disappear while
 * their submenu is open.
 */
export function resolveLiveThreadServersGroups(
  currentView: Pick<CommandPaletteSubmenuItem, "groups"> | null,
  threadServersItem: CommandPaletteActionItem | CommandPaletteSubmenuItem | null,
): ReadonlyArray<CommandPaletteGroup> | null {
  const firstGroup = currentView?.groups[0];
  const groupValue = firstGroup?.value;
  if (!groupValue) return null;
  if (groupValue === THREAD_SERVERS_LIST_GROUP) {
    if (threadServersItem?.kind === "submenu") return threadServersItem.groups;
    return [
      {
        value: THREAD_SERVERS_LIST_GROUP,
        label: t("Thread servers"),
        items: [
          {
            kind: "action",
            value: "thread-server:none",
            title: t("No running servers in this thread"),
            disabled: true,
            searchTerms: ["servers", "thread servers"],
            icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
            run: async () => {},
          },
        ],
      },
    ];
  }
  if (groupValue.startsWith(THREAD_SERVER_GROUP_PREFIX)) {
    if (threadServersItem?.kind === "submenu") {
      const serverItems = threadServersItem.groups[0]?.items ?? [];
      const exactMatch = serverItems.find(
        (item): item is CommandPaletteSubmenuItem =>
          item.kind === "submenu" && item.groups[0]?.value === groupValue,
      );
      if (exactMatch) return exactMatch.groups;
      const requestedPort = groupValue.slice(groupValue.lastIndexOf(":") + 1);
      const portMatch = serverItems.find(
        (item): item is CommandPaletteSubmenuItem =>
          item.kind === "submenu" && item.groups[0]?.value.endsWith(`:${requestedPort}`) === true,
      );
      if (portMatch) return portMatch.groups;
    }
    return [
      {
        value: groupValue,
        label: firstGroup.label,
        items: [
          {
            kind: "action",
            value: "thread-server:stopped-status",
            title: t("Server is no longer running"),
            disabled: true,
            searchTerms: ["server", "stopped"],
            icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
            run: async () => {},
          },
        ],
      },
    ];
  }
  return null;
}

/**
 * Palette items for hidden-by-default thread details (`openIn`, `scripts`, `assistants`,
 * `gitActions`, `servers`) and non-resting composer controls (`COMPOSER_NON_RESTING_CONTROLS`).
 */
export function useCommandPaletteThreadDetailsAndComposerItems(input: {
  readonly routeThreadKey: string | null;
  readonly activeThread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  } | null;
  readonly activeProjectKey: string | null;
  readonly composerHandleRef: ComposerHandleRef | null;
  readonly navigate: ReturnType<typeof useNavigate>;
}): {
  readonly items: ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem>;
  readonly gitActionsItem: CommandPaletteActionItem | CommandPaletteSubmenuItem | null;
  readonly threadServersItem: CommandPaletteActionItem | CommandPaletteSubmenuItem | null;
} {
  const chatTargetRaw = useChatPaletteTarget();
  const chatTarget =
    chatTargetRaw !== null &&
    (input.routeThreadKey === null || chatTargetRaw.threadKey === input.routeThreadKey)
      ? chatTargetRaw
      : null;
  const gitCatalogRaw = useGitActionsPaletteCatalog();
  const gitCatalog =
    gitCatalogRaw !== null &&
    (input.routeThreadKey === null || gitCatalogRaw.threadKey === input.routeThreadKey)
      ? gitCatalogRaw
      : null;
  const gitTargetsRaw = useGitActionsPaletteTargets();
  const gitTargets = new Map<string, GitActionsPaletteTarget>();
  for (const [key, target] of gitTargetsRaw) {
    if (input.routeThreadKey === null || target.threadKey === input.routeThreadKey) {
      gitTargets.set(key, target);
    }
  }

  const targetEnvironmentId =
    chatTarget?.environmentId ?? input.activeThread?.environmentId ?? null;
  const targetThreadRef = chatTarget
    ? scopeThreadRef(chatTarget.environmentId, chatTarget.threadId)
    : input.activeThread
      ? scopeThreadRef(input.activeThread.environmentId, input.activeThread.id)
      : null;

  // Open in editor
  const remoteOpen = useRemoteOpenState(targetEnvironmentId);
  const canOperateHost = useEnvironmentScope(targetEnvironmentId, AuthOrchestrationOperateScope);
  const remoteCapableEditors = useRemoteCapableEditors();
  const [, markRemoteHintSeen] = useRemoteOpenHint();
  const environment = useEnvironment(targetEnvironmentId);
  const openInEditorMutation = useAtomCommand(shellEnvironment.openInEditor, "open in editor");
  const availableEditors = chatTarget?.availableEditors ?? [];
  const effectiveEditors =
    remoteOpen.mode === "local-exec" ? availableEditors : remoteCapableEditors;
  const [preferredEditor, setPreferredEditor] = usePreferredEditor(
    effectiveEditors,
    remoteOpen.mode === "remote-links" && window.desktopBridge === undefined ? "vscode" : null,
  );

  // Web assistants
  const assistants = useBrowserAssistants();
  const previewAvailable = usePreviewAvailable(targetEnvironmentId);
  const canOperatePreview = useEnvironmentScope(targetEnvironmentId, AuthPreviewOperateScope);
  const openAssistant = useOpenBrowserAssistant(
    targetThreadRef ?? scopeThreadRef((targetEnvironmentId ?? "") as EnvironmentId, "" as ThreadId),
  );

  // Thread servers (local and remote — shared operation policy with ThreadServersPanel)
  const serverOps = useThreadServerOperations(
    input.activeThread
      ? scopeThreadRef(input.activeThread.environmentId, input.activeThread.id)
      : null,
  );

  const items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];

  // 1. Non-resting composer controls
  const composer = input.composerHandleRef?.current ?? null;
  if (composer !== null) {
    items.push(
      ...buildComposerControlPaletteItems({
        composer,
        target: chatTarget,
        ...(gitCatalog !== null ? { canPickBranchOverride: gitCatalog.canPickBranch } : {}),
      }),
    );
  }

  // 2. Open in editor (thread details: openIn)
  if (chatTarget !== null && chatTarget.showOpenInPicker) {
    const openInCwd = chatTarget.openInCwd;
    const isHostEditorDenied = remoteOpen.mode === "local-exec" && !canOperateHost;
    const canOpenEditor = remoteOpen.mode !== "remote-unavailable" && !isHostEditorDenied;
    const availableSet = new Set(effectiveEditors);
    const options = editorIconOptions(navigator.platform)
      .filter((option) => availableSet.has(option.value))
      .map((option) => ({
        ...option,
        label: editorLabelForPlatform(option.value, navigator.platform, t),
      }));
    const primaryOption = options.find((option) => option.value === preferredEditor) ?? null;
    const environmentLabel = environment?.label ?? t("this machine");
    const unavailableReason =
      remoteOpen.mode === "remote-unavailable"
        ? t("No SSH route to {machine}", { machine: environmentLabel })
        : remoteOpen.mode === "remote-links" && options.length === 0
          ? t("Open from a computer to edit on {machine}", { machine: environmentLabel })
          : !openInCwd || !primaryOption
            ? t("No installed editors found")
            : null;

    const openEditor = async (editorId: EditorId | null) => {
      if (!openInCwd || !canOpenEditor) return;
      const editor = editorId ?? preferredEditor;
      if (!editor) return;
      const label = editorLabelForPlatform(editor, navigator.platform, t);
      if (remoteOpen.mode === "remote-links") {
        const url = buildRemoteOpenUrl({
          editor,
          ...remoteOpen.host,
          absolutePath: openInCwd,
        });
        if (url === undefined) return;
        const opened = await openRemoteEditorUrl(url);
        if (opened) {
          markRemoteHintSeen();
          setPreferredEditor(editor);
          announce(t("Opened in {editor}", { editor: label }));
        }
        return;
      }
      if (!readEnvironmentScope(chatTarget.environmentId, AuthOrchestrationOperateScope)) return;
      const result = await openInEditorMutation({
        environmentId: chatTarget.environmentId,
        input: { cwd: openInCwd, editor },
      });
      setPreferredEditor(editor);
      if (result._tag === "Success") announce(t("Opened in {editor}", { editor: label }));
    };

    const PrimaryIcon: ReactNode = primaryOption ? (
      <primaryOption.Icon className={ITEM_ICON_CLASS} />
    ) : (
      <SquareArrowOutUpRightIcon className={ITEM_ICON_CLASS} />
    );
    items.push({
      kind: "action",
      value: "action:open-in-editor",
      title: primaryOption
        ? t("Open in {editor}", { editor: primaryOption.label })
        : t("Open in editor"),
      ...(unavailableReason ? { description: unavailableReason } : {}),
      disabled: !openInCwd || !canOpenEditor || primaryOption === null,
      searchTerms: [
        "open in",
        "editor",
        "ide",
        "folder",
        "workspace",
        ...options.map((option) => option.label.toLowerCase()),
      ],
      icon: PrimaryIcon,
      shortcutCommand: "editor.openFavorite",
      run: () => openEditor(preferredEditor),
    });

    for (const option of options) {
      if (option.value === preferredEditor) continue;
      items.push({
        kind: "action",
        value: `action:open-in-editor:${option.value}`,
        title: t("Open in {editor}", { editor: option.label }),
        disabled: !openInCwd || !canOpenEditor,
        searchTerms: ["open in", "editor", "ide", option.label.toLowerCase(), option.value],
        icon: <option.Icon className={ITEM_ICON_CLASS} />,
        run: () => openEditor(option.value),
      });
    }
  }

  // 3. Project scripts (thread details: scripts)
  if (chatTarget !== null) {
    if (chatTarget.scripts.length > 0) {
      for (const script of chatTarget.scripts) {
        const scriptCommand = commandForProjectScript(script.id);
        items.push({
          kind: "action",
          value: `action:project-script:${script.id}`,
          title: t("Run script: {name}", { name: script.name }),
          description: script.command,
          disabled: !chatTarget.canOperateTerminal,
          searchTerms: [
            "script",
            "scripts",
            "project scripts",
            "run",
            "task",
            "t3.json",
            script.name,
            script.command,
          ],
          icon: <PlayIcon className={ITEM_ICON_CLASS} />,
          ...(scriptCommand ? { shortcutCommand: scriptCommand } : {}),
          run: async () => {
            if (!chatTarget.canOperateTerminal) return;
            chatTarget.runProjectScript(script);
          },
        });
      }
      if (input.activeProjectKey !== null) {
        const projectKey = input.activeProjectKey;
        items.push({
          kind: "action",
          value: "action:project-scripts-manage",
          title: t("Manage project scripts"),
          searchTerms: ["scripts", "project scripts", "manage", "settings", "t3.json"],
          icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await input.navigate({ to: "/projects/$projectKey", params: { projectKey } });
          },
        });
      }
    } else if (input.activeProjectKey !== null) {
      const projectKey = input.activeProjectKey;
      items.push({
        kind: "action",
        value: "action:project-scripts",
        title: t("Project scripts"),
        description: t("Add scripts in project settings"),
        searchTerms: ["scripts", "project scripts", "actions", "run", "t3.json"],
        icon: <TerminalIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await input.navigate({ to: "/projects/$projectKey", params: { projectKey } });
        },
      });
    }
  }

  // 4. Web assistants (thread details: assistants)
  if (targetThreadRef !== null && previewAvailable && canOperatePreview) {
    if (assistants.length > 0) {
      const assistantItems: CommandPaletteActionItem[] = [
        ...assistants.map((assistant) => {
          const label = browserAssistantLabel(assistant);
          const { Icon } = BROWSER_ASSISTANTS[assistant.kind];
          return {
            kind: "action" as const,
            value: `action:web-assistant:${browserAssistantKey(assistant)}`,
            title: t("Open {name}", { name: label }),
            searchTerms: ["web assistant", "assistant", label.toLowerCase(), assistant.kind],
            icon: <Icon className={ITEM_ICON_CLASS} />,
            run: () => openAssistant(assistant),
          };
        }),
        {
          kind: "action",
          value: "action:web-assistants-manage",
          title: t("Manage web assistants"),
          searchTerms: ["web assistants", "assistants", "manage", "settings", "browser"],
          icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await input.navigate({ to: "/settings/browser" });
          },
        },
      ];
      items.push({
        kind: "submenu",
        value: "action:web-assistants",
        title: t("Web assistants"),
        searchTerms: [
          "web assistants",
          "assistants",
          "chatgpt",
          "dots",
          "claude",
          "duets",
          "browser",
        ],
        icon: <BotIcon className={ITEM_ICON_CLASS} />,
        addonIcon: <BotIcon className={ADDON_ICON_CLASS} />,
        groups: [
          {
            value: "web-assistants",
            label: t("Web assistants"),
            items: assistantItems,
          },
        ],
      });
    } else {
      items.push({
        kind: "action",
        value: "action:web-assistants",
        title: t("Web assistants"),
        description: t("Manage ChatGPT dots and Claude Duets"),
        searchTerms: [
          "web assistants",
          "assistants",
          "chatgpt",
          "dots",
          "claude",
          "duets",
          "browser",
        ],
        icon: <BotIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await input.navigate({ to: "/settings/browser" });
        },
      });
    }
  }

  // 5. Git actions (thread details: gitActions)
  const gitActionsItem = buildGitActionsItem({ catalog: gitCatalog, targetsByKey: gitTargets });
  if (gitActionsItem !== null) items.push(gitActionsItem);

  // 6. Thread servers (thread details: servers — covers both local and remote discovered servers)
  let threadServersItem: CommandPaletteActionItem | CommandPaletteSubmenuItem | null = null;
  if (input.activeThread !== null) {
    if (serverOps.servers.length > 0) {
      const serverItems = serverOps.servers.map((server) =>
        serverPaletteActions({
          server,
          canOpen: serverOps.canOpen,
          canStop: serverOps.canStop,
          canForward: serverOps.canForward,
          forwarded: serverOps.findForward(server.port) !== undefined,
          openPreview: serverOps.openInPreview,
          openExternal: serverOps.openInBrowser,
          toggleForward: serverOps.toggleForward,
          stop: serverOps.stopServer,
        }),
      );
      threadServersItem = {
        kind: "submenu",
        value: "action:thread-servers",
        title: t("Thread servers"),
        description: t("{count} running", { count: serverOps.servers.length }),
        searchTerms: [
          "servers",
          "thread servers",
          "local servers",
          "dev server",
          "ports",
          "localhost",
          "preview",
          ...serverOps.servers.map((server) => String(server.port)),
        ],
        icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
        addonIcon: <GlobeIcon className={ADDON_ICON_CLASS} />,
        groups: [
          {
            value: THREAD_SERVERS_LIST_GROUP,
            label: t("Thread servers"),
            items: serverItems,
          },
        ],
      };
    } else {
      threadServersItem = {
        kind: "action",
        value: "action:thread-servers",
        title: t("Thread servers"),
        description: t("No running servers in this thread"),
        disabled: true,
        searchTerms: [
          "servers",
          "thread servers",
          "local servers",
          "dev server",
          "ports",
          "localhost",
          "preview",
        ],
        icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
        run: async () => {},
      };
    }
    items.push(threadServersItem);
  }

  return { items, gitActionsItem, threadServersItem };
}
