import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ThreadListArrangement, ThreadMoveDestination } from "../threads/threadOrder";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  BULK_UNDO_NOTICE_MS,
  showThreadUndoNotice,
  type ThreadUndoClaim,
} from "./thread-undo-notice";
import {
  canSnooze,
  unmergedWorkFromStatus,
  unmergedWorkSettleConfirmation,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  type ParentDismissalAction,
  type RunningChildrenChoice,
  type RunningChildThread,
  type RunningChildrenDecision,
  type RunningChildrenWarning,
  confirmThenStop,
  decideRunningChildren,
  runningChildrenOfParents,
  stopRunningChildren,
} from "@t3tools/client-runtime/state/running-children-dismissal";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Haptics from "expo-haptics";
import { useRef } from "react";

import { withThreadDismissal } from "./thread-dismissal";
import * as Dialog from "../../components/ui/Dialog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { refreshArchivedThreadsForEnvironment } from "../archive/useArchivedThreadSnapshots";
import { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "../../state/session";
import { readRunningChildThreads } from "../../state/entities";
import { clearComposerDraft } from "../../state/use-composer-drafts";
import {
  environmentThreadShells,
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingAtom,
  threadEnvironment,
} from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { queuedThreadKeysAtom } from "../../state/use-thread-outbox";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  beginPendingThreadOrder,
  getPendingThreadOrder,
  threadDropBusyAtom,
} from "../../state/thread-order";
import {
  createPendingThreadOrder,
  planThreadListMove,
  threadDropLifecycle,
} from "../threads/threadOrder";
import { getThreadListV2OrderedSection } from "../threads/threadListV2";
import { threadCanArchive } from "./threadArchive";
import { resolveThreadTitleRename } from "../threads/thread-title-rename";
import { t, tn } from "../../lib/i18n";
import { useStableCallback } from "../../lib/useStableCallback";

function environmentConfigLoaded(environmentId: EnvironmentThreadShell["environmentId"]) {
  return appAtomRegistry.get(environmentServerConfigsAtom).has(environmentId);
}

function environmentSupportsUnmergedWork(environmentId: EnvironmentThreadShell["environmentId"]) {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .vcsUnmergedWork === true
  );
}

function environmentSupportsAutoSettleOptOut(
  environmentId: EnvironmentThreadShell["environmentId"],
) {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadAutoSettleOptOut === true
  );
}

type ThreadListAction = "archive" | "unarchive" | "delete" | "settle" | "unsettle";

function actionFailureMessage(action: ThreadListAction, cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  const display = errorDisplayMessage(error);
  if (display !== null) return display;
  switch (action) {
    case "archive":
      return t("The thread could not be archived.");
    case "unarchive":
      return t("The thread could not be unarchived.");
    case "delete":
      return t("The thread could not be deleted.");
    case "settle":
      return t("The thread could not be settled.");
    case "unsettle":
      return t("The thread could not be un-settled.");
  }
}

function selectionHaptic(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

function actionFailureTitle(action: ThreadListAction): string {
  if (action === "archive") return t("Could not archive thread");
  if (action === "unarchive") return t("Could not unarchive thread");
  if (action === "settle") return t("Could not settle thread");
  if (action === "unsettle") return t("Could not un-settle thread");
  return t("Could not delete thread");
}

/**
 * Settle, snooze and their undo queue while the environment is offline, so `triage` allows them
 * until the host has answered without the scope.
 */
function checkThreadOperationPermission(
  thread: EnvironmentThreadShell,
  title: string,
  triage = false,
): boolean {
  if (
    triage
      ? !readEnvironmentScopeDenied(thread.environmentId, AuthOrchestrationOperateScope)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)
  ) {
    return true;
  }
  Dialog.alert(title, t("This connection cannot change threads."));
  return false;
}

/**
 * The live row of a thread that a list passes to an action. A list holds its rows while an
 * environment synchronizes (`steadyNavigationThreadShellsAtom`), so its row can be older than
 * the client's data: an undo plan or a guard read from it would use replaced state.
 */
function liveThread(thread: EnvironmentThreadShell): EnvironmentThreadShell {
  return (
    appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .find((row) => row.id === thread.id && row.environmentId === thread.environmentId) ?? thread
  );
}

/** Every child chat still running under these threads, each once. */
function runningChildrenOf(threads: ReadonlyArray<EnvironmentThreadShell>) {
  return runningChildrenOfParents(
    threads.map((thread) =>
      readRunningChildThreads(scopeThreadRef(thread.environmentId, thread.id)),
    ),
  );
}

/** The chosen children each batch parent stops, each child once, under the first parent listing it. */
export function assignStopsToParents(
  stop: ReadonlyArray<RunningChildThread>,
  childrenByParent: ReadonlyMap<string, ReadonlyArray<RunningChildThread>>,
): ReadonlyMap<string, ReadonlyArray<RunningChildThread>> {
  const remaining = new Set(
    stop.map((child) => scopedThreadKey(child.environmentId, child.threadId)),
  );
  const byParent = new Map<string, ReadonlyArray<RunningChildThread>>();
  for (const [parentKey, children] of childrenByParent) {
    const own = children.filter((child) =>
      remaining.delete(scopedThreadKey(child.environmentId, child.threadId)),
    );
    if (own.length > 0) byParent.set(parentKey, own);
  }
  return byParent;
}

function chooseForRunningChildren(warning: RunningChildrenWarning) {
  return new Promise<RunningChildrenChoice>((resolve) => {
    Dialog.alert(
      warning.title,
      warning.message,
      [
        { text: warning.cancelLabel, style: "cancel", onPress: () => resolve("cancel") },
        // Not "destructive": Android draws any alert with a destructive button as a delete, with
        // a trash icon and a second filled button, so this one keeps the plain style.
        { text: warning.stopLabel, onPress: () => resolve("stop") },
        { text: warning.keepLabel, onPress: () => resolve("keep") },
      ],
      { cancelable: true, onDismiss: () => resolve("cancel") },
    );
  });
}

function useThreadActionExecutor(
  onCompleted?: (action: ThreadListAction, thread: EnvironmentThreadShell) => void,
) {
  const archiveMutation = useAtomCommand(threadEnvironment.archive, { reportFailure: false });
  const unarchiveMutation = useAtomCommand(threadEnvironment.unarchive, { reportFailure: false });
  const deleteMutation = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const settleMutation = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettleMutation = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const latestPendingActions = useRef(new Map<string, { readonly action: ThreadListAction }>());

  const executeAction = async (
    action: ThreadListAction,
    thread: EnvironmentThreadShell,
    onStarted?: () => void,
    restoreUnsettledAt?: string | null,
    onSucceeded?: (value: unknown) => void,
  ) => {
    const triage = action === "settle" || action === "unsettle";
    if (!checkThreadOperationPermission(thread, actionFailureTitle(action), triage)) return false;
    const key = scopedThreadKey(thread.environmentId, thread.id);
    // Drop only a repeat of the latest pending action; Settle → Un-settle → Settle must all send.
    if (latestPendingActions.current.get(key)?.action === action) {
      return false;
    }

    const pending = { action };
    latestPendingActions.current.set(key, pending);
    selectionHaptic();
    const succeeded = await (async () => {
      if (
        (action === "settle" || action === "unsettle") &&
        !environmentConfigLoaded(thread.environmentId)
      ) {
        Dialog.alert(
          actionFailureTitle(action),
          t(
            "This environment's server does not support settling yet. Update the server to use Settle.",
          ),
        );
        return false;
      }
      if (action === "archive" && !threadCanArchive(thread.runtime)) {
        Dialog.alert(
          actionFailureTitle(action),
          t("This thread is working. Interrupt it first, then try again."),
        );
        return false;
      }
      if (action === "unsettle") ThreadUndo.invalidate("settle", key);
      onStarted?.();
      const result = await withThreadDismissal(
        key,
        async () =>
          action === "unsettle"
            ? // reason "user" pins the thread active: auto-settle stays
              // suppressed until real activity clears the pin server-side.
              await unsettleMutation({
                environmentId: thread.environmentId,
                input: {
                  threadId: thread.id,
                  reason: "user",
                  ...(restoreUnsettledAt === undefined ? {} : { restoreUnsettledAt }),
                },
              })
            : await (
                action === "settle"
                  ? settleMutation
                  : action === "archive"
                    ? archiveMutation
                    : action === "unarchive"
                      ? unarchiveMutation
                      : deleteMutation
              )({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
        (result) => result._tag === "Success",
      );
      if (result._tag === "Failure") {
        Dialog.alert(actionFailureTitle(action), actionFailureMessage(action, result.cause));
        return false;
      }
      onSucceeded?.(result.value);
      if (action === "archive" || action === "delete") {
        for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
      }
      if (action === "archive" || action === "unarchive" || action === "delete") {
        refreshArchivedThreadsForEnvironment(thread.environmentId);
      }
      if (action === "delete") clearComposerDraft(key);
      onCompleted?.(action, thread);
      return true;
    })();
    if (latestPendingActions.current.get(key) === pending) latestPendingActions.current.delete(key);
    return succeeded;
  };

  return executeAction;
}

// Hookless use* functions skip compilation, leaving their returned handlers unstable.
function confirmThreadDeletion(
  executeAction: (action: ThreadListAction, thread: EnvironmentThreadShell) => Promise<boolean>,
  thread: EnvironmentThreadShell,
) {
  if (!checkThreadOperationPermission(thread, actionFailureTitle("delete"))) return;
  const title = t("Delete thread?");
  const message = t("“{name}” will be permanently deleted, including its terminal history.", {
    name: threadDisplayTitle(thread),
  });
  Dialog.confirm({
    title,
    message,
    confirmText: t("Delete"),
    destructive: true,
    onConfirm: () => {
      void executeAction("delete", thread);
    },
  });
}

export function useThreadListActions(): {
  readonly archiveThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly confirmDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly settleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly settleThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<void>;
  readonly snoozeThread: (thread: EnvironmentThreadShell, snoozedUntil: string) => Promise<boolean>;
  readonly unsnoozeThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly unsettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly pinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly unpinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly setThreadAutoSettle: (
    thread: EnvironmentThreadShell,
    enabled: boolean,
  ) => Promise<boolean>;
  readonly setThreadLater: (thread: EnvironmentThreadShell, later: boolean) => Promise<boolean>;
  readonly moveThread: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
    getArrangement: () => ThreadListArrangement,
  ) => Promise<boolean>;
  readonly renameThread: (thread: EnvironmentThreadShell) => void;
  readonly regenerateThreadTitle: (thread: EnvironmentThreadShell) => Promise<boolean>;
} {
  const executeAction = useThreadActionExecutor();
  const snoozeMutation = useAtomCommand(threadEnvironment.snooze, { reportFailure: false });
  const unsnoozeMutation = useAtomCommand(threadEnvironment.unsnooze, { reportFailure: false });
  const pinMutation = useAtomCommand(threadEnvironment.pin, { reportFailure: false });
  const unpinMutation = useAtomCommand(threadEnvironment.unpin, { reportFailure: false });
  const setAutoSettleMutation = useAtomCommand(threadEnvironment.setAutoSettle, {
    reportFailure: false,
  });
  const setLaterMutation = useAtomCommand(threadEnvironment.setLater, { reportFailure: false });
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const readUnmergedWork = useAtomCommand(vcsEnvironment.readUnmergedWork, {
    reportFailure: false,
  });
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const regenerateTitle = useAtomCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const snoozeInFlightThreadKeys = useRef(new Set<string>());
  const titleRegenerationInFlightThreadKeys = useRef(new Set<string>());

  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  /** Whether every child chat stopped; one alert lists the failures, none for an interrupt. */
  const stopChildren = async (children: ReadonlyArray<RunningChildThread>) => {
    const failures: string[] = [];
    const stopped = await stopRunningChildren(children, async (child) => {
      const result = await interruptTurn({
        environmentId: child.environmentId,
        input: { threadId: child.threadId },
      });
      if (result._tag === "Success") return true;
      if (isAtomCommandInterrupted(result)) return false;
      const error = Cause.squash(result.cause);
      failures.push(
        error instanceof Error && error.message.trim().length > 0
          ? `${threadDisplayTitle(child)}: ${error.message}`
          : threadDisplayTitle(child),
      );
      return false;
    });
    if (failures.length > 0) {
      Dialog.alert(
        tn(
          failures.length,
          "Could not stop {count} child chat",
          "Could not stop {count} child chats",
        ),
        failures.join("\n"),
      );
    }
    return stopped;
  };
  /**
   * Asks about running children unless a batch `decided` already, runs `checks`, then stops the
   * chosen children. False when the user cancels or a stop fails.
   */
  const confirmRunningChildren = (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    action: ParentDismissalAction,
    checks?: () => boolean | Promise<boolean>,
    decided?: RunningChildrenDecision,
  ) =>
    confirmThenStop({
      decision:
        decided ??
        decideRunningChildren({
          action,
          children: runningChildrenOf(threads),
          choose: chooseForRunningChildren,
        }),
      ...(checks === undefined ? {} : { checks }),
      stop: stopChildren,
    });
  const archiveThread = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(thread, actionFailureTitle("archive"))) return false;
    // A thread that cannot archive yet gets its own alert from the executor instead.
    if (threadCanArchive(thread.runtime)) {
      const confirmed = confirmRunningChildren([thread], "archive");
      if (confirmed !== true && !(await confirmed)) return false;
    }
    return executeAction("archive", thread);
  };
  const undoPlan = async (
    thread: EnvironmentThreadShell,
    action: "Settled" | "Snoozed" | "Unpinned",
    plan: ThreadUndo.ThreadUndoPlan,
  ) => {
    try {
      let cancelledOnDevice = false;
      await ThreadUndo.executeThreadUndo(
        plan,
        async (step) => {
          if (
            cancelledOnDevice &&
            !ThreadUndo.restoresAfterDeviceCancel(
              step,
              appAtomRegistry
                .get(environmentThreadShells.threadShellsAtom)
                .find(
                  (shell) => shell.environmentId === thread.environmentId && shell.id === thread.id,
                ),
            )
          ) {
            return true;
          }
          switch (step.action) {
            case "unsettle":
              return unsettleThread(thread, step.restoreUnsettledAt, (value) => {
                cancelledOnDevice = ThreadUndo.cancelledOnDevice(value);
              });
            case "unsnooze":
              return unsnoozeThread(thread);
            case "pin":
              return pinThread(thread, step.orderKey);
            case "reorderActive": {
              const result = await reorderActiveMutation({
                environmentId: thread.environmentId,
                input: { threadId: thread.id, orderKey: step.orderKey },
              });
              if (result._tag === "Failure") throw Cause.squash(result.cause);
              return true;
            }
            case "snooze": {
              const failureTitle =
                action === "Unpinned" ? t("Could not undo unpin") : t("Could not undo settle");
              if (!checkThreadOperationPermission(thread, failureTitle, action !== "Unpinned"))
                return false;
              const result = await snoozeMutation({
                environmentId: thread.environmentId,
                input: { threadId: thread.id, snoozedUntil: step.snoozedUntil },
              });
              if (result._tag === "Failure") {
                const error = Cause.squash(result.cause);
                Dialog.alert(
                  t("Could not restore snooze"),
                  errorDisplayMessage(error) ?? t("The thread could not be snoozed."),
                );
                return false;
              }
              return true;
            }
          }
        },
        (result) => result,
      );
    } catch (error) {
      Dialog.alert(
        t("Could not undo thread action"),
        errorDisplayMessage(error) ?? t("Try again."),
      );
    }
  };
  const offerUndo = (
    thread: EnvironmentThreadShell,
    action: "Settled" | "Snoozed" | "Unpinned",
    claim: ThreadUndoClaim,
    plan: ThreadUndo.ThreadUndoPlan,
  ) =>
    showThreadUndoNotice({
      action,
      claim,
      undo: () => undoPlan(thread, action, plan),
    });
  /** False when the user declines settling a thread whose worktree holds unmerged work. */
  const confirmUnmergedWork = async (thread: EnvironmentThreadShell, worktreePath: string) => {
    const request = { environmentId: thread.environmentId, input: { cwd: worktreePath } };
    const result = environmentSupportsUnmergedWork(thread.environmentId)
      ? await readUnmergedWork(request)
      : await refreshVcsStatus(request);
    if (result._tag !== "Success") {
      console.error("Unmerged work check failed before settling", {
        threadId: thread.id,
        worktreePath,
        error: Cause.squash(result.cause),
      });
    }
    const confirmation = unmergedWorkSettleConfirmation(
      [
        {
          title: threadDisplayTitle(thread),
          work:
            result._tag !== "Success"
              ? null
              : "pr" in result.value
                ? unmergedWorkFromStatus(result.value)
                : result.value,
        },
      ],
      1,
    );
    if (!confirmation) return true;
    return new Promise<boolean>((resolve) => {
      Dialog.confirm({
        ...confirmation,
        confirmText: t("Settle"),
        onConfirm: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
  };
  /** Settles one thread. The caller offers the undo, from the returned claim and plan. */
  const settleWithoutNotice = async (
    thread: EnvironmentThreadShell,
    batchStop?: ReadonlyArray<RunningChildThread>,
  ) => {
    if (!checkThreadOperationPermission(thread, actionFailureTitle("settle"), true)) return null;
    // Without a loaded config the executor reports that settling is unsupported, before any question.
    if (environmentConfigLoaded(thread.environmentId)) {
      const worktreePath = thread.worktreePath;
      const confirmUnmerged = () =>
        worktreePath ? confirmUnmergedWork(thread, worktreePath) : true;
      // Threads with nothing to check stay synchronous, so a quick Undo cannot overtake the settle.
      const confirmed = confirmRunningChildren(
        [thread],
        "settle",
        confirmUnmerged,
        batchStop === undefined ? undefined : { stop: batchStop },
      );
      if (confirmed !== true && !(await confirmed)) return null;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    const plan = ThreadUndo.planThreadUndo("settle", thread);
    let claim: ReturnType<typeof ThreadUndo.begin> | undefined;
    const succeeded = await executeAction("settle", thread, () => {
      ThreadUndo.invalidate("pin", key);
      ThreadUndo.invalidate("snooze", key);
      claim = ThreadUndo.begin("settle", key);
    });
    if (claim && !succeeded) claim.finish();
    return claim && succeeded ? { claim, plan } : null;
  };
  const settleThread = async (thread: EnvironmentThreadShell) => {
    const settled = await settleWithoutNotice(thread);
    if (settled) offerUndo(thread, "Settled", settled.claim, settled.plan);
    return settled !== null;
  };
  // One notice for the whole batch; each thread keeps its own claim, so a thread the user has
  // changed since stays as it is when they undo.
  const settleThreads = async (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    const settled: {
      thread: EnvironmentThreadShell;
      claim: ThreadUndoClaim;
      plan: ThreadUndo.ThreadUndoPlan;
    }[] = [];
    // One question about running children for the whole batch, about the threads it can settle.
    // Each thread stops its own after its unmerged-work question, so declining one keeps them.
    const childrenByParent = new Map(
      threads
        .filter(
          (thread) =>
            readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) &&
            environmentConfigLoaded(thread.environmentId),
        )
        .map((thread) => [
          scopedThreadKey(thread.environmentId, thread.id),
          readRunningChildThreads(scopeThreadRef(thread.environmentId, thread.id)),
        ]),
    );
    const decision = decideRunningChildren({
      action: "settle",
      children: runningChildrenOfParents(childrenByParent.values()),
      choose: chooseForRunningChildren,
    });
    const chosen = decision instanceof Promise ? await decision : decision;
    if (chosen === null) return;
    const stopByParent = assignStopsToParents(chosen.stop, childrenByParent);
    for (const thread of threads) {
      const result = await settleWithoutNotice(
        thread,
        stopByParent.get(scopedThreadKey(thread.environmentId, thread.id)) ?? [],
      );
      if (result) settled.push({ thread, ...result });
    }
    if (settled.length === 0) return;
    if (settled.length === 1) {
      const [only] = settled;
      if (only) offerUndo(only.thread, "Settled", only.claim, only.plan);
      return;
    }
    let stillSettled = settled;
    showThreadUndoNotice({
      action: "Settled",
      count: settled.length,
      durationMs: BULK_UNDO_NOTICE_MS,
      claim: {
        // The notice finishes the claims before it runs undo, so the threads still unchanged
        // are remembered at each check.
        isCurrent: () => {
          stillSettled = settled.filter(({ claim }) => claim.isCurrent());
          return stillSettled.length > 0;
        },
        finish: () => {
          for (const { claim } of settled) claim.finish();
        },
      },
      undo: async () => {
        for (const { thread, plan } of stillSettled) await undoPlan(thread, "Settled", plan);
      },
    });
  };
  const snoozeThread = async (thread: EnvironmentThreadShell, snoozedUntil: string) => {
    if (!checkThreadOperationPermission(thread, t("Could not snooze thread"), true)) {
      return false;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (snoozeInFlightThreadKeys.current.has(key)) {
      return false;
    }
    snoozeInFlightThreadKeys.current.add(key);
    const succeeded = await (async () => {
      if (!environmentConfigLoaded(thread.environmentId)) {
        Dialog.alert(
          t("Could not snooze thread"),
          t(
            "This environment's server does not support snoozing yet. Update the server to use Snooze.",
          ),
        );
        return false;
      }
      if (!canSnooze(thread, { now: new Date().toISOString() })) {
        Dialog.alert(
          t("Could not snooze thread"),
          thread.hasPendingApprovals || thread.pendingSubagentRequest != null
            ? t("This thread is waiting on you. Respond to the pending request before snoozing it.")
            : t("This thread is still starting a turn. Try again once it's running."),
        );
        return false;
      }

      selectionHaptic();
      const claim = ThreadUndo.begin("snooze", key);
      const result = await withThreadDismissal(
        key,
        () =>
          snoozeMutation({
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              snoozedUntil,
            },
          }),
        (result) => result._tag === "Success",
      );
      if (result._tag === "Failure") {
        claim.finish();
        const error = Cause.squash(result.cause);
        Dialog.alert(
          t("Could not snooze thread"),
          errorDisplayMessage(error) ?? t("The thread could not be snoozed."),
        );
        return false;
      }
      offerUndo(thread, "Snoozed", claim, ThreadUndo.planThreadUndo("snooze"));
      return true;
    })();
    snoozeInFlightThreadKeys.current.delete(key);
    return succeeded;
  };
  const unsnoozeThread = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(thread, t("Could not wake thread"), true)) {
      return false;
    }
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (snoozeInFlightThreadKeys.current.has(key)) {
      return false;
    }
    snoozeInFlightThreadKeys.current.add(key);
    const succeeded = await (async () => {
      if (!environmentConfigLoaded(thread.environmentId)) {
        Dialog.alert(
          t("Could not wake thread"),
          t(
            "This environment's server does not support snoozing yet. Update the server to wake this thread.",
          ),
        );
        return false;
      }

      selectionHaptic();
      ThreadUndo.invalidate("snooze", key);
      const result = await withThreadDismissal(
        key,
        () =>
          unsnoozeMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, reason: "user" },
          }),
        (result) => result._tag === "Success",
      );
      if (result._tag === "Failure") {
        const error = Cause.squash(result.cause);
        Dialog.alert(
          t("Could not wake thread"),
          errorDisplayMessage(error) ?? t("The thread could not be woken."),
        );
        return false;
      }
      return true;
    })();
    snoozeInFlightThreadKeys.current.delete(key);
    return succeeded;
  };
  const unsettleThread = async (
    thread: EnvironmentThreadShell,
    restoreUnsettledAt?: string | null,
    onSucceeded?: (value: unknown) => void,
  ) =>
    (await executeAction("unsettle", thread, undefined, restoreUnsettledAt, onSucceeded)) === true;
  const pinThread = async (thread: EnvironmentThreadShell, restoreOrderKey?: string) => {
    if (!checkThreadOperationPermission(thread, t("Could not pin thread"))) return false;
    if (!environmentConfigLoaded(thread.environmentId)) {
      Dialog.alert(
        t("Could not pin thread"),
        t("This environment's server does not support pinning yet. Update the server to use Pin."),
      );
      return false;
    }
    selectionHaptic();
    const shells = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
    let firstKey: string | null = null;
    for (const shell of shells) {
      if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
      if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
    }
    const orderKey = restoreOrderKey ?? pinOrderKeyBetween(null, firstKey) ?? undefined;
    ThreadUndo.invalidate("pin", scopedThreadKey(thread.environmentId, thread.id));
    // Pinning clears snooze, so older Settled or Snoozed undos would fight this pin.
    ThreadUndo.invalidate("settle", scopedThreadKey(thread.environmentId, thread.id));
    ThreadUndo.invalidate("snooze", scopedThreadKey(thread.environmentId, thread.id));
    const result = await withThreadDismissal(
      scopedThreadKey(thread.environmentId, thread.id),
      () =>
        pinMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, ...(orderKey !== undefined ? { orderKey } : {}) },
        }),
      (result) => result._tag === "Success",
    );
    if (result._tag === "Failure") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        t("Could not pin thread"),
        errorDisplayMessage(error) ?? t("The thread could not be pinned."),
      );
      return false;
    }
    return true;
  };
  const unpinThread = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(thread, t("Could not unpin thread"))) return false;
    if (!environmentConfigLoaded(thread.environmentId)) {
      Dialog.alert(
        t("Could not unpin thread"),
        t("This environment's server does not support pinning yet. Update the server to use Pin."),
      );
      return false;
    }
    selectionHaptic();
    const plan = ThreadUndo.planThreadUndo("unpin", thread);
    const claim = ThreadUndo.begin("pin", scopedThreadKey(thread.environmentId, thread.id));
    const result = await withThreadDismissal(
      scopedThreadKey(thread.environmentId, thread.id),
      () =>
        unpinMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        }),
      (result) => result._tag === "Success",
    );
    if (result._tag === "Failure") {
      claim.finish();
      const error = Cause.squash(result.cause);
      Dialog.alert(
        t("Could not unpin thread"),
        errorDisplayMessage(error) ?? t("The thread could not be unpinned."),
      );
      return false;
    }
    offerUndo(thread, "Unpinned", claim, plan);
    return true;
  };
  const setThreadAutoSettle = async (thread: EnvironmentThreadShell, enabled: boolean) => {
    if (!environmentSupportsAutoSettleOptOut(thread.environmentId)) {
      Dialog.alert(
        t("Could not update auto-settle"),
        t(
          "This environment's server does not support turning auto-settle off per thread yet. Update the server to use it.",
        ),
      );
      return false;
    }
    selectionHaptic();
    const result = await setAutoSettleMutation({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, enabled },
    });
    if (result._tag === "Failure") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        t("Could not update auto-settle"),
        errorDisplayMessage(error) ?? t("The auto-settle setting could not be changed."),
      );
      return false;
    }
    return true;
  };
  const setThreadLater = async (thread: EnvironmentThreadShell, later: boolean) => {
    selectionHaptic();
    const result = await setLaterMutation({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, later },
    });
    if (result._tag === "Failure") {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        t("Could not update Needs you"),
        errorDisplayMessage(error) ?? t("The thread could not be moved."),
      );
      return false;
    }
    return true;
  };
  const regenerateThreadTitle = async (thread: EnvironmentThreadShell) => {
    if (!checkThreadOperationPermission(thread, t("Could not regenerate title"))) return false;
    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (thread.titleRegeneration != null || titleRegenerationInFlightThreadKeys.current.has(key)) {
      return false;
    }
    if (!environmentConfigLoaded(thread.environmentId)) {
      Dialog.alert(
        t("Could not regenerate title"),
        t(
          "This environment's server does not support title regeneration yet. Update the server to regenerate thread titles.",
        ),
      );
      return false;
    }

    titleRegenerationInFlightThreadKeys.current.add(key);
    selectionHaptic();
    const succeeded = await (async () => {
      const result = await regenerateTitle({
        environmentId: thread.environmentId,
        input: { threadId: thread.id },
      });
      if (result._tag === "Failure") {
        const error = Cause.squash(result.cause);
        Dialog.alert(
          t("Could not regenerate title"),
          errorDisplayMessage(error) ?? t("The thread title could not be regenerated."),
        );
        return false;
      }
      if (result.value?.status === "failed") {
        Dialog.alert(
          t("Could not regenerate title"),
          result.value.message ?? t("The thread title could not be regenerated."),
        );
        return false;
      }
      return true;
    })();
    titleRegenerationInFlightThreadKeys.current.delete(key);
    return succeeded;
  };
  const renameThread = (thread: EnvironmentThreadShell) => {
    const commit = (title: string) => {
      const resolution = resolveThreadTitleRename({ title, originalTitle: thread.title });
      if (resolution.action === "reject-empty") {
        Dialog.alert(t("Could not rename thread"), t("Thread title cannot be empty."));
        return;
      }
      if (resolution.action === "noop") return;
      selectionHaptic();
      void updateThreadMetadata({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, title: resolution.title },
      }).then((result) => {
        if (result._tag === "Success") return;
        const error = Cause.squash(result.cause);
        Dialog.alert(
          t("Could not rename thread"),
          errorDisplayMessage(error) ?? t("The thread could not be renamed."),
        );
      });
    };

    Dialog.prompt({
      title: t("Rename thread"),
      initialValue: thread.title,
      confirmText: t("Rename"),
      onConfirm: commit,
    });
  };

  const reorderPinnedMutation = useAtomCommand(threadEnvironment.reorderPin, {
    reportFailure: false,
  });
  const reorderActiveMutation = useAtomCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const moveThread = async (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
    getArrangement: () => ThreadListArrangement,
  ) => {
    if (!checkThreadOperationPermission(thread, t("Could not move thread"))) return false;
    if (getPendingThreadOrder() !== null || appAtomRegistry.get(threadDropBusyAtom)) return false;
    // The rows on screen can be older than the server's while they wait to show. A move
    // planned from them could act on a pin or an order key that the server has replaced.
    if (appAtomRegistry.get(steadyShellsHoldingAtom)) return false;
    const shells = appAtomRegistry.get(steadyNavigationThreadShellsAtom);
    const current = shells.find(
      (row) => row.id === thread.id && row.environmentId === thread.environmentId,
    );
    if (!current || current.archivedAt !== null) return false;
    thread = current;
    const section =
      typeof direction === "object" && direction.section !== undefined
        ? direction.section
        : thread.pinnedAt != null
          ? "pinned"
          : "active";
    if (section === "settled") {
      if (!environmentConfigLoaded(thread.environmentId)) return false;
      appAtomRegistry.set(threadDropBusyAtom, true);
      const settled = await settleThread(thread);
      appAtomRegistry.set(threadDropBusyAtom, false);
      return settled;
    }
    const configs = appAtomRegistry.get(environmentServerConfigsAtom);
    const connectedEnvironmentIds = new Set(appAtomRegistry.get(connectedEnvironmentIdsAtom));

    if (!connectedEnvironmentIds.has(thread.environmentId)) return false;

    if (!configs.has(thread.environmentId)) {
      Dialog.alert(
        t("Could not move thread"),
        t(
          "This environment's server does not support reordering these threads. Update the server to arrange them.",
        ),
      );
      return false;
    }
    const ordered = getThreadListV2OrderedSection({
      threads: shells,
      section,
      now: new Date().toISOString(),
      queuedThreadKeys: appAtomRegistry.get(queuedThreadKeysAtom),
      settlementEnvironmentIds: new Set(configs.keys()),
      snoozeEnvironmentIds: new Set(configs.keys()),
    });
    const shellByKey = new Map(
      shells.map((shell) => [scopedThreadKey(shell.environmentId, shell.id), shell]),
    );
    const movedKey = scopedThreadKey(thread.environmentId, thread.id);
    const move = planThreadListMove({
      movedId: movedKey,
      section,
      direction,
      ordered,
      allThreads: shells,
      arrangement: getArrangement(),
      reorderableEnvironmentIds: new Set(
        [...configs.keys()].filter((environmentId) => connectedEnvironmentIds.has(environmentId)),
      ),
    });
    if (move === null) return false;
    const { crossSection, destination, assignments } = move;
    const lifecycle = threadDropLifecycle(thread, section, new Date().toISOString());
    for (const assignment of assignments) {
      const target = shellByKey.get(assignment.id);
      if (target && !checkThreadOperationPermission(target, t("Could not move thread")))
        return false;
    }
    selectionHaptic();
    appAtomRegistry.set(threadDropBusyAtom, true);
    const pending = crossSection
      ? null
      : beginPendingThreadOrder(
          createPendingThreadOrder({
            section,
            ordered,
            movedId: movedKey,
            direction: destination,
            assignments,
          }),
        );
    const reorder = section === "pinned" ? reorderPinnedMutation : reorderActiveMutation;
    const moved = await (async () => {
      if (crossSection) {
        if (section === "pinned") {
          const orderKey = assignments.find(
            ({ id }) => id === scopedThreadKey(thread.environmentId, thread.id),
          )?.orderKey;
          // Same as pinThread: older Unpinned, Settled, or Snoozed undos would fight this pin.
          ThreadUndo.invalidate("pin", scopedThreadKey(thread.environmentId, thread.id));
          ThreadUndo.invalidate("settle", scopedThreadKey(thread.environmentId, thread.id));
          ThreadUndo.invalidate("snooze", scopedThreadKey(thread.environmentId, thread.id));
          const result = await pinMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, ...(orderKey === undefined ? {} : { orderKey }) },
          });
          if (result._tag === "Failure") {
            Dialog.alert(t("Could not pin thread"), String(Cause.squash(result.cause)));
            return false;
          }
        } else {
          if (lifecycle.unpin && !(await unpinThread(thread))) return false;
          if (lifecycle.unsettle && !(await unsettleThread(thread))) return false;
          if (lifecycle.unsnooze && !(await unsnoozeThread(thread))) return false;
        }
      }
      for (const assignment of assignments) {
        if (
          crossSection &&
          section === "pinned" &&
          thread.pinnedAt == null &&
          assignment.id === scopedThreadKey(thread.environmentId, thread.id)
        )
          continue;
        if (pending !== null && !pending.isPending()) return false;
        const target = shellByKey.get(assignment.id);
        if (target === undefined) continue;
        if (!checkThreadOperationPermission(target, t("Could not move thread"))) return false;
        ThreadUndo.invalidate("pin", scopedThreadKey(target.environmentId, target.id));
        const result = await reorder({
          environmentId: target.environmentId,
          input: { threadId: target.id, orderKey: assignment.orderKey },
        });
        if (result._tag === "Failure") {
          const error = Cause.squash(result.cause);
          Dialog.alert(
            t("Could not move thread"),
            errorDisplayMessage(error) ?? t("The thread could not be moved."),
          );
          return false;
        }
      }
      pending?.complete();
      return true;
    })();
    if (!moved) pending?.cancel();
    appAtomRegistry.set(threadDropBusyAtom, false);
    return moved;
  };

  const confirmDeleteThread = (thread: EnvironmentThreadShell) =>
    confirmThreadDeletion(executeAction, thread);

  // Stable, so a list that re-renders does not re-render every row these reach.
  // `moveThread` looks up its own row, and refuses while a list holds older rows.
  return {
    archiveThread: useStableCallback((thread: EnvironmentThreadShell) =>
      archiveThread(liveThread(thread)),
    ),
    confirmDeleteThread: useStableCallback((thread: EnvironmentThreadShell) =>
      confirmDeleteThread(liveThread(thread)),
    ),
    settleThread: useStableCallback((thread: EnvironmentThreadShell) =>
      settleThread(liveThread(thread)),
    ),
    settleThreads: useStableCallback((threads: ReadonlyArray<EnvironmentThreadShell>) =>
      settleThreads(threads.map(liveThread)),
    ),
    snoozeThread: useStableCallback((thread: EnvironmentThreadShell, snoozedUntil: string) =>
      snoozeThread(liveThread(thread), snoozedUntil),
    ),
    unsnoozeThread: useStableCallback((thread: EnvironmentThreadShell) =>
      unsnoozeThread(liveThread(thread)),
    ),
    unsettleThread: useStableCallback((thread: EnvironmentThreadShell) =>
      unsettleThread(liveThread(thread)),
    ),
    pinThread: useStableCallback((thread: EnvironmentThreadShell) => pinThread(liveThread(thread))),
    unpinThread: useStableCallback((thread: EnvironmentThreadShell) =>
      unpinThread(liveThread(thread)),
    ),
    setThreadAutoSettle: useStableCallback((thread: EnvironmentThreadShell, enabled: boolean) =>
      setThreadAutoSettle(liveThread(thread), enabled),
    ),
    setThreadLater: useStableCallback((thread: EnvironmentThreadShell, later: boolean) =>
      setThreadLater(liveThread(thread), later),
    ),
    moveThread: useStableCallback(moveThread),
    renameThread: useStableCallback((thread: EnvironmentThreadShell) =>
      renameThread(liveThread(thread)),
    ),
    regenerateThreadTitle: useStableCallback((thread: EnvironmentThreadShell) =>
      regenerateThreadTitle(liveThread(thread)),
    ),
  };
}

export function useArchivedThreadListActions(
  onCompleted: (thread: EnvironmentThreadShell) => void,
): {
  readonly unarchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly confirmDeleteThread: (thread: EnvironmentThreadShell) => void;
} {
  const handleCompleted = (_action: ThreadListAction, thread: EnvironmentThreadShell) => {
    onCompleted(thread);
  };
  const executeAction = useThreadActionExecutor(handleCompleted);
  const unarchiveThread = (thread: EnvironmentThreadShell) => {
    void executeAction("unarchive", thread);
  };
  const confirmDeleteThread = (thread: EnvironmentThreadShell) =>
    confirmThreadDeletion(executeAction, thread);

  return { unarchiveThread, confirmDeleteThread };
}
