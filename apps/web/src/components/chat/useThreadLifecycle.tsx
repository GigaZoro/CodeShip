import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { t, msg } from "~/i18n";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";

import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { beginOptimisticMessage } from "./optimisticUserMessages";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import {
  isThreadWokeUnseen,
  branchMismatchKey,
  isBranchMismatchDismissedForSession,
  shouldShowBranchMismatchBanner,
  chatActionErrorMessage,
  makeThreadErrorSetter,
} from "../ChatView.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useDeadlinePassed, useNowAfter } from "../../hooks/useDeadline";
import { useThreadStall } from "../../hooks/useThreadStall";
import type { usePendingThreadRequests } from "./usePendingThreadRequests";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Subagent,
  type ScopedThreadRef,
  type ThreadId,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";
import {
  canSnooze,
  effectiveSnoozed,
  settledReasonLabel,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  type BackgroundWorkStopRequest,
  isBackgroundWorkStopPending,
  deriveThreadFooterRowModel,
} from "@t3tools/client-runtime/state/thread-execution";
import { useAcknowledgeThreadWoke, useThreadActions } from "../../hooks/useThreadActions";
import { settleAndAdvance } from "../../settleAndAdvance";
import type { ChatShortcutCommands } from "./useChatShortcuts";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useRef, useState } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useUiStateStore } from "../../uiStateStore";
import { useClientSettings } from "../../hooks/useSettings";
import { openCommandPalette } from "../../commandPaletteBus";
import { archiveThreadWithConfirm } from "../../lib/archiveThreadWithConfirm";
import { isInsideModalDialog } from "../../lib/modalDialog";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { AlarmClockIcon, CheckCircle2Icon } from "lucide-react";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { titleRegenerationToast } from "../threadTitleRegenerationToast";
import { newMessageId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "~/state/session";
import { threadEnvironment } from "../../state/threads";
import { orchestrationEnvironment } from "../../state/orchestration";
import type { SubagentStopTarget } from "@t3tools/client-runtime/state/subagentRuntime";
import { vcsEnvironment } from "../../state/vcs";
import { useChildThreadInputs, readThreadShell, waitForThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { useBackgroundWorkDetails } from "./BackgroundWorkDetails";
import { ThreadStatusLine } from "./ThreadStatusLine";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  threadTriagePermitted,
  useOrchestrationCommand,
} from "../../state/use-orchestration-command";
import {
  backgroundWorkNowItem,
  stalledNowItem,
  childInputNowItem,
  goalNowItem,
  runStopNowItem,
  undeliveredResultsNowItem,
} from "./ThreadActivityBanners";
import { useForceStopThread } from "./useForceStopThread";
import { useAtomValue } from "@effect/atom-react";
import type { RunStopPresentation } from "@t3tools/client-runtime/state/thread-execution";
import { Atom } from "effect/reactivity";
import { environmentThreadDetails } from "../../state/threads";
import { type SideThreadOpenIntent, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";
import type { useLocalDispatchState } from "./useLocalDispatchState";

const RELATED_THREAD_SHELL_WAIT_MS = 1_000;

function actionErrorMessage(error: unknown): string {
  return errorDisplayMessage(error, t) ?? chatActionErrorMessage(error, t);
}
const NO_RUN_STOP_ATOM = Atom.make<RunStopPresentation | null>(null).pipe(
  Atom.withLabel("web-thread-run-stop:empty"),
);

type PendingThreadRequests = ReturnType<typeof usePendingThreadRequests>;
type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;

interface ThreadLifecycleInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly canOperateThread: boolean;
  readonly clientSettingsHydrated: boolean;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadId: ThreadId | null;
  readonly activeThreadRef: ScopedThreadRef | null;
  /** Null until the thread's detail may load; see resolveThreadDetailRef. */
  readonly threadDetailRef: ScopedThreadRef | null;
  readonly activeThreadKey: string | null;
  readonly activeThreadShell: EnvironmentThreadShell | null;
  /** The usage-limit recovery banner shows this snooze and its Wake now. */
  readonly limitRecoveryHoldsSnooze: boolean;
  readonly activeLatestRun: EnvironmentThreadShell["latestRun"];
  readonly activeProjectCwd: string | null;
  readonly serverConfig: EnvironmentServerConfig | null;
  readonly runtimeMode: RuntimeMode;
  readonly isWorking: boolean;
  /** Also true while the server prepares, starts, or queues a run this client did not send. */
  readonly runIsLive: boolean;
  readonly pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly slottedApprovalChildKeys?: ReadonlySet<string> | undefined;
  readonly undeliveredResults?: Parameters<typeof undeliveredResultsNowItem>[0]["summary"];
  readonly turnItems: ThreadStructure["turnItems"];
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly activePendingApproval: PendingThreadRequests["activePendingApproval"];
  readonly activePendingUserInput: PendingThreadRequests["activePendingUserInput"];
  readonly localCheckoutBranchMismatch: {
    readonly threadBranch: string;
    readonly currentBranch: string;
  } | null;
  readonly gitStatusQuery: { readonly refresh: () => void };
  readonly nowMinute: string;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly sendInFlightRef: { current: boolean };
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly clearUsageLimitsFor: (threadKey: string) => void;
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
  readonly scrollToEnd: (animated?: boolean) => void;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
}

/**
 * Thread state the chat shows and changes outside a normal send: snooze and settle with
 * their status line, the local checkout's branch, background work, child-thread and goal
 * banners, opening related threads, and standalone slash commands.
 */
export function useThreadLifecycle(input: ThreadLifecycleInput) {
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    canOperateThread,
    clientSettingsHydrated,
    activeThread,
    activeThreadId,
    activeThreadRef,
    threadDetailRef,
    activeThreadKey,
    activeThreadShell,
    activeLatestRun,
    limitRecoveryHoldsSnooze,
    activeProjectCwd,
    serverConfig,
    runtimeMode,
    isWorking,
    runIsLive,
    pendingBackgroundTasks,
    turnItems,
    subagents,
    activePendingApproval,
    activePendingUserInput,
    localCheckoutBranchMismatch,
    gitStatusQuery,
    nowMinute,
    composerRef,
    composerDraftTarget,
    sendInFlightRef,
    setThreadError,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    scrollToEnd,
    persistThreadSettingsForNextTurn,
  } = input;

  const navigate = useNavigate();
  const router = useRouter();
  const { settleThread, pinThread, confirmAndUnpinThread, archiveThread } = useThreadActions();
  const confirmThreadArchive = useClientSettings((settings) => settings.confirmThreadArchive);
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const canTriageThread = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const switchGitRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });

  const serverConfigLoaded = serverConfig !== null;
  const activeThreadPinned = serverConfigLoaded && activeThreadShell?.pinnedAt != null;
  // A clock read in render would stay frozen in the compiler's cache, so the
  // snooze checks read a snapshot that moves when the wake time changes or passes.
  const snoozeClock = new Date(
    useNowAfter(Date.parse(activeThreadShell?.snoozedUntil ?? "") || null),
  ).toISOString();
  const activeThreadSnoozed =
    activeThreadShell !== null &&
    serverConfigLoaded &&
    effectiveSnoozed(activeThreadShell, { now: snoozeClock });
  const activeThreadWokeAt =
    activeThreadShell !== null && serverConfigLoaded
      ? threadWokeAt(activeThreadShell, { now: snoozeClock })
      : null;
  const acknowledgeThreadWoke = useAcknowledgeThreadWoke();
  const acknowledgeActiveThreadWoke = () => {
    if (activeThreadRef === null || activeThreadWokeAt === null) return;
    acknowledgeThreadWoke(activeThreadRef, activeThreadWokeAt);
  };
  const acknowledgeActiveThreadWokeStable = useStableCallback(acknowledgeActiveThreadWoke);
  const activeThreadLocalVisitedAt = useUiStateStore((store) =>
    activeThreadKey === null ? undefined : store.threadLastVisitedAtById[activeThreadKey],
  );
  const activeThreadLastVisitedAt = resolveThreadLastVisitedAt(
    activeThreadShell?.lastVisitedAt,
    activeThreadLocalVisitedAt,
  );
  const activeThreadWokeVisible = isThreadWokeUnseen({
    wokeAt: activeThreadWokeAt,
    settled: activeThreadShell?.settledOverride === "settled",
    lastVisitedAt: activeThreadLastVisitedAt,
    latestRunCompletedAt: activeLatestRun?.completedAt ?? null,
  });
  const activeThreadSettled =
    serverConfigLoaded && activeThreadShell?.settledOverride === "settled";
  const unsettleThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsettle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const [unsettlingThreadKey, setUnsettlingThreadKey] = useState<string | null>(null);
  const isUnsettling = unsettlingThreadKey !== null && unsettlingThreadKey === activeThreadKey;
  const handleUnsettleActiveThread = async () => {
    if (!activeThreadRef || !threadTriagePermitted(activeThreadRef.environmentId)) return;
    const threadKey = scopedThreadKey(activeThreadRef);
    setUnsettlingThreadKey(threadKey);
    // Commands settle into a result, so this always runs.
    const result = await unsettleThreadMutation({
      environmentId: activeThreadRef.environmentId,
      input: { threadId: activeThreadRef.threadId, reason: "user" },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t(msg("Failed to un-settle thread")),
          description: thrownErrorMessage(error, t) ?? t(msg("An error occurred.")),
        }),
      );
    }
    setUnsettlingThreadKey((current) => (current === threadKey ? null : current));
  };
  const handleUnsettleActiveThreadStable = useStableCallback(handleUnsettleActiveThread);
  const unsnoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsnooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const [unsnoozingThreadKey, setUnsnoozingThreadKey] = useState<string | null>(null);
  const isUnsnoozing = unsnoozingThreadKey !== null && unsnoozingThreadKey === activeThreadKey;
  const handleUnsnoozeActiveThread = async () => {
    if (!activeThreadRef || !threadTriagePermitted(activeThreadRef.environmentId)) return;
    const threadKey = scopedThreadKey(activeThreadRef);
    setUnsnoozingThreadKey(threadKey);
    // Commands settle into a result, so this always runs.
    const recovery = activeThreadShell?.limitRecovery;
    const recoveryOwnsSnooze =
      recovery?.snooze === true &&
      recovery.runId === activeThreadShell?.latestRun?.runId &&
      activeThreadShell?.snoozedUntil != null &&
      Date.parse(activeThreadShell.snoozedUntil) === Date.parse(recovery.resetAt);
    const result = recoveryOwnsSnooze
      ? await updateThreadMetadata({
          environmentId: activeThreadRef.environmentId,
          input: {
            threadId: activeThreadRef.threadId,
            limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, snooze: false },
          },
        })
      : await unsnoozeThreadMutation({
          environmentId: activeThreadRef.environmentId,
          input: { threadId: activeThreadRef.threadId, reason: "user" },
        });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t(msg("Failed to wake thread")),
          description: thrownErrorMessage(error, t) ?? t(msg("An error occurred.")),
        }),
      );
    }
    setUnsnoozingThreadKey((current) => (current === threadKey ? null : current));
  };
  const handleUnsnoozeActiveThreadStable = useStableCallback(handleUnsnoozeActiveThread);
  const [restoringBranchThreadKeys, setRestoringBranchThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const isRestoringThreadBranch =
    activeThreadKey !== null && restoringBranchThreadKeys.has(activeThreadKey);
  const [revealedBranchMismatchKey, setRevealedBranchMismatchKey] = useState<string | null>(null);
  const [, setBranchMismatchDismissTick] = useState(0);
  const composerHasDraftContent = useComposerDraftStore((store) =>
    composerDraftHasUserContent(store.getComposerDraft(composerDraftTarget)),
  );
  const activeBranchMismatchKey = branchMismatchKey(
    activeThread?.id ?? null,
    localCheckoutBranchMismatch,
  );
  const showBranchMismatchBanner = shouldShowBranchMismatchBanner({
    hasMismatch: localCheckoutBranchMismatch !== null,
    isDismissed: isBranchMismatchDismissedForSession(activeBranchMismatchKey),
    composerHasContent: composerHasDraftContent,
    wasShownForCurrentMismatch:
      revealedBranchMismatchKey !== null && revealedBranchMismatchKey === activeBranchMismatchKey,
  });
  const nextRevealedBranchMismatchKey = showBranchMismatchBanner
    ? activeBranchMismatchKey
    : revealedBranchMismatchKey !== activeBranchMismatchKey
      ? null
      : revealedBranchMismatchKey;
  if (nextRevealedBranchMismatchKey !== revealedBranchMismatchKey) {
    setRevealedBranchMismatchKey(nextRevealedBranchMismatchKey);
  }
  const handleSwitchCheckoutToThread = async () => {
    if (!canWriteSourceControl) return;
    if (
      !activeProjectCwd ||
      !activeThread ||
      !localCheckoutBranchMismatch ||
      isRestoringThreadBranch
    ) {
      return;
    }
    const threadKey = scopedThreadKey(scopeThreadRef(environmentId, activeThread.id));
    const finishRestore = () =>
      setRestoringBranchThreadKeys((current) => {
        const next = new Set(current);
        next.delete(threadKey);
        return next;
      });
    setRestoringBranchThreadKeys((current) => new Set(current).add(threadKey));
    const checkoutResult = await switchGitRef({
      environmentId,
      input: {
        cwd: activeProjectCwd,
        refName: localCheckoutBranchMismatch.threadBranch,
      },
    });
    if (checkoutResult._tag === "Failure") {
      finishRestore();
      if (!isAtomCommandInterrupted(checkoutResult)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t(msg("Failed to switch checkout")),
            description: actionErrorMessage(squashAtomCommandFailure(checkoutResult)),
          }),
        );
      }
      return;
    }

    if (!readEnvironmentScope(environmentId, AuthSourceControlWriteScope)) {
      finishRestore();
      return;
    }
    const nextBranch = checkoutResult.value.refName ?? localCheckoutBranchMismatch.threadBranch;
    if (nextBranch !== activeThread.branch) {
      const updateResult = await updateThreadMetadata({
        environmentId,
        input: { threadId: activeThread.id, branch: nextBranch, worktreePath: null },
      });
      if (updateResult._tag === "Failure") {
        finishRestore();
        if (!isAtomCommandInterrupted(updateResult)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: t(msg("Checkout switched, but the thread could not be updated")),
              description: actionErrorMessage(squashAtomCommandFailure(updateResult)),
            }),
          );
        }
        gitStatusQuery.refresh();
        return;
      }
    }
    gitStatusQuery.refresh();
    finishRestore();
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      window.requestAnimationFrame(() => {
        if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      });
    }
  };
  const handleSwitchCheckoutToThreadStable = useStableCallback(() => {
    void handleSwitchCheckoutToThread();
  });
  const activeBackgroundTasks = activeThread ? pendingBackgroundTasks : [];
  const [backgroundWorkStops, setBackgroundWorkStops] = useState<
    Record<string, BackgroundWorkStopRequest | undefined>
  >({});
  const backgroundWorkStop = backgroundWorkStops[`${environmentId}:${activeThreadId}`] ?? null;
  const isStoppingBackgroundWork = isBackgroundWorkStopPending(
    backgroundWorkStop,
    `${environmentId}:${activeThreadId}`,
    pendingBackgroundTasks,
    useDeadlinePassed(backgroundWorkStop?.retryAt ?? null),
  );
  const handleStopBackgroundWork = async () => {
    if (
      runIsLive ||
      isStoppingBackgroundWork ||
      !activeThread ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const request: BackgroundWorkStopRequest = {
      threadKey: `${environmentId}:${activeThread.id}`,
      taskIds: pendingBackgroundTasks.map((task) => task.taskId),
      retryAt: null,
    };
    setBackgroundWorkStops((current) => ({ ...current, [request.threadKey]: request }));
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    setBackgroundWorkStops((current) =>
      current[request.threadKey] !== request
        ? current
        : {
            ...current,
            [request.threadKey]:
              result._tag === "Failure"
                ? undefined
                : { ...request, retryAt: Date.now() + BACKGROUND_WORK_STOP_RETRY_AFTER_MS },
          },
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          thrownErrorMessage(error, t) ?? t(msg("Failed to stop background work.")),
        );
      }
    }
  };
  const handleStopBackgroundWorkStable = useStableCallback(handleStopBackgroundWork);
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow, {
    reportFailure: false,
  });
  // By thread: the chat view stays mounted across threads, so one thread's Stop must not block another's.
  const [stoppingTaskIds, setStoppingTaskIds] = useState<Record<string, string | undefined>>({});
  const stoppingTaskId = stoppingTaskIds[`${environmentId}:${activeThreadId}`] ?? null;
  const handleStopBackgroundTask = async (taskId: string, target: SubagentStopTarget) => {
    const threadKey = `${environmentId}:${activeThreadId}`;
    if (
      runIsLive ||
      stoppingTaskIds[threadKey] !== undefined ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setStoppingTaskIds((current) => ({ ...current, [threadKey]: taskId }));
    const result =
      target.kind === "workflow"
        ? await stopWorkflow({ environmentId, input: target.input })
        : await interruptThreadTurn({ environmentId, input: target.input });
    setStoppingTaskIds((current) =>
      current[threadKey] === taskId ? { ...current, [threadKey]: undefined } : current,
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          target.kind === "workflow" ? t("Could not stop workflow") : t("Could not stop subagent"),
        data: { source: "user-action" },
      });
    }
  };
  const handleStopBackgroundTaskStable = useStableCallback(
    (taskId: string, target: SubagentStopTarget) => void handleStopBackgroundTask(taskId, target),
  );
  const openRelatedThreadGenerationRef = useRef(0);
  // A task delegated to a linked environment opens there; the default is this thread's own.
  // `intent` comes from the rows that open a subagent, and says the thread is one.
  const onOpenRelatedThread = async (
    threadId: ThreadId,
    threadEnvironmentId: EnvironmentId = environmentId,
    intent?: SideThreadOpenIntent,
  ) => {
    const generation = ++openRelatedThreadGenerationRef.current;
    const threadRef = scopeThreadRef(threadEnvironmentId, threadId);
    const isEnvironmentLive = () =>
      appAtomRegistry.get(environmentShell.stateValueAtom(threadEnvironmentId)).status === "live";
    // The shell can leave idle subagent children out, so absence is not deletion there: the
    // route decides from the thread's own detail.
    const shellOmitsChildren =
      appAtomRegistry.get(serverEnvironment.configValueAtom(threadEnvironmentId))
        ?.shellThreadFamilies === true;
    // A just-launched child can reach this timeline before its shell syncs.
    if (!shellOmitsChildren && isEnvironmentLive() && readThreadShell(threadRef) === null) {
      const location = router.latestLocation;
      await waitForThreadShell(threadRef, RELATED_THREAD_SHELL_WAIT_MS);
      if (
        generation !== openRelatedThreadGenerationRef.current ||
        currentRouteThreadKeyRef.current !== routeThreadKey ||
        router.latestLocation !== location
      ) {
        return;
      }
    }
    const shell = readThreadShell(threadRef);
    if (shell === null ? !shellOmitsChildren && isEnvironmentLive() : shell.deletedAt != null) {
      toastManager.add({ type: "info", title: t(msg("This thread is no longer available")) });
      return;
    }
    // A subagent or side chat opens beside this thread or in its place; its own parent, like any
    // other thread, only in its place.
    if (
      (intent !== undefined || sideThreadKindOf(shell) !== null) &&
      activeThread?.lineage.parentThreadId !== threadId
    ) {
      openSideThread({
        threadRef,
        panelRef: activeThreadRef,
        intent: intent ?? "primary",
        navigate: (ref) =>
          void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
      });
      return;
    }
    const routeRef = resolveThreadOpenRoute(threadRef, shell);
    if (scopedThreadKey(routeRef) === routeThreadKey) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(routeRef),
    });
  };
  const onOpenRelatedThreadStable = useStableCallback(onOpenRelatedThread);
  const childThreadInputs = useChildThreadInputs(activeThreadRef);
  const footer = activeThread
    ? deriveThreadFooterRowModel(
        {
          environmentId,
          threadId: activeThread.id,
          tasks: activeBackgroundTasks,
          turnItems,
          subagents,
          runIsLive,
          childThreadInputs,
          slottedApprovalChildKeys: input.slottedApprovalChildKeys,
        },
        t,
      )
    : null;
  const childInputProps = {
    parentAwaitingUser: Boolean(
      activePendingApproval || activePendingUserInput || activeThreadShell?.hasPendingUserInput,
    ),
    onOpenThread: onOpenRelatedThreadStable,
    childThreadInputs,
  };
  // Scroll-to-end still needs to report a child whose approval is already in the footer.
  const childInputNow = childInputNowItem(childInputProps, t);
  const footerChildInput =
    footer && footer.childThreadInputs !== childThreadInputs
      ? childInputNowItem({ ...childInputProps, childThreadInputs: footer.childThreadInputs }, t)
      : childInputNow;

  const sendStandaloneCommand = async (text: string, failureMessage: string) => {
    if (!activeThread || !clientSettingsHydrated || sendInFlightRef.current) return;
    const context = composerRef.current?.getSendContext();
    if (!context?.providerAvailable) return;

    const threadId = activeThread.id;
    const messageId = newMessageId();
    const createdAt = new Date().toISOString();
    sendInFlightRef.current = true;
    beginLocalDispatch();
    setThreadError(threadId, null);
    const pendingMessage = beginOptimisticMessage(routeThreadKey, {
      id: messageId,
      role: "user",
      text,
      runId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    });
    scrollToEnd();
    // Commands settle into a result, so this always runs.
    const settingsResult = await persistThreadSettingsForNextTurn({
      threadId,
      createdAt,
      ...(localCheckoutBranchMismatch ? { branch: localCheckoutBranchMismatch.currentBranch } : {}),
      runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
    });
    const result =
      settingsResult._tag === "Failure"
        ? settingsResult
        : await startThreadTurn({
            environmentId,
            input: {
              threadId,
              message: { messageId, role: "user", text, attachments: [] },
              modelSelection: context.selectedModelSelection,
              runtimeMode,
              interactionMode: DEFAULT_INTERACTION_MODE,
              createdAt,
            },
          });
    if (result._tag === "Failure" && !pendingMessage.acknowledgedAfterFailure()) {
      pendingMessage.discard();
      if (currentRouteThreadKeyRef.current === routeThreadKey) resetLocalDispatch();
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(threadId, thrownErrorMessage(error, t) ?? failureMessage);
      }
    } else {
      clearUsageLimitsFor(routeThreadKey);
    }
    sendInFlightRef.current = false;
  };
  const sendStandaloneCommandStable = useStableCallback(sendStandaloneCommand);
  const activeGoal = activeThreadShell?.goal ?? null;
  const goalNow =
    activeThread && activeGoal !== null
      ? goalNowItem(
          {
            threadId: activeThread.id,
            goal: activeGoal,
            isWorking,
            onSendCommand: sendStandaloneCommandStable,
          },
          t,
        )
      : null;

  const forceStop = useForceStopThread(environmentId);
  const anyRunStop = useAtomValue(
    threadDetailRef ? environmentThreadDetails.runStopAtom(threadDetailRef) : NO_RUN_STOP_ATOM,
  );
  // A background Stop matters only while that work is still pending.
  const runStop = anyRunStop?.background && activeBackgroundTasks.length === 0 ? null : anyRunStop;
  const runStopNow =
    activeThread && runStop !== null
      ? runStopNowItem({
          environmentId,
          threadId: activeThread.id,
          stop: runStop,
          canForceStop: forceStop.canForceStop,
          forceStopping: forceStop.stoppingThreadId === activeThread.id,
          onForceStop: () => void forceStop.forceStopThread(activeThread.id, runStop.runId),
        })
      : null;
  const { backgroundWorkDetails, detailsTrigger, showDetails } = useBackgroundWorkDetails({
    environmentId,
    ownerKey: routeThreadKey,
    background: footer?.background ?? null,
    runIsLive,
    onOpenThread: onOpenRelatedThreadStable,
  });
  const backgroundWorkNow =
    activeThread && footer
      ? backgroundWorkNowItem({
          environmentId,
          threadId: activeThread.id,
          presentation: footer.background,
          detailsTrigger,
          showDetails,
          // Interrupt stops the active run first, not this work; the composer owns that Stop.
          stopDisabled: runIsLive || !canOperateThread || isStoppingBackgroundWork,
          stopping: isStoppingBackgroundWork,
          onStop: handleStopBackgroundWorkStable,
          stoppingTaskId,
          onStopTask: handleStopBackgroundTaskStable,
          onOpenThread: onOpenRelatedThreadStable,
        })
      : null;
  const undeliveredWorkNow = activeThread
    ? undeliveredResultsNowItem(
        {
          threadId: activeThread.id,
          summary: input.undeliveredResults,
          onOpenThread: onOpenRelatedThreadStable,
        },
        t,
      )
    : null;
  const stall = useThreadStall(activeThreadShell);
  const stalledNow =
    activeThread && stall
      ? stalledNowItem({ environmentId, threadId: activeThread.id, lastEventAt: stall.lastEventAt })
      : null;
  const snoozedUntil = activeThreadShell?.snoozedUntil ?? null;
  const settledAt = activeThreadShell?.settledAt ?? null;
  const settledReason = settledReasonLabel(activeThreadShell?.settledReason);
  // Same rounding as the sidebar's snoozed shelf, so both read the same hour.
  const snoozeNow = `${nowMinute}:00.000Z`;
  const nowMs = Date.parse(snoozeNow);
  const snoozeWake =
    snoozedUntil && Date.parse(snoozedUntil) > nowMs
      ? snoozeWakeLabel(snoozedUntil, { now: snoozeNow }, t)
      : null;
  const threadStatusLine = activeThreadSnoozed ? (
    limitRecoveryHoldsSnooze ? null : (
      <ThreadStatusLine
        icon={<AlarmClockIcon />}
        label={snoozeWake ? t("Snoozed, {time} left", { time: snoozeWake }) : t("Snoozed")}
        actionLabel={isUnsnoozing ? t("Waking...") : t("Wake now")}
        actionDisabled={!canTriageThread || isUnsnoozing}
        onAction={() => void handleUnsnoozeActiveThreadStable()}
      />
    )
  ) : activeThreadSettled ? (
    <ThreadStatusLine
      icon={<CheckCircle2Icon />}
      label={
        settledAt === null
          ? (settledReason ?? t("Settled"))
          : settledReason === null
            ? t("Settled {time}", { time: formatRelativeTimeLabel(settledAt, nowMs, t) })
            : t("{reason} · {time}", {
                reason: settledReason,
                time: formatRelativeTimeLabel(settledAt, nowMs, t),
              })
      }
      actionLabel={isUnsettling ? t("Un-settling...") : t("Un-settle")}
      actionDisabled={!canOperateThread || isUnsettling}
      onAction={() => void handleUnsettleActiveThreadStable()}
    />
  ) : activeThreadWokeVisible ? (
    <ThreadStatusLine
      icon={<AlarmClockIcon />}
      label={t("Woke from snooze")}
      actionLabel={t("Dismiss")}
      onAction={acknowledgeActiveThreadWokeStable}
    />
  ) : null;
  const toastThreadActionFailure =
    (title: string) => (result: AtomCommandResult<unknown, unknown>) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: thrownErrorMessage(error, t) ?? t(msg("An error occurred.")),
        }),
      );
    };
  const toggleActiveThreadPin = () => {
    if (!activeThreadRef) return;
    void (
      activeThreadPinned ? confirmAndUnpinThread(activeThreadRef) : pinThread(activeThreadRef)
    ).then(
      toastThreadActionFailure(
        activeThreadPinned ? t("Failed to unpin thread") : t("Failed to pin thread"),
      ),
    );
  };
  function openThreadPreferenceChoices(
    event: KeyboardEvent,
    preference: "notifications" | "color",
  ) {
    if (isInsideModalDialog(event.target) || !activeThreadShell) return false;
    const { environmentId } = activeThreadShell;
    const capabilities = appAtomRegistry.get(
      serverEnvironment.threadPreferenceCapabilitiesAtom(environmentId),
    );
    if (
      preference === "notifications"
        ? !capabilities.threadNotificationLevel
        : !capabilities.threadColor
    )
      return false;
    if (!appAtomRegistry.get(threadEnvironment.setPreferences.permissionAtom(environmentId)))
      return false;
    openCommandPalette({
      query: `>${preference}`,
      choicesOf: preference === "notifications" ? "thread.notifications" : "thread.color",
    });
  }

  const shortcuts = {
    "thread.settle": () => {
      if (!threadTriagePermitted(environmentId)) return false;
      if (!activeThreadShell || !activeThreadRef || !serverConfigLoaded) return;
      if (activeThreadSettled) {
        void handleUnsettleActiveThread();
        return;
      }
      if (settleAndAdvance(activeThreadRef)) return;
      void settleThread(activeThreadRef).then(
        toastThreadActionFailure(t(msg("Failed to settle thread"))),
      );
    },
    "thread.pin": ({ event }) => {
      // An open project list pins its highlighted project with this key instead.
      if (
        event.target instanceof Element &&
        event.target.closest('[role="combobox"][aria-expanded="true"]') !== null
      ) {
        return false;
      }
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
      if (!activeThreadShell || !activeThreadRef || !serverConfigLoaded) return;
      toggleActiveThreadPin();
    },
    // The snooze presets live in the palette, so the shortcut opens it on them.
    "thread.snooze": ({ event }) => {
      if (isInsideModalDialog(event.target)) return false;
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
      if (!activeThreadShell || !serverConfigLoaded || activeThreadSnoozed) return false;
      if (!canSnooze(activeThreadShell, { now: new Date().toISOString() })) return false;
      openCommandPalette({ query: ">Snooze", choicesOf: "thread.snooze" });
    },
    "thread.notifications": ({ event }) => openThreadPreferenceChoices(event, "notifications"),
    "thread.color": ({ event }) => openThreadPreferenceChoices(event, "color"),
    "thread.archive": ({ event }) => {
      if (isInsideModalDialog(event.target)) return false;
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
      if (!activeThreadShell || !activeThreadRef) return false;
      if (!threadRuntimeCanArchive(activeThreadShell.runtime)) return false;
      if (event.repeat) return;
      void archiveThreadWithConfirm({
        threadRef: activeThreadRef,
        title: threadDisplayTitle(activeThreadShell),
        confirm: confirmThreadArchive,
        archiveThread,
      });
    },
    "thread.regenerateTitle": () => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
      if (!activeThreadShell || !activeThreadRef || !serverConfigLoaded) return;
      if (activeThreadShell.titleRegeneration != null) return;
      void regenerateThreadTitle({
        environmentId: activeThreadRef.environmentId,
        input: { threadId: activeThreadRef.threadId },
      }).then((result) => {
        const toast = titleRegenerationToast([result]);
        if (toast) toastManager.add(toast);
      });
    },
  } satisfies ChatShortcutCommands;
  return {
    shortcuts,
    threadPin:
      activeThreadShell && activeThreadRef && serverConfigLoaded && canOperateThread
        ? { pinned: activeThreadPinned, toggle: toggleActiveThreadPin }
        : null,
    acknowledgeActiveThreadWoke,
    activeBranchMismatchKey,
    // A Stop that went unanswered needs the user; one in progress is the thread's work.
    attentionNow: runStop?.state === "unresponsive" ? runStopNow : footerChildInput,
    workNow: runStop?.state === "stopping" ? runStopNow : (backgroundWorkNow ?? stalledNow),
    undeliveredWorkNow,
    childInputNow,
    goalNow,
    handleSwitchCheckoutToThread,
    handleSwitchCheckoutToThreadStable,
    isRestoringThreadBranch,
    onOpenRelatedThread,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadStatusLine,
    backgroundWorkDetails,
  };
}
