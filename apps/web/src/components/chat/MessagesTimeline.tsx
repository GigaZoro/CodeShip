import { t, tx } from "~/i18n";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/models";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import { BrandedEmptyIllustration, BrandedEmptyScreen } from "../BrandedEmptyIllustration";
import { AudioPreviewUnmountContext } from "../files/AudioPreview";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { MarkdownFindContext } from "./markdownFindContext";
import { useChatCanvas } from "./ChatCanvasContext";
import { WorkLogBlock } from "./WorkLog";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { useAtomValue } from "@effect/atom-react";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts";
import { deriveTimelineMinimapItems } from "./timelineMinimapItems";
import {
  type AssistantCitation,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2TurnItem,
  type RunAttemptId,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type RunId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { isAutomaticServerContinuationMessage } from "@t3tools/client-runtime/user-message";
import {
  firstUnseenThreadRowIndex,
  type UnseenThreadWindow,
} from "@t3tools/client-runtime/state/thread-visits";
import { unseenThreadSummary } from "@t3tools/client-runtime/state/unseen-thread-summary";
import { resolveWorkGroupScrollAnchor } from "@t3tools/client-runtime/work-log/scroll-anchor";
import type { WorkflowOpening } from "@t3tools/client-runtime/state/subagentRuntime";
import { observeResize } from "~/lib/observeResize";
import { preserveReadingPosition } from "~/lib/preserveReadingPosition";
import { useStableCallback } from "~/hooks/useStableCallback";

const NOOP_USE_ARTIFACT_TEMPLATE = () => {};
const EMPTY_PENDING_APPROVALS: ReadonlyArray<PendingApproval> = [];
const EMPTY_RESPONDING_REQUEST_IDS: TimelineRowSharedState["respondingRequestIds"] = [];

const NOOP_OPEN_ATTACHMENT = (_attachment: ChatFileAttachment) => {};

import { resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import {
  memo,
  use,
  useContext,
  useLayoutEffect,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  LegendList,
  type LegendListRef,
  type MaintainScrollAtEndOptions,
} from "@legendapp/list/react";
import { type PendingApproval, type TimelineEntry } from "../../session-logic";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { type ChatFileAttachment, type TurnDiffSummary } from "../../types";
import {
  ArrowRightIcon,
  BotIcon,
  CircleAlertIcon,
  MessagesSquareIcon,
  Minimize2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import { Skeleton } from "../ui/skeleton";
import { ExpandedImagePreview } from "./ExpandedImagePreview";
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  readTimelinePosition,
  type RememberedTimelinePosition,
  rememberTimelinePosition,
  resolveDisclosureRevealScrollDelta,
} from "./timelineScrollAnchoring";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { type AssistantCitationRequest } from "./AssistantCitationSource";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { resolveCitationPhase, type CitedHistory } from "./citationProcedure";
import {
  resolveTimelineIsAtEnd,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapCurrentIndex,
  isTimelineMinimapTurnVisible,
  resolveTimelineMinimapVisibleRange,
  resolveTimelineMinimapHitStrip,
  TIMELINE_MINIMAP_TARGET_OFFSET,
  timelineTurnFoldRunIdsByEntryId,
  timelineRowContentTime,
  liveAnswerPreview,
  liveCommandPeekEntryId,
  timelineEntryRunId,
  resolveTimelineMinimapMarkerPercent,
  type MessagesTimelineRow,
  type TimelineLatestRun,
  nextStarredMessage,
  resolveStarJump,
  type StarJumpTarget,
  failedWorkRowIndexes,
} from "./MessagesTimeline.logic";
import { deriveRetryTarget, type RetryTarget } from "./timelineRetry";
import { type ThreadFindMatch } from "./threadFind";
import { useThreadFindNavigation } from "./useThreadFindNavigation";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { ScrollEdgeShadow } from "../ui/scroll-area";
import {
  createStickyPromptVisibilityStore,
  deriveStickyCurrentPromptCandidate,
  isStickyCurrentPromptScrolledOut,
  type StickyPromptVisibilityStore,
} from "./stickyCurrentPrompt";
import { WorktreeSetupCard } from "./WorktreeSetupCard";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { type FoldFinishedWork, type TimestampFormat } from "@t3tools/contracts/settings";
import { type HandoffTimelineRun } from "./V2LifecycleRow";
import { TimelineSystemDivider } from "./TimelineSystemDivider";

import { forwardWheelToTimeline } from "./timelineMinimapWheel";
import { createTimelineMinimapPositionStore, TimelineMinimap } from "./TimelineMinimap";
import {
  attachTimelineOutline,
  publishTimelineOutline,
  type TimelinePromptStep,
} from "./timelineOutlineStore";
import {
  type TimelineRowSharedState,
  type TimelineRowActivityState,
  TimelineRowCtx,
  LiveCommandPeekCtx,
  TimelineRowActivityCtx,
  type WorkGroupViewState,
  type TimelineRow,
} from "./timelineRowContext";
import { TimelineRowTimestamp, ActivityShimmerOverlay } from "./TimelineRowParts";
import {
  WorkGroupSection,
  WorkingTimelineRow,
  ThinkingTimelineRow,
  LiveWorkEntryTimelineRow,
  WorkGroupToggleTimelineRow,
} from "./TimelineWorkGroupRows";
import { ViewedImagesTimelineRow } from "./TimelineWorkEntryRow";
import { UserMessageRow } from "./TimelineUserMessageRow";
import {
  AssistantTimelineRow,
  AssistantMetaTimelineRow,
  ProposedPlanTimelineRow,
  HtmlRenderTimelineRow,
  SentMessageTimelineRow,
  McpAppTimelineRow,
} from "./TimelineAssistantRows";
import { V2EventTimelineRow } from "./TimelineV2EventRow";
import { startTimelinePositionRestore } from "./useTimelinePositionRestore";
import {
  attachTimelineViewport,
  nextListOpening,
  type TimelineListOpening,
  type TimelineViewport,
} from "./timelineViewport";
import { useThreadFindPositionReader } from "./useThreadFindPositionReader";
import { ThreadActivityAnnouncer } from "./ThreadActivityAnnouncer";
import { useStableHandoffRuns, useIncrementalTimelineRows, useStableRows } from "./useTimelineRows";
import { useClientSettings } from "../../hooks/useSettings";

function timelineListStateFor(identity: string): {
  readonly identity: string;
  readonly rememberedPosition: RememberedTimelinePosition | undefined;
  readonly workGroupViewState: WorkGroupViewState;
} {
  const rememberedPosition = readTimelinePosition(identity);
  return {
    identity,
    rememberedPosition,
    workGroupViewState: rememberedPosition?.disclosures?.workGroupState ?? {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    },
  };
}

const TIMELINE_LIST_HEADER = <div className="h-3 sm:h-4" />;
const TIMELINE_LIST_FADE_HEADER = (
  <div className="h-[var(--workspace-titlebar-scroll-fade-height)]" />
);
// A floating preview over the lower half of a narrow chat covers the timeline's last rows,
// so the end must scroll them above it as it does for the composer.
function resolveTimelineEndInset(composerInset: number, canvas: ReturnType<typeof useChatCanvas>) {
  const frame = canvas?.layout.overlapsChat ? canvas.layout.frame : null;
  const height = canvas?.container.height ?? 0;
  if (!frame || frame.y + frame.height / 2 < height / 2) return composerInset;
  return Math.max(composerInset, Math.ceil(height - frame.y));
}

function TimelineListFooter({
  composerInset,
  onGrow,
  children,
}: {
  readonly composerInset: number;
  readonly onGrow: (() => void) | undefined;
  readonly children?: ReactNode;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports growth of the footer's content, which the list does not follow
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || !onGrow) return;
    let height = content.offsetHeight;
    return observeResize(content, () => {
      const next = content.offsetHeight;
      if (next > height) onGrow();
      height = next;
    });
  }, [onGrow]);
  return (
    <div>
      <div ref={contentRef}>{children}</div>
      <div aria-hidden style={{ height: composerInset }} />
      <div aria-hidden className="h-3 sm:h-4" />
    </div>
  );
}

const EMPTY_TIMELINE_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
const TIMELINE_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: {
    dataChange: true,
    footerLayout: false,
    itemLayout: true,
    layout: true,
  },
} as const satisfies MaintainScrollAtEndOptions;
const EMPTY_RUN_IDS: ReadonlySet<RunId> = new Set();
const EMPTY_TIMELINE_ENTRIES: ReadonlyArray<TimelineEntry> = [];
const EMPTY_PULL_REQUESTS: ReadonlyArray<ThreadPullRequestLink> = [];
const TIMELINE_MAINTAIN_SCROLL_AT_END_SMOOTH = {
  ...TIMELINE_MAINTAIN_SCROLL_AT_END,
  animated: true,
} as const satisfies MaintainScrollAtEndOptions;

const CITED_HISTORY_LOADING: CitedHistory = { _tag: "loading" };
// Compact density trims about 4px of gap per row (the --timeline-gap-* tokens in index.css).
const TIMELINE_ESTIMATED_ITEM_SIZE = { comfortable: 90, compact: 86 } as const;

export interface MessagesTimelineHistoryControls {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onLoadEarlier: (throughEntryId?: string) => void;
}

interface MessagesTimelineProps {
  pendingApprovals?: ReadonlyArray<PendingApproval>;
  heldApprovalRequestIds?: ReadonlySet<string> | undefined;
  respondingRequestIds?: TimelineRowSharedState["respondingRequestIds"];
  canOperateThread?: boolean;
  onRespondToApproval?: TimelineRowSharedState["onRespondToApproval"];
  approvalShortcuts?: TimelineRowSharedState["approvalShortcuts"];
  onStopRun?: TimelineRowSharedState["onStopRun"];
  citationRequest?: AssistantCitationRequest | null;
  citationHistory?: CitedHistory;
  onCiteAssistantText?: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => boolean;
  onReplyToResponse?: TimelineRowSharedState["onReplyToResponse"];
  isWorking: boolean;
  /** The thread is catching up from a cached copy, whose working state may be stale. */
  syncing?: boolean;
  runlessWorkActive?: boolean;
  activeTurnStartedAt?: string | null;
  /** Replaces "Thinking" while the active run's provider has not started a turn. */
  providerStartingLabel?: string | null;
  providerStarting?: NonNullable<ThreadRunSummary["providerStarting"]> | null;
  worktreeSetup?: WorktreeSetupSnapshot | null;
  onCancelWorktreeSetup?: () => void;
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>;
  onRetryWorkspacePreparation?: (runId: RunId) => void;
  onWorktreeSetupWorkLocally?: () => void;
  onOpenWorktreeSetupTerminal?: (terminalId: string) => void;
  isPreparingWorktree?: boolean;
  isCompacting?: boolean;
  awaitingUser?: "approval" | "input" | null;
  /** Which request is waiting, so a second one of the same kind is announced too. */
  awaitingRequestId?: string | null;
  footer?: ReactNode;
  /** Lies over the gap below everything else in the timeline, so it must take no space. */
  syncLine?: ReactNode;

  listRef: React.RefObject<LegendListRef | null>;
  timelineEntries: ReadonlyArray<TimelineEntry>;
  latestRun: TimelineLatestRun | null;
  usageLimitRunId?: RunId | null;
  /** The run the screen reader announcer follows; see announcedRun. */
  announcedRun?: { readonly runId: RunId; readonly status: TimelineLatestRun["status"] } | null;
  /** See isDetailBehindShell. */
  detailBehindShell?: boolean;
  runningRunId?: RunId | null;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  /** Null while a local draft is waiting for its server thread or in a guest view. */
  threadDetailRef: ScopedThreadRef | null;
  routeThreadKey: string;
  displayThreadKey?: string;
  /** Off where another region already speaks the thread's status, like a subagent's bar. */
  announceTurnStatus?: boolean;
  onOpenToolDiff?: (target: ToolCallDiffTarget) => void;
  onOpenThread: (
    threadId: OrchestrationV2TurnItem["threadId"],
    environmentId?: EnvironmentId,
    /** How the click asked to open a subagent or side chat; a plain click when absent. */
    intent?: SideThreadOpenIntent,
  ) => void;
  renderHtmlRender?: TimelineRowSharedState["renderHtmlRender"];
  turnItemSource?: TimelineRowSharedState["turnItemSource"];
  /**
   * The thread this one is a subagent or side chat of; `open` is absent when it cannot be
   * opened from here.
   */
  parentThreadLink?: {
    readonly title: string;
    /** A side chat's inherited rows collapse into this link. */
    readonly sideChat?: boolean;
    /** Where it runs, when that is another environment. */
    readonly environmentLabel?: string;
    /** What this thread is to it, when not its subagent or side chat: `Step of`, say. */
    readonly relation?: { readonly label: string; readonly actionLabel: string };
    readonly open?: () => void;
  } | null;
  workflowOpening?: WorkflowOpening | null;
  onForkFromRun?: (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => Promise<void>;
  supportsConversationRollback: boolean;
  threadStartCheckpointAvailable?: boolean;
  availableRevertTurnCounts?: ReadonlySet<number> | undefined;
  onRevertToTurnCount: (targetTurnCount: number, messageId: MessageId) => void;
  onUseArtifactTemplate?: (template: CodexArtifactTemplate) => void;
  onSendAppMessage?: (text: string) => Promise<void>;
  onRunShellCommand?: (command: string) => void;
  onAddToComposer?: (text: string) => void;
  isRevertingCheckpoint: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onFileOpen?: (attachment: ChatFileAttachment) => void;
  onFileDownload?: (attachment: ChatFileAttachment) => void;
  activeThreadEnvironmentId: EnvironmentId;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  timestampFormat: TimestampFormat;
  foldFinishedWork: FoldFinishedWork;
  workspaceRoot: string | undefined;
  skills?: ReadonlyArray<ServerProviderSkill>;
  runs: ReadonlyArray<HandoffTimelineRun>;
  anchorMessageId: MessageId | null;
  onAnchorReady: (messageId: MessageId, anchorIndex: number) => void;
  onAnchorSizeChanged: (messageId: MessageId, size: number) => void;
  contentInsetEndAdjustment: number;
  onIsAtEndChange: (isAtEnd: boolean) => void;
  /** Disable while reading history to prevent LegendList re-pinning near the bottom. */
  liveFollowEnabled: boolean;
  /** Receives the list's viewport when it mounts; the returned cleanup runs when it goes away. */
  onViewportAttach?: (viewport: TimelineViewport) => () => void;
  /** The footer's content grew, such as a new queued turn or status line. */
  onFooterGrow?: () => void;
  findOpen?: boolean;
  hideEmptyPlaceholder?: boolean;
  /** Composer space to center the empty state against; held steady through collapse. */
  emptyPlaceholderInset: number;
  topFadeEnabled?: boolean;
  historyControls?: MessagesTimelineHistoryControls | undefined;
  /** What the reader had not seen when the thread opened; a divider marks where it starts. */
  unseenWindow?: UnseenThreadWindow | null;
  /** The thread's pull requests, so the unseen divider can say which were opened meanwhile. */
  pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  findExpanded?: boolean;
  findQuery?: string;
  activeFindMatch?: ThreadFindMatch | null;
  findNavigationId?: number;
}

export function MessagesTimeline(props: MessagesTimelineProps) {
  const find = useContext(ThreadFindTimelineContext);
  const findOpen = find?.findOpen ?? props.findOpen;
  return (
    <ConversationTimeline
      {...props}
      {...find}
      liveFollowEnabled={!findOpen && props.liveFollowEnabled}
    />
  );
}

/**
 * Kept out of ConversationTimeline: computed inline, it changed how the compiler memoized the
 * timeline and rows shifted while scrolling (ScrollEdgeAndStickyPrompt's CLS check).
 */
function LiveCommandPeekProvider(props: {
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly runId: RunId | null;
  readonly children: ReactNode;
}) {
  const entryId = props.runId === null ? null : liveCommandPeekEntryId(props.entries, props.runId);
  return <LiveCommandPeekCtx value={entryId}>{props.children}</LiveCommandPeekCtx>;
}

const ConversationTimeline = memo(function ConversationTimeline({
  pendingApprovals = EMPTY_PENDING_APPROVALS,
  heldApprovalRequestIds,
  respondingRequestIds = EMPTY_RESPONDING_REQUEST_IDS,
  canOperateThread = false,
  onRespondToApproval,
  approvalShortcuts = null,
  onStopRun,
  citationRequest = null,
  citationHistory = CITED_HISTORY_LOADING,
  onCiteAssistantText,
  onReplyToResponse,
  isWorking,
  syncing = false,
  runlessWorkActive = false,
  activeTurnStartedAt = null,
  providerStartingLabel = null,
  providerStarting = null,
  worktreeSetup = null,
  footer = null,
  syncLine = null,
  onCancelWorktreeSetup,
  retryableWorkspacePreparationRunIds = EMPTY_RUN_IDS,
  onRetryWorkspacePreparation,
  onWorktreeSetupWorkLocally,
  onOpenWorktreeSetupTerminal,
  isPreparingWorktree = false,
  isCompacting = false,
  awaitingUser = null,
  awaitingRequestId = null,
  listRef,
  timelineEntries,
  findOpen = false,
  findExpanded = false,
  findQuery = "",
  activeFindMatch = null,
  findNavigationId = 0,
  latestRun,
  usageLimitRunId = null,
  announcedRun = null,
  detailBehindShell = false,
  runningRunId = null,
  turnDiffSummaries,
  threadDetailRef,
  routeThreadKey,
  displayThreadKey,
  announceTurnStatus = true,
  onOpenToolDiff,
  onOpenThread,
  renderHtmlRender,
  turnItemSource,
  parentThreadLink = null,
  workflowOpening = null,
  onForkFromRun,
  supportsConversationRollback,
  threadStartCheckpointAvailable = false,
  availableRevertTurnCounts,
  onRevertToTurnCount,
  onUseArtifactTemplate = NOOP_USE_ARTIFACT_TEMPLATE,
  onSendAppMessage,
  onRunShellCommand,
  onAddToComposer,
  isRevertingCheckpoint,
  onImageExpand,
  onFileOpen = NOOP_OPEN_ATTACHMENT,
  onFileDownload = NOOP_OPEN_ATTACHMENT,
  activeThreadEnvironmentId,
  markdownCwd,
  resolvedTheme,
  timestampFormat,
  foldFinishedWork,
  workspaceRoot,
  skills = EMPTY_TIMELINE_SKILLS,
  runs: runsProp,
  anchorMessageId,
  onAnchorReady,
  onAnchorSizeChanged,
  contentInsetEndAdjustment: composerInsetEnd,
  onIsAtEndChange,
  liveFollowEnabled,
  onViewportAttach,
  onFooterGrow,
  hideEmptyPlaceholder = false,
  emptyPlaceholderInset,
  topFadeEnabled = false,
  historyControls,
  unseenWindow = null,
  pullRequests = EMPTY_PULL_REQUESTS,
}: MessagesTimelineProps) {
  const canvas = useChatCanvas();
  const contentInsetEndAdjustment = resolveTimelineEndInset(composerInsetEnd, canvas);
  const listIdentityKey = displayThreadKey ?? routeThreadKey;
  // Snapshot restore positions on identity changes; ongoing scroll writes must not move them.
  // Find open at the opening is part of the snapshot: opening find later
  // announces its own navigation (threadFindStore's announceOpening).
  const [listState, setListState] = useState(() => ({
    ...timelineListStateFor(listIdentityKey),
    findOpenAtOpening: findOpen,
  }));
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<RunId>>(
    () => listState.rememberedPosition?.disclosures?.runs ?? new Set(),
  );
  const [expandedWorkGroupIds, setExpandedWorkGroupIds] = useState<ReadonlySet<string>>(
    () => listState.rememberedPosition?.disclosures?.workGroups ?? new Set(),
  );
  const [expandedAttemptIds, setExpandedAttemptIds] = useState<ReadonlySet<RunAttemptId>>(
    () => listState.rememberedPosition?.disclosures?.attempts ?? new Set(),
  );
  // A list that opens on a thread with find open takes the opening step below,
  // so the restore runs and releases follow once for find.
  const [positionedThreadKey, setPositionedThreadKey] = useState<string | null>(() =>
    listState.rememberedPosition?.atEnd === false || findOpen ? null : listIdentityKey,
  );
  const restoringThreadPosition = positionedThreadKey !== listIdentityKey;
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const interfaceDensity = useClientSettings((settings) => settings.interfaceDensity);
  const [settlingListIdentity, setSettlingListIdentity] = useState<string | null>(listIdentityKey);
  const [playingAudioRows, setPlayingAudioRows] = useState<ReadonlyMap<HTMLAudioElement, string>>(
    () => new Map(),
  );
  const [fullscreenAppRowId, setFullscreenAppRowId] = useState<string | null>(null);
  let paintedExpandedRunIds = expandedRunIds;
  let paintedExpandedWorkGroupIds = expandedWorkGroupIds;
  let paintedExpandedAttemptIds = expandedAttemptIds;
  const identityChanged = listState.identity !== listIdentityKey;
  const { rememberedPosition, workGroupViewState } = identityChanged
    ? timelineListStateFor(listIdentityKey)
    : listState;
  if (identityChanged) {
    setPlayingAudioRows(new Map());
    setListState({
      identity: listIdentityKey,
      rememberedPosition,
      workGroupViewState,
      findOpenAtOpening: findOpen,
    });
    setPositionedThreadKey(null);
    setSettlingListIdentity(listIdentityKey);
    // A viewer pinned in another thread must not keep live follow off here,
    // nor when that thread comes back.
    setFullscreenAppRowId(null);
    paintedExpandedRunIds = rememberedPosition?.disclosures?.runs ?? new Set();
    paintedExpandedWorkGroupIds = rememberedPosition?.disclosures?.workGroups ?? new Set();
    paintedExpandedAttemptIds = rememberedPosition?.disclosures?.attempts ?? new Set();
    setExpandedRunIds(paintedExpandedRunIds);
    setExpandedWorkGroupIds(paintedExpandedWorkGroupIds);
    setExpandedAttemptIds(paintedExpandedAttemptIds);
  }
  const citationThreadRef = parseScopedThreadKey(routeThreadKey);
  const starredIds = useAtomValue(environmentThreadDetails.starredMessageIdsAtom(threadDetailRef));
  const openPullRequest = useOpenPrLink(citationThreadRef ?? undefined);
  const [minimapStripMap] = useState(() => new Map<string, HTMLSpanElement>());
  const normalizedFindQuery = findQuery.trim();
  const findActive = findExpanded;

  const disclosureRevealRef = useRef<{
    key: string;
    identity: string;
    entryId: string | undefined;
    contentKey: string | undefined;
    ready: boolean;
  } | null>(null);
  const disclosureRevealFrameRef = useRef<number | null>(null);

  // Anchoring keeps the toggled row still, so content that expands below it
  // near the bottom would otherwise land under the composer.
  const revealExpandedDisclosure = useStableCallback(() => {
    const pending = disclosureRevealRef.current;
    if (!pending || pending.identity !== listIdentityKey) return;
    const state = listRef.current?.getState();
    const element = listRef.current?.getScrollableNode();
    const index = state?.indexByKey(pending.key);
    const row = index === undefined ? undefined : state?.elementAtIndex(index);
    if (!element || !(row instanceof HTMLElement)) return;
    const viewport = element.getBoundingClientRect();
    const entry = pending.entryId
      ? row.querySelector<HTMLElement>(`[data-work-entry-id="${CSS.escape(pending.entryId)}"]`)
      : null;
    const contentIndex = pending.contentKey ? state?.indexByKey(pending.contentKey) : undefined;
    const content = contentIndex === undefined ? null : state?.elementAtIndex(contentIndex);
    const bounds = (entry ?? row).getBoundingClientRect();
    const delta = resolveDisclosureRevealScrollDelta({
      rowTop: bounds.top,
      rowBottom: content?.getBoundingClientRect().bottom ?? bounds.bottom,
      viewportTop: viewport.top,
      viewportBottom: viewport.bottom,
      composerOverlayHeight: contentInsetEndAdjustment,
      anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
    });
    // Nested lists can finish measuring before their height reaches the outer scroller.
    if (pending.ready && element.scrollTop + delta <= element.scrollHeight - element.clientHeight) {
      disclosureRevealRef.current = null;
    }
    if (delta > 0) {
      element.scrollBy({ top: delta, behavior: prefersReducedMotion ? "auto" : "smooth" });
    }
  });
  const scheduleDisclosureReveal = () => {
    if (disclosureRevealFrameRef.current !== null) {
      cancelAnimationFrame(disclosureRevealFrameRef.current);
    }
    disclosureRevealFrameRef.current = requestAnimationFrame(() => {
      disclosureRevealFrameRef.current = null;
      revealExpandedDisclosure();
    });
  };

  const preserveDisclosurePosition = (
    anchorKey: string,
    reveal?: { readonly entryId?: string | undefined; readonly contentKey?: string | undefined },
  ) => {
    const list = listRef.current;
    disclosureRevealRef.current = null;
    // An anchor ends end-follow until the reader scrolls, so a streaming turn keeps the live end.
    if (!list || (isWorking && list.getState().isFollowingEnd)) return;
    if (reveal) {
      disclosureRevealRef.current = {
        key: anchorKey,
        identity: listIdentityKey,
        entryId: reveal.entryId,
        contentKey: reveal.contentKey,
        ready: false,
      };
    }
    list.cancelScroll();
    list.anchorVisibleContent({ key: anchorKey });
  };

  // Turn and attempt folds reveal later rows rather than growing their own row.
  const onToggleTurnFold = (runId: RunId) => {
    preserveDisclosurePosition(`turn-fold:${runId}`);
    setExpandedRunIds((existing) => {
      const next = new Set(existing);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
      }
      return next;
    });
  };
  const onToggleWorkGroup = (groupId: string, anchorKey: string) => {
    preserveDisclosurePosition(
      anchorKey,
      expandedWorkGroupIds.has(groupId) ? undefined : { contentKey: `${groupId}:details` },
    );
    setExpandedWorkGroupIds((existing) => {
      const next = new Set(existing);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  };
  const onToggleAttemptFold = (attemptId: RunAttemptId) => {
    preserveDisclosurePosition(`attempt-fold:${attemptId}`);
    setExpandedAttemptIds((existing) => {
      const next = new Set(existing);
      if (next.has(attemptId)) {
        next.delete(attemptId);
      } else {
        next.add(attemptId);
      }
      return next;
    });
  };

  // An interrupted run opens its fold; a newer run closes the previous run's.
  const [observedLatestRun, setObservedLatestRun] = useState({
    identity: listIdentityKey,
    runId: latestRun?.runId,
    status: latestRun?.status,
  });
  if (
    observedLatestRun.identity !== listIdentityKey ||
    observedLatestRun.runId !== latestRun?.runId ||
    observedLatestRun.status !== latestRun?.status
  ) {
    setObservedLatestRun({
      identity: listIdentityKey,
      runId: latestRun?.runId,
      status: latestRun?.status,
    });
    const previousRunId = observedLatestRun.runId;
    if (
      observedLatestRun.identity === listIdentityKey &&
      latestRun &&
      previousRunId !== undefined
    ) {
      if (latestRun.runId === previousRunId) {
        if (observedLatestRun.status === "running" && latestRun.status === "interrupted") {
          setExpandedRunIds((existing) => new Set(existing).add(latestRun.runId));
        }
      } else {
        setExpandedRunIds((existing) => {
          if (!existing.has(previousRunId)) return existing;
          const next = new Set(existing);
          next.delete(previousRunId);
          return next;
        });
      }
    }
  }

  const preferredToolCallVisibility = useClientSettings((settings) => settings.toolCallVisibility);
  const screenReaderAnnouncements = useClientSettings(
    (settings) => settings.screenReaderAnnouncements,
  );
  const toolCallVisibility =
    findActive && preferredToolCallVisibility === "zen" ? "hideAll" : preferredToolCallVisibility;
  const revealedMessageId = citationRequest?.citation.messageId ?? null;
  // Run status/timestamps change per stream event; keep them out of shared row context.
  const runs = useStableHandoffRuns(runsProp);
  const foldInput = {
    timelineEntries,
    latestRun,
    runningRunId,
    runs,
    isWorking,
    runlessWorkActive,
    toolCallVisibility,
    revealedMessageId,
    foldFinishedWork,
  };
  // Imported turns and post-steer work fold under synthetic keys, not the entries' run ids.
  const findFoldRunIds = findActive ? timelineTurnFoldRunIdsByEntryId(foldInput) : null;
  const activeFindRunId =
    findActive && activeFindMatch ? findFoldRunIds?.get(activeFindMatch.entryId) : undefined;
  const [expandedFindRunId, setExpandedFindRunId] = useState<RunId | undefined>();
  if (expandedFindRunId !== activeFindRunId) {
    setExpandedFindRunId(activeFindRunId);
    if (activeFindRunId) {
      setExpandedRunIds((previous) =>
        previous.has(activeFindRunId) ? previous : new Set(previous).add(activeFindRunId),
      );
    }
  }
  // A cited response folded inside a turn opens its fold once per activation;
  // the user can fold it again. Only a citation that can still land opens one.
  // The marker stops the O(entries) fold lookup once the entry is found, since
  // the href stays in the URL after the citation settles.
  const [citationExpandedFor, setCitationExpandedFor] = useState<string | null>(null);
  // Back/Forward can restore an earlier activation key, so the marker clears
  // between activations and a revisit opens the fold again.
  if (!citationRequest && citationExpandedFor !== null) setCitationExpandedFor(null);
  const citedEntry =
    citationRequest &&
    citationExpandedFor !== citationRequest.key &&
    citationHistory._tag !== "failed"
      ? timelineEntries.find(
          (entry) =>
            (entry.kind === "message" &&
              entry.message.role === "assistant" &&
              entry.message.id === citationRequest.citation.messageId) ||
            (entry.kind === "sent-message" && entry.id === citationRequest.citation.messageId),
        )
      : undefined;
  if (citationRequest && citedEntry) {
    const citedRunId = (findFoldRunIds ?? timelineTurnFoldRunIdsByEntryId(foldInput)).get(
      citedEntry.id,
    );
    setCitationExpandedFor(citationRequest.key);
    if (citedRunId) {
      setExpandedRunIds((previous) =>
        previous.has(citedRunId) ? previous : new Set(previous).add(citedRunId),
      );
    }
    const citedAttempt = citedEntry.attempt;
    if (citedAttempt?.status === "superseded") {
      setExpandedAttemptIds((previous) =>
        previous.has(citedAttempt.id) ? previous : new Set(previous).add(citedAttempt.id),
      );
    }
  }
  const visibleExpandedRunIds =
    !activeFindRunId || paintedExpandedRunIds.has(activeFindRunId)
      ? paintedExpandedRunIds
      : new Set(paintedExpandedRunIds).add(activeFindRunId);

  const activeFindAttemptId = activeFindMatch
    ? timelineEntries.find((entry) => entry.id === activeFindMatch.entryId)?.attempt?.id
    : undefined;
  const [expandedFindAttemptId, setExpandedFindAttemptId] = useState<RunAttemptId | undefined>();
  if (expandedFindAttemptId !== activeFindAttemptId) {
    setExpandedFindAttemptId(activeFindAttemptId);
    if (activeFindAttemptId) {
      setExpandedAttemptIds((previous) =>
        previous.has(activeFindAttemptId) ? previous : new Set(previous).add(activeFindAttemptId),
      );
    }
  }
  const visibleExpandedAttemptIds =
    activeFindAttemptId && !paintedExpandedAttemptIds.has(activeFindAttemptId)
      ? new Set(paintedExpandedAttemptIds).add(activeFindAttemptId)
      : paintedExpandedAttemptIds;

  const isVisiblePendingApproval = (approval: PendingApproval) =>
    !heldApprovalRequestIds?.has(approval.requestId);
  const pendingApprovalRequestIds = new Set(
    pendingApprovals.filter(isVisiblePendingApproval).map((approval) => approval.requestId),
  );
  const rawRows = useIncrementalTimelineRows(`${listIdentityKey}\0${workspaceRoot ?? ""}`, {
    timelineEntries,
    pendingApprovalRequestIds,
    latestRun,
    usageLimitRunId,
    runningRunId,
    runs,
    expandedRunIds: visibleExpandedRunIds,
    expandedAttemptIds: visibleExpandedAttemptIds,
    expandedWorkGroupIds,
    foldFinishedWork,
    isWorking,
    runlessWorkActive,
    activeTurnStartedAt,
    turnDiffSummaries,
    supportsConversationRollback,
    threadStartCheckpointAvailable,
    availableRevertTurnCounts,
    worktreeSetup,
    toolCallVisibility,
    revealedMessageId,
  });
  const rows = useStableRows(rawRows, listIdentityKey);
  const firstUnseenRowIndex = firstUnseenThreadRowIndex(rows, unseenWindow, timelineRowContentTime);
  const firstUnseenRowId = rows[firstUnseenRowIndex]?.id ?? null;
  const unseenSummary =
    firstUnseenRowId === null
      ? null
      : unseenThreadSummary({
          window: unseenWindow,
          activity: timelineEntries.map((entry) => ({
            time: Date.parse(entry.createdAt),
            runId: timelineEntryRunId(entry),
          })),
          latestRun,
          pullRequests,
        });
  const unseenLabel = t("New since your last visit");
  const [retryTarget, setRetryTarget] = useState<RetryTarget | null>(null);
  const nextRetryTarget = deriveRetryTarget(rows, retryTarget);
  if (nextRetryTarget !== retryTarget) setRetryTarget(nextRetryTarget);
  const matchedApprovalRequestIds = new Set<string>();
  for (const row of pendingApprovalRequestIds.size > 0 ? rows : []) {
    const entries =
      row.kind === "work" ? row.groupedEntries : row.kind === "work-live" ? [row.entry] : [];
    for (const entry of entries) {
      const item = entry.projectedItem?.item;
      if (item?.type === "approval_request") matchedApprovalRequestIds.add(item.requestId);
    }
  }
  const unmatchedPendingApprovals = pendingApprovals.filter(
    (approval) =>
      isVisiblePendingApproval(approval) && !matchedApprovalRequestIds.has(approval.requestId),
  );
  const minimapItems = deriveTimelineMinimapItems(rows, starredIds);
  const minimapPrompts = minimapItems.filter((item) => item.role === "user");
  const minimapPromptRowIndices = minimapPrompts.map((item) => item.rowIndex);
  const stickyPromptCandidate = deriveStickyCurrentPromptCandidate({
    isWorking,
    promptItems: minimapPrompts,
    fallbackText: t("Attachment"),
  });
  const [stickyPromptVisibilityStore] = useState(createStickyPromptVisibilityStore);
  const currentStickyPromptKey =
    stickyPromptCandidate === null ? null : `${listIdentityKey}\0${stickyPromptCandidate.id}`;
  const minimapUnseenPercent =
    firstUnseenRowId === null
      ? null
      : resolveTimelineMinimapMarkerPercent(
          minimapItems.map((item) => item.rowIndex),
          firstUnseenRowIndex,
        );
  const restoreRowIndex =
    restoringThreadPosition && rememberedPosition?.atEnd === false
      ? rows.findIndex((row) => row.id === rememberedPosition.rowId)
      : -1;
  const restoringAlwaysRender =
    restoringThreadPosition && restoreRowIndex >= 0 ? { indices: [restoreRowIndex] } : undefined;
  const showsEmptyState =
    rows.length === 0 &&
    unmatchedPendingApprovals.length === 0 &&
    !isWorking &&
    parentThreadLink === null &&
    historyControls === undefined &&
    footer === null &&
    syncLine === null;
  const [listOpening, setListOpening] = useState<TimelineListOpening>(() =>
    nextListOpening({ mounted: false }, !showsEmptyState, listIdentityKey),
  );
  const nextOpening = nextListOpening(listOpening, !showsEmptyState, listIdentityKey);
  if (nextOpening !== listOpening) setListOpening(nextOpening);
  const listOpenedOn = nextOpening.mounted ? nextOpening.identity : null;
  const viewportRef = useRef<TimelineViewport | null>(null);
  const activeScrollRequestRef = useRef<Promise<void> | null>(null);
  const navigateTimeline = () => viewportRef.current?.navigate({ releasesFollow: true });
  const restoreReady = restoringThreadPosition && rows.length > 0;
  // Z: syncs LegendList's scroll position with which thread it shows. The list
  // is not keyed per thread and reports no "new data" event, and the restore
  // must land before paint, after LegendList's own layout effects applied the
  // new data. A citation request that arrives mid-restore takes over.
  const { findOpenAtOpening } = identityChanged ? { findOpenAtOpening: findOpen } : listState;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores LegendList's scroll position for the shown thread before paint, after the list's own layout
  useLayoutEffect(() => {
    const list = listRef.current;
    const viewport = viewportRef.current;
    if (!restoreReady || !list || !viewport) return;
    return startTimelinePositionRestore({
      list,
      viewport,
      listIdentityKey,
      listOpenedOn,
      rememberedPosition,
      citationPending: citationRequest !== null,
      releaseForFind: findOpenAtOpening,
      onPositioned: setPositionedThreadKey,
    });
  }, [
    citationRequest,
    findOpenAtOpening,
    listIdentityKey,
    listOpenedOn,
    listRef,
    rememberedPosition,
    restoreReady,
    viewportRef,
  ]);

  const [timelineViewportElement, setTimelineViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
  const {
    target: readyCitationRequest,
    positioning: citationPositioning,
    onListLoad: onCitationListLoad,
    alwaysRender: citationAlwaysRender,
  } = useAssistantCitationTarget({
    request: citationRequest,
    phase: citationRequest
      ? resolveCitationPhase({
          history: citationHistory,
          messageId: citationRequest.citation.messageId,
          entries: timelineEntries,
          rows,
        })
      : null,
    viewport: timelineViewportElement,
    onManualNavigation: navigateTimeline,
  });
  const [findListReady, setFindListReady] = useState(false);
  const handleListLoad = () => {
    onCitationListLoad();
    setFindListReady(true);
  };
  const [minimapHasPersistentGutter, setMinimapHasPersistentGutter] = useState(false);
  // Every full-screen viewer reports false when it unmounts, so a row that leaves the list
  // while full screen releases its pin too.
  const onAppFullscreenChange = (rowId: string, fullscreen: boolean) => {
    setFullscreenAppRowId((current) => (fullscreen ? rowId : current === rowId ? null : current));
  };
  const selectedRowIds = useSelectedTimelineRowIds(timelineViewportElement);
  const alwaysRenderIndices = [
    ...(restoringAlwaysRender?.indices ?? []),
    ...timelineRowSpanIndices(rows, selectedRowIds),
  ];
  // Screen readers can only reach headings in the DOM. Keeping the first and
  // last messages mounted lets heading navigation wrap to either end.
  const firstMessageRow = rows.find(isMessageRow);
  const lastMessageRow = rows.findLast(isMessageRow);
  const alwaysRenderKeys = [
    ...(firstMessageRow ? [firstMessageRow.id] : []),
    ...(lastMessageRow && lastMessageRow !== firstMessageRow ? [lastMessageRow.id] : []),
    ...(citationAlwaysRender?.keys ?? []),
    ...(fullscreenAppRowId === null ? [] : [fullscreenAppRowId]),
    ...new Set(
      [...playingAudioRows].filter(([audio]) => audio.isConnected).map(([, rowId]) => rowId),
    ),
  ];
  const alwaysRender =
    alwaysRenderIndices.length === 0 && alwaysRenderKeys.length === 0
      ? undefined
      : {
          ...(alwaysRenderIndices.length === 0 ? {} : { indices: alwaysRenderIndices }),
          ...(alwaysRenderKeys.length === 0 ? {} : { keys: alwaysRenderKeys }),
        };
  const [minimapHitStrip, setMinimapHitStrip] = useState({ left: 0, width: 0 });
  const [minimapPosition] = useState(createTimelineMinimapPositionStore);
  const handleAnchorReady = (info: { anchorIndex: number | undefined }) => {
    if (anchorMessageId !== null && info.anchorIndex !== undefined) {
      onAnchorReady(anchorMessageId, info.anchorIndex);
    }
  };
  const handleAnchorSizeChanged = (size: number) => {
    if (anchorMessageId !== null) {
      onAnchorSizeChanged(anchorMessageId, size);
    }
  };
  const anchoredEndSpaceConfig = resolveChatListAnchoredEndSpace(
    rows,
    anchorMessageId,
    (row) => (row.kind === "message" && row.message.role === "user" ? row.message.id : null),
    { anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET },
  );
  const anchoredEndSpace = anchoredEndSpaceConfig
    ? {
        ...anchoredEndSpaceConfig,
        onReady: handleAnchorReady,
        onSizeChanged: handleAnchorSizeChanged,
      }
    : undefined;
  const maintainsScrollAtEnd =
    liveFollowEnabled &&
    !anchoredEndSpace &&
    !citationPositioning &&
    !(restoringThreadPosition && rememberedPosition?.atEnd === false) &&
    fullscreenAppRowId === null;
  const maintainVisibleContentPosition = {
    data: true,
    size: true,
  };

  // Cached row positions exclude the header and pending scroll adjustments, so the viewport's
  // top is read against a laid-out row.
  const readRowSpaceScroll = (state: ReturnType<LegendListRef["getState"]>) => {
    const firstBufferedIndex = state.startBuffered;
    const firstBufferedRow: HTMLElement | undefined =
      firstBufferedIndex == null ? undefined : state.elementAtIndex(firstBufferedIndex);
    const firstBufferedTop =
      firstBufferedIndex == null ? undefined : state.positionAtIndex(firstBufferedIndex);
    const viewport = listRef.current?.getScrollableNode() ?? undefined;
    return firstBufferedRow && viewport && firstBufferedTop !== undefined
      ? firstBufferedTop +
          viewport.getBoundingClientRect().top -
          firstBufferedRow.getBoundingClientRect().top
      : state.scroll;
  };

  const refreshStickyPromptVisibility = useStableCallback(
    (state: ReturnType<LegendListRef["getState"]> | undefined, visibleStart?: number | null) => {
      if (
        restoringThreadPosition ||
        !state ||
        state.data !== rows ||
        currentStickyPromptKey === null
      ) {
        stickyPromptVisibilityStore.setScrolledOutKey(null);
        return;
      }
      const start =
        visibleStart !== undefined
          ? visibleStart
          : resolveTimelineMinimapVisibleRange({
              ...state,
              scroll: readRowSpaceScroll(state),
            }).start;
      const nextScrolledOutKey = isStickyCurrentPromptScrolledOut({
        isWorking,
        promptRowIndex: stickyPromptCandidate?.rowIndex ?? null,
        visibleStart: start,
        scrollTop: listRef.current?.getScrollableNode()?.scrollTop ?? state.scroll,
      })
        ? currentStickyPromptKey
        : null;
      stickyPromptVisibilityStore.setScrolledOutKey(nextScrolledOutKey);
    },
  );

  /** Whether the list was at its end at the last refresh and has not left it since. */
  const atEndRef = useRef(false);
  const refreshMinimap = useStableCallback(() => {
    const state = listRef.current?.getState?.();
    if (restoringThreadPosition || state?.data !== rows) return;
    if (!state || minimapItems.length === 0) {
      stickyPromptVisibilityStore.setScrolledOutKey(null);
      return;
    }

    const scroll = readRowSpaceScroll(state);
    const visibleRange = resolveTimelineMinimapVisibleRange({ ...state, scroll });
    for (const [index, item] of minimapItems.entries()) {
      const strip = minimapStripMap.get(item.id);
      const inView = isTimelineMinimapTurnVisible(
        item.rowIndex,
        minimapItems[index + 1]?.rowIndex,
        visibleRange.start,
        visibleRange.end,
      );
      const next = inView ? "true" : "false";
      // Avoid dirtying style state on every scroll tick for unchanged strips.
      if (strip && strip.dataset.inView !== next) {
        strip.dataset.inView = next;
      }
    }
    // Ignore rows ending within the offset minimap navigation leaves above its target, or
    // Next turn keeps retargeting the same row. 1px absorbs device-pixel scroll rounding.
    const currentInset = TIMELINE_MINIMAP_TARGET_OFFSET + 1;
    const currentRange = resolveTimelineMinimapVisibleRange({
      ...state,
      scroll: scroll + currentInset,
      scrollLength: state.scrollLength - currentInset,
    });
    const nextCurrentIndex = resolveTimelineMinimapCurrentIndex({
      visibleStart: currentRange.start,
      visibleEnd: currentRange.end,
      rowIndices: minimapPromptRowIndices,
    });
    // The exact bottom, not the follow re-arm zone: Next can still scroll inside that zone.
    const viewport = listRef.current?.getScrollableNode() ?? undefined;
    const atBottom =
      viewport !== undefined &&
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1;
    // A streaming turn grows below the bottom until the smooth follow catches up. The list is
    // still at its end then, or Next would switch on and off with every delta. It must have
    // stayed there: the list also takes up its follow again a little above the bottom.
    const followsRowsDown = maintainsScrollAtEnd && state.isFollowingEnd && atEndRef.current;
    const atEnd = atBottom || followsRowsDown;
    atEndRef.current = atEnd;
    minimapPosition.write({ currentPromptIndex: nextCurrentIndex, atEnd });
    refreshStickyPromptVisibility(state, visibleRange.start);
  });

  const minimapRefreshFrameRef = useRef<number | null>(null);
  const scheduleMinimapRefresh = useStableCallback(() => {
    if (minimapRefreshFrameRef.current !== null) return;
    // LegendList recycles row containers before React commits their positions.
    minimapRefreshFrameRef.current = requestAnimationFrame(() => {
      minimapRefreshFrameRef.current = null;
      refreshMinimap();
    });
  });

  const handleListMetricsChange = () => {
    // The list follows its rows, not its header and footer: only the exact bottom counts now.
    atEndRef.current = false;
    scheduleMinimapRefresh();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the old thread's prompt index and end state must not drive the highlight and Prev/Next while the new thread's restore is in flight
  useLayoutEffect(() => {
    atEndRef.current = false;
    minimapPosition.write({ currentPromptIndex: null, atEnd: false });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the identity is the trigger, not a value the body reads
  }, [listIdentityKey, minimapPosition]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the minimap skips refreshes until the restore commits, and a restore can land or following can stop without a scroll event
  useLayoutEffect(() => {
    if (!restoringThreadPosition) scheduleMinimapRefresh();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- switching the live follow off is a trigger, not a value the body reads
  }, [restoringThreadPosition, maintainsScrollAtEnd, scheduleMinimapRefresh]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- highlights newly starred markers even when the list has not scrolled or resized
  useEffect(scheduleMinimapRefresh, [scheduleMinimapRefresh, starredIds]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears or measures sticky current-prompt visibility in its leaf store when the active prompt key changes without a scroll
  useEffect(() => {
    if (currentStickyPromptKey === null) {
      stickyPromptVisibilityStore.setScrolledOutKey(null);
      return;
    }
    const frameId = requestAnimationFrame(() => {
      refreshStickyPromptVisibility(listRef.current?.getState?.());
    });
    return () => cancelAnimationFrame(frameId);
  }, [currentStickyPromptKey, listRef, refreshStickyPromptVisibility, stickyPromptVisibilityStore]);

  // The measurement the last remember wrote, so a follow release can rewrite
  // it without reading render state from a listener.
  const lastRememberedRef = useRef<{
    readonly data: unknown;
    readonly threadKey: string;
    readonly position: Parameters<typeof rememberTimelinePosition>[1];
  } | null>(null);
  const rememberPosition = (followingEnd: boolean) => {
    const state = listRef.current?.getState?.();
    if (restoringThreadPosition || state?.data !== rows) return;
    const isAtEnd = resolveTimelineIsAtEnd(state);
    const position = state.data.length ? resolveWorkGroupScrollAnchor(state) : undefined;
    if (position && isAtEnd !== undefined) {
      const index = state.indexByKey(position.rowId);
      const row = index === undefined ? undefined : state.elementAtIndex(index);
      const element = listRef.current?.getScrollableNode();
      if (row && element) {
        const measured = {
          ...position,
          offsetWithinRow: element.getBoundingClientRect().top - row.getBoundingClientRect().top,
          scrollOffset: element.scrollTop,
          atEnd: isAtEnd,
          disclosures: {
            runs: paintedExpandedRunIds,
            workGroups: paintedExpandedWorkGroupIds,
            attempts: paintedExpandedAttemptIds,
            workGroupState: workGroupViewState,
          },
        };
        lastRememberedRef.current = { data: rows, threadKey: listIdentityKey, position: measured };
        rememberTimelinePosition(listIdentityKey, measured, followingEnd);
      }
    }
    return isAtEnd;
  };
  // A follow release without a scroll after it would leave the position
  // remembered as following.
  const rememberReleasedPosition = () => {
    const last = lastRememberedRef.current;
    if (last && listRef.current?.getState().data === last.data) {
      rememberTimelinePosition(last.threadKey, last.position, false);
    }
  };

  const handleScroll = () => {
    if (restoringThreadPosition || listRef.current?.getState?.().data !== rows) return;
    const isAtEnd = rememberPosition(liveFollowEnabled && !anchoredEndSpace);
    if (isAtEnd !== undefined && !citationPositioning) {
      onIsAtEndChange(isAtEnd);
    }
    scheduleMinimapRefresh();
  };

  // Only scrolls ask: a thread whose older turns are folded can fit on screen, and opening it
  // must not pull every page of its history.
  const autoLoadHistory =
    historyControls?.hasMoreHistory === true &&
    !historyControls.loading &&
    historyControls.error === null &&
    !restoringThreadPosition &&
    !findActive &&
    !citationPositioning
      ? historyControls
      : null;
  const earlierHistoryRequestedForRef = useRef<ReadonlyArray<MessagesTimelineRow> | null>(null);
  const handleListScroll = () => {
    handleScroll();
    const element = listRef.current?.getScrollableNode();
    if (!autoLoadHistory || !element || earlierHistoryRequestedForRef.current === rows) return;
    // A viewport ahead, so older turns are usually in place before the reader gets there.
    if (element.scrollTop > element.clientHeight) return;
    earlierHistoryRequestedForRef.current = rows;
    autoLoadHistory.onLoadEarlier();
  };
  const measureTimelineGutter = (viewportElement: HTMLElement) => {
    const lane = viewportElement.querySelector<HTMLElement>("[data-timeline-root]");
    // ChatCanvas can shift the lane off center, so measure the gutter the minimap sits in.
    const sideGutter = lane
      ? lane.getBoundingClientRect().left - viewportElement.getBoundingClientRect().left
      : 0;
    const nextHasPersistentGutter = resolveTimelineMinimapHasPersistentGutter(sideGutter);
    setMinimapHasPersistentGutter((current) =>
      current === nextHasPersistentGutter ? current : nextHasPersistentGutter,
    );
    const nextHitStrip = resolveTimelineMinimapHitStrip(sideGutter);
    setMinimapHitStrip((current) =>
      current.left === nextHitStrip.left && current.width === nextHitStrip.width
        ? current
        : nextHitStrip,
    );
  };
  // Rows added, removed or rewrapped (chat width) change the content size,
  // which moves the scroll position, the overflow, and the content lane width.
  const handleContentSizeChanged = useStableCallback((laidOutData: unknown) => {
    // The first laid-out content of a newly shown thread ends its settling; a
    // frame the previous thread scheduled laid out the previous thread's rows.
    if (laidOutData === rows) {
      setSettlingListIdentity((current) => (current === listIdentityKey ? null : current));
    }
    handleScroll();
  });
  // The content lane only moves or changes width with the viewport, the chat
  // width setting or the canvas insets (which resize its row frame), never with
  // streamed content; measuring per content frame would force a layout on every chunk.
  const measuredLaneWidthRef = useRef<string | null>(null);
  const observeLaneWidth = (lane: HTMLDivElement | null) => {
    const frame = lane?.parentElement;
    if (!lane || !frame) return;
    return observeResize([frame, lane], () => {
      const widths = `${frame.clientWidth}:${lane.clientWidth}`;
      if (widths === measuredLaneWidthRef.current) return;
      measuredLaneWidthRef.current = widths;
      const viewportElement = lane.closest<HTMLElement>("[data-assistant-citation-viewport]");
      if (viewportElement) measureTimelineGutter(viewportElement);
    });
  };
  const attachTimelineViewportElement = (viewportElement: HTMLDivElement | null) => {
    setTimelineViewportElement(viewportElement);
    if (!viewportElement) return;
    const stopObserving = observeResize(viewportElement, () => {
      measureTimelineGutter(viewportElement);
      scheduleMinimapRefresh();
    });
    return () => {
      stopObserving();
      setTimelineViewportElement(null);
    };
  };

  // Built from props after the last hook so the compiler can memoize the row context; a map
  // made before a hook would rebuild it, and re-render every row, on each streamed update.
  const pendingApprovalsByRequestId = new Map(
    pendingApprovals
      .filter(isVisiblePendingApproval)
      .map((approval) => [approval.requestId, approval]),
  );
  const sharedState: TimelineRowSharedState = {
    pendingApprovals: pendingApprovalsByRequestId,
    respondingRequestIds,
    canOperateThread,
    onRespondToApproval,
    approvalShortcuts,
    onStopRun,
    citationRequest: readyCitationRequest,
    onReplyToResponse,
    listRef,
    timestampFormat,
    routeThreadKey,
    threadRef: threadDetailRef ?? citationThreadRef,
    markdownCwd,
    resolvedTheme,
    workspaceRoot,
    skills,
    runs,
    activeThreadEnvironmentId,
    onRevertToTurnCount,
    retryTarget: nextRetryTarget,
    onRunShellCommand,
    onAddToComposer,
    findActive,
    onImageExpand,
    onFileOpen,
    onUseArtifactTemplate,
    onSendAppMessage,
    onAppFullscreenChange,
    onFileDownload,
    openPullRequest,
    onOpenToolDiff,
    onOpenThread,
    renderHtmlRender,
    turnItemSource,
    workflowOpening,
    onForkFromRun,
    onToggleTurnFold,
    onToggleAttemptFold,
    onToggleWorkGroup,
    onToggleWorkEntry: (anchorKey, collapsed, entryId) =>
      preserveDisclosurePosition(anchorKey, collapsed ? undefined : { entryId }),
    onWorkEntryContentReady: (anchorKey, entryId) => {
      const pending = disclosureRevealRef.current;
      if (
        !pending ||
        pending.identity !== listIdentityKey ||
        (pending.contentKey === undefined
          ? pending.key !== anchorKey || pending.entryId !== entryId
          : pending.contentKey !== anchorKey)
      )
        return;
      pending.ready = pending.contentKey === undefined;
      scheduleDisclosureReveal();
    },
    onCancelWorktreeSetup: onCancelWorktreeSetup ?? null,
    retryableWorkspacePreparationRunIds,
    onRetryWorkspacePreparation: onRetryWorkspacePreparation ?? null,
    onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocally ?? null,
    onOpenWorktreeSetupTerminal: onOpenWorktreeSetupTerminal ?? null,
    workGroupViewState,
  };
  const compactionAwaitingRow =
    isCompacting &&
    !rows.some(
      (row) =>
        (row.kind === "context-compaction" && row.active) ||
        (row.kind === "working" && row.compacting),
    );
  const backgroundWorktreeSetup =
    worktreeSetup !== null &&
    worktreeSetup.phase === "running" &&
    worktreeSetupAgentStarted(worktreeSetup) &&
    latestRun?.startedAt != null
      ? worktreeSetup
      : null;
  const activityState: TimelineRowActivityState = {
    isWorking,
    isCompacting: compactionAwaitingRow,
    isRevertingCheckpoint,
    backgroundWorktreeSetup,
    awaitingUser: awaitingUser !== null,
    isPreparingWorktree,
    providerStartingLabel,
    providerStarting,
    latestRunId: latestRun?.runId ?? null,
    liveAnswerPreview:
      isWorking && toolCallVisibility === "zen" ? liveAnswerPreview(timelineEntries) : null,
  };
  // Mounted in both the empty and filled timeline so a thread's first turn
  // starts from a baseline instead of a fresh, silent region.
  const activityAnnouncer = (
    <ThreadActivityAnnouncer
      threadKey={announceTurnStatus ? listIdentityKey : null}
      status={awaitingUser ?? (isWorking ? "working" : "idle")}
      requestId={awaitingRequestId}
      runId={announcedRun?.runId ?? null}
      runStatus={announcedRun?.status ?? null}
      detailBehind={detailBehindShell}
      level={screenReaderAnnouncements}
      entries={screenReaderAnnouncements === "status" ? EMPTY_TIMELINE_ENTRIES : timelineEntries}
      workspaceRoot={workspaceRoot}
    />
  );
  const listHeaderLeadingContent =
    parentThreadLink === null ? (
      topFadeEnabled ? (
        TIMELINE_LIST_FADE_HEADER
      ) : (
        TIMELINE_LIST_HEADER
      )
    ) : (
      <div className="messages-timeline-row-frame">
        <div className="chat-content-lane pt-1 sm:pt-2">
          <TimelineSystemDivider
            label={
              parentThreadLink.relation?.label ??
              (parentThreadLink.sideChat ? t("Context from") : t("Subagent of"))
            }
            detail={
              parentThreadLink.environmentLabel === undefined
                ? parentThreadLink.title
                : t("{title} on {environment}", {
                    title: parentThreadLink.title,
                    environment: parentThreadLink.environmentLabel,
                  })
            }
            icon={parentThreadLink.sideChat ? MessagesSquareIcon : BotIcon}
            {...(parentThreadLink.open === undefined
              ? {}
              : {
                  actionLabel: parentThreadLink.relation?.actionLabel ?? t("Open parent thread"),
                  onAction: parentThreadLink.open,
                })}
          />
        </div>
      </div>
    );
  const listHeader = (
    <>
      {parentThreadLink === null ? listHeaderLeadingContent : null}
      {historyControls ? <TimelineHistoryControl {...historyControls} /> : null}
      {parentThreadLink !== null ? listHeaderLeadingContent : null}
    </>
  );

  const initialScrollAtEnd =
    !findActive && citationRequest === null && rememberedPosition?.atEnd !== false;
  const shouldCancelInitialScrollOnNavigation = useStableCallback(
    () => !liveFollowEnabled && initialScrollAtEnd,
  );
  const registerTimeline = canvas?.registerTimeline;
  const shouldPreserveReadingPosition = useStableCallback(
    () =>
      !liveFollowEnabled &&
      !anchoredEndSpace &&
      !findActive &&
      !citationPositioning &&
      !restoringThreadPosition,
  );
  // Stable so the list attaches once per mount, not on every render.
  const setTimelineList = useStableCallback((list: LegendListRef | null) => {
    listRef.current = list;
    const scrollNode: HTMLElement | null = list?.getScrollableNode() ?? null;
    registerTimeline?.(scrollNode);
    const viewport = scrollNode
      ? attachTimelineViewport(scrollNode, (frame) => {
          const rowId = frame.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId;
          if (rowId && list) {
            list.cancelScroll();
            list.anchorVisibleContent({ key: rowId });
          }
        })
      : null;
    viewportRef.current = viewport;
    const stopPreservingReadingPosition = scrollNode
      ? preserveReadingPosition(scrollNode, shouldPreserveReadingPosition)
      : undefined;
    const detachViewport = viewport ? onViewportAttach?.(viewport) : undefined;
    let hasInitialScroll = initialScrollAtEnd;
    const stopRememberingRelease = viewport?.onFollowReleased(() => {
      hasInitialScroll = false;
      rememberReleasedPosition();
    });
    const stopViewportNavigation = viewport?.subscribe((navigation) => {
      disclosureRevealRef.current = null;
      // LegendList's own scroller listeners miss body-focused scroll keys, overlay scrollbars,
      // command scrolls, and non-following initial end scrolls; clear them so MVCP stops anchoring on them.
      if (
        list &&
        (navigation.source !== "pointer" || navigation.onScrollbar) &&
        (activeScrollRequestRef.current !== null ||
          (hasInitialScroll &&
            shouldCancelInitialScrollOnNavigation() &&
            (navigation.source !== "command" || navigation.releasesFollow)))
      ) {
        activeScrollRequestRef.current = null;
        hasInitialScroll = false;
        list.cancelScroll();
      }
    });
    let contentSizeFrame: number | null = null;
    // LegendList lays rows out from layout effects; the next frame sees them settled.
    let scheduledData: unknown = null;
    const scheduleContentSizeChanged = () => {
      if (!list) return;
      const laidOutData = list.getState().data;
      if (contentSizeFrame !== null) {
        if (scheduledData === laidOutData) return;
        cancelAnimationFrame(contentSizeFrame);
      }
      scheduledData = laidOutData;
      contentSizeFrame = requestAnimationFrame(() => {
        contentSizeFrame = null;
        handleContentSizeChanged(laidOutData);
        revealExpandedDisclosure();
      });
    };
    const stopListeningToContentSize = list
      ?.getState()
      .listen("totalSize", () => scheduleContentSizeChanged());
    // A cancelled follow can stop short of the bottom without a scroll event.
    const stopListeningToFollow = list?.getState().listen("isFollowingEnd", (following) => {
      if (following) return;
      atEndRef.current = false;
      scheduleMinimapRefresh();
    });
    scheduleContentSizeChanged();
    return () => {
      stopListeningToContentSize?.();
      stopListeningToFollow?.();
      stopPreservingReadingPosition?.();
      stopRememberingRelease?.();
      stopViewportNavigation?.();
      activeScrollRequestRef.current = null;
      if (contentSizeFrame !== null) cancelAnimationFrame(contentSizeFrame);
      if (disclosureRevealFrameRef.current !== null) {
        cancelAnimationFrame(disclosureRevealFrameRef.current);
        disclosureRevealFrameRef.current = null;
      }
      detachViewport?.();
      viewport?.dispose();
      if (viewportRef.current === viewport) viewportRef.current = null;
      if (minimapRefreshFrameRef.current !== null) {
        cancelAnimationFrame(minimapRefreshFrameRef.current);
        minimapRefreshFrameRef.current = null;
      }
      listRef.current = null;
      registerTimeline?.(null);
    };
  });

  const scrollToTimelineRow = (rowIndex: number) => {
    activeScrollRequestRef.current = null;
    navigateTimeline();
    const result = listRef.current?.scrollToIndex({
      index: rowIndex,
      animated:
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
        document.documentElement.dataset.motion !== "off",
      viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
    });
    if (result) {
      activeScrollRequestRef.current = result;
      void result.then(
        () => {
          if (activeScrollRequestRef.current === result) {
            activeScrollRequestRef.current = null;
          }
          scheduleMinimapRefresh();
        },
        () => {
          if (activeScrollRequestRef.current === result) {
            activeScrollRequestRef.current = null;
          }
        },
      );
    }
    return result;
  };
  const handleJumpToCurrentPrompt = useStableCallback((rowIndex: number) => {
    void scrollToTimelineRow(rowIndex);
  });
  const [starJump, setStarJump] = useState<{ threadKey: string; target: StarJumpTarget } | null>(
    null,
  );
  const lastStarJumpRef = useRef<{
    threadKey: string;
    messageId: MessageId;
    scrollOffset: number | null;
  } | null>(null);
  const jumpToStar = (target: StarJumpTarget) => {
    lastStarJumpRef.current = null;
    setStarJump({ threadKey: listIdentityKey, target });
  };
  const revealStarred = useStableCallback((messageId: MessageId) => {
    jumpToStar({ kind: "message", messageId });
  });
  const nextStarred = useStableCallback(() => {
    const state = listRef.current?.getState();
    if (restoringThreadPosition || !state || state.data !== rows) return;
    const starred = new Set(starredIds);
    const entries = timelineEntries.filter(
      (entry): entry is Extract<TimelineEntry, { kind: "message" }> =>
        entry.kind === "message" && starred.has(entry.message.id),
    );
    const rowIndices = new Map(
      minimapItems.flatMap((item) =>
        item.starredMessageId === null ? [] : [[item.starredMessageId, item.rowIndex] as const],
      ),
    );
    const last = lastStarJumpRef.current;
    const target = nextStarredMessage({
      entries: entries.map((entry) => {
        const index = rowIndices.get(entry.message.id);
        return {
          messageId: entry.message.id,
          top: index === undefined ? undefined : state.positionAtIndex(index),
        };
      }),
      starredIds,
      hasMoreHistory: historyControls?.hasMoreHistory === true,
      scrollOffset: listRef.current?.getScrollableNode()?.scrollTop ?? state.scroll,
      landingLine: readRowSpaceScroll(state) + TIMELINE_MINIMAP_TARGET_OFFSET,
      lastLanded:
        last?.threadKey === listIdentityKey && last.scrollOffset !== null
          ? { messageId: last.messageId, scrollOffset: last.scrollOffset }
          : null,
    });
    if (target !== undefined) jumpToStar(target);
  });
  const landStarJump = useStableCallback(() => {
    if (restoringThreadPosition || starJump === null) return;
    if (starJump.threadKey !== listIdentityKey) {
      setStarJump(null);
      return;
    }
    const loadedMessages = timelineEntries.filter((candidate) => candidate.kind === "message");
    const resolution = resolveStarJump(
      starJump.target,
      starredIds,
      loadedMessages.map((candidate) => candidate.message.id),
      historyControls?.hasMoreHistory === true,
    );
    if (resolution.kind === "load" && historyControls?.error === null) {
      if (!historyControls.loading) historyControls.onLoadEarlier(resolution.throughEntryId);
      return;
    }
    if (resolution.kind !== "land") {
      setStarJump(null);
      return;
    }
    const marker = minimapItems.find((item) => item.starredMessageId === resolution.messageId);
    if (!marker) {
      setStarJump(null);
      return;
    }
    const row = rows[marker.rowIndex];
    if (row?.kind === "message") {
      const list = listRef.current;
      const landing = {
        threadKey: starJump.threadKey,
        messageId: resolution.messageId,
        scrollOffset: null,
      };
      lastStarJumpRef.current = landing;
      void scrollToTimelineRow(marker.rowIndex)?.then(() => {
        if (!list || list !== listRef.current || lastStarJumpRef.current !== landing) return;
        lastStarJumpRef.current = {
          ...landing,
          scrollOffset: list.getScrollableNode()?.scrollTop ?? list.getState().scroll,
        };
      });
      setStarJump(null);
      return;
    }
    if (row?.kind === "turn-fold" && !row.expanded) {
      setExpandedRunIds((current) => new Set(current).add(row.runId));
    } else if (row?.kind === "attempt-fold" && !row.expanded) {
      setExpandedAttemptIds((current) => new Set(current).add(row.attemptId));
    } else {
      setStarJump(null);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a bookmark jump loads earlier history or waits for its row to be laid out before scrolling
  useLayoutEffect(landStarJump, [
    landStarJump,
    starJump,
    starredIds,
    listIdentityKey,
    restoringThreadPosition,
    historyControls?.hasMoreHistory,
    historyControls?.loading,
    historyControls?.error,
    rows,
  ]);
  const revealOutlinePrompt = useStableCallback((promptId: string) => {
    const item = minimapPrompts.find((candidate) => candidate.id === promptId);
    if (item) scrollToTimelineRow(item.rowIndex);
  });
  const readyScrollState = () => {
    const state = listRef.current?.getState();
    return restoringThreadPosition || !state || state.data !== rows ? undefined : state;
  };
  // Measured from where a jump lands a row, so repeated presses walk row by row.
  const stepPrompt = useStableCallback((direction: TimelinePromptStep) => {
    const state = readyScrollState();
    if (!state) return false;
    const landing = readRowSpaceScroll(state) + TIMELINE_MINIMAP_TARGET_OFFSET;
    const target =
      direction === "previous"
        ? minimapPromptRowIndices.findLast((index) => state.positionAtIndex(index) < landing - 2)
        : minimapPromptRowIndices.find((index) => state.positionAtIndex(index) > landing + 2);
    if (target === undefined) return false;
    scrollToTimelineRow(target);
    return true;
  });
  // Steps from the focused failed call, since the scroll position stops moving at either end
  // of the list. With none focused, next starts at the top of the view and previous at its
  // bottom, so either key first picks a failure already on screen. Focus follows the jump so
  // Enter opens the call's output.
  const stepFailure = useStableCallback((direction: TimelinePromptStep) => {
    const state = readyScrollState();
    const scrollNode = viewportRef.current?.scrollNode;
    if (!state || !scrollNode) return false;
    const focusedRowId = scrollNode.contains(document.activeElement)
      ? document.activeElement?.closest<HTMLElement>("[data-timeline-row-id]")?.dataset
          .timelineRowId
      : undefined;
    const focusedIndex = rows.findIndex((row) => row.id === focusedRowId);
    const viewTop = readRowSpaceScroll(state);
    const viewBottom = viewTop + scrollNode.clientHeight;
    const failedRows = failedWorkRowIndexes(rows);
    const target =
      direction === "previous"
        ? failedRows.findLast((index) =>
            focusedIndex === -1
              ? state.positionAtIndex(index) < viewBottom - 2
              : index < focusedIndex,
          )
        : failedRows.find((index) =>
            focusedIndex === -1
              ? state.positionAtIndex(index) >= viewTop - 2
              : index > focusedIndex,
          );
    if (target === undefined) return false;
    const rowId = rows[target]!.id;
    const list = listRef.current;
    void scrollToTimelineRow(target)?.then(() => {
      if (list !== listRef.current) return;
      const row = viewportRef.current?.scrollNode.querySelector<HTMLElement>(
        `[data-timeline-row-id="${CSS.escape(rowId)}"]`,
      );
      row?.querySelector<HTMLElement>('[role="button"]')?.focus({ preventScroll: true });
    });
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this timeline's scrolling with the outline registry the details card and prompt shortcuts use
  useLayoutEffect(
    () =>
      attachTimelineOutline(listIdentityKey, {
        reveal: revealOutlinePrompt,
        step: stepPrompt,
        stepFailure,
        starred: { reveal: revealStarred, next: nextStarred },
      }),
    [listIdentityKey, revealOutlinePrompt, stepPrompt, stepFailure, revealStarred, nextStarred],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the prompts and the one on screen into the outline store; it skips unchanged writes
  useEffect(() => {
    const publish = () => {
      const index = minimapPosition.read().currentPromptIndex;
      // The index still points into the previous thread until the restore settles.
      const currentId =
        restoringThreadPosition || index === null ? null : (minimapPrompts[index]?.id ?? null);
      publishTimelineOutline(listIdentityKey, minimapPrompts, currentId);
    };
    publish();
    return minimapPosition.subscribe(publish);
  }, [listIdentityKey, minimapPosition, minimapPrompts, restoringThreadPosition]);

  useThreadFindPositionReader({
    threadKey: listIdentityKey,
    navigate: navigateTimeline,
    timelineViewportElement,
    findFoldRunIds,
    timelineEntries,
    latestRun,
    runningRunId,
    runs,
    isWorking,
    runlessWorkActive,
    toolCallVisibility,
    foldFinishedWork,
    rows,
    contentInsetEndAdjustment,
  });

  useThreadFindNavigation({
    // Find reveals its match only after the opening restore settles; both
    // scroll the list directly, so the restore would otherwise pull it back.
    listReady: findListReady && !restoringThreadPosition,
    historyControls,
    entries: timelineEntries,
    container: timelineViewportElement,
    query: normalizedFindQuery,
    match: activeFindMatch,
    navigationId: findNavigationId,
    rowIndex: activeFindMatch ? rows.findIndex((row) => row.id === activeFindMatch.entryId) : -1,
    listRef,
    contentInsetEndAdjustment,
  });

  // LegendList moves rows one commit late; per-row providers prevent thread context leaks.
  const onAudioPlaybackChange = (rowId: string, event: SyntheticEvent) => {
    const audio = event.target;
    if (!(audio instanceof HTMLAudioElement)) return;
    setPlayingAudioRows((current) => {
      const playing = !audio.paused && !audio.ended;
      if (playing === current.has(audio)) return current;
      const next = new Map(current);
      if (playing) next.set(audio, rowId);
      else next.delete(audio);
      return next;
    });
  };
  const onAudioUnmount = useStableCallback((audio: HTMLAudioElement) => {
    setPlayingAudioRows((current) => {
      if (!current.has(audio)) return current;
      const next = new Map(current);
      next.delete(audio);
      return next;
    });
  });
  const renderItem = ({ item }: { item: MessagesTimelineRow }) => (
    <TimelineRowCtx value={sharedState}>
      <div
        className="messages-timeline-row-frame"
        onPlayCapture={(event) => onAudioPlaybackChange(item.id, event)}
        onPauseCapture={(event) => onAudioPlaybackChange(item.id, event)}
        onEndedCapture={(event) => onAudioPlaybackChange(item.id, event)}
      >
        <div
          ref={observeLaneWidth}
          // An HTML preview can run wider than this lane, which stays the chat column's width.
          className={cn("chat-content-lane", item.kind !== "html-render" && "overflow-x-clip")}
          data-timeline-root="true"
        >
          {item.id === firstUnseenRowId ? (
            <div
              role="separator"
              aria-label={unseenSummary ? `${unseenLabel} · ${unseenSummary}` : unseenLabel}
            >
              <TimelineSystemDivider label={unseenLabel} detail={unseenSummary} tone="accent" />
            </div>
          ) : null}
          <AudioPreviewUnmountContext value={onAudioUnmount}>
            <TimelineRowContent row={item} />
          </AudioPreviewUnmountContext>
        </div>
      </div>
    </TimelineRowCtx>
  );
  const listExtraData = {
    identity: listIdentityKey,
    rowCount: rows.length,
    sharedState,
    firstUnseenRowId,
    unseenSummary,
  };
  const timelineListFooter = (
    <TimelineListFooter
      composerInset={anchoredEndSpace ? 0 : contentInsetEndAdjustment}
      onGrow={onFooterGrow}
    >
      {footer}
      {unmatchedPendingApprovals.length > 0 ? (
        <TimelineRowCtx value={sharedState}>
          <div className="messages-timeline-row-frame">
            <div className="chat-content-lane overflow-x-clip" data-timeline-root="true">
              <WorkLogBlock>
                {unmatchedPendingApprovals.map((approval) => (
                  <TimelinePendingApprovalRow key={approval.requestId} approval={approval} />
                ))}
              </WorkLogBlock>
            </div>
          </div>
        </TimelineRowCtx>
      ) : null}
      {syncLine}
    </TimelineListFooter>
  );

  const forwardMinimapWheel = (event: WheelEvent) => {
    const scrollNode = listRef.current?.getScrollableNode();
    if (scrollNode) forwardWheelToTimeline(event, scrollNode);
  };

  if (showsEmptyState) {
    if (hideEmptyPlaceholder) {
      return (
        <>
          {activityAnnouncer}
          <div className="h-full min-h-0" data-timeline-loading="true" />
        </>
      );
    }
    return (
      <>
        {activityAnnouncer}
        <div
          className="flex h-full items-center justify-center ps-(--chat-lane-inset-start) pe-(--chat-lane-inset-end)"
          style={{ paddingBottom: emptyPlaceholderInset }}
        >
          <BrandedEmptyScreen className="gap-3">
            <BrandedEmptyIllustration kind="new-chat" />
            <p className="text-sm text-muted-foreground">
              {t("Send a message to start the conversation.")}
            </p>
          </BrandedEmptyScreen>
        </div>
      </>
    );
  }

  return (
    <>
      {activityAnnouncer}
      <MarkdownFindContext value={findActive}>
        <TimelineRowActivityCtx value={activityState}>
          <LiveCommandPeekProvider
            entries={timelineEntries}
            runId={latestRun?.status === "running" ? latestRun.runId : null}
          >
            <TooltipScrollDismissArea
              ref={attachTimelineViewportElement}
              className="relative h-full min-h-0"
              data-assistant-citation-viewport="true"
              data-scroll-edge-scope="true"
            >
              <ScrollEdgeShadow />
              {currentStickyPromptKey !== null && stickyPromptCandidate !== null && !findActive ? (
                <StickyCurrentPromptHeader
                  promptKey={currentStickyPromptKey}
                  promptRowIndex={stickyPromptCandidate.rowIndex}
                  promptText={stickyPromptCandidate.text}
                  visibilityStore={stickyPromptVisibilityStore}
                  onJumpToPrompt={handleJumpToCurrentPrompt}
                />
              ) : null}
              {onCiteAssistantText && citationThreadRef ? (
                <AssistantSelectionToolbar
                  viewport={timelineViewportElement}
                  threadRef={citationThreadRef}
                  onCite={onCiteAssistantText}
                />
              ) : null}
              <LegendList<MessagesTimelineRow>
                ref={setTimelineList}
                data={rows}
                extraData={listExtraData}
                keyExtractor={keyExtractor}
                getItemType={getItemType}
                renderItem={renderItem}
                estimatedItemSize={TIMELINE_ESTIMATED_ITEM_SIZE[interfaceDensity]}
                initialScrollAtEnd={initialScrollAtEnd}
                // Legend needs a data refresh to mount new pins without a scroll event.
                dataVersion={`${readyCitationRequest?.key ?? listIdentityKey}:${alwaysRenderKeys.join(",")}`}
                {...(alwaysRender ? { alwaysRender } : {})}
                onLoad={handleListLoad}
                {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
                contentInsetEndAdjustment={anchoredEndSpace ? contentInsetEndAdjustment : 0}
                maintainScrollAtEnd={
                  !maintainsScrollAtEnd
                    ? false
                    : isWorking &&
                        !syncing &&
                        !prefersReducedMotion &&
                        settlingListIdentity === null
                      ? TIMELINE_MAINTAIN_SCROLL_AT_END_SMOOTH
                      : TIMELINE_MAINTAIN_SCROLL_AT_END
                }
                // A restore owns the scroll position until it lands. Anchoring would
                // move it for the previous thread's header as the list swaps threads.
                maintainVisibleContentPosition={
                  findActive || citationPositioning || restoringThreadPosition
                    ? false
                    : maintainVisibleContentPosition
                }
                maintainScrollAtEndThreshold={1}
                onScroll={handleListScroll}
                onItemSizeChanged={scheduleMinimapRefresh}
                onMetricsChange={handleListMetricsChange}
                // Keyboard scrolling only moves the focused element; F6 and clicks land here.
                tabIndex={-1}
                data-workspace-focus-default
                className={cn(
                  "messages-timeline-scroll scroll-edge-shadow-target scrollbar-gutter-both h-full min-h-0 overflow-x-hidden overscroll-y-contain [overflow-anchor:none]",
                  topFadeEnabled && "topbar-scroll-fade",
                )}
                ListHeaderComponent={listHeader}
                ListFooterComponent={timelineListFooter}
              />
              <TimelineMinimap
                threadDetailRef={threadDetailRef}
                items={minimapItems}
                promptItems={minimapPrompts}
                hasPersistentGutter={minimapHasPersistentGutter}
                hitStrip={minimapHitStrip}
                position={minimapPosition}
                stripMap={minimapStripMap}
                unseenTopPercent={minimapUnseenPercent}
                onWheel={forwardMinimapWheel}
                onSelect={(item) => {
                  if (item.starredMessageId === null) scrollToTimelineRow(item.rowIndex);
                  else revealStarred(item.starredMessageId);
                }}
              />
            </TooltipScrollDismissArea>
          </LiveCommandPeekProvider>
        </TimelineRowActivityCtx>
      </MarkdownFindContext>
    </>
  );
});

interface StickyCurrentPromptHeaderProps {
  promptKey: string;
  promptRowIndex: number;
  promptText: string;
  visibilityStore: StickyPromptVisibilityStore;
  onJumpToPrompt: (rowIndex: number) => void;
}

const StickyCurrentPromptHeader = memo(function StickyCurrentPromptHeader({
  promptKey,
  promptRowIndex,
  promptText,
  visibilityStore,
  onJumpToPrompt,
}: StickyCurrentPromptHeaderProps) {
  const scrolledOutKey = useSyncExternalStore(
    visibilityStore.subscribe,
    visibilityStore.getScrolledOutKey,
  );
  if (scrolledOutKey !== promptKey) {
    return null;
  }
  return (
    <div
      className="chat-composer-lane pointer-events-none absolute inset-x-0 top-0 z-20 pt-2"
      data-sticky-current-prompt="true"
    >
      <div className="chat-content-lane">
        <button
          type="button"
          aria-label={t("Jump to current prompt: {prompt}", {
            prompt: promptText,
          })}
          onClick={() => {
            onJumpToPrompt(promptRowIndex);
          }}
          className="sticky-current-prompt-pill pointer-events-auto flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-3 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span
            data-sticky-current-prompt-label="true"
            className="shrink-0 font-medium text-muted-foreground"
          >
            {t("Current prompt")}
          </span>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground">
            ·
          </span>
          <span
            data-sticky-current-prompt-text="true"
            className="min-w-0 flex-1 truncate text-card-foreground"
          >
            {promptText}
          </span>
        </button>
      </div>
    </div>
  );
});

function TimelineHistoryControl(props: MessagesTimelineHistoryControls) {
  if (!props.hasMoreHistory && props.error === null) {
    return null;
  }
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane flex flex-col gap-1.5 pb-2">
        {props.hasMoreHistory ? (
          <button
            type="button"
            disabled={props.loading}
            aria-label={t("Load earlier turns")}
            onClick={() => props.onLoadEarlier()}
            className="flex w-full cursor-pointer items-center gap-3 py-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default"
          >
            <span aria-hidden="true" className="h-px flex-1 bg-border/70" />
            <span className="shrink-0">
              {props.loading ? t("Loading earlier turns…") : t("Load earlier turns")}
            </span>
            <span aria-hidden="true" className="h-px flex-1 bg-border/70" />
          </button>
        ) : null}
        {props.error !== null ? (
          <p role="status" className="text-center text-muted-foreground text-xs">
            {threadErrorText(props.error, t)}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function isMessageRow(row: MessagesTimelineRow) {
  return (
    row.kind === "message" &&
    row.message.role !== "system" &&
    !isAutomaticServerContinuationMessage(row.message)
  );
}

// LegendList recycles a row's container once it leaves the draw buffer, which
// moves a native selection's ends onto other rows. Pin the selected rows.
function useSelectedTimelineRowIds(viewport: HTMLElement | null) {
  const [rowIds, setRowIds] = useState<ReadonlyArray<string>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange to track which timeline rows a native selection covers
  useEffect(() => {
    if (!viewport) return;
    const update = () => {
      const selection = document.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      const next: string[] = [];
      if (range?.intersectsNode(viewport)) {
        for (const row of viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
          const rowId = row.dataset.timelineRowId;
          if (rowId && range.intersectsNode(row)) next.push(rowId);
        }
      }
      setRowIds((current) =>
        current.length === next.length && current.every((id, i) => id === next[i]) ? current : next,
      );
    };
    document.addEventListener("selectionchange", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      setRowIds([]);
    };
  }, [viewport]);
  return rowIds;
}

// Rows between the selected ones are covered too, even if not mounted right now.
function timelineRowSpanIndices(
  rows: ReadonlyArray<MessagesTimelineRow>,
  rowIds: ReadonlyArray<string>,
): number[] {
  if (rowIds.length === 0) return [];
  const selected = new Set(rowIds);
  const first = rows.findIndex((row) => selected.has(row.id));
  const last = rows.findLastIndex((row) => selected.has(row.id));
  if (first < 0) return [];
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function keyExtractor(item: MessagesTimelineRow) {
  return item.id;
}

// LegendList estimates unmeasured rows from their type's average. Long messages of equal length
// can differ in height by orders of magnitude, so each gets its own type to avoid nested-update loops.
function getItemType(item: MessagesTimelineRow) {
  if (item.kind !== "message") return item.kind;
  if (isAutomaticServerContinuationMessage(item.message)) {
    return "message:continuation";
  }
  const lengthBucket = Math.max(0, Math.floor(Math.log2(item.message.text.length / 1000)));
  return lengthBucket < 2
    ? `message:${item.message.role}:${lengthBucket}`
    : `message:${item.message.id}`;
}

const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const isExpandedToolGroup = row.kind === "work" && row.isExpandedToolGroup;
  const isSubagentGroup = row.kind === "event" && row.projectedItem.item.type === "subagent";
  const isContinuationMessage =
    row.kind === "message" && isAutomaticServerContinuationMessage(row.message);
  const isWorkLogRow =
    row.kind === "work" ||
    row.kind === "work-live" ||
    row.kind === "work-toggle" ||
    row.kind === "thinking";
  const isExpandedToolGroupHeader =
    (row.kind === "work-toggle" || row.kind === "work-live" || row.kind === "thinking") &&
    row.expanded === true;

  return (
    <div
      className={cn(
        isWorkLogRow || isSubagentGroup
          ? undefined
          : row.kind === "turn-fold" || row.kind === "working"
            ? "pb-(--timeline-gap-tight)"
            : row.kind === "message" && row.groupedWithNext
              ? "pb-(--timeline-gap-grouped)"
              : isContinuationMessage ||
                  (row.kind === "message" &&
                    row.message.role === "assistant" &&
                    !row.showAssistantMeta) ||
                  row.kind === "worktree-setup" ||
                  row.kind === "event" ||
                  row.kind === "attempt-fold" ||
                  row.kind === "html-render" ||
                  row.kind === "sent-message" ||
                  row.kind === "mcp-app" ||
                  row.kind === "viewed-images"
                ? "pb-(--timeline-gap-row)"
                : "pb-(--timeline-gap-message)",
        (row.kind === "message" && row.message.role === "assistant") ||
          row.kind === "assistant-meta"
          ? "group/assistant"
          : null,
      )}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-message-id={
        row.kind === "message" || row.kind === "assistant-meta" ? row.message.id : undefined
      }
      data-message-role={row.kind === "message" ? row.message.role : undefined}
    >
      {isWorkLogRow ? (
        <WorkLogBlock
          continues={row.continuesWorkLog}
          layout={
            isExpandedToolGroup
              ? "group-content"
              : isExpandedToolGroupHeader
                ? "group-header"
                : "standalone"
          }
        >
          {row.kind === "work" ? (
            <WorkGroupSection
              anchorKey={row.id}
              groupedEntries={row.groupedEntries}
              isExpandedToolGroup={row.isExpandedToolGroup}
              displayLabel={row.displayLabel}
            />
          ) : null}
          {row.kind === "work-live" ? <LiveWorkEntryTimelineRow row={row} /> : null}
          {row.kind === "work-toggle" ? <WorkGroupToggleTimelineRow row={row} /> : null}
          {row.kind === "thinking" ? <ThinkingTimelineRow row={row} /> : null}
        </WorkLogBlock>
      ) : null}
      {row.kind === "turn-fold" ? <TurnFoldTimelineRow key={row.id} row={row} /> : null}
      {row.kind === "attempt-fold" ? <AttemptFoldTimelineRow row={row} /> : null}
      {row.kind === "context-compaction" ? <ContextCompactionTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "user" ? <UserMessageRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "assistant" ? (
        <AssistantTimelineRow row={row} />
      ) : null}
      {row.kind === "assistant-meta" ? <AssistantMetaTimelineRow row={row} /> : null}
      {row.kind === "proposed-plan" ? <ProposedPlanTimelineRow row={row} /> : null}
      {row.kind === "html-render" ? <HtmlRenderTimelineRow row={row} /> : null}
      {row.kind === "sent-message" ? <SentMessageTimelineRow row={row} /> : null}
      {row.kind === "viewed-images" ? <ViewedImagesTimelineRow row={row} /> : null}
      {row.kind === "mcp-app" ? <McpAppTimelineRow row={row} /> : null}
      {row.kind === "working" ? <WorkingTimelineRow row={row} /> : null}
      {row.kind === "worktree-setup" ? <WorktreeSetupTimelineRow row={row} /> : null}
      {row.kind === "event" ? <V2EventTimelineRow row={row} /> : null}
    </div>
  );
});

function WorktreeSetupTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "worktree-setup" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const terminalId = row.snapshot.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  const onOpenTerminal = openTerminal && terminalId ? () => openTerminal(terminalId) : null;
  return (
    <WorktreeSetupCard
      snapshot={row.snapshot}
      embedded={row.embedded}
      onCancel={row.embedded ? null : ctx.onCancelWorktreeSetup}
      onWorkLocally={
        !row.embedded && row.snapshot.phase === "running" ? ctx.onWorktreeSetupWorkLocally : null
      }
      onOpenTerminal={onOpenTerminal}
    />
  );
}

function ContextCompactionTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "context-compaction" }>;
}) {
  const label =
    row.title && row.compacted
      ? row.tokenCounts
        ? t("{title} {before} → {after} tokens", { title: row.title, ...row.tokenCounts })
        : row.title
      : row.label;
  const content = (
    <span className="flex min-w-0 items-center gap-1.5">
      {row.failed ? (
        <CircleAlertIcon aria-hidden="true" className="size-3 shrink-0" />
      ) : (
        <Minimize2Icon aria-hidden="true" className="size-3" />
      )}
      {row.tokenCounts ? (
        <>
          {row.title
            ? tx("{title} {before} {arrow} {after} tokens", {
                title: row.title,
                ...row.tokenCounts,
                arrow: <ArrowRightIcon aria-hidden="true" className="size-3" />,
              })
            : tx("Context compacted {before} {arrow} {after} tokens", {
                ...row.tokenCounts,
                arrow: <ArrowRightIcon aria-hidden="true" className="size-3" />,
              })}
        </>
      ) : (
        label
      )}
      {row.failure ? (
        <span className="min-w-0 truncate opacity-80">
          {"·"} {row.failure}
        </span>
      ) : null}
    </span>
  );
  return (
    <div
      role="separator"
      aria-label={row.failure ? t("{label}: {failure}", { label, failure: row.failure }) : label}
      className={cn(
        "mx-auto flex w-full max-w-(--chat-content-max-width) items-center gap-3 py-1 text-xs",
        row.failed ? "text-destructive-foreground" : "text-muted-foreground",
      )}
    >
      <span className={cn("h-px flex-1", row.failed ? "bg-destructive/30" : "bg-border/70")} />
      <span
        ref={row.active ? observeVisibleAnimation : undefined}
        className="relative min-w-0 overflow-hidden"
      >
        {content}
        {row.active ? <ActivityShimmerOverlay>{content}</ActivityShimmerOverlay> : null}
      </span>
      <span className={cn("h-px flex-1", row.failed ? "bg-destructive/30" : "bg-border/70")} />
    </div>
  );
}

function useDeferredWorkLoading(
  row: { expanded: boolean; deferredWorkItemIds?: ReadonlyArray<string> },
  onToggle: () => void,
) {
  const ctx = use(TimelineRowCtx);
  const loadWork = useAtomCommand(threadEnvironment.loadEarlierHistory, { reportFailure: false });
  const ref = parseScopedThreadKey(ctx.routeThreadKey);
  const environmentId = ref?.environmentId;
  const threadId = ref?.threadId;
  const anchorsKey = row.deferredWorkItemIds?.join("\n") ?? "";
  const [failed, setFailed] = useState(false);
  const load = () => {
    if (!anchorsKey || environmentId === undefined || threadId === undefined) return;
    void Promise.all(
      anchorsKey
        .split("\n")
        .map((workAnchorId) => loadWork({ environmentId, input: { threadId, workAnchorId } })),
    ).then((results) =>
      setFailed(
        results.some((result) => result._tag === "Failure" || result.value._tag === "error"),
      ),
    );
  };
  const loadOnExpand = useEffectEvent(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restored expanded folds load their deferred server history on mount.
  useEffect(() => {
    if (row.expanded && anchorsKey && environmentId && threadId) loadOnExpand();
  }, [row.expanded, anchorsKey, environmentId, threadId]);
  const error = anchorsKey && failed ? t("Couldn't load work. Click to retry.") : null;
  const loading = ref !== null && row.expanded && anchorsKey !== "" && !failed;
  const toggle = () => {
    setFailed(false);
    if (error && row.expanded) load();
    else onToggle();
  };

  return { loading, error, toggle };
}

function WorkHistorySkeleton() {
  return (
    <div role="status" aria-label={t("Loading work history")} className="space-y-2 px-1 pb-1 pt-3">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex items-center gap-2" aria-hidden="true">
          <Skeleton className="size-3 shrink-0" />
          <Skeleton
            shape="pill"
            className={index === 0 ? "h-2.5 w-2/5" : index === 1 ? "h-2.5 w-3/5" : "h-2.5 w-1/3"}
          />
        </div>
      ))}
    </div>
  );
}

function TurnFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "turn-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const { loading, error, toggle } = useDeferredWorkLoading(row, () =>
    ctx.onToggleTurnFold(row.runId),
  );

  return (
    <div className="group/timeline-row border-b border-border/60 pb-2 pe-0.5 pt-1">
      <div className="relative flex items-center gap-1">
        <button
          type="button"
          aria-expanded={row.expanded}
          data-scroll-anchor-ignore
          onClick={toggle}
          aria-busy={loading}
          className="flex min-h-6 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <span>
            {row.label}
            {row.failedLabel ? (
              <>
                {" · "}
                <span className="text-destructive-foreground">{row.failedLabel}</span>
              </>
            ) : null}
            {error ? ` · ${error}` : ""}
          </span>
          {row.expanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </button>
        <TimelineRowTimestamp
          createdAt={row.createdAt}
          timestampFormat={ctx.timestampFormat}
          className="ms-auto"
        />
      </div>
      {loading ? <WorkHistorySkeleton /> : null}
    </div>
  );
}

function AttemptFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "attempt-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const { loading, error, toggle } = useDeferredWorkLoading(row, () =>
    ctx.onToggleAttemptFold(row.attemptId),
  );

  return (
    <div>
      <button
        type="button"
        aria-expanded={row.expanded}
        data-scroll-anchor-ignore
        data-superseded-attempt-id={row.attemptId}
        onClick={toggle}
        aria-busy={loading}
        className="flex w-full cursor-pointer select-none items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        {row.expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="text-xs font-medium text-foreground/80">
          {row.label}
          {error ? ` · ${error}` : ""}
        </span>
        <span className="text-2xs text-muted-foreground">{t("Cut off by a steer")}</span>
      </button>
      {loading ? <WorkHistorySkeleton /> : null}
    </div>
  );
}
