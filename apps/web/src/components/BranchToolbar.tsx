import { t, msg } from "~/i18n";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { contextMenuSourceOf } from "../contextMenuSource";
import {
  ClipboardApiUnavailableError,
  ClipboardWriteError,
  writeTextToClipboard,
} from "../hooks/useCopyToClipboard";
import * as Schema from "effect/Schema";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { readLocalApi } from "../localApi";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { FolderGit2Icon, FolderGitIcon, FolderIcon, PlusIcon, ScaleIcon } from "lucide-react";
import {
  type Ref,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  memo,
  useImperativeHandle,
  useRef,
} from "react";

import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { useProject, useThreadShellsForProjectRefs } from "../state/entities";
import {
  ADD_TO_MACHINE_LABEL_CLASS,
  type EnvMode,
  type EnvironmentOption,
  resolveCurrentWorkspaceLabel,
  resolveEnvironmentOptionStatus,
  resolveEnvModeLabel,
  resolveForcedWorktreeLabel,
  resolveLockedWorkspaceLabel,
  resolvePreviousWorktreeLabel,
  resolvePreviousWorktreeSeed,
  resolveWorkspaceChoice,
  shouldShowEnvironmentIndicator,
  type WorkspaceChoice,
} from "./BranchToolbar.logic";
import {
  BranchToolbarBranchSelector,
  type BranchToolbarBranchSelectorHandle,
} from "./BranchToolbarBranchSelector";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";
import { openAddProjectToMachine } from "./AddProjectToMachineDialog";
import { type AddProjectTarget, useAddProjectTargets } from "../hooks/useAddProjectTargets";
import { BranchToolbarEnvModeSelector } from "./BranchToolbarEnvModeSelector";
import { PreviousWorktreeItemContent } from "./PreviousWorktreeItemContent";
import { WorktreeRepositoriesControl } from "./WorktreeRepositoriesControl";
import { useWorktreeBaseBranch } from "../worktreeRepositoryChoiceStore";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "./chat/threadDetailsPanelStyles";
import { ComposerControl } from "./chat/ComposerControl";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "./ui/menu";
import { Separator } from "./ui/separator";
import { MiddleTruncate } from "./ui/middle-truncate";
import { ComposerSurface } from "./chat/ComposerSurface";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { cn } from "~/lib/utils";

import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const isClipboardApiUnavailableError = Schema.is(ClipboardApiUnavailableError);
const isClipboardWriteError = Schema.is(ClipboardWriteError);

export interface BranchToolbarHandle {
  openBranchPicker: () => void;
  usePreviousWorktree: () => void;
}

interface BranchToolbarProps {
  trailing?: ReactNode;
  layout?: "composer" | "panel";
  panelSection?: "all" | "workspace" | "branch";
  forceNewWorktree?: boolean;
  ref?: Ref<BranchToolbarHandle>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  worktreePath: string | null;
  isServerThread: boolean;
  /** Offers the workspace choice: the project folder is a repository or tracks one. */
  showGitControls: boolean;
  /** False when the project folder has no branch of its own to pick. Defaults to `showGitControls`. */
  showBranchControls?: boolean;
  draftId?: DraftId;
  onEnvModeChange: (mode: EnvMode) => void;
  envMode: EnvMode;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest?: () => void;
  availableEnvironments?: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
}

function showWorkspaceContextMenu(event: ReactMouseEvent, workspacePath: string) {
  const api = readLocalApi();
  if (!api) return;
  event.preventDefault();
  event.stopPropagation();
  void api.contextMenu
    .show(
      [{ id: "copy-path", label: t(msg("Copy full path")), icon: "copy" }],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    )
    .then((action) => {
      if (action !== "copy-path") return;
      const clipboardPath = formatFilePathForClipboard(workspacePath);
      void writeTextToClipboard(clipboardPath, {
        target: "workspace path",
        unavailableMessage: msg("Clipboard API is unavailable while copying workspace path."),
        failureMessage: msg("Failed to copy workspace path to the clipboard."),
      }).then(undefined, (error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t(msg("Failed to copy path")),
            description: isClipboardApiUnavailableError(error)
              ? t(msg("Clipboard API is unavailable while copying workspace path."))
              : isClipboardWriteError(error)
                ? t(msg("Failed to copy workspace path to the clipboard."))
                : (thrownErrorMessage(error, t) ?? t(msg("An error occurred."))),
          }),
        );
      });
    });
}

interface RunContextSelectorProps {
  displayMode?: "toolbar" | "panel";
  workspaceRoot?: string;
  forceNewWorktree: boolean;
  /** False when the folder has no repository a worktree could come from. */
  offersWorkspaceModes: boolean;
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  envModeLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[] | undefined;
  showEnvironmentPicker: boolean;
  showEnvironmentIndicator: boolean;
  onEnvironmentChange: ((environmentId: EnvironmentId) => void) | undefined;
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  onWorkspaceChoice: (choice: WorkspaceChoice) => void;
  previousWorktreeLabel: string | null;
  previousWorktreeBranch: string | null;
  addTargets: readonly AddProjectTarget[];
  onAddToMachine: (environmentId: EnvironmentId) => void;
}

const RunContextSelector = memo(function RunContextSelector({
  displayMode = "toolbar",
  workspaceRoot,
  forceNewWorktree: requestedForceNewWorktree,
  offersWorkspaceModes,
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  envModeLocked,
  environmentId,
  availableEnvironments,
  showEnvironmentPicker,
  showEnvironmentIndicator,
  onEnvironmentChange,
  effectiveEnvMode: requestedEnvMode,
  activeWorktreePath,
  onWorkspaceChoice,
  previousWorktreeLabel,
  previousWorktreeBranch,
  addTargets,
  onAddToMachine,
}: RunContextSelectorProps) {
  const composerFloatingLayerProps = useComposerMenuProps();
  const activeEnvironment =
    availableEnvironments?.find((env) => env.environmentId === environmentId) ?? null;
  // A folder no worktree can come from runs threads in place, whatever mode was requested.
  const forceNewWorktree = offersWorkspaceModes && requestedForceNewWorktree;
  const effectiveEnvMode = offersWorkspaceModes ? requestedEnvMode : "local";
  const WorkspaceIcon =
    effectiveEnvMode === "worktree"
      ? FolderGit2Icon
      : activeWorktreePath && offersWorkspaceModes
        ? FolderGitIcon
        : FolderIcon;
  const workspaceLabel = forceNewWorktree
    ? resolveForcedWorktreeLabel()
    : envModeLocked
      ? resolveLockedWorkspaceLabel(activeWorktreePath, effectiveEnvMode, t)
      : effectiveEnvMode === "worktree"
        ? resolveEnvModeLabel("worktree", t)
        : resolveCurrentWorkspaceLabel(activeWorktreePath, t);
  const isPanel = displayMode === "panel";
  const workspaceModesLocked = envModeLocked || !offersWorkspaceModes;
  const isLocked = envLocked || (workspaceModesLocked && (!isPanel || !showEnvironmentPicker));
  const workspacePath =
    forceNewWorktree || (effectiveEnvMode === "worktree" && !activeWorktreePath)
      ? null
      : (activeWorktreePath ?? workspaceRoot);
  const handleContextMenu = (event: ReactMouseEvent) => {
    if (isPanel && workspacePath) {
      showWorkspaceContextMenu(event, workspacePath);
    }
  };
  const workspaceIcon = (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={
        isPanel
          ? forceNewWorktree
            ? t("Each model starts in its own worktree.")
            : (workspacePath ?? workspaceLabel)
          : workspaceLabel
      }
    >
      <WorkspaceIcon className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0"} />
    </SharedTooltipTrigger>
  );
  const environmentIcon = (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={autoEnvironmentLabel ?? activeEnvironment?.label ?? t("Run on")}
    >
      {autoEnvironmentLabel ? (
        <ScaleIcon
          className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0"}
          aria-hidden="true"
        />
      ) : (
        <EnvironmentMachineIcon
          kind={activeEnvironment?.machine ?? "server"}
          // Wide machine glyphs need a little more box to match the square row icons.
          className={
            isPanel ? cn(THREAD_DETAILS_PANEL_ICON_CLASS, "-mx-px size-4.5") : "size-3 shrink-0"
          }
        />
      )}
    </SharedTooltipTrigger>
  );
  const icon = showEnvironmentIndicator ? environmentIcon : workspaceIcon;
  const triggerContent = (
    <>
      {icon}
      <ComposerContextLabel displayMode={displayMode}>
        {autoEnvironmentLabel ??
          (showEnvironmentIndicator ? (activeEnvironment?.label ?? t("Run on")) : workspaceLabel)}
      </ComposerContextLabel>
      {/* Trailing in the panel, so every row label starts on the same edge. */}
      {isPanel && showEnvironmentIndicator ? workspaceIcon : null}
    </>
  );

  if (isLocked) {
    return (
      <span
        className={cn(
          "inline-flex h-7 min-w-0 max-w-full flex-initial items-center justify-start gap-1 rounded-md border border-transparent px-1.75 font-normal text-foreground/70 text-sm sm:h-6 sm:text-xs dark:text-muted-foreground",
          isPanel && THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
        )}
        onContextMenu={handleContextMenu}
        aria-label={
          isPanel
            ? t("Run context: {context}", {
                context: [autoEnvironmentLabel ?? activeEnvironment?.label, workspaceLabel]
                  .filter(Boolean)
                  .join(", "),
              })
            : undefined
        }
        data-composer-context-control
      >
        {triggerContent}
      </span>
    );
  }

  return (
    <Menu>
      <MenuTrigger
        render={
          isPanel ? (
            <ThreadDetailsControl usageId="run-context" part="select" />
          ) : (
            <ComposerControl size="xs" data-ui-usage="run-context" />
          )
        }
        className={isPanel ? undefined : "min-w-0 max-w-full flex-initial justify-start"}
        onContextMenu={handleContextMenu}
        onMouseDownCapture={
          isPanel
            ? (event) => {
                if (event.button !== 0 || event.ctrlKey) event.stopPropagation();
              }
            : undefined
        }
        aria-label={
          isPanel
            ? t("Run context: {context}", {
                context: [autoEnvironmentLabel ?? activeEnvironment?.label, workspaceLabel]
                  .filter(Boolean)
                  .join(", "),
              })
            : undefined
        }
        data-composer-context-control
        data-composer-shortcut={[
          showEnvironmentPicker && !envLocked ? "composer.host" : "",
          !workspaceModesLocked ? "composer.workspace" : "",
        ].join(" ")}
      >
        {triggerContent}
      </MenuTrigger>
      <MenuPopup
        align="start"
        side={isPanel ? "bottom" : "top"}
        className={
          isPanel
            ? "w-(--anchor-width)"
            : previousWorktreeLabel
              ? "w-[min(21rem,calc(100vw-2rem))]"
              : undefined
        }
        {...(!isPanel ? composerFloatingLayerProps : {})}
      >
        {availableEnvironments &&
        ((showEnvironmentPicker && onEnvironmentChange) || addTargets.length > 0) ? (
          <>
            <MenuGroup>
              <MenuGroupLabel>{t("Run on")}</MenuGroupLabel>
              <MenuRadioGroup
                value={autoEnvironmentLabel ? "auto" : environmentId}
                onValueChange={(value) =>
                  value === "auto"
                    ? onAutoEnvironment?.()
                    : onEnvironmentChange?.(value as EnvironmentId)
                }
              >
                {onAutoEnvironment && (
                  <MenuRadioItem
                    value="auto"
                    disabled={envLocked}
                    closeOnClick
                    onClick={() => {
                      if (autoEnvironmentLabel) onAutoEnvironment?.();
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <ScaleIcon className="size-3" aria-hidden="true" />
                      <span className="min-w-0 truncate">
                        {autoEnvironmentLabel ?? t("Auto balance")}
                      </span>
                    </span>
                  </MenuRadioItem>
                )}
                {availableEnvironments.map((env) => {
                  const status = resolveEnvironmentOptionStatus(env.connectionPhase);
                  return (
                    <MenuRadioItem
                      key={env.environmentId}
                      disabled={
                        envLocked || (!onEnvironmentChange && env.environmentId !== environmentId)
                      }
                      value={env.environmentId}
                      closeOnClick
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <EnvironmentMachineIcon kind={env.machine} className="size-3" />
                        <span className="min-w-0 truncate">{env.label}</span>
                        {status ? (
                          <span className="shrink-0 text-muted-foreground text-xs">{status}</span>
                        ) : null}
                      </span>
                    </MenuRadioItem>
                  );
                })}
              </MenuRadioGroup>
              {addTargets.length > 0 ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                      <PlusIcon className="size-3" />
                      <span className="min-w-0 truncate">{t("Add to another machine")}</span>
                    </span>
                  </MenuSubTrigger>
                  <MenuSubPopup {...(!isPanel ? composerFloatingLayerProps : {})}>
                    {addTargets.map((target) => (
                      <MenuItem
                        key={target.environmentId}
                        onClick={() => onAddToMachine(target.environmentId)}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <EnvironmentMachineIcon kind={target.machine} className="size-3" />
                          <span className="min-w-0 truncate">{target.label}</span>
                        </span>
                      </MenuItem>
                    ))}
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
            </MenuGroup>
            {offersWorkspaceModes ? <MenuSeparator /> : null}
          </>
        ) : null}
        {offersWorkspaceModes ? (
          <MenuGroup>
            <MenuGroupLabel>{t("Workspace")}</MenuGroupLabel>
            <MenuRadioGroup
              value={resolveWorkspaceChoice({ activeWorktreePath, effectiveEnvMode })}
              onValueChange={(value: WorkspaceChoice) => onWorkspaceChoice(value)}
            >
              <MenuRadioItem
                disabled={envModeLocked || forceNewWorktree}
                value="local"
                closeOnClick
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <FolderIcon className="size-3" />
                  <span className="min-w-0 truncate">{resolveEnvModeLabel("local")}</span>
                </span>
              </MenuRadioItem>
              {activeWorktreePath ? (
                <MenuRadioItem disabled={envModeLocked} value="current-worktree" closeOnClick>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <FolderGitIcon className="size-3" />
                    <MiddleTruncate value={resolveCurrentWorkspaceLabel(activeWorktreePath)} />
                  </span>
                </MenuRadioItem>
              ) : null}
              <MenuRadioItem disabled={envModeLocked} value="worktree" closeOnClick>
                <span className="flex min-w-0 items-center gap-1.5">
                  <FolderGit2Icon className="size-3" />
                  <span className="min-w-0 truncate">{resolveEnvModeLabel("worktree")}</span>
                </span>
              </MenuRadioItem>
              {previousWorktreeLabel ? (
                <MenuRadioItem disabled={envModeLocked} value="previous-worktree" closeOnClick>
                  <PreviousWorktreeItemContent branch={previousWorktreeBranch} />
                </MenuRadioItem>
              ) : null}
            </MenuRadioGroup>
          </MenuGroup>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});

export const BranchToolbar = memo(function BranchToolbar({
  trailing,
  layout = "composer",
  panelSection = "all",
  forceNewWorktree = false,
  ref,
  environmentId,
  threadId,
  projectId,
  worktreePath,
  isServerThread,
  showGitControls,
  showBranchControls = showGitControls,
  draftId,
  onEnvModeChange,
  envMode,
  activeThreadBranchOverride,
  onActiveThreadBranchOverrideChange,
  startFromOrigin,
  onStartFromOriginChange,
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  onCheckoutPullRequestRequest,
  onComposerFocusRequest,
  availableEnvironments,
  onEnvironmentChange,
}: BranchToolbarProps) {
  const branchSelectorRef = useRef<BranchToolbarBranchSelectorHandle>(null);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  // The composer retains resolved thread details while bootstrap cleanup can remove its shell.
  const activeProjectRef = scopeProjectRef(environmentId, projectId);
  const activeProject = useProject(activeProjectRef);
  const activeWorktreePath = forceNewWorktree ? null : worktreePath;
  const effectiveEnvMode = forceNewWorktree ? "worktree" : envMode;
  const envModeLocked = envLocked || (isServerThread && activeWorktreePath !== null);

  const canUsePreviousWorktree = !isServerThread && !envModeLocked && !forceNewWorktree;
  const projectRefsForWorktreeLookup = canUsePreviousWorktree ? [activeProjectRef] : [];
  const projectThreads = useThreadShellsForProjectRefs(projectRefsForWorktreeLookup);
  const previousWorktreeSeed = canUsePreviousWorktree
    ? resolvePreviousWorktreeSeed({
        threads: projectThreads,
        currentWorktreePath: activeWorktreePath,
      })
    : null;
  const previousWorktreeLabel = previousWorktreeSeed
    ? resolvePreviousWorktreeLabel(previousWorktreeSeed, t)
    : null;
  const onUsePreviousWorktree = () => {
    if (!previousWorktreeSeed) return;
    setDraftThreadContext(draftId ?? threadRef, {
      branch: previousWorktreeSeed.branch,
      worktreePath: previousWorktreeSeed.worktreePath,
      envMode: "worktree",
      projectRef: activeProjectRef,
    });
  };
  const onWorkspaceChoice = (choice: WorkspaceChoice) => {
    if (choice === "previous-worktree") {
      onUsePreviousWorktree();
    } else if (choice === "local" && activeWorktreePath && !isServerThread) {
      // The worktree's branch belongs to the worktree, so the checkout's own branch applies again.
      setDraftThreadContext(draftId ?? threadRef, {
        branch: null,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
        projectRef: activeProjectRef,
      });
      onComposerFocusRequest?.();
    } else if (choice !== "current-worktree") {
      onEnvModeChange(choice);
    }
  };
  const branchSelectorKey = `${environmentId}:${threadId}`;

  useImperativeHandle(
    ref,
    () => ({
      openBranchPicker: () => branchSelectorRef.current?.open(),
      usePreviousWorktree: () => {
        if (!showGitControls || !canUsePreviousWorktree || !previousWorktreeSeed) return;
        onUsePreviousWorktree();
        onComposerFocusRequest?.();
      },
    }),
    [
      canUsePreviousWorktree,
      onComposerFocusRequest,
      onUsePreviousWorktree,
      previousWorktreeSeed,
      showGitControls,
    ],
  );

  const addTargets = useAddProjectTargets(activeProject, availableEnvironments);
  const onAddToMachine = (targetEnvironmentId: EnvironmentId | null) =>
    openAddProjectToMachine({ projectRef: activeProjectRef, targetEnvironmentId });
  // A project on one machine still gets the picker when it can be added to another.
  const hasMultipleEnvironments = (availableEnvironments?.length ?? 0) > 1 || addTargets.length > 0;
  const showEnvironmentPicker = hasMultipleEnvironments && onEnvironmentChange !== undefined;
  const activeEnvironmentOption =
    availableEnvironments?.find((env) => env.environmentId === environmentId) ?? null;
  // Started threads get no handler but still show which machine they run on,
  // matching the strip visibility ChatView computes from the same inputs.
  const showEnvironmentIndicator = shouldShowEnvironmentIndicator({
    activeEnvironment: activeEnvironmentOption,
    canPickEnvironment: hasMultipleEnvironments,
  });
  const plainProjectBaseBranch = useWorktreeBaseBranch(activeProject ?? null);

  if (!activeProject) return null;

  const startsNewWorktree =
    showGitControls && effectiveEnvMode === "worktree" && activeWorktreePath === null;
  const offersRepositoryChoice =
    startsNewWorktree &&
    !isServerThread &&
    !envModeLocked &&
    (activeProject.trackedFolders?.length ?? 0) > 0;

  if (layout === "panel") {
    return (
      <div className="flex w-full flex-col" data-thread-panel-run-context>
        {panelSection !== "branch" ? (
          <RunContextSelector
            displayMode="panel"
            workspaceRoot={activeProject.workspaceRoot}
            forceNewWorktree={forceNewWorktree}
            offersWorkspaceModes={showGitControls}
            autoEnvironmentLabel={autoEnvironmentLabel}
            onAutoEnvironment={onAutoEnvironment}
            envLocked={envLocked}
            envModeLocked={envModeLocked}
            environmentId={environmentId}
            availableEnvironments={availableEnvironments}
            showEnvironmentPicker={showEnvironmentPicker}
            showEnvironmentIndicator={activeEnvironmentOption !== null}
            onEnvironmentChange={onEnvironmentChange}
            effectiveEnvMode={effectiveEnvMode}
            activeWorktreePath={activeWorktreePath}
            onWorkspaceChoice={onWorkspaceChoice}
            previousWorktreeLabel={previousWorktreeLabel}
            previousWorktreeBranch={previousWorktreeSeed?.branch ?? null}
            addTargets={addTargets}
            onAddToMachine={onAddToMachine}
          />
        ) : null}
        {panelSection !== "workspace" ? (
          <BranchToolbarBranchSelector
            key={branchSelectorKey}
            forceNewWorktree={forceNewWorktree}
            ref={branchSelectorRef}
            displayMode="panel"
            className="w-full"
            environmentId={environmentId}
            threadId={threadId}
            {...(draftId ? { draftId } : {})}
            envLocked={envLocked}
            effectiveEnvModeOverride={effectiveEnvMode}
            {...(activeThreadBranchOverride !== undefined ? { activeThreadBranchOverride } : {})}
            {...(onActiveThreadBranchOverrideChange ? { onActiveThreadBranchOverrideChange } : {})}
            startFromOrigin={startFromOrigin}
            onStartFromOriginChange={onStartFromOriginChange}
            {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
            {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
          />
        ) : null}
      </div>
    );
  }

  return (
    <ComposerSurface.ContextStrip className="flex-wrap gap-1 text-xs font-normal text-foreground/70 dark:text-muted-foreground">
      {showGitControls ? (
        <div className="contents @xl/composer-surface:hidden">
          <RunContextSelector
            forceNewWorktree={forceNewWorktree}
            offersWorkspaceModes={showGitControls}
            autoEnvironmentLabel={autoEnvironmentLabel}
            onAutoEnvironment={onAutoEnvironment}
            envLocked={envLocked}
            envModeLocked={envModeLocked}
            environmentId={environmentId}
            availableEnvironments={availableEnvironments}
            showEnvironmentPicker={showEnvironmentPicker}
            showEnvironmentIndicator={showEnvironmentIndicator}
            onEnvironmentChange={onEnvironmentChange}
            effectiveEnvMode={effectiveEnvMode}
            activeWorktreePath={activeWorktreePath}
            onWorkspaceChoice={onWorkspaceChoice}
            previousWorktreeLabel={previousWorktreeLabel}
            previousWorktreeBranch={previousWorktreeSeed?.branch ?? null}
            addTargets={addTargets}
            onAddToMachine={onAddToMachine}
          />
        </div>
      ) : null}
      {showGitControls || showEnvironmentIndicator ? (
        <div
          className={cn(
            "min-h-7 min-w-10 items-center gap-1 sm:min-h-6",
            showGitControls ? "hidden @xl/composer-surface:flex" : "flex",
            "flex-1",
          )}
        >
          {showEnvironmentIndicator && availableEnvironments && (
            <>
              <BranchToolbarEnvironmentSelector
                autoEnvironmentLabel={autoEnvironmentLabel}
                onAutoEnvironment={onAutoEnvironment}
                envLocked={envLocked}
                environmentId={environmentId}
                availableEnvironments={availableEnvironments}
                {...(showEnvironmentPicker ? { onEnvironmentChange } : {})}
                {...(addTargets.length > 0 ? { onAddToMachine: () => onAddToMachine(null) } : {})}
              />
              {showGitControls ? (
                <Separator
                  orientation="vertical"
                  className="mx-0.5 h-3.5!"
                  data-composer-context-control
                />
              ) : null}
            </>
          )}
          {showGitControls ? (
            <BranchToolbarEnvModeSelector
              forceNewWorktree={forceNewWorktree}
              envLocked={envModeLocked}
              effectiveEnvMode={effectiveEnvMode}
              activeWorktreePath={activeWorktreePath}
              onWorkspaceChoice={onWorkspaceChoice}
              previousWorktreeLabel={previousWorktreeLabel}
              previousWorktreeBranch={previousWorktreeSeed?.branch ?? null}
            />
          ) : null}
        </div>
      ) : null}

      {offersRepositoryChoice ? (
        <WorktreeRepositoriesControl
          project={activeProject}
          draftTarget={draftId ?? threadRef}
          offersBaseBranch={!showBranchControls}
        />
      ) : null}
      {!showGitControls ? null : !showBranchControls ? (
        startsNewWorktree ? (
          <span
            className="min-w-0 flex-initial truncate px-1.75 @xl/composer-surface:ml-auto"
            data-composer-context-control
          >
            {plainProjectBaseBranch === ""
              ? t(msg("Each repository starts from its own default branch"))
              : t(msg("Repositories start from {branch} where they have it"), {
                  branch: plainProjectBaseBranch,
                })}
          </span>
        ) : null
      ) : (
        <BranchToolbarBranchSelector
          key={branchSelectorKey}
          forceNewWorktree={forceNewWorktree}
          ref={branchSelectorRef}
          className="min-w-0 max-w-full flex-initial justify-end @xl/composer-surface:ml-auto"
          environmentId={environmentId}
          threadId={threadId}
          {...(draftId ? { draftId } : {})}
          envLocked={envLocked}
          effectiveEnvModeOverride={effectiveEnvMode}
          {...(activeThreadBranchOverride !== undefined ? { activeThreadBranchOverride } : {})}
          {...(onActiveThreadBranchOverrideChange ? { onActiveThreadBranchOverrideChange } : {})}
          startFromOrigin={startFromOrigin}
          onStartFromOriginChange={onStartFromOriginChange}
          {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
          {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
        />
      )}
      {trailing}
    </ComposerSurface.ContextStrip>
  );
});
