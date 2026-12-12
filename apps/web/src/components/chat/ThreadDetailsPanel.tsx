import { t } from "~/i18n";
import {
  AuthPreviewOperateScope,
  type EditorId,
  type EnvironmentId,
  type ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ThreadId,
} from "@t3tools/contracts";

import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadChangedRepositories } from "@t3tools/client-runtime/state/thread-repositories";
import type { TaskFolder } from "@t3tools/contracts";

import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { type EnvMode, type EnvironmentOption } from "../BranchToolbar.logic";
import { BranchToolbar, type BranchToolbarHandle } from "../BranchToolbar";
import ThreadGitActionsControl, { GitActionsControl } from "../GitActionsControl";
import ProjectScriptsControl from "../ProjectScriptsControl";
import type {
  ProjectScriptSaveInput,
  ProjectScriptSaveResult,
} from "@t3tools/client-runtime/state/projectScriptSaves";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { ThreadAgentActionsPanel } from "./ThreadAgentActionsPanel";
import { ThreadAgentStatusPanel } from "./ThreadAgentStatusPanel";
import { ThreadMachineLoadPanel } from "./ThreadMachineLoadPanel";
import { ThreadDetailsSummary } from "./ThreadDetailsSummary";
import { ThreadOutlinePanel } from "./ThreadOutlinePanel";
import { ThreadDetailsArtifacts } from "./ThreadDetailsArtifacts";
import { ThreadTasksPanel } from "./ThreadTasksPanel";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { ThreadServersPanel } from "./ThreadServersPanel";
import {
  ThreadDetailsContext,
  ThreadDetailsUsage,
  type ThreadDetailsUsageInput,
} from "./ThreadDetailsUsage";
import { ThreadDetailsItemsMenuItems } from "./ThreadDetailsItemsMenu";
import {
  isFoldedThreadDetailsItem,
  resolveThreadDetailsVisibility,
  THREAD_DETAILS_ITEMS,
  threadDetailsVisibilityFor,
} from "./threadDetailsItems";
import { useClientSettings } from "../../hooks/useSettings";
import { useBrowserAssistants } from "../../browser/browserAssistants";
import { usePreviewAvailable } from "../../browser/previewRuntime";
import { useEnvironmentScope } from "../../state/session";
import { ThreadAssistantsControl } from "./ThreadAssistantsControl";
import { useProject, useQuietThreadProjection, useServerConfigs } from "../../state/entities";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { useThreadRepositoryPins } from "../../threadRepositoryPinsStore";
import {
  clearPaletteGitTargetKeepAlive,
  PRIMARY_GIT_TARGET_KEY,
  publishGitActionsPaletteCatalog,
  useKeepAlivePaletteGitTarget,
  useRequestedPaletteGitRepository,
} from "./chatPaletteTarget";
import {
  resolveThreadGitTargetEligibility,
  resolveThreadPaletteRepositories,
  type ThreadGitTargetEligibility,
} from "./threadGitTargets";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import { cn } from "../../lib/utils";
import { SlidersHorizontalIcon } from "lucide-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { Menu, MenuPopup } from "../ui/menu";

interface ThreadDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  forceNewWorktree?: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  worktreePath: string | null;
  isServerThread: boolean;
  draftId?: DraftId;
  composerDraftTarget: ComposerThreadTarget;
  activeProjectName: string | undefined;
  activeProjectScripts: ReadonlyArray<ProjectScript> | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  showOpenInPicker: boolean;
  openInShortcutEnabled: boolean;
  gitCwd: string | null;
  workspaceMutationId: string | null;
  isGitRepo: boolean;
  /** False when no worktree can come from this folder, so it offers no workspace modes. */
  offersWorkspaceModes: boolean;
  envLocked: boolean;
  availableEnvironments: readonly EnvironmentOption[];
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onEnvModeChange: (mode: EnvMode) => void;
  envMode: EnvMode;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest: () => void;
  onOpenChanges?: () => void;
  /** Omitted when this client cannot run terminal commands. */
  onRunProjectScript?: ((script: ProjectScript) => void) | undefined;
  onAddProjectScript: (input: ProjectScriptSaveInput) => Promise<ProjectScriptSaveResult>;
  onUpdateProjectScript: (
    scriptId: string,
    input: ProjectScriptSaveInput,
  ) => Promise<ProjectScriptSaveResult>;
  onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptSaveResult>;
  usage: ThreadDetailsUsageInput;
  /** The model and reasoning effort the thread runs on, as the composer labels them. */
  model: {
    readonly label: string;
    readonly effortLabel: string | null;
    readonly autoRoute?: string | null;
  };
  /** The thread as the chat shows it; null on a draft. */
  threadShell: ComponentProps<typeof ThreadAgentStatusPanel>["shell"];
  /** Sends a request to the thread's agent; null hides the actions, as on a draft or before the thread has started. */
  agentActions: {
    readonly onAsk: (prompt: string) => void;
    /** False when git shows no changes to commit or review; null when unknown. */
    readonly hasChanges: boolean | null;
    /** Why the agent cannot take a message now, or null when it can. */
    readonly unavailableReason: string | null;
  } | null;
  /** Opens a folded workspace or branch control when invoked from a shortcut or the command palette. */
  pendingControlRequest?: {
    readonly threadKey: string;
    readonly control: "host" | "workspace" | "branch" | "previousWorktree";
    readonly nonce: number;
  } | null;
}

export function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const isDraft = props.draftId !== undefined;
  const visible = threadDetailsVisibilityFor(
    useClientSettings(resolveThreadDetailsVisibility),
    isDraft,
  );
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  // The card opens information-first: the controls fold again for every thread.
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const threadKey = scopedThreadKey(activeThreadRef);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [appliedControlNonce, setAppliedControlNonce] = useState(0);
  const [revealedControl, setRevealedControl] = useState<{
    readonly threadKey: string;
    readonly control: "host" | "workspace" | "branch" | "previousWorktree";
  } | null>(null);
  const handledControlNonceRef = useRef(0);
  const workspaceBranchToolbarRef = useRef<BranchToolbarHandle>(null);
  const panelBranchToolbarRef = useRef<BranchToolbarHandle>(null);
  // The panel outlives a thread switch, so leaving a thread forgets that it was expanded.
  if (expandedKey !== null && expandedKey !== threadKey) setExpandedKey(null);
  if (revealedControl !== null && revealedControl.threadKey !== threadKey) {
    setRevealedControl(null);
  }
  const pendingControlRequest = props.pendingControlRequest ?? null;
  if (
    pendingControlRequest !== null &&
    pendingControlRequest.threadKey === threadKey &&
    pendingControlRequest.nonce !== appliedControlNonce
  ) {
    setAppliedControlNonce(pendingControlRequest.nonce);
    if (expandedKey !== threadKey) setExpandedKey(threadKey);
    setRevealedControl({ threadKey, control: pendingControlRequest.control });
  }
  const popoverOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state, activeThreadRef, "popover", isDraft),
  );
  const activeRevealedControl =
    revealedControl !== null && revealedControl.threadKey === threadKey
      ? revealedControl.control
      : null;
  const controlsExpanded = expandedKey === threadKey;
  const controlsVisible = controlsExpanded || activeRevealedControl !== null;
  // A draft picks its machine and branch here before it is sent, so it keeps those controls open.
  const foldsControls =
    !isDraft &&
    (activeRevealedControl !== null ||
      THREAD_DETAILS_ITEMS.some((item) => isFoldedThreadDetailsItem(item) && visible[item.id]));
  const showControls = isDraft || controlsVisible;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the requested workspace or branch control inside the details card after expanding it
  useEffect(() => {
    if (
      pendingControlRequest === null ||
      pendingControlRequest.threadKey !== threadKey ||
      handledControlNonceRef.current === pendingControlRequest.nonce ||
      !showControls
    ) {
      return;
    }
    const cardMounted =
      popoverOpen || document.querySelector("[data-thread-details-card]") !== null;
    if (!cardMounted) {
      useRightPanelStore
        .getState()
        .setThreadPanelPopoverOpen(
          { environmentId: props.environmentId, threadId: props.threadId },
          true,
        );
      return;
    }
    handledControlNonceRef.current = pendingControlRequest.nonce;
    let innerFrame = 0;
    const outerFrame = window.requestAnimationFrame(() => {
      innerFrame = window.requestAnimationFrame(() => {
        if (pendingControlRequest.control === "branch") {
          panelBranchToolbarRef.current?.openBranchPicker();
          return;
        }
        if (pendingControlRequest.control === "previousWorktree") {
          (
            workspaceBranchToolbarRef.current ?? panelBranchToolbarRef.current
          )?.usePreviousWorktree();
          return;
        }
        const command =
          pendingControlRequest.control === "host" ? "composer.host" : "composer.workspace";
        const trigger = document.querySelector<HTMLButtonElement>(
          `[data-thread-details-card] button[data-composer-shortcut~="${command}"]:not(:disabled)`,
        );
        if (!trigger) return;
        trigger.focus({ preventScroll: true });
        trigger.click();
      });
    });
    return () => {
      window.cancelAnimationFrame(outerFrame);
      if (innerFrame !== 0) window.cancelAnimationFrame(innerFrame);
    };
  }, [
    pendingControlRequest,
    threadKey,
    props.environmentId,
    props.threadId,
    popoverOpen,
    showControls,
  ]);
  const t3File = useT3ProjectFileState(
    props.environmentId,
    props.activeProjectScripts && visible.scripts ? props.gitCwd : null,
  );
  const assistants = useBrowserAssistants();
  const previewAvailable = usePreviewAvailable(props.environmentId);
  const canOperatePreview = useEnvironmentScope(props.environmentId, AuthPreviewOperateScope);
  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));
  const serverConfig = useServerConfigs().get(props.environmentId);
  // A worktree thread reaches tracked repositories only through its own task folder.
  const taskFolderQuery = useEnvironmentQuery(
    // Asked whatever the project tracks now: a thread keeps its task folder when that changes.
    props.isServerThread && props.worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.worktreePath },
        })
      : null,
  );
  const taskFolder = taskFolderQuery.data?.taskFolder ?? null;
  const eligibility = resolveThreadGitTargetEligibility({
    gitCwd: props.gitCwd,
    isGitRepo: props.isGitRepo,
    worktreePath: props.worktreePath,
    project,
    serverConfig,
    taskFolder,
    hasProjectName: props.activeProjectName !== undefined,
  });
  const { folderIsRepo, offersGit, offersPrimaryGit, reachesTracked } = eligibility;
  const branchToolbarProps = {
    showGitControls: folderIsRepo,
    environmentId: props.environmentId,
    threadId: props.threadId,
    projectId: props.projectId,
    worktreePath: props.worktreePath,
    isServerThread: props.isServerThread,
    ...(props.draftId ? { draftId: props.draftId } : {}),
    onEnvModeChange: props.onEnvModeChange,
    startFromOrigin: props.startFromOrigin,
    onStartFromOriginChange: props.onStartFromOriginChange,
    envMode: props.envMode,
    ...(props.activeThreadBranchOverride !== undefined
      ? { activeThreadBranchOverride: props.activeThreadBranchOverride }
      : {}),
    ...(props.onActiveThreadBranchOverrideChange
      ? { onActiveThreadBranchOverrideChange: props.onActiveThreadBranchOverrideChange }
      : {}),
    envLocked: props.envLocked,
    forceNewWorktree: props.forceNewWorktree ?? false,
    onComposerFocusRequest: props.onComposerFocusRequest,
    ...(props.onCheckoutPullRequestRequest
      ? { onCheckoutPullRequestRequest: props.onCheckoutPullRequestRequest }
      : {}),
  };

  // Section flags follow the rows that will render, so no empty section steals the divider rule.
  const show = {
    environment:
      visible.environment ||
      activeRevealedControl === "host" ||
      activeRevealedControl === "workspace",
    openIn: visible.openIn && props.showOpenInPicker,
    scripts: visible.scripts && props.activeProjectScripts !== undefined,
    assistants:
      visible.assistants && assistants.length > 0 && previewAvailable && canOperatePreview,
    branch: offersGit && folderIsRepo && (visible.branch || activeRevealedControl === "branch"),
    // Without a branch selector, linked pull requests still need somewhere to show.
    pullRequests: !(offersGit && folderIsRepo) && visible.branch,
    git: offersPrimaryGit && (visible.gitActions || (visible.changes && folderIsRepo)),
    // Also for a project that tracks nothing: a thread can change a submodule.
    repositories: offersGit && visible.gitActions,
  };
  return (
    <>
      <ThreadDetailsCard
        threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
        isDraft={isDraft}
        anchor={props.anchor}
        handle={props.handle}
        onContextMenu={(event) => {
          // Popups the card opens bubble here through React; they, fields, links, and selected text
          // keep their own menus.
          const target = event.target;
          const selection = window.getSelection();
          if (
            !(target instanceof Element) ||
            !event.currentTarget.contains(target) ||
            target.closest("input, textarea, [contenteditable], a[href]") ||
            (selection &&
              !selection.isCollapsed &&
              (event.currentTarget.contains(selection.anchorNode) ||
                event.currentTarget.contains(selection.focusNode)))
          )
            return;
          event.preventDefault();
          setMenuPosition({ x: event.clientX, y: event.clientY });
        }}
      >
        <>
          <div className="group/details-items">
            {foldsControls ? (
              <ThreadDetailsSection
                headingId="thread-details-summary-heading"
                title={t("Workspace summary")}
                separated={false}
                showHeading={false}
              >
                <ThreadDetailsSummary
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  gitCwd={props.gitCwd}
                  isGitRepo={props.isGitRepo}
                  expanded={controlsVisible}
                  onToggle={() => {
                    if (controlsVisible) {
                      setExpandedKey(null);
                      setRevealedControl(null);
                    } else {
                      setExpandedKey(threadKey);
                    }
                  }}
                />
              </ThreadDetailsSection>
            ) : null}

            {showControls &&
            (show.environment || show.openIn || show.scripts || show.assistants) ? (
              <ThreadDetailsSection
                headingId="thread-details-workspace-heading"
                title={t("Workspace")}
                separated={foldsControls}
                showHeading={false}
              >
                <div className="flex flex-col">
                  {show.environment ? (
                    <BranchToolbar
                      ref={workspaceBranchToolbarRef}
                      layout="panel"
                      panelSection="workspace"
                      availableEnvironments={props.availableEnvironments}
                      {...(props.onEnvironmentChange
                        ? { onEnvironmentChange: props.onEnvironmentChange }
                        : {})}
                      autoEnvironmentLabel={props.autoEnvironmentLabel}
                      onAutoEnvironment={props.onAutoEnvironment}
                      {...branchToolbarProps}
                      // Workspace modes follow the composer's rule, not this folder's own status.
                      showGitControls={props.offersWorkspaceModes}
                    />
                  ) : null}

                  {show.openIn ? (
                    <OpenInPicker
                      keybindings={props.keybindings}
                      environmentId={props.environmentId}
                      availableEditors={props.availableEditors}
                      openInCwd={props.gitCwd}
                      enableShortcut={props.openInShortcutEnabled}
                      displayMode="panel"
                    />
                  ) : null}

                  {show.scripts && props.activeProjectScripts ? (
                    <ProjectScriptsControl
                      environmentId={props.environmentId}
                      scripts={props.activeProjectScripts}
                      fileScripts={t3File.scripts}
                      onActionsMenuOpen={t3File.refresh}
                      preferredScriptId={props.preferredScriptId}
                      onRunScript={props.onRunProjectScript}
                      onAddScript={props.onAddProjectScript}
                      onUpdateScript={props.onUpdateProjectScript}
                      onDeleteScript={props.onDeleteProjectScript}
                    />
                  ) : null}

                  {show.assistants ? (
                    <ThreadAssistantsControl threadRef={activeThreadRef} assistants={assistants} />
                  ) : null}
                </div>
              </ThreadDetailsSection>
            ) : null}

            {showControls && (show.branch || show.pullRequests || show.git || show.repositories) ? (
              <ThreadDetailsSection
                headingId="thread-details-version-control-heading"
                title={t("Version Control")}
                showHeading={false}
              >
                <div className="flex flex-col">
                  {show.branch ? (
                    <BranchToolbar
                      ref={panelBranchToolbarRef}
                      layout="panel"
                      panelSection="branch"
                      {...branchToolbarProps}
                    />
                  ) : null}
                  {show.pullRequests ? (
                    <ThreadDetailsThreadPrRows
                      threadRef={activeThreadRef}
                      project={project}
                      composerTarget={props.composerDraftTarget}
                    />
                  ) : null}
                  {show.git && props.gitCwd ? (
                    <ThreadGitActionsControl
                      showActions={visible.gitActions}
                      showChanges={visible.changes}
                      gitCwd={props.gitCwd}
                      name={props.activeProjectName ?? ""}
                      workspaceMutationId={props.workspaceMutationId}
                      activeThreadRef={activeThreadRef}
                      {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
                    />
                  ) : null}
                  {show.repositories ? (
                    <ThreadRepositorySections
                      environmentId={props.environmentId}
                      threadId={props.threadId}
                      projectId={props.projectId}
                      isServerThread={props.isServerThread}
                      threadCwd={props.gitCwd}
                      taskFolder={taskFolder}
                      reachesTracked={reachesTracked}
                      onTaskFolderChange={taskFolderQuery.refresh}
                      explainsEmpty={!folderIsRepo}
                      showActions={visible.gitActions}
                    />
                  ) : null}
                </div>
              </ThreadDetailsSection>
            ) : null}

            {visible.status ? (
              <ThreadAgentStatusPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
                shell={props.threadShell}
                workspaceRoot={props.gitCwd ?? undefined}
                modelLabel={props.model.label}
                autoRoute={props.model.autoRoute ?? null}
                effortLabel={props.model.effortLabel}
              />
            ) : null}

            {visible.context && props.usage.contextWindow ? (
              <ThreadDetailsContext usage={props.usage.contextWindow} />
            ) : null}

            {visible.usage ? <ThreadDetailsUsage {...props.usage} /> : null}

            {visible.artifacts ? <ThreadDetailsArtifacts {...activeThreadRef} /> : null}

            {visible.tasks ? (
              <ThreadTasksPanel environmentId={props.environmentId} threadId={props.threadId} />
            ) : null}

            {visible.lineage || visible.sideChats ? (
              <ThreadRelationshipsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
                showLineage={visible.lineage}
                showSideChats={visible.sideChats}
              />
            ) : null}

            {visible.outline ? (
              <ThreadOutlinePanel environmentId={props.environmentId} threadId={props.threadId} />
            ) : null}

            {visible.machineLoad ? (
              <ThreadMachineLoadPanel environmentId={props.environmentId} />
            ) : null}

            {visible.servers ? (
              <ThreadServersPanel environmentId={props.environmentId} threadId={props.threadId} />
            ) : null}

            {visible.automations ? (
              <ThreadAutomationsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
              />
            ) : null}

            {props.agentActions && visible.agentActions ? (
              <ThreadAgentActionsPanel
                isGitRepo={props.isGitRepo}
                hasChanges={props.agentActions.hasChanges}
                unavailableReason={props.agentActions.unavailableReason}
                onAsk={props.agentActions.onAsk}
              />
            ) : null}

            {/* Shown only when no section above has content, so an emptied card can be refilled. */}
            <div className="p-2 group-has-[>section>:last-child:not(:empty)]/details-items:hidden">
              <ThreadDetailsControl
                usageId="items.choose"
                size="xs"
                variant="ghost"
                part="row"
                panel
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setMenuPosition({ x: rect.left, y: rect.bottom });
                }}
              >
                <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                <span className={cn("ms-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                  {t("Choose what to show")}
                </span>
              </ThreadDetailsControl>
            </div>
          </div>

          <Menu
            open={menuPosition !== null}
            onOpenChange={(open) => !open && setMenuPosition(null)}
          >
            <MenuPopup
              anchor={
                menuPosition
                  ? {
                      getBoundingClientRect: () =>
                        new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                    }
                  : undefined
              }
              align="start"
              side="bottom"
            >
              <ThreadDetailsItemsMenuItems />
            </MenuPopup>
          </Menu>
        </>
      </ThreadDetailsCard>
      {offersGit ? (
        <ThreadGitPaletteBridge
          threadKey={threadKey}
          environmentId={props.environmentId}
          threadId={props.threadId}
          projectId={props.projectId}
          isServerThread={props.isServerThread}
          {...(props.draftId ? { draftId: props.draftId } : {})}
          gitCwd={props.gitCwd}
          primaryName={props.activeProjectName ?? ""}
          workspaceMutationId={props.workspaceMutationId}
          trackedFolders={project?.trackedFolders}
          taskFolder={taskFolder}
          eligibility={eligibility}
        />
      ) : null}
    </>
  );
}

/**
 * Publishes this thread's Git targets (primary repo and/or tracked repositories) to the command
 * palette using the exact same eligibility rules as ThreadDetailsPanel, mounting headless Git
 * controls only while the command palette (or an invoked Git dialog) needs them.
 */
function ThreadGitPaletteBridge(props: {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly isServerThread: boolean;
  readonly draftId?: DraftId;
  readonly gitCwd: string | null;
  readonly primaryName: string;
  readonly workspaceMutationId: string | null;
  readonly trackedFolders:
    | ReadonlyArray<{ readonly path: string; readonly name: string }>
    | undefined;
  readonly taskFolder: TaskFolder | null;
  readonly eligibility: ThreadGitTargetEligibility;
}) {
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const structure = useQuietThreadProjection(props.isServerThread ? activeThreadRef : null);
  const pinned = useThreadRepositoryPins(activeThreadRef);
  const paletteOpen = useCommandPaletteStore((state) => state.open);
  const requestedRepoKey = useRequestedPaletteGitRepository();
  const keepAliveTarget = useKeepAlivePaletteGitTarget();
  const keepAliveKey =
    keepAliveTarget !== null && keepAliveTarget.threadKey === props.threadKey
      ? keepAliveTarget.targetKey
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases kept-alive Git dialog ownership only when leaving this thread
  useEffect(() => {
    return () => clearPaletteGitTargetKeepAlive(props.threadKey);
  }, [props.threadKey]);

  const repositories = resolveThreadPaletteRepositories({
    changed: structure === null ? [] : threadChangedRepositories(structure.projection),
    pinned,
    trackedFolders: props.trackedFolders,
    threadCwd: props.gitCwd,
    taskFolder: props.taskFolder,
    reachesTracked: props.eligibility.reachesTracked,
  });

  const emptyReason =
    !props.eligibility.offersPrimaryGit && repositories.length === 0
      ? props.taskFolder === null
        ? t("Repositories appear here once this thread changes them.")
        : t("This thread has no repository worktrees yet.")
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shares the thread's eligible Git targets with the command palette
  useEffect(() => {
    return publishGitActionsPaletteCatalog({
      threadKey: props.threadKey,
      canPickBranch: props.eligibility.offersGit && props.eligibility.folderIsRepo,
      offersPrimaryGit: props.eligibility.offersPrimaryGit,
      primaryName: props.primaryName,
      repositories,
      emptyReason,
    });
  }, [
    props.threadKey,
    props.eligibility.offersGit,
    props.eligibility.folderIsRepo,
    props.eligibility.offersPrimaryGit,
    props.primaryName,
    repositories,
    emptyReason,
  ]);

  const mountPrimary =
    props.eligibility.offersPrimaryGit &&
    props.gitCwd !== null &&
    (paletteOpen || keepAliveKey === PRIMARY_GIT_TARGET_KEY);

  const mountedRepositories = repositories.filter(
    (repo) => (paletteOpen && requestedRepoKey === repo.key) || keepAliveKey === repo.key,
  );
  const owner = props.isServerThread
    ? { threadId: props.threadId }
    : { projectId: props.projectId };

  return (
    <>
      {mountPrimary && props.gitCwd !== null ? (
        <ThreadGitActionsControl
          showActions={false}
          showChanges={false}
          publishPaletteThreadKey={props.threadKey}
          publishPaletteTargetKey={PRIMARY_GIT_TARGET_KEY}
          gitCwd={props.gitCwd}
          name={props.primaryName}
          workspaceMutationId={props.workspaceMutationId}
          activeThreadRef={activeThreadRef}
          {...(props.draftId ? { draftId: props.draftId } : {})}
        />
      ) : null}
      {mountedRepositories.map((repo) => (
        <GitActionsControl
          key={repo.key}
          target={repo}
          threadRef={activeThreadRef}
          owner={owner}
          showActions={false}
          showChanges={false}
          publishPaletteThreadKey={props.threadKey}
          publishPaletteTargetKey={repo.key}
          workspaceMutationId={props.workspaceMutationId}
        />
      ))}
    </>
  );
}
