import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  browserAssistantKey,
  buildRemoteOpenUrl,
  type DiscoveredLocalServer,
  type EditorId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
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
import {
  resolveExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "~/browser/browserTargetResolver";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { queueAfterCommandPaletteClose } from "~/commandPaletteStore";
import type { ComposerHandleRef } from "~/composerHandleContext";
import { editorLabelForPlatform } from "~/editorLabels";
import { usePreferredEditor } from "~/editorPreferences";
import { t } from "~/i18n";
import { announce } from "~/lib/announce";
import { readLocalApi } from "~/localApi";
import { useThreadDiscoveredPorts } from "~/portDiscoveryState";
import {
  openRemoteEditorUrl,
  useRemoteCapableEditors,
  useRemoteOpenHint,
  useRemoteOpenState,
} from "~/remoteOpen";
import { useEnvironment } from "~/state/environments";
import {
  canForwardPorts,
  findPortForward,
  forwardedUrl,
  forwardPort,
  stopPortForward,
  useForwardLocality,
  usePortForwards,
} from "~/state/portForwards";
import { previewEnvironment } from "~/state/preview";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { shellEnvironment } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  type ChatPaletteTarget,
  type GitActionsPaletteTarget,
  useChatPaletteTarget,
  useGitActionsPaletteTarget,
} from "./chat/chatPaletteTarget";
import {
  COMPOSER_NON_RESTING_CONTROLS,
  type ComposerNonRestingControlId,
} from "./chat/composerRunChip";
import { editorIconOptions } from "./editorIcons";
import { openDiscoveredPort } from "./preview/openDiscoveredPort";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { stackedThreadToast, toastManager } from "./ui/toast";

export const GIT_ACTIONS_GROUP_PREFIX = "git-actions:";
export const THREAD_SERVERS_GROUP_PREFIX = "thread-servers:";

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
    | "isGitRepo"
    | "offersWorkspaceModes"
    | "envLocked"
    | "canChangeEnvironment"
    | "openHostControl"
    | "openWorkspaceControl"
    | "openBranchPicker"
    | "usePreviousWorktree"
  > | null;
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
  const canPickWorkspace = target !== null && !target.envLocked && target.offersWorkspaceModes;
  const canPickBranch = target !== null && target.isGitRepo;
  const canUsePreviousWorktree =
    target !== null && !target.envLocked && target.offersWorkspaceModes;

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
            : t("Available in Git repositories"),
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

function buildGitActionsItem(
  target: GitActionsPaletteTarget,
  defer: (action: () => void) => void = queueAfterCommandPaletteClose,
): CommandPaletteActionItem | CommandPaletteSubmenuItem {
  if (!target.isRepo) {
    return {
      kind: "action",
      value: "action:git-actions",
      title: t("Initialize Git"),
      searchTerms: ["git", "init", "repository", "initialize"],
      icon: <GitBranchPlusIcon className={ITEM_ICON_CLASS} />,
      disabled: !target.canWriteSourceControl || target.isBusy,
      run: async () => {
        target.initializeGit();
      },
    };
  }

  const items: CommandPaletteActionItem[] = target.menuItems.map((item) => ({
    kind: "action",
    value: `action:git-action:${item.id}`,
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
      defer(() => target.runMenuItem(item));
    },
  }));

  if (target.canPublishRepository) {
    items.push({
      kind: "action",
      value: "action:git-action:publish",
      title: t("Publish repository..."),
      disabled: target.isBusy,
      searchTerms: ["git", "publish", "remote", "github", "repository"],
      icon: <CloudUploadIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        defer(() => target.openPublishDialog());
      },
    });
  }

  if (target.statusError) {
    items.push({
      kind: "action",
      value: "action:git-action:error",
      title: target.statusError,
      disabled: true,
      searchTerms: ["git", "error"],
      icon: <TriangleAlertIcon className={ITEM_ICON_CLASS} />,
      run: async () => {},
    });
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
        value: `${GIT_ACTIONS_GROUP_PREFIX}actions`,
        label: t("Git actions"),
        items,
      },
    ],
  };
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
        value: `${THREAD_SERVERS_GROUP_PREFIX}server:${server.port}`,
        label: title,
        items,
      },
    ],
  };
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
  const gitTargetRaw = useGitActionsPaletteTarget();
  const gitTarget =
    gitTargetRaw !== null &&
    (input.routeThreadKey === null || gitTargetRaw.threadKey === input.routeThreadKey)
      ? gitTargetRaw
      : null;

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

  // Thread servers (local and remote)
  const discoveredServers = useThreadDiscoveredPorts({
    environmentId: input.activeThread?.environmentId ?? null,
    threadId: input.activeThread?.id ?? null,
  });
  const canStopServer = useAtomValue(
    previewEnvironment.stopLocalServer.permissionAtom(input.activeThread?.environmentId ?? null),
  );
  const supportsStopServer =
    environment?.serverConfig?.environment.capabilities.localServerStop === true;
  const forwards = usePortForwards();
  const canOperateTerminal = useEnvironmentScope(
    input.activeThread?.environmentId ?? null,
    AuthTerminalOperateScope,
  );
  const forwardable =
    canOperateTerminal &&
    environment?.connection.phase === "connected" &&
    canForwardPorts(environment);
  const locality = useForwardLocality(
    forwardable && input.activeThread ? input.activeThread.environmentId : null,
  );
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    label: "thread server stop",
  });

  const items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];

  // 1. Non-resting composer controls
  const composer = input.composerHandleRef?.current ?? null;
  if (composer !== null) {
    items.push(...buildComposerControlPaletteItems({ composer, target: chatTarget }));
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
  const gitActionsItem = gitTarget !== null ? buildGitActionsItem(gitTarget) : null;
  if (gitActionsItem !== null) items.push(gitActionsItem);

  // 6. Thread servers (thread details: servers — covers both local and remote discovered servers)
  let threadServersItem: CommandPaletteActionItem | CommandPaletteSubmenuItem | null = null;
  if (input.activeThread !== null) {
    const thread = input.activeThread;
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    if (discoveredServers.length > 0) {
      const reportFailure = (title: string, error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title,
            description: thrownErrorMessage(error, t) ?? String(error),
            data: { source: "user-action", threadRef },
          }),
        );
      };
      const tunnelsLoopback = tunnelsEnvironmentLoopback(environment?.entry.target);
      const serverItems = discoveredServers.map((server) =>
        serverPaletteActions({
          server,
          canOpen: canOperatePreview,
          canStop: canStopServer && supportsStopServer,
          canForward: locality === "remote",
          forwarded: findPortForward(forwards, thread.environmentId, server.port) !== undefined,
          openPreview: async (entry) => {
            const result = await openDiscoveredPort({ threadRef, port: entry, openPreview });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              reportFailure(t("Unable to open preview"), squashAtomCommandFailure(result));
            }
          },
          openExternal: async (entry) => {
            const forwarding = forwardable && locality !== "local";
            const url = forwarding
              ? await forwardPort(thread.environmentId, entry.port).then(
                  (forward) => forwardedUrl(forward, entry.url),
                  (error: unknown) => {
                    reportFailure(t("Could not forward port {port}", { port: entry.port }), error);
                    return null;
                  },
                )
              : resolveExternalServerUrl(thread.environmentId, entry.url);
            if (url === null) return;
            if (
              !forwarding &&
              locality !== "local" &&
              tunnelsLoopback &&
              isLoopbackHost(new URL(url).hostname)
            ) {
              reportFailure(
                t("Unable to open in browser"),
                new Error(
                  t(
                    "localhost:{port} runs on another machine, and port forwarding isn't available for it right now.",
                    { port: entry.port },
                  ),
                ),
              );
              return;
            }
            await readLocalApi()
              ?.shell.openExternal(url)
              .catch((error: unknown) => reportFailure(t("Unable to open in browser"), error));
          },
          toggleForward: async (entry, isForwarded) => {
            await (
              isForwarded
                ? stopPortForward(thread.environmentId, entry.port)
                : forwardPort(thread.environmentId, entry.port)
            ).catch((error: unknown) =>
              reportFailure(t("Could not forward port {port}", { port: entry.port }), error),
            );
          },
          stop: async (entry) => {
            if (entry.pid === null) return;
            const result = await stopServer({
              environmentId: thread.environmentId,
              input: { pid: entry.pid, port: entry.port },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              reportFailure(t("Could not stop server"), squashAtomCommandFailure(result));
            }
          },
        }),
      );
      threadServersItem = {
        kind: "submenu",
        value: "action:thread-servers",
        title: t("Thread servers"),
        description: t("{count} running", { count: discoveredServers.length }),
        searchTerms: [
          "servers",
          "thread servers",
          "local servers",
          "dev server",
          "ports",
          "localhost",
          "preview",
          ...discoveredServers.map((server) => String(server.port)),
        ],
        icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
        addonIcon: <GlobeIcon className={ADDON_ICON_CLASS} />,
        groups: [
          {
            value: `${THREAD_SERVERS_GROUP_PREFIX}list`,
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
