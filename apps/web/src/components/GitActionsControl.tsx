import { msg, t } from "~/i18n";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  SourceControlProviderKind,
  type ProjectId,
  type ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  GitStackedAction,
  SourceControlCloneProtocol,
  SourceControlProviderDiscoveryItem,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryVisibility,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { memo, type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { useNowSecond } from "../hooks/useNowSecond";
import { flushSync } from "react-dom";
import {
  CheckIcon,
  ChevronDownIcon,
  CloudDownloadIcon,
  CloudUploadIcon,
  FileDiffIcon,
  GitBranchPlusIcon,
  GitCommitIcon,
  InfoIcon,
  LockIcon,
  GlobeIcon,
  SquareArrowOutUpRightIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup } from "~/components/ui/radio-group";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import {
  formatGitActionElapsed,
  GIT_ACTION_SUCCESS_VISIBLE_MS,
  resolveChangesTotals,
  resolveGitActionProgressPresentation,
  resolveLiveThreadBranchUpdate,
  resolveThreadBranchUpdate,
  resolveThreadBranchMetadataPatch,
  hasUsableGitMenuContent,
} from "./GitActionsControl.logic";
import {
  buildMenuItems,
  type DefaultBranchConfirmableAction,
  type GitActionIconName,
  type GitActionMenuItem,
  type GitActionResultSummary,
  type GitActionSurface,
  type GitQuickAction,
  requiresDefaultBranchConfirmation,
  resolveDefaultBranchActionDialogCopy,
  resolveFeatureBranchUnavailableReason,
  resolveQuickAction,
  summarizeGitActionResult,
  summarizePullResult,
} from "@t3tools/client-runtime/state/vcs";
import { WizardPopup, WizardHeader, WizardSteps, WizardPanel, WizardFooter } from "./ui/wizard";
import { StartTruncatedPath } from "./StartTruncatedPath";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import {
  useGitStackedAction,
  useSourceControlActionRunning,
  useSourceControlPublishRepositoryAction,
  useVcsInitAction,
  useVcsPullAction,
} from "../state/sourceControlActions";
import { useQuietThreadProjection, useQuietThreadShell } from "~/state/entities";
import { useProjectClone } from "~/state/projectClones";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useEnvironmentQuery } from "~/state/query";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { reviewEnvironment } from "~/state/review";
import { revisionedQuery } from "~/state/revisionedQuery";
import {
  selectThreadBranchBaseRef,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "~/diffPanelStore";
import { useClientSettings } from "~/hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsActionManager, vcsEnvironment, vcsStatusRevalidation } from "~/state/vcs";
import { randomUUID } from "~/lib/utils";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./chat/threadDetailsPanelStyles";
import { getSourceControlPresentation, sourceControlIcon } from "~/sourceControlPresentation";
import {
  isSourceControlProviderOffered,
  type OfferedSourceControlProviders,
} from "@t3tools/client-runtime/operations/projects";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { ChangeBreakdownGrid } from "./pullRequest/ChangeBreakdownGrid";
import { useOpenLink } from "~/browser/useOpenLink";
import { PRIMARY_GIT_TARGET_KEY, publishGitActionsPaletteTarget } from "./chat/chatPaletteTarget";
import { useStableCallback } from "~/hooks/useStableCallback";

/** The folder a Git actions control acts on: a thread's own folder or a tracked repository. */
export interface GitActionsTarget {
  /** Tells the folder from the others shown beside it. */
  readonly key: string;
  readonly cwd: string;
  readonly name: string;
}

/** Whoever records the folder's branch as its own: the thread whose folder this is. */
export interface GitActionsBranchFollower {
  /** Read when a new branch is about to be made, so a lost permission stops it. */
  readonly canFollow: () => boolean;
  readonly follow: (branch: string) => void;
}

interface GitActionsViewProps {
  showActions?: boolean;
  showChanges?: boolean;
  onOpenChanges?: () => void;
  workspaceMutationId?: string | null;
  /** When set, publishes live Git actions for this thread key to the command palette. */
  publishPaletteThreadKey?: string;
  /** Distinguishes a tracked repository target from the thread's primary folder. */
  publishPaletteTargetKey?: string;
}

interface GitActionsControlProps extends GitActionsViewProps {
  target: GitActionsTarget | null;
  /** Picks the environment and where toasts and links open. */
  threadRef: ScopedThreadRef | null;
  /** The work the actions belong to: its settings apply, and a created pull request links to it. */
  owner?: { readonly threadId?: ThreadId; readonly projectId?: ProjectId };
  /** Absent when no thread's branch follows this folder; a new branch then needs no thread. */
  branchFollower?: GitActionsBranchFollower;
  /** Hides the action and changes rows until there is something to commit, push, or review. */
  quietUntilWork?: boolean;
  /** The ref the Changes row compares against, when the viewer picked one. */
  changesBaseRef?: string | null;
}

interface ThreadGitActionsControlProps extends GitActionsViewProps {
  gitCwd: string | null;
  name?: string;
  activeThreadRef: ScopedThreadRef | null;
  draftId?: DraftId;
}

interface PendingDefaultBranchAction {
  action: DefaultBranchConfirmableAction;
  branchName: string;
  includesCommit: boolean;
  commitMessage?: string;
  filePaths?: string[];
}

interface RunGitActionWithToastInput {
  action: GitStackedAction;
  commitMessage?: string;
  skipDefaultBranchPrompt?: boolean;
  featureBranch?: boolean;
  filePaths?: string[];
}

interface InlineGitActionSuccess extends GitActionResultSummary {
  readonly expiresAtMs: number;
}

const inlineSuccessExpiresAt = () => Date.now() + GIT_ACTION_SUCCESS_VISIBLE_MS;

type RefreshVcsStatus = (target: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly input: { readonly cwd: string };
}) => Promise<unknown>;

function requestVcsStatusRefresh(
  refresh: RefreshVcsStatus,
  environmentId: ScopedThreadRef["environmentId"] | null,
  cwd: string | null,
): void {
  if (environmentId === null || cwd === null) {
    return;
  }
  void refresh({ environmentId, input: { cwd } });
}
const RUNNING_SOURCE_CONTROL_ACTIONS = ["runStackedAction", "pull", "publishRepository"] as const;

const GIT_ACTION_STATUS_ROW_CLASS = cn(
  "flex flex-1 items-center",
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  "h-auto min-h-8 py-0.75 sm:h-auto",
);

const WEB_GIT_ACTION_SURFACE: GitActionSurface = {
  publishesRepository: true,
  opensChangeRequest: false,
};

const PUBLISH_STATUS_CLASS =
  "rounded-md border border-input bg-muted/40 px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]";

const PUBLISH_PROVIDER_OPTIONS = sourceControlClients.definitions.map((definition) => ({
  value: definition.kind,
  label: definition.pickerLabel,
  description: definition.publishDescription,
  pathPlaceholder: definition.repositoryPathHint,
  definition,
  Icon: sourceControlIcon(definition),
}));

function publishProviderOption(provider: SourceControlProviderKind) {
  return (
    PUBLISH_PROVIDER_OPTIONS.find((option) => option.value === provider) ??
    PUBLISH_PROVIDER_OPTIONS[0]!
  );
}

function getPublishProviderReadiness(input: {
  provider: SourceControlProviderKind;
  sourceControlProviders: ReadonlyArray<SourceControlProviderDiscoveryItem>;
}): { readonly ready: boolean; readonly hint: string | null } {
  const discovered = input.sourceControlProviders.find(
    (provider) => provider.kind === input.provider,
  );
  if (!discovered) {
    return {
      ready: false,
      hint: t("Provider status unavailable. Open Settings -> Source control and rescan."),
    };
  }
  if (discovered.status !== "available") {
    return { ready: false, hint: discovered.installHint };
  }
  if (discovered.auth.status === "unauthenticated") {
    return {
      ready: false,
      hint:
        Option.getOrNull(discovered.auth.detail) ??
        t("{provider} is not authenticated. Open Settings -> Source control for setup guidance.", {
          provider: discovered.label,
        }),
    };
  }
  return { ready: true, hint: null };
}

const COMMIT_DIALOG_TITLE = msg("Commit changes");
const COMMIT_DIALOG_DESCRIPTION = msg(
  "Review and confirm your commit. Leave the message blank to auto-generate one.",
);

function GitActionItemIcon({
  icon,
  SourceControlIcon,
}: {
  icon: GitActionIconName;
  SourceControlIcon: ReturnType<typeof getSourceControlPresentation>["Icon"];
}) {
  if (icon === "commit") return <GitCommitIcon />;
  if (icon === "push") return <CloudUploadIcon />;
  if (icon === "pull") return <CloudDownloadIcon />;
  return <SourceControlIcon />;
}

function GitQuickActionIcon({
  quickAction,
  SourceControlIcon,
  className = "size-3.5",
}: {
  quickAction: GitQuickAction;
  className?: string;
  SourceControlIcon: ReturnType<typeof getSourceControlPresentation>["Icon"];
}) {
  if (quickAction.kind === "open_publish") return <CloudUploadIcon className={className} />;
  if (quickAction.kind === "run_pull") return <CloudDownloadIcon className={className} />;
  if (quickAction.kind === "run_action") {
    if (quickAction.action === "commit") return <GitCommitIcon className={className} />;
    if (quickAction.action === "push" || quickAction.action === "commit_push") {
      return <CloudUploadIcon className={className} />;
    }
    return <SourceControlIcon className={className} />;
  }
  if (quickAction.label === t("Commit")) return <GitCommitIcon className={className} />;
  if (quickAction.label === t("Push")) return <CloudUploadIcon className={className} />;
  return <InfoIcon className={className} />;
}

function GitActionElapsedTime({
  startedAtMs,
  className,
}: {
  startedAtMs: number | null;
  className?: string;
}) {
  return startedAtMs === null ? null : (
    <RunningGitActionElapsedTime startedAtMs={startedAtMs} className={className} />
  );
}

function RunningGitActionElapsedTime({
  startedAtMs,
  className,
}: {
  startedAtMs: number;
  className: string | undefined;
}) {
  const nowMs = useNowSecond();
  const elapsed = formatGitActionElapsed(startedAtMs, nowMs);
  if (!elapsed) {
    return null;
  }

  return (
    <p aria-live="off" className={className}>
      {elapsed}
    </p>
  );
}

// A status row, not a disabled button, so its full detail stays reachable by hover and focus.
function GitActionStatusRow({
  icon,
  title,
  detail,
}: {
  icon: ReactNode;
  title: string;
  detail: string | null;
}) {
  return (
    <div aria-live="polite" role="status" className={GIT_ACTION_STATUS_ROW_CLASS}>
      <div className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[1.5rem] items-center gap-x-3">
        {icon}
        <p
          className={cn("row-start-1 min-w-0 truncate text-left", THREAD_DETAILS_PANEL_LABEL_CLASS)}
        >
          {title}
        </p>
        <div
          className={cn(
            "col-start-2 grid min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
            detail !== null ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            {detail !== null ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <p
                      tabIndex={0}
                      className="line-clamp-2 break-words rounded-sm pt-0.5 text-left text-2xs font-normal text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  {detail}
                </TooltipTrigger>
                <TooltipPopup side="bottom" className="max-w-96 break-words">
                  {detail}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

interface PublishRepositoryDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: ScopedThreadRef["environmentId"] | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly gitCwd: string;
  readonly offeredProviders: OfferedSourceControlProviders | undefined;
}

export function PublishRepositoryDialog(props: PublishRepositoryDialogProps) {
  const openLink = useOpenLink(props.threadRef);
  const navigate = useNavigate();
  // Discovery probes git, jj, and every provider CLI on the server, so it runs only while open.
  const sourceControlDiscovery = useEnvironmentQuery(
    props.open && props.environmentId !== null
      ? sourceControlEnvironment.discovery({
          environmentId: props.environmentId,
          input: {},
        })
      : null,
  );
  const [selectedPublishProvider, setSelectedPublishProvider] =
    useState<SourceControlProviderKind | null>(null);
  const [publishRepositoryOverride, setPublishRepositoryOverride] = useState<string | null>(null);
  const [publishVisibility, setPublishVisibility] =
    useState<SourceControlRepositoryVisibility>("private");
  const [publishRemoteName, setPublishRemoteName] = useState("origin");
  const [publishProtocol, setPublishProtocol] = useState<SourceControlCloneProtocol>("ssh");
  const [publishWizardStep, setPublishWizardStep] = useState(0);
  const [publishAdvancedOpen, setPublishAdvancedOpen] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishResult, setPublishResult] = useState<{
    readonly value: SourceControlPublishRepositoryResult;
    readonly provider: SourceControlProviderKind;
  } | null>(null);
  const sourceControlScope = {
    environmentId: props.environmentId,
    cwd: props.gitCwd,
  };
  const publishRepositoryAction = useSourceControlPublishRepositoryAction(sourceControlScope);
  const isPublishing = publishRepositoryAction.isPending;
  const isDiscoveringProviders =
    sourceControlDiscovery.data === null && sourceControlDiscovery.error === null;
  const publishAccountByProvider = new Map<string, string | null>();
  for (const provider of sourceControlDiscovery.data?.sourceControlProviders ?? []) {
    publishAccountByProvider.set(provider.kind, Option.getOrNull(provider.auth.account));
  }
  const publishSourceControlProviders = sourceControlDiscovery.data?.sourceControlProviders ?? [];
  const publishReadinessByProvider = new Map(
    PUBLISH_PROVIDER_OPTIONS.map((option) => [
      option.value,
      getPublishProviderReadiness({
        provider: option.value,
        sourceControlProviders: publishSourceControlProviders,
      }),
    ]),
  );
  const publishProviderReadiness = (provider: SourceControlProviderKind) =>
    publishReadinessByProvider.get(provider) ?? { ready: false, hint: null };
  const offeredPublishProviderOptions = PUBLISH_PROVIDER_OPTIONS.filter((option) =>
    isSourceControlProviderOffered(props.offeredProviders, option.value),
  );
  const hasReadyPublishProvider = offeredPublishProviderOptions.some(
    (option) => publishProviderReadiness(option.value).ready,
  );
  const sortedPublishProviderOptions = offeredPublishProviderOptions.toSorted((left, right) => {
    const leftReady = publishProviderReadiness(left.value).ready;
    const rightReady = publishProviderReadiness(right.value).ready;
    if (leftReady !== rightReady) {
      return leftReady ? -1 : 1;
    }
    return left.label.localeCompare(right.label);
  });
  const firstReadyPublishProvider = sortedPublishProviderOptions.find(
    (option) => publishProviderReadiness(option.value).ready,
  )?.value;
  // The dialog stays mounted, so a host turned off after it was picked must not stay selected.
  const offeredSelection =
    selectedPublishProvider !== null &&
    isSourceControlProviderOffered(props.offeredProviders, selectedPublishProvider)
      ? selectedPublishProvider
      : null;
  const publishProvider =
    offeredSelection !== null && publishProviderReadiness(offeredSelection).ready
      ? offeredSelection
      : (firstReadyPublishProvider ?? offeredSelection ?? sourceControlClients.get(undefined).kind);
  const selectedPublishProviderReadiness = publishProviderReadiness(publishProvider);
  const publishAccount = publishAccountByProvider.get(publishProvider) ?? null;
  const publishRepositoryPrefill = publishAccount ? `${publishAccount}/` : "";
  const publishRepository = publishRepositoryOverride ?? publishRepositoryPrefill;
  const currentPublishProvider = publishProviderOption(publishProvider);
  const publishHost = currentPublishProvider.definition.publishHost(
    Option.getOrNull(
      sourceControlDiscovery.data?.sourceControlProviders.find(
        (provider) => provider.kind === publishProvider,
      )?.auth.host ?? Option.none(),
    ),
  );
  const publishPathPlaceholder = currentPublishProvider.pathPlaceholder;
  const publishProviderLabel = currentPublishProvider.label;
  const publishedProvider = publishResult ? publishProviderOption(publishResult.provider) : null;
  const publishWizardSteps = [t("Provider"), t("Repository"), t("Summary")] as const;
  const publishWizardStepSummaries = [
    (publishedProvider ?? currentPublishProvider).label,
    publishResult?.value.repository.nameWithOwner ?? null,
    null,
  ] as const;

  const publishRepositoryParts = publishRepository.trim().split("/");
  const publishRepositoryOwner = publishRepositoryParts[0]?.trim() ?? "";
  const publishRepositoryName = publishRepositoryParts.slice(1).join("/").trim();
  const canSubmitPublishRepository =
    publishRepositoryAction.isAllowed &&
    hasReadyPublishProvider &&
    selectedPublishProviderReadiness.ready &&
    !isPublishing &&
    publishRepositoryOwner.length > 0 &&
    publishRepositoryName.length > 0;

  const submitPublishRepository = () => {
    if (!canSubmitPublishRepository) {
      return;
    }

    setPublishError(null);

    void (async () => {
      const result = await publishRepositoryAction.run({
        provider: publishProvider,
        repository: publishRepository.trim(),
        visibility: publishVisibility,
        remoteName: publishRemoteName.trim() || "origin",
        protocol: publishProtocol,
      });

      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          setPublishError(thrownErrorMessage(error, t) ?? t("An error occurred."));
        }
        return;
      }

      flushSync(() => {
        setPublishResult({ value: result.value, provider: publishProvider });
        setPublishWizardStep(2);
      });
    })();
  };

  const resetState = () => {
    setPublishRemoteName("origin");
    setPublishRepositoryOverride(null);
    setPublishWizardStep(0);
    setPublishAdvancedOpen(false);
    setPublishError(null);
    setPublishResult(null);
  };

  const handleOpenChange = (open: boolean) => {
    // Closing mid-publish would drop the outcome, so the dialog stays until it settles.
    if (!open && isPublishing) return;
    props.onOpenChange(open);
    if (!open) {
      resetState();
    }
  };

  const openSourceControlSettings = () => {
    handleOpenChange(false);
    void navigate({ to: "/settings/source-control" });
  };

  const openPublishedRepository = (url: string) => {
    void openLink(url).catch((error: unknown) => {
      console.error(error);
      toastManager.add({ type: "error", title: t("Unable to open repository") });
    });
  };

  return (
    <Dialog open={props.open} onOpenChange={handleOpenChange}>
      <WizardPopup showCloseButton={!isPublishing}>
        <WizardHeader
          title={t("Publish repository")}
          description={t("Pick where to host it, then point us at a repo to push to.")}
        >
          <WizardSteps
            steps={publishWizardSteps}
            currentStep={publishWizardStep}
            summaries={publishWizardStepSummaries}
            showSummaries
            isStepDisabled={(index) =>
              isPublishing ||
              publishWizardStep === 2 ||
              index >= publishWizardSteps.length - 1 ||
              index > publishWizardStep
            }
            onStepChange={setPublishWizardStep}
          />
        </WizardHeader>

        <WizardPanel>
          <div className={cn("space-y-2", publishWizardStep !== 0 && "hidden")}>
            <span id="publish-provider-cards-label" className="text-xs font-medium text-foreground">
              {t("Provider")}
            </span>
            {isDiscoveringProviders ? (
              <div role="status" className={PUBLISH_STATUS_CLASS}>
                {t("Checking providers...")}
              </div>
            ) : (
              <RadioGroup
                value={publishProvider}
                onValueChange={(value) => {
                  setSelectedPublishProvider(value as SourceControlProviderKind);
                  setPublishRepositoryOverride(null);
                }}
                aria-labelledby="publish-provider-cards-label"
                disabled={isPublishing}
                className="grid grid-cols-2"
              >
                {sortedPublishProviderOptions.map((option) => {
                  const readiness = publishProviderReadiness(option.value);
                  const isSelected = publishProvider === option.value && readiness.ready;
                  if (!readiness.ready) {
                    return (
                      <div
                        key={option.value}
                        className="relative flex cursor-not-allowed items-center gap-3 rounded-lg border border-border bg-background px-3 py-3 text-left opacity-64 dark:border-transparent dark:bg-white/[0.035]"
                      >
                        <option.Icon
                          className="size-5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                          {option.label}
                        </span>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                variant="warning-outline"
                                size="micro"
                                disabled={isPublishing}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  openSourceControlSettings();
                                }}
                              >
                                {t("Setup Required")}
                              </Button>
                            }
                          />
                          <TooltipPopup side="top" align="end">
                            {readiness.hint ??
                              t("Open Settings -> Source control to configure this provider.")}
                          </TooltipPopup>
                        </Tooltip>
                      </div>
                    );
                  }

                  return (
                    <RadioPrimitive.Root
                      key={option.value}
                      value={option.value}
                      className={cn(
                        "relative flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-3 text-left outline-none transition-[background-color,border-color,box-shadow]",
                        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                        isSelected
                          ? "border-primary bg-background shadow-sm ring-2 ring-inset ring-primary/35 dark:border-transparent dark:bg-primary/10 dark:shadow-none dark:ring-1 dark:ring-primary/30"
                          : "border-border bg-background hover:border-foreground/20 hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent",
                      )}
                    >
                      <option.Icon className="size-5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                        {option.label}
                      </span>
                    </RadioPrimitive.Root>
                  );
                })}
              </RadioGroup>
            )}
          </div>

          <div className={cn("space-y-5", publishWizardStep !== 1 && "hidden")}>
            <div className="space-y-2">
              <label
                htmlFor="publish-repository-path"
                className="text-xs font-medium text-foreground"
              >
                {t("Repository")}
              </label>
              <div className="flex items-stretch overflow-hidden rounded-md border border-input bg-background focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring">
                <span className="flex shrink-0 items-center gap-1.5 border-r border-input bg-muted/50 px-2.5 font-mono text-xs text-muted-foreground">
                  <currentPublishProvider.Icon className="size-3.5" />
                  {publishHost}/
                </span>
                <input
                  id="publish-repository-path"
                  name="publish-repository-path"
                  value={publishRepository}
                  onChange={(event) => {
                    setPublishRepositoryOverride(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") {
                      return;
                    }
                    if (event.nativeEvent.isComposing || event.keyCode === 229) {
                      return;
                    }
                    event.preventDefault();
                    submitPublishRepository();
                  }}
                  placeholder={publishPathPlaceholder}
                  disabled={isPublishing}
                  className="w-full bg-transparent px-3 py-2 font-mono text-sm placeholder:text-muted-foreground/60 focus:outline-none"
                />
              </div>
            </div>

            <div className="space-y-2">
              <span
                id="publish-visibility-cards-label"
                className="text-xs font-medium text-foreground"
              >
                {t("Visibility")}
              </span>
              <RadioGroup
                value={publishVisibility}
                onValueChange={(value) =>
                  setPublishVisibility(value as SourceControlRepositoryVisibility)
                }
                aria-labelledby="publish-visibility-cards-label"
                disabled={isPublishing}
                className="grid grid-cols-2"
              >
                {[
                  {
                    value: "private" as const,
                    label: t("Private"),
                    description: t("Only invited people"),
                    Icon: LockIcon,
                  },
                  {
                    value: "public" as const,
                    label: t("Public"),
                    description: t("Anyone on the web"),
                    Icon: GlobeIcon,
                  },
                ].map((option) => {
                  const isSelected = publishVisibility === option.value;
                  return (
                    <RadioPrimitive.Root
                      key={option.value}
                      value={option.value}
                      className={cn(
                        "relative flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-left outline-none transition-[background-color,border-color,box-shadow]",
                        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                        isSelected
                          ? "border-primary bg-background shadow-sm ring-2 ring-inset ring-primary/35 dark:border-transparent dark:bg-primary/10 dark:shadow-none dark:ring-1 dark:ring-primary/30"
                          : "border-border bg-background hover:border-foreground/20 hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent",
                      )}
                    >
                      <option.Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium text-foreground">
                          {option.label}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                    </RadioPrimitive.Root>
                  );
                })}
              </RadioGroup>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setPublishAdvancedOpen((prev) => !prev)}
                aria-expanded={publishAdvancedOpen}
                className="flex min-h-6 items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground pointer-coarse:min-h-11"
              >
                <ChevronDownIcon
                  className={cn(
                    "size-3.5 transition-transform",
                    publishAdvancedOpen ? "" : "-rotate-90",
                  )}
                />
                {t("Advanced")}
              </button>
              {publishAdvancedOpen ? (
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5" htmlFor="publish-remote-name">
                    <span className="text-xs font-medium text-foreground">{t("Remote")}</span>
                    <Input
                      id="publish-remote-name"
                      value={publishRemoteName}
                      onChange={(event) => setPublishRemoteName(event.target.value)}
                      placeholder={"origin"}
                      disabled={isPublishing}
                    />
                  </label>
                  <div className="space-y-1.5">
                    <span
                      id="publish-protocol-label"
                      className="text-xs font-medium text-foreground"
                    >
                      {t("Protocol")}
                    </span>
                    <ToggleGroup
                      value={[publishProtocol]}
                      onValueChange={(next) => {
                        const protocol = next[0];
                        if (protocol === "ssh" || protocol === "https") {
                          setPublishProtocol(protocol);
                        }
                      }}
                      aria-labelledby="publish-protocol-label"
                      disabled={isPublishing}
                    >
                      <Toggle value="ssh">{"SSH"}</Toggle>
                      <Toggle value="https">{"HTTPS"}</Toggle>
                    </ToggleGroup>
                  </div>
                </div>
              ) : null}
            </div>

            {isPublishing ? (
              <div
                role="status"
                aria-live="polite"
                className={cn("flex items-center gap-2", PUBLISH_STATUS_CLASS)}
              >
                <Spinner size="sm" aria-hidden />
                {t("Publishing repository to {provider}...", { provider: publishProviderLabel })}
              </div>
            ) : null}
            {publishError && !isPublishing ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
              >
                <p className="font-medium">{t("Publish failed")}</p>
                <p className="mt-0.5 text-destructive-foreground">{publishError}</p>
              </div>
            ) : null}
          </div>

          <div className={cn("space-y-4", publishWizardStep !== 2 && "hidden")}>
            {publishResult && publishedProvider ? (
              <>
                <div className="flex flex-col items-center gap-2 py-1 text-center">
                  <span className="grid size-8 place-items-center rounded-full bg-success/15 text-success">
                    <CheckIcon className="size-4" aria-hidden />
                  </span>
                  <h3 className="text-sm font-semibold text-foreground">
                    {publishResult.value.status === "pushed"
                      ? t("Repository published")
                      : t("Repository created")}
                  </h3>
                  <p className="max-w-xs text-pretty text-xs text-muted-foreground">
                    {publishResult.value.status === "pushed"
                      ? t("{branch} is now live on {provider}.", {
                          branch: publishResult.value.branch,
                          provider: publishedProvider.label,
                        })
                      : t(
                          'Remote "{remote}" is set up. Make a commit and push it to share your code.',
                          { remote: publishResult.value.remoteName },
                        )}
                  </p>
                </div>
                <div className="flex items-center gap-2 rounded-lg border border-input bg-muted/40 px-3 py-2 dark:border-transparent dark:bg-white/[0.035]">
                  <publishedProvider.Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                    {publishResult.value.repository.nameWithOwner}
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => openPublishedRepository(publishResult.value.repository.url)}
                >
                  {t("Open on {provider}", { provider: publishedProvider.label })}
                </Button>
              </>
            ) : (
              <div className="rounded-md border border-input bg-background px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]">
                {t("Publish result unavailable.")}
              </div>
            )}
          </div>
        </WizardPanel>

        <WizardFooter>
          {publishWizardStep === 2 ? (
            <Button onClick={() => handleOpenChange(false)}>{t("Done")}</Button>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={isPublishing}
                onClick={() => {
                  if (publishWizardStep === 0) {
                    handleOpenChange(false);
                    return;
                  }
                  setPublishWizardStep((step) => Math.max(0, step - 1));
                }}
              >
                {publishWizardStep === 0 ? t("Cancel") : t("Back")}
              </Button>
              {publishWizardStep < 1 ? (
                <Button
                  disabled={!hasReadyPublishProvider || !selectedPublishProviderReadiness.ready}
                  onClick={() => setPublishWizardStep((step) => Math.min(1, step + 1))}
                >
                  {t("Next")}
                </Button>
              ) : (
                <Button disabled={!canSubmitPublishRepository} onClick={submitPublishRepository}>
                  {isPublishing ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      {t("Publishing...")}
                    </>
                  ) : (
                    t("Publish")
                  )}
                </Button>
              )}
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

// Local state belongs to one checkout; a new key drops it when the target changes.
export const GitActionsControl = memo(function GitActionsControl(props: GitActionsControlProps) {
  const checkoutKey = JSON.stringify([
    props.threadRef?.environmentId ?? null,
    props.target?.key ?? null,
    props.target?.cwd ?? null,
  ]);
  return <CheckoutGitActionsControl key={checkoutKey} {...props} />;
});

function CheckoutGitActionsControl({
  target,
  threadRef: activeThreadRef,
  owner,
  branchFollower,
  quietUntilWork = false,
  changesBaseRef = null,
  showActions = true,
  showChanges = true,
  onOpenChanges,
  workspaceMutationId = null,
  publishPaletteThreadKey,
  publishPaletteTargetKey,
}: GitActionsControlProps) {
  const gitCwd = target?.cwd ?? null;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);
  const activeEnvironmentId = activeThreadRef?.environmentId ?? null;
  const canWriteSourceControl = useEnvironmentScope(
    activeEnvironmentId,
    AuthSourceControlWriteScope,
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(activeEnvironmentId));
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeEnvironmentId,
    serverConfig?.availableEditors ?? [],
  );
  const threadToastData = activeThreadRef ? { threadRef: activeThreadRef } : undefined;
  const canChangeThreadBranch = canWriteSourceControl && (branchFollower?.canFollow() ?? true);
  const [isCommitDialogOpen, setIsCommitDialogOpen] = useState(false);
  const [dialogCommitMessage, setDialogCommitMessage] = useState("");
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set());
  const [featureCommitSelection, setFeatureCommitSelection] = useState<{
    readonly createdBranch: string | null;
  } | null>(null);
  const [isEditingFiles, setIsEditingFiles] = useState(false);
  const [isPublishDialogOpen, setIsPublishDialogOpen] = useState(false);
  const [inlineSuccess, setInlineSuccess] = useState<InlineGitActionSuccess | null>(null);
  const [pendingDefaultBranchAction, setPendingDefaultBranchAction] =
    useState<PendingDefaultBranchAction | null>(null);
  const sourceControlScope = { environmentId: activeEnvironmentId, cwd: gitCwd };
  const vcsActionState = useAtomValue(vcsActionManager.stateAtom(sourceControlScope));
  const inlineSuccessExpired = useDeadlinePassed(inlineSuccess?.expiresAtMs ?? null);
  const visibleInlineSuccess = inlineSuccessExpired ? null : inlineSuccess;

  const gitStatusQuery = useEnvironmentQuery(
    activeEnvironmentId !== null && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const { data: gitStatus, error: gitStatusError } = gitStatusQuery;
  const sourceControlPresentation = getSourceControlPresentation(gitStatus?.sourceControlProvider);
  const changeRequestTerminology = sourceControlPresentation.terminology;
  const SourceControlIcon = sourceControlPresentation.Icon;
  const isRepo = gitStatus?.isRepo ?? true;
  const hasPrimaryRemote = gitStatus?.hasPrimaryRemote ?? false;
  const gitStatusForActions = gitStatus;
  const ignoreWhitespaceSetting = useClientSettings((settings) => settings.diffIgnoreWhitespace);
  const ignoreWhitespace =
    useDiffPanelSessionStore((state) => state.ignoreWhitespace) ?? ignoreWhitespaceSetting;
  const { canReadFiles } = useFilesystemReadAccess(activeEnvironmentId);
  // Same input as the Diff panel's branch query, so both read one cached result. Status
  // totals join the revision because edits, pulls and resets outside a turn leave the mutation
  // id as is.
  const changesRevision = gitStatusForActions
    ? JSON.stringify([
        workspaceMutationId,
        gitStatusForActions.refName,
        gitStatusForActions.workingTree.insertions,
        gitStatusForActions.workingTree.deletions,
        gitStatusForActions.branchChanges?.baseRef,
        gitStatusForActions.branchChanges?.insertions,
        gitStatusForActions.branchChanges?.deletions,
      ])
    : null;
  const changesPreview = useEnvironmentQuery(
    showChanges &&
      isRepo &&
      canReadFiles &&
      changesRevision !== null &&
      activeEnvironmentId !== null &&
      gitCwd !== null
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId: activeEnvironmentId,
            input: {
              cwd: gitCwd,
              ...(changesBaseRef ? { baseRef: changesBaseRef } : {}),
              ignoreWhitespace,
              metadataOnly: true,
              sourceKind: "branch-range",
            },
          }),
          changesRevision,
        )
      : null,
  );
  const branchPreviewSource = changesPreview.data?.sources.find(
    (source) => source.kind === "branch-range",
  );
  const resolvedChangesTotals = resolveChangesTotals(gitStatusForActions, branchPreviewSource);
  const changesTotals = resolvedChangesTotals ?? { insertions: 0, deletions: 0 };
  const changesBaseLabel = resolvedChangesTotals
    ? resolvedChangesTotals.baseRef === null
      ? t("Uncommitted")
      : t("vs {ref}", { ref: resolvedChangesTotals.baseRef })
    : null;
  const changesBreakdown = resolvedChangesTotals?.breakdown;

  const [selectionBranch, setSelectionBranch] = useState(gitStatusForActions?.refName ?? null);
  // Status can announce the checkout before the commit action reports its outcome.
  if (
    gitStatusForActions &&
    selectionBranch !== gitStatusForActions.refName &&
    featureCommitSelection?.createdBranch !== null
  ) {
    setSelectionBranch(gitStatusForActions.refName);
    setFeatureCommitSelection(null);
    if (featureCommitSelection?.createdBranch !== gitStatusForActions.refName) {
      setExcludedFiles(new Set());
    }
  }
  const allFiles = gitStatusForActions?.workingTree.files ?? [];
  // Changed-file paths are repository-relative, so they must resolve against
  // the worktree root from the same status snapshot, not the project cwd.
  const workingTreeRoot = gitStatusForActions?.workingTree.rootPath ?? null;
  const selectedFiles = allFiles.filter((f) => !excludedFiles.has(f.path));
  const allSelected = excludedFiles.size === 0;
  const noneSelected = selectedFiles.length === 0;

  const initAction = useVcsInitAction(sourceControlScope);
  const runImmediateGitAction = useGitStackedAction(sourceControlScope);
  const pullAction = useVcsPullAction(sourceControlScope);
  const isGitActionRunning = useSourceControlActionRunning(
    sourceControlScope,
    RUNNING_SOURCE_CONTROL_ACTIONS,
  );
  const isDefaultRef = gitStatusForActions?.isDefaultRef ?? false;

  const gitActionState = {
    gitStatus: gitStatusForActions,
    gitStatusError,
    isBusy: isGitActionRunning,
    canWrite: canWriteSourceControl,
    surface: WEB_GIT_ACTION_SURFACE,
  };
  const gitActionMenuItems = buildMenuItems(gitActionState);
  const quickAction = resolveQuickAction(gitActionState);
  const quickActionDisabledReason = quickAction.disabled
    ? (quickAction.hint ?? t("This action is currently unavailable."))
    : null;
  const gitActionProgress = resolveGitActionProgressPresentation(vcsActionState);
  // A thread with no turns hides commit, push, and diff rows until there is work.
  const quietEmptyThread =
    quietUntilWork &&
    gitActionProgress === null &&
    !gitStatusError &&
    quickAction.disabled &&
    !changesTotals.insertions &&
    !changesTotals.deletions;
  const pendingDefaultBranchActionCopy = pendingDefaultBranchAction
    ? resolveDefaultBranchActionDialogCopy({
        action: pendingDefaultBranchAction.action,
        branchName: pendingDefaultBranchAction.branchName,
        includesCommit: pendingDefaultBranchAction.includesCommit,
        terminology: changeRequestTerminology,
      })
    : null;
  // Keep enabled until live status loads; the server rejects stale requests.
  const featureBranchUnavailableReason = pendingDefaultBranchAction
    ? resolveFeatureBranchUnavailableReason({
        action: pendingDefaultBranchAction.action,
        branchName: pendingDefaultBranchAction.branchName,
        hasWorkingTreeChanges: gitStatus?.hasWorkingTreeChanges ?? true,
      })
    : null;

  useAtomMount(
    vcsStatusRevalidation(
      activeEnvironmentId !== null && gitCwd !== null
        ? { environmentId: activeEnvironmentId, cwd: gitCwd }
        : null,
    ),
  );

  async function runGitActionWithToast({
    action,
    commitMessage,
    skipDefaultBranchPrompt = false,
    featureBranch = false,
    filePaths,
  }: RunGitActionWithToastInput) {
    if (
      activeEnvironmentId === null ||
      !readEnvironmentScope(activeEnvironmentId, AuthSourceControlWriteScope) ||
      (featureBranch && branchFollower !== undefined && !branchFollower.canFollow())
    )
      return false;
    const actionBranch = gitStatusForActions?.refName ?? null;
    const actionIsDefaultBranch = featureBranch ? false : isDefaultRef;
    const actionCanCommit =
      action === "commit" || action === "commit_push" || action === "commit_push_pr";
    const includesCommit =
      actionCanCommit &&
      (action === "commit" || !!gitStatusForActions?.hasWorkingTreeChanges || featureBranch);
    if (
      !skipDefaultBranchPrompt &&
      requiresDefaultBranchConfirmation(action, actionIsDefaultBranch) &&
      actionBranch
    ) {
      if (
        action !== "push" &&
        action !== "create_pr" &&
        action !== "commit_push" &&
        action !== "commit_push_pr"
      ) {
        return false;
      }
      setPendingDefaultBranchAction({
        action,
        branchName: actionBranch,
        includesCommit,
        ...(commitMessage ? { commitMessage } : {}),
        ...(filePaths ? { filePaths } : {}),
      });
      return false;
    }
    setInlineSuccess(null);

    const scopedToastData = threadToastData ? { ...threadToastData } : undefined;
    const actionId = randomUUID();
    const submittedSelection =
      action === "commit" && featureBranch && filePaths ? { createdBranch: null } : null;
    let createdBranch: string | undefined;
    if (submittedSelection) setFeatureCommitSelection(submittedSelection);

    const result = await runImmediateGitAction.run({
      actionId,
      action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(featureBranch ? { featureBranch } : {}),
      ...(filePaths ? { filePaths } : {}),
      ...(owner?.threadId ? { threadId: owner.threadId } : {}),
      ...(owner?.projectId ? { projectId: owner.projectId } : {}),
      changeRequestTerminology,
      onProgress: (event) => {
        if (event.kind === "action_failed") createdBranch = event.createdBranch;
      },
    });

    if (submittedSelection) {
      setFeatureCommitSelection((current) =>
        current === submittedSelection
          ? createdBranch === undefined
            ? null
            : { createdBranch }
          : current,
      );
    }

    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        return false;
      }

      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Action failed"),
          description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          timeout: 0,
          ...(scopedToastData !== undefined ? { data: scopedToastData } : {}),
        }),
      );
      return false;
    }

    const actionResult = result.value;
    if (actionResult.commit.status === "created") {
      setExcludedFiles((current) => (current === excludedFiles ? new Set() : current));
    }
    const branchUpdate = resolveThreadBranchUpdate(actionResult);
    if (branchUpdate) branchFollower?.follow(branchUpdate.branch);
    setInlineSuccess({
      ...summarizeGitActionResult(actionResult, changeRequestTerminology),
      expiresAtMs: inlineSuccessExpiresAt(),
    });
    return true;
  }

  const continuePendingDefaultBranchAction = (featureBranch: boolean) => {
    if (!pendingDefaultBranchAction || !canWriteSourceControl) return;
    if (featureBranch && (!canChangeThreadBranch || featureBranchUnavailableReason !== null))
      return;
    const { action, commitMessage, filePaths } = pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    void runGitActionWithToast({
      action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(filePaths ? { filePaths } : {}),
      featureBranch,
      skipDefaultBranchPrompt: true,
    });
  };

  // Keep a typed message for the retry unless the user already started a new one.
  const restoreDialogCommitMessageOnFailure = (commitMessage: string) => (committed: boolean) => {
    if (committed || !commitMessage) return;
    setDialogCommitMessage((current) => current || commitMessage);
  };

  const runDialogActionOnNewBranch = () => {
    if (!isCommitDialogOpen) return;
    const commitMessage = dialogCommitMessage.trim();

    setIsCommitDialogOpen(false);
    setDialogCommitMessage("");
    setIsEditingFiles(false);

    void runGitActionWithToast({
      action: "commit",
      ...(commitMessage ? { commitMessage } : {}),
      ...(!allSelected ? { filePaths: selectedFiles.map((f) => f.path) } : {}),
      featureBranch: true,
      skipDefaultBranchPrompt: true,
    }).then(restoreDialogCommitMessageOnFailure(commitMessage));
  };

  const runPull = async () => {
    setInlineSuccess(null);
    const result = await pullAction.run();
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Pull failed"),
          description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          timeout: 0,
          ...(threadToastData !== undefined ? { data: threadToastData } : {}),
        }),
      );
      return;
    }

    setInlineSuccess({
      ...summarizePullResult(result.value),
      expiresAtMs: inlineSuccessExpiresAt(),
    });
  };

  const runQuickAction = () => {
    if (quickAction.kind === "open_publish") {
      setIsPublishDialogOpen(true);
      return;
    }
    if (quickAction.kind === "run_pull") {
      void runPull();
      return;
    }
    if (quickAction.action) {
      void runGitActionWithToast({ action: quickAction.action });
    }
  };

  const runMenuItem = (item: GitActionMenuItem) => {
    if (item.disabled) return;
    if (item.kind === "run_pull") {
      void runPull();
      return;
    }
    if (item.dialogAction === "push") {
      void runGitActionWithToast({ action: "push" });
      return;
    }
    if (item.dialogAction === "create_pr") {
      void runGitActionWithToast({ action: "create_pr" });
      return;
    }
    setIsEditingFiles(false);
    setIsCommitDialogOpen(true);
  };

  const runDialogAction = () => {
    if (!isCommitDialogOpen) return;
    const commitMessage = dialogCommitMessage.trim();
    setIsCommitDialogOpen(false);
    setDialogCommitMessage("");
    setIsEditingFiles(false);
    void runGitActionWithToast({
      action: "commit",
      ...(commitMessage ? { commitMessage } : {}),
      ...(!allSelected ? { filePaths: selectedFiles.map((f) => f.path) } : {}),
    }).then(restoreDialogCommitMessageOnFailure(commitMessage));
  };

  const openChangedFileInEditor = (filePath: string) => {
    if (workingTreeRoot === null) {
      toastManager.add({
        type: "error",
        title: t("Editor opening is unavailable."),
        data: threadToastData,
      });
      return;
    }
    const target = resolvePathLinkTarget(filePath, workingTreeRoot);
    void (async () => {
      const result = await openInPreferredEditor(target);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Unable to open file"),
          description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          ...(threadToastData !== undefined ? { data: threadToastData } : {}),
        }),
      );
    })();
  };

  const canPublishRepository =
    canWriteSourceControl && isRepo && gitStatusForActions !== null && !hasPrimaryRemote;

  const hasMenuActions = hasUsableGitMenuContent({
    menuItems: gitActionMenuItems,
    canWriteSourceControl,
    canPublishRepository,
    hasNotice: gitStatusError !== null,
  });

  const initializeGit = () => {
    void (async () => {
      const result = await initAction.run();
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Git initialization failed"),
          description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          ...(threadToastData !== undefined ? { data: threadToastData } : {}),
        }),
      );
    })();
  };
  const runMenuItemStable = useStableCallback(runMenuItem);
  const openPublishDialogStable = useStableCallback(() => setIsPublishDialogOpen(true));
  const initializeGitStable = useStableCallback(initializeGit);
  const paletteTargetKey = publishPaletteTargetKey ?? PRIMARY_GIT_TARGET_KEY;
  const paletteTargetName = target?.name ?? "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers this thread's Git actions to the command palette while mounted
  useEffect(() => {
    if (!publishPaletteThreadKey || !gitCwd) return;
    return publishGitActionsPaletteTarget({
      threadKey: publishPaletteThreadKey,
      targetKey: paletteTargetKey,
      name: paletteTargetName,
      isRepo,
      canWriteSourceControl,
      isBusy: isGitActionRunning,
      menuItems: gitActionMenuItems,
      canPublishRepository,
      statusError: gitStatusError ?? null,
      runMenuItem: runMenuItemStable,
      openPublishDialog: openPublishDialogStable,
      initializeGit: initializeGitStable,
    });
  }, [
    publishPaletteThreadKey,
    paletteTargetKey,
    paletteTargetName,
    gitCwd,
    isRepo,
    canWriteSourceControl,
    isGitActionRunning,
    gitActionMenuItems,
    canPublishRepository,
    gitStatusError,
    runMenuItemStable,
    openPublishDialogStable,
    initializeGitStable,
  ]);
  const idPrefix = useId();
  const commitMessageId = `${idPrefix}-commit-message`;
  const gitItems = (
    <>
      {gitActionMenuItems.map((item) => {
        const labelId = `${idPrefix}-${item.id}`;
        const reasonId = `${labelId}-reason`;
        return (
          <MenuItem
            key={item.id}
            disabled={item.disabled}
            aria-labelledby={labelId}
            aria-describedby={item.disabledReason === null ? undefined : reasonId}
            onClick={() => runMenuItem(item)}
          >
            <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
            <span className="flex min-w-0 flex-col">
              <MenuItemLabel id={labelId}>{item.label}</MenuItemLabel>
              {item.disabledReason === null ? null : (
                <span id={reasonId} className="text-pretty text-xs text-muted-foreground">
                  {item.disabledReason}
                </span>
              )}
            </span>
          </MenuItem>
        );
      })}
      {canPublishRepository ? (
        <MenuItem
          disabled={isGitActionRunning}
          onClick={() => {
            setIsPublishDialogOpen(true);
          }}
        >
          <CloudUploadIcon />
          <MenuItemLabel>{t("Publish repository...")}</MenuItemLabel>
        </MenuItem>
      ) : null}
      {gitStatusError ? (
        // A disabled item stays reachable by arrow keys, unlike plain text inside the menu.
        <MenuItem disabled>
          <TriangleAlertIcon aria-hidden className="text-destructive-foreground" />
          <span className="min-w-0 text-pretty text-xs text-destructive-foreground">
            {gitStatusError}
          </span>
        </MenuItem>
      ) : null}
    </>
  );

  if (!gitCwd) return null;

  return (
    <>
      {!showActions ? null : !isRepo ? (
        <ThreadDetailsControl
          usageId="git.init"
          size="xs"
          variant="ghost"
          part="row"
          panel
          disabled={!canWriteSourceControl || initAction.isPending}
          onClick={initializeGit}
        >
          <GitBranchPlusIcon className="size-3.5" aria-hidden />
          <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
            {initAction.isPending ? t("Initializing...") : t("Initialize Git")}
          </span>
        </ThreadDetailsControl>
      ) : quietEmptyThread ? null : (
        <>
          <div
            role="group"
            aria-label={t("Git actions")}
            ref={panelAnchorRef}
            className={cn(
              "shrink-0",
              THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
              gitActionProgress && "bg-black/[0.035] dark:bg-white/[0.055]",
            )}
          >
            {gitActionProgress ? (
              <GitActionStatusRow
                icon={<Spinner aria-hidden="true" className="row-start-1 -mx-0.5 shrink-0" />}
                title={gitActionProgress.status}
                detail={gitActionProgress.output}
              />
            ) : quickActionDisabledReason ? (
              <Popover>
                <PopoverTrigger
                  openOnHover
                  render={
                    <ThreadDetailsControl
                      usageId="git.quick-action"
                      aria-disabled="true"
                      part="primary"
                      panel
                      size="xs"
                      variant="ghost"
                    />
                  }
                >
                  <GitQuickActionIcon
                    quickAction={quickAction}
                    SourceControlIcon={SourceControlIcon}
                    className={THREAD_DETAILS_PANEL_ICON_CLASS}
                  />
                  <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    {quickAction.label}
                  </span>
                </PopoverTrigger>
                <PopoverPopup tooltipStyle side="bottom" align="start">
                  {quickActionDisabledReason}
                </PopoverPopup>
              </Popover>
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      usageId="git.quick-action"
                      data-toolbar-control=""
                      variant="ghost"
                      size="xs"
                      part="primary"
                      panel
                      onClick={runQuickAction}
                    />
                  }
                >
                  <GitQuickActionIcon
                    quickAction={quickAction}
                    SourceControlIcon={SourceControlIcon}
                    className={THREAD_DETAILS_PANEL_ICON_CLASS}
                  />
                  <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    {quickAction.label}
                  </span>
                </TooltipTrigger>
                <TooltipPopup side="top">{quickAction.label}</TooltipPopup>
              </Tooltip>
            )}
            {gitActionProgress ? (
              <GitActionElapsedTime
                startedAtMs={gitActionProgress.startedAtMs}
                className="flex h-8 shrink-0 items-center self-start pe-2.5 text-2xs font-normal tabular-nums text-muted-foreground"
              />
            ) : (
              <>
                <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
                <Menu
                  onOpenChange={(open) => {
                    if (open) {
                      requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
                    }
                  }}
                >
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <MenuTrigger
                          render={
                            <ThreadDetailsControl
                              usageId="git.options"
                              aria-label={t("Git action options")}
                              data-toolbar-control=""
                              size="sm"
                              variant="ghost"
                              part="secondary"
                              panel
                            />
                          }
                          disabled={isGitActionRunning || !hasMenuActions}
                        />
                      }
                    >
                      <ChevronDownIcon
                        aria-hidden="true"
                        className={THREAD_DETAILS_PANEL_CHEVRON_CLASS}
                      />
                    </TooltipTrigger>
                    <TooltipPopup side="top">{t("Git action options")}</TooltipPopup>
                  </Tooltip>
                  <MenuPopup align="end" anchor={panelAnchorRef} className="w-(--anchor-width)">
                    {gitItems}
                  </MenuPopup>
                </Menu>
              </>
            )}
          </div>
          {visibleInlineSuccess && !gitActionProgress ? (
            <GitActionStatusRow
              icon={<CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />}
              title={visibleInlineSuccess.title}
              detail={visibleInlineSuccess.description}
            />
          ) : null}
        </>
      )}

      {showChanges && isRepo && !quietEmptyThread ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                usageId="git.changes"
                type="button"
                variant="ghost"
                size="sm"
                part="row"
                disabled={!onOpenChanges}
                onClick={onOpenChanges}
              />
            }
          >
            <FileDiffIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
              <span className="shrink-0">{t("Changes")}</span>
              {changesBaseLabel ? (
                <span className="min-w-0 truncate font-normal text-muted-foreground">
                  {changesBaseLabel}
                </span>
              ) : null}
              <span className="ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums">
                <span
                  className={
                    changesTotals.insertions
                      ? "text-diff-addition-foreground"
                      : "text-muted-foreground"
                  }
                >
                  +{formatDiffCount(changesTotals.insertions)}
                </span>
                <span
                  className={
                    changesTotals.deletions
                      ? "text-diff-deletion-foreground"
                      : "text-muted-foreground"
                  }
                >
                  -{formatDiffCount(changesTotals.deletions)}
                </span>
              </span>
            </span>
          </TooltipTrigger>
          {changesBreakdown && (changesTotals.insertions > 0 || changesTotals.deletions > 0) ? (
            // Base UI fixes the popup width on open; remeasure when the breakdown changes.
            <TooltipPopup key={JSON.stringify(changesBreakdown)} side="bottom">
              <ChangeBreakdownGrid
                breakdown={changesBreakdown}
                total={{ additions: changesTotals.insertions, deletions: changesTotals.deletions }}
              />
            </TooltipPopup>
          ) : null}
        </Tooltip>
      ) : null}

      <Dialog
        open={isCommitDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            setIsCommitDialogOpen(false);
            setDialogCommitMessage("");
            setExcludedFiles(new Set());
            setIsEditingFiles(false);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{t(COMMIT_DIALOG_TITLE)}</DialogTitle>
            <DialogDescription>{t(COMMIT_DIALOG_DESCRIPTION)}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3 rounded-xl bg-zinc-25 p-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5">
              <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
                {target?.name ? (
                  <>
                    <span className="text-muted-foreground">{t("Folder")}</span>
                    <SharedTooltipTrigger
                      label={target.cwd}
                      render={<span className="min-w-0 truncate text-right" />}
                    >
                      {target.name}
                    </SharedTooltipTrigger>
                  </>
                ) : null}
                <span className="text-muted-foreground">{t("Branch")}</span>
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    {gitStatusForActions?.refName ?? t("(detached HEAD)")}
                  </span>
                  {isDefaultRef && (
                    <span className="text-right text-warning">{t("Default branch")}</span>
                  )}
                </span>
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    {isEditingFiles && allFiles.length > 0 ? (
                      <label className="flex min-h-6 cursor-pointer items-center gap-2 pointer-coarse:min-h-11">
                        <Checkbox
                          aria-label={t("Include all files")}
                          checked={allSelected}
                          indeterminate={!allSelected && !noneSelected}
                          onCheckedChange={() => {
                            setExcludedFiles(
                              allSelected ? new Set(allFiles.map((f) => f.path)) : new Set(),
                            );
                          }}
                        />
                        <span className="text-muted-foreground">{t("Files")}</span>
                      </label>
                    ) : (
                      <span className="text-muted-foreground">{t("Files")}</span>
                    )}
                    {!allSelected && !isEditingFiles && (
                      <span className="text-muted-foreground">
                        {t("({selected} of {total})", {
                          selected: selectedFiles.length,
                          total: allFiles.length,
                        })}
                      </span>
                    )}
                  </div>
                  {allFiles.length > 0 && (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setIsEditingFiles((prev) => !prev)}
                    >
                      {isEditingFiles ? t("Done") : t("Edit")}
                    </Button>
                  )}
                </div>
                {!gitStatusForActions || allFiles.length === 0 ? (
                  <p className="font-medium">{t("none")}</p>
                ) : (
                  <div className="space-y-2">
                    <div className="h-44 rounded-lg bg-card ring-1 ring-black/5 dark:bg-white/[0.025] dark:ring-white/5">
                      <ScrollArea>
                        <div className="space-y-1 p-1">
                          {allFiles.map((file) => {
                            const isExcluded = excludedFiles.has(file.path);
                            const canOpenFile = canReadFiles && workingTreeRoot !== null;
                            const fileSummary = (
                              <>
                                <StartTruncatedPath
                                  path={file.path}
                                  className={cn("flex-1", isExcluded && "text-muted-foreground")}
                                />
                                <span className="shrink-0">
                                  {isExcluded ? (
                                    <span className="text-muted-foreground">{t("Excluded")}</span>
                                  ) : (
                                    <>
                                      <span className="text-diff-addition">
                                        +{formatDiffCount(file.insertions)}
                                      </span>
                                      <span className="text-muted-foreground"> / </span>
                                      <span className="text-diff-deletion">
                                        -{formatDiffCount(file.deletions)}
                                      </span>
                                    </>
                                  )}
                                </span>
                              </>
                            );
                            return isEditingFiles ? (
                              <div
                                key={file.path}
                                className="flex w-full items-center gap-1 rounded-md pe-1 font-mono hover:bg-accent/50"
                              >
                                <label className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 py-1 ps-2 pointer-coarse:min-h-11">
                                  <Checkbox
                                    aria-label={t("Include {file}", { file: file.path })}
                                    checked={!isExcluded}
                                    onCheckedChange={() => {
                                      setExcludedFiles((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(file.path)) {
                                          next.delete(file.path);
                                        } else {
                                          next.add(file.path);
                                        }
                                        return next;
                                      });
                                    }}
                                  />
                                  {fileSummary}
                                </label>
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={!canOpenFile}
                                  aria-label={t("Open {file} in editor", { file: file.path })}
                                  onClick={() => openChangedFileInEditor(file.path)}
                                >
                                  <SquareArrowOutUpRightIcon aria-hidden />
                                </Button>
                              </div>
                            ) : (
                              <button
                                key={file.path}
                                type="button"
                                className="flex min-h-8 w-full min-w-0 items-center justify-between gap-3 rounded-md px-2 py-1 text-left font-mono enabled:cursor-pointer hover:bg-accent/50"
                                disabled={!canOpenFile}
                                aria-label={t("Open {file} in editor", { file: file.path })}
                                onClick={() => openChangedFileInEditor(file.path)}
                              >
                                {fileSummary}
                              </button>
                            );
                          })}
                        </div>
                      </ScrollArea>
                    </div>
                    <div className="flex justify-end font-mono">
                      <span className="text-diff-addition">
                        +{formatDiffCount(selectedFiles.reduce((sum, f) => sum + f.insertions, 0))}
                      </span>
                      <span className="text-muted-foreground"> / </span>
                      <span className="text-diff-deletion">
                        -{formatDiffCount(selectedFiles.reduce((sum, f) => sum + f.deletions, 0))}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div className="space-y-1">
              <label htmlFor={commitMessageId} className="block text-sm font-medium">
                {t("Commit message (optional)")}
              </label>
              <Textarea
                id={commitMessageId}
                value={dialogCommitMessage}
                onChange={(event) => setDialogCommitMessage(event.target.value)}
                placeholder={t("Leave empty to auto-generate")}
                size="sm"
              />
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setIsCommitDialogOpen(false);
                setDialogCommitMessage("");
                setExcludedFiles(new Set());
                setIsEditingFiles(false);
              }}
            >
              {t("Cancel")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!canChangeThreadBranch || noneSelected}
              onClick={runDialogActionOnNewBranch}
            >
              {t("Commit on new branch")}
            </Button>
            <Button
              size="sm"
              disabled={!canWriteSourceControl || noneSelected}
              onClick={runDialogAction}
            >
              {t("Commit")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* Its discovery query should stop when the Git actions row that opens it is hidden. */}
      {showActions || isPublishDialogOpen ? (
        <PublishRepositoryDialog
          open={isPublishDialogOpen}
          onOpenChange={setIsPublishDialogOpen}
          environmentId={activeEnvironmentId}
          threadRef={activeThreadRef}
          gitCwd={gitCwd}
          offeredProviders={serverConfig?.settings.offeredSourceControlProviders}
        />
      ) : null}

      <Dialog
        open={pendingDefaultBranchAction !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDefaultBranchAction(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {pendingDefaultBranchActionCopy?.title ?? t("Run action on default branch?")}
            </DialogTitle>
            <DialogDescription>{pendingDefaultBranchActionCopy?.description}</DialogDescription>
            {featureBranchUnavailableReason && (
              <p className="text-xs text-muted-foreground">{featureBranchUnavailableReason}</p>
            )}
          </DialogHeader>
          <DialogFooter variant="bare" className="sm:items-center">
            <Button
              className="w-full sm:mr-auto sm:w-auto"
              variant="outline"
              size="sm"
              onClick={() => setPendingDefaultBranchAction(null)}
            >
              {t("Abort")}
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              variant="outline"
              size="sm-multiline"
              onClick={() => continuePendingDefaultBranchAction(false)}
              disabled={!canWriteSourceControl}
            >
              {pendingDefaultBranchActionCopy?.continueLabel ?? t("Continue")}
            </Button>
            <Button
              className="w-full max-w-full sm:w-auto"
              size="sm-multiline"
              onClick={() => continuePendingDefaultBranchAction(true)}
              disabled={!canChangeThreadBranch || featureBranchUnavailableReason !== null}
            >
              {t("Check out feature branch & continue")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** Git actions for a thread's own folder, whose branch the thread or its draft records. */
export default function ThreadGitActionsControl({
  gitCwd,
  name = "",
  activeThreadRef,
  draftId,
  ...view
}: ThreadGitActionsControlProps) {
  const updateThreadMetadata = useAtomCommand(
    threadEnvironment.updateMetadata,
    "thread branch metadata update",
  );
  const activeEnvironmentId = activeThreadRef?.environmentId ?? null;
  // Subscribed so a granted or revoked scope re-renders the control that reads it on demand.
  useEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope);
  const activeServerThreadShell = useQuietThreadShell(activeThreadRef);
  const activeDraftThread = useComposerDraftStore((store) =>
    draftId
      ? store.getDraftSession(draftId)
      : activeThreadRef
        ? store.getDraftThreadByRef(activeThreadRef)
        : null,
  );
  const activeServerThreadProjection = useQuietThreadProjection(
    activeDraftThread !== null && activeServerThreadShell === null ? null : activeThreadRef,
  );
  const activeServerThread =
    activeServerThreadShell ?? activeServerThreadProjection?.projection.thread ?? null;
  const isLocalDraftThread = activeDraftThread !== null && activeServerThread === null;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const changesBaseRef = useDiffPanelStore((state) =>
    selectThreadBranchBaseRef(state, activeThreadRef),
  );
  const sourceControlScope = { environmentId: activeEnvironmentId, cwd: gitCwd };
  // The same subscription the control below holds, so this adds no read of its own.
  const { data: gitStatus } = useEnvironmentQuery(
    activeEnvironmentId !== null && gitCwd !== null
      ? vcsEnvironment.status({ environmentId: activeEnvironmentId, input: { cwd: gitCwd } })
      : null,
  );
  const isGitActionRunning = useSourceControlActionRunning(
    sourceControlScope,
    RUNNING_SOURCE_CONTROL_ACTIONS,
  );

  const persistThreadBranchSync = (branch: string | null, manualSelection = false) => {
    if (!activeThreadRef) {
      return;
    }

    if (activeServerThread) {
      if (
        !readEnvironmentScope(activeThreadRef.environmentId, AuthOrchestrationOperateScope) ||
        activeServerThread.branch === branch
      ) {
        return;
      }

      void updateThreadMetadata({
        environmentId: activeThreadRef.environmentId,
        input: {
          threadId: activeThreadRef.threadId,
          ...resolveThreadBranchMetadataPatch(branch, activeServerThread.branch),
        },
      });

      return;
    }

    if (!activeDraftThread || activeDraftThread.branch === branch) {
      return;
    }

    setDraftThreadContext(draftId ?? activeThreadRef, {
      branch,
      worktreePath: activeDraftThread.worktreePath,
      environmentSelection: manualSelection
        ? "manual"
        : (activeDraftThread.environmentSelection ??
          (activeDraftThread.branch ? "manual" : "auto")),
    });
  };
  const persistLiveThreadBranch = useEffectEvent((branch: string | null) => {
    persistThreadBranchSync(branch);
  });

  const isSelectingWorktreeBase =
    !activeServerThread &&
    activeDraftThread?.envMode === "worktree" &&
    activeDraftThread.worktreePath === null;

  // Until a clone finishes, the status names an unborn HEAD that the repository may never have.
  const activeProjectClone = useProjectClone(
    activeDraftThread
      ? scopeProjectRef(activeDraftThread.environmentId, activeDraftThread.projectId)
      : null,
  );
  const isProjectCloning = activeProjectClone !== null && activeProjectClone.phase !== "done";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the draft thread branch when the live git status subscription reports a different branch
  useEffect(() => {
    if (isGitActionRunning || isSelectingWorktreeBase || activeServerThread || isProjectCloning) {
      return;
    }

    const branchUpdate = resolveLiveThreadBranchUpdate({
      threadBranch: activeDraftThread?.branch ?? null,
      gitStatus,
    });
    if (!branchUpdate) {
      return;
    }

    persistLiveThreadBranch(branchUpdate.branch);
  }, [
    activeServerThread,
    activeDraftThread?.branch,
    gitStatus,
    isGitActionRunning,
    isProjectCloning,
    isSelectingWorktreeBase,
  ]);

  return (
    <GitActionsControl
      {...view}
      target={gitCwd === null ? null : { key: gitCwd, cwd: gitCwd, name }}
      threadRef={activeThreadRef}
      owner={{
        ...(activeServerThread ? { threadId: activeServerThread.id } : {}),
        ...(activeDraftThread ? { projectId: activeDraftThread.projectId } : {}),
      }}
      branchFollower={{
        canFollow: () =>
          isLocalDraftThread ||
          (activeEnvironmentId !== null &&
            readEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope)),
        follow: (branch) => persistThreadBranchSync(branch, true),
      }}
      quietUntilWork={draftId !== undefined || activeServerThreadShell?.latestRun === null}
      changesBaseRef={changesBaseRef}
    />
  );
}
