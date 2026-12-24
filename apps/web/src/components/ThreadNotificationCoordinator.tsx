import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { t, msg } from "~/i18n";
import { shouldNotifyThread } from "@t3tools/shared/threadNotifications";

import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { countNeedsYouBadge } from "@t3tools/client-runtime/state/needs-you-triage";
import {
  resolveThreadStatus,
  THREAD_STATUS_DISPLAY,
  type ThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  advanceOpenThreadIncidents,
  threadIncidentOf,
  type ThreadIncident,
} from "@t3tools/client-runtime/state/thread-incidents";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import {
  downProvidersAtom,
  machineByEnvironmentAtom,
  threadIncidentsAtom,
} from "../state/threadIncidents";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  notificationSoundEvent,
  playNotificationEvent,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import {
  createThreadNotificationGate,
  threadNotificationPlace,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import {
  presentThreadIncident,
  threadIncidentNames,
  type ThreadIncidentPresentation,
} from "./incidents/threadIncidentPresentation";
import { toastManager } from "./ui/toast";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadStatus;
}

type ToastId = ReturnType<typeof toastManager.add>;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  /** Kept from the last live shell, so a notification can name the thread's project. */
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge at the Needs you count.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    { environmentId: EnvironmentId; threadId: ThreadId; notification: Notification }
  >();
  const watched = new Map<EnvironmentId, WatchedEnvironment>();

  const trackNotification = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    notification: Notification,
  ) => {
    pending.get(notification.tag)?.notification.close();
    pending.set(notification.tag, { environmentId, threadId, notification });
  };
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const closeOpenedThreadToasts = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => hidden.has(key) || (live !== null && !live.has(key));
    closeToasts(shouldClose);
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
  };

  const notificationPlace = (environmentId: EnvironmentId, projectId: ProjectId) => {
    const projectTitles = new Set<string>();
    for (const entry of watched.values()) {
      for (const project of entry.projects) projectTitles.add(project.title);
    }
    const environments = registry.get(environmentSummaries.environmentsAtom);
    return threadNotificationPlace({
      projectTitle:
        watched.get(environmentId)?.projects.find((project) => project.id === projectId)?.title ??
        null,
      machineLabel:
        environments.find((environment) => environment.environmentId === environmentId)
          ?.environmentLabel ?? null,
      projectCount: projectTitles.size,
      machineCount: environments.length,
    });
  };

  const presentIncident = (incident: ThreadIncident): ThreadIncidentPresentation =>
    presentThreadIncident(
      incident.cause,
      incident.threadKeys.length,
      threadIncidentNames(
        registry.get(environmentSummaries.environmentsAtom),
        registry.get(environmentPresentations.providersByEnvironmentAtom),
      ),
    );
  // One toast per shared cause; the threads it holds close their own toasts into it.
  const openIncidentToasts = new Set<string>();
  const incidentToastId = (incident: ThreadIncident) => `incident:${incident.cause.key}`;

  // A repeat toast can stand for threads outside the incident too; those keep it open.
  const closeThreadNoticesInto = (incident: ThreadIncident) => {
    const affected = new Set(incident.threadKeys);
    const heldElsewhere = new Set<ToastId>();
    for (const [key, toastIds] of openToasts) {
      if (!affected.has(key)) for (const toastId of toastIds) heldElsewhere.add(toastId);
    }
    for (const key of incident.threadKeys) {
      for (const toastId of openToasts.get(key) ?? []) {
        if (!heldElsewhere.has(toastId)) toastManager.close(toastId);
      }
      openToasts.delete(key);
    }
    const incidentTag = incidentToastId(incident);
    for (const [tag, entry] of pending) {
      if (tag === incidentTag || !affected.has(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
  };

  // Completions fire from a timer, so read settings, focus and route when presenting.
  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
  ) => {
    const { thread, status } = state;
    const level = thread.notificationLevel;
    if (!shouldNotifyThread(true, level, kind)) return;
    if (
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    )
      return;
    const {
      notificationMode: mode,
      notificationSounds,
      inAppNotificationsEnabled,
    } = getClientSettings();
    const active = activeThread();
    const title = t(
      kind === "completion"
        ? THREAD_STATUS_DISPLAY.done.summary
        : status === "approval" ||
            status === "limited" ||
            status === "failed" ||
            status === "request"
          ? THREAD_STATUS_DISPLAY[status].summary
          : THREAD_STATUS_DISPLAY.input.summary,
    );
    const place = notificationPlace(environmentId, thread.projectId);
    const incident =
      status === "failed" || status === "limited"
        ? threadIncidentOf(registry.get(threadIncidentsAtom), {
            environmentId,
            threadId: thread.id,
          })
        : null;
    const incidentView = incident === null ? null : presentIncident(incident);
    if (hasNotificationSound(mode)) {
      void playNotificationEvent({
        event: notificationSoundEvent(kind, status),
        sounds: notificationSounds,
        threadIsFocused:
          document.visibilityState === "visible" &&
          document.hasFocus() &&
          active.environmentId === environmentId &&
          active.threadId === thread.id,
        shouldPlay: () =>
          hasNotificationSound(getClientSettings().notificationMode) &&
          shouldNotifyThread(
            true,
            watched.get(environmentId)?.previous.get(thread.id)?.thread.notificationLevel,
            kind,
          ),
      });
    }
    if (
      shouldNotifyThread(inAppNotificationsEnabled, level, kind) &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      (active.environmentId !== environmentId || active.threadId !== thread.id)
    ) {
      if (incident !== null && incidentView !== null) {
        closeThreadNoticesInto(incident);
        const toastId = incidentToastId(incident);
        const Icon = incidentView.icon;
        openIncidentToasts.add(toastId);
        toastManager.add({
          id: toastId,
          onRemove: (): void => {
            openIncidentToasts.delete(toastId);
          },
          type: status === "failed" ? "error" : "warning",
          title: incidentView.summary,
          data: {
            source: "thread-incident",
            hideCopyButton: true,
            leadingIcon: (
              <Icon
                aria-hidden
                className={
                  status === "failed"
                    ? "size-4 text-destructive-foreground"
                    : "size-4 text-warning-foreground"
                }
              />
            ),
          },
          actionProps: {
            children: incidentView.actionLabel,
            onClick: () => {
              toastManager.close(toastId);
              void router.navigate({ to: incidentView.to });
            },
          },
        });
        return;
      }
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        description:
          place === null ? (
            threadDisplayTitle(thread)
          ) : (
            <>
              <span className="block">{threadDisplayTitle(thread)}</span>
              <span className="block text-muted-foreground">{place}</span>
            </>
          ),
        data: {
          source: "thread-notification",
          noticeThreadKey: toastKey,
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: t(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId: thread.id },
            });
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
      return;
    }
    if (
      !shouldNotifyThread(hasDesktopNotifications(mode), level, kind) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      if (incident !== null) closeThreadNoticesInto(incident);
      const notification = new Notification(incidentView?.summary ?? title, {
        body:
          place === null ? threadDisplayTitle(thread) : `${threadDisplayTitle(thread)}\n${place}`,
        // One notification per shared cause: each affected thread replaces the last.
        tag:
          incident === null
            ? threadNotificationTag(environmentId, thread.id)
            : incidentToastId(incident),
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && isWindowsPlatform(navigator.platform),
      });
      trackNotification(environmentId, thread.id, notification);
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: thread.id },
        });
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      const status = resolveThreadStatus(thread);
      const needsAttention =
        status === "input" ||
        status === "request" ||
        status === "approval" ||
        status === "failed" ||
        status === "limited";
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
    }
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      const { settledOverride, settledAt, notificationLevel } = state.thread;
      if (notificationLevel === "muted" && prior?.thread.notificationLevel !== "muted") {
        const key = threadKey({ environmentId, threadId: state.thread.id });
        closeToasts((toastKey) => toastKey === key);
        const tag = threadNotificationTag(environmentId, state.thread.id);
        pending.get(tag)?.notification.close();
        pending.delete(tag);
      }
      // Auto and agent settles stamp the run's own completion; a later stamp is the user dismissing it.
      const userSettled =
        settledOverride === "settled" &&
        state.completedAt !== null &&
        Date.parse(settledAt ?? "") > state.completedAt;
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        // A request or failure wakes a snoozed thread, so only its completions stay quiet.
        quiet:
          state.raw.latestRunStopRequested === true || userSettled || notificationLevel === "muted",
        snoozed:
          notificationLevel !== "following" &&
          isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      projects: [],
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (state) present(environmentId, state, kind);
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (Option.isSome(shell.snapshot)) entry.projects = shell.snapshot.value.projects;
        if (threads !== null) {
          observeThreads(environmentId, entry, threads);
          return;
        }
        entry.reconnecting = true;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const environmentIds = registry.get(environmentSummaries.environmentIdsAtom);
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((key) => !activeIds.has(parseThreadKey(key).environmentId));
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      // The badge counts what needs the user, not what was announced, so focus leaves it.
      let badgeCount = -1;
      const unsubscribeBadge = registry.subscribe(
        environmentThreadShells.needsYouThreadsAtom,
        (needsYou) => {
          const nextCount = countNeedsYouBadge(needsYou.threads);
          if (nextCount === badgeCount) return;
          badgeCount = nextCount;
          setNotificationBadge(badgeCount);
        },
        { immediate: true },
      );
      stops.push(() => {
        unsubscribeBadge();
        setNotificationBadge(0);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const onSettings = () => {
    if (!getClientSettings().inAppNotificationsEnabled) {
      closeToasts((key) => {
        const { environmentId, threadId } = parseThreadKey(key);
        return (
          watched.get(environmentId)?.previous.get(threadId)?.thread.notificationLevel !==
          "following"
        );
      });
    }
    applyMode();
    syncEnvironments();
  };
  const unsubscribeWindowFocus = window.desktopBridge?.onWindowFocus?.(clearPending);
  window.addEventListener("focus", clearPending);
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  // An incident that ended closes its toast; one that ended because its cause recovered says so.
  let openIncidents: ReadonlyMap<string, ThreadIncident> = new Map();
  const advanceIncidents = () => {
    const { open, ended } = advanceOpenThreadIncidents(
      openIncidents,
      registry.get(threadIncidentsAtom),
      registry.get(environmentThreadShells.listedThreadShellsAtom),
      {
        machineByEnvironment: registry.get(machineByEnvironmentAtom),
        downProviders: registry.get(downProvidersAtom),
      },
    );
    openIncidents = open;
    for (const { incident, recovered } of ended) {
      const toastId = incidentToastId(incident);
      if (openIncidentToasts.delete(toastId)) toastManager.close(toastId);
      pending.get(toastId)?.notification.close();
      pending.delete(toastId);
      if (!recovered) continue;
      // Closed at once, so the log shows it resolved and each recovery gets its own entry.
      toastManager.close(
        toastManager.add({
          type: "success",
          title: t("Recovered"),
          description: presentIncident(incident).summary,
          data: { source: "thread-incident", quiet: true },
        }),
      );
    }
  };
  advanceIncidents();
  // A reconnect can end an offline incident without changing which threads any cause holds.
  const unsubscribeIncidents = [
    registry.subscribe(threadIncidentsAtom, advanceIncidents),
    registry.subscribe(machineByEnvironmentAtom, advanceIncidents),
  ];
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadToasts);
  onSettings();

  return () => {
    unsubscribeWindowFocus?.();
    window.removeEventListener("focus", clearPending);
    unsubscribeSettings();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeIncidents) unsubscribe();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
    clearPending();
  };
}
