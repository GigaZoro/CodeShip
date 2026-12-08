import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  ProjectId,
  type EnvironmentId,
  type MonitoringFixChatRecord,
  type MonitoringListFixChatsInput,
  type MonitoringOverviewInput,
  type ThreadId,
} from "@t3tools/contracts";
import {
  monitoringWindow,
  presentMonitoringChats,
  presentMonitoringOverview,
  type MonitoringChatsRequest,
} from "@t3tools/client-runtime/monitoring";
import { monitoringFixChatFailureMessage } from "@t3tools/client-runtime/monitoring-text";
import {
  createMonitoringAtoms,
  createMonitoringOperation,
  executeMonitoringQuery,
  monitoringRefreshTimedOut,
} from "@t3tools/client-runtime/monitoring/atoms";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useContext, useState } from "react";

import { environmentCatalog } from "../connection/catalog";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError } from "./query";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

const monitoring = createMonitoringAtoms({
  label: "mobile-monitoring",
  registry: appAtomRegistry,
  server: serverEnvironment,
  presentations: environmentPresentations,
  catalog: environmentCatalog,
  describeFailure: formatEnvironmentQueryError,
});

export function useMonitoringOverview(input: MonitoringOverviewInput) {
  const key = JSON.stringify(input);
  const view = useAtomValue(monitoring.overviewAtom(key));
  const next = { key, view, days: input.days };
  const [shown, setShown] = useState(next);
  const { keep, ...displayed } = presentMonitoringOverview(shown, next);
  if (!keep && (shown.key !== key || shown.view !== view)) setShown(next);
  return { ...displayed, retained: keep };
}

export function useMonitoringChats(request: MonitoringChatsRequest) {
  const view = useAtomValue(monitoring.chatsAtom(JSON.stringify(request)));
  const next = { request, view };
  const [shown, setShown] = useState(next);
  const { keep, ...displayed } = presentMonitoringChats(shown, next);
  if (!keep && shown.view !== view) setShown(next);
  return displayed;
}

export const refreshMonitoring = monitoring.refresh;
export const refreshMonitoringFixChats = monitoring.refreshFixChats;

export function useMonitoringFixChats(input: MonitoringListFixChatsInput = {}) {
  return useAtomValue(monitoring.fixChatsAtom(JSON.stringify(input)));
}

export function useMonitoringFixOutcome(environmentId: EnvironmentId, threadId: ThreadId) {
  return useAtomValue(monitoring.fixOutcomeAtom(JSON.stringify([environmentId, threadId])));
}

export function useMonitoringFixAgain(
  environmentId: EnvironmentId,
  fixChat: MonitoringFixChatRecord,
  onOpened: (environmentId: EnvironmentId, threadId: ThreadId) => void,
) {
  const available = useAtomValue(serverEnvironment.monitoringFixChatsAvailable(environmentId));
  const run = useAtomCommand(serverEnvironment.startMonitoringFixChat, {
    label: "monitoring fix again",
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const projectId =
    fixChat.projectId ??
    (fixChat.scope !== null && "view" in fixChat.scope
      ? (fixChat.scope.view.projectId ?? null)
      : null);

  const start = () => {
    if (!available || pending || projectId === null) return;
    setPending(true);
    setFailure(null);
    const period = monitoringWindow(30, Date.now());
    const scopeView =
      fixChat.scope !== null && "view" in fixChat.scope ? fixChat.scope.view : undefined;
    void run({
      environmentId,
      input: {
        commandId: CommandId.make(uuidv4()),
        creationSource: "mobile",
        code: fixChat.code,
        projectId: ProjectId.make(projectId),
        previousFixThreadId: fixChat.threadId,
        view: {
          since: period.since,
          until: period.until,
          ...(scopeView?.projectId === undefined ? {} : { projectId: scopeView.projectId }),
          ...(scopeView?.kind === undefined ? {} : { kind: scopeView.kind }),
          ...(scopeView?.model === undefined ? {} : { model: scopeView.model }),
        },
      },
    }).then((result) => {
      setPending(false);
      if (result._tag === "Success") {
        void monitoring.refreshFixChats();
        onOpened(environmentId, result.value.threadId);
      } else if (!isAtomCommandInterrupted(result)) {
        setFailure(monitoringFixChatFailureMessage(result.cause));
      }
    });
  };

  return {
    available: available && projectId !== null,
    pending,
    failure,
    start,
  };
}

export function useMonitoringFixChatDismiss(environmentId: EnvironmentId) {
  const available = useAtomValue(
    serverEnvironment.monitoringFixChatDismissAvailable(environmentId),
  );
  const run = useAtomCommand(serverEnvironment.setMonitoringFixChatDismissed, {
    label: "monitoring set fix chat dismissed",
    reportFailure: false,
  });
  const [pendingIds, setPendingIds] = useState<ReadonlySet<ThreadId>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  const toggle = (threadId: ThreadId, dismissed: boolean): Promise<void> => {
    if (!available || pendingIds.has(threadId)) return Promise.resolve();
    setError(null);
    setPendingIds((current) => new Set(current).add(threadId));
    return run({ environmentId, input: { threadId, dismissed } })
      .then((result) => {
        if (result._tag === "Success") {
          return monitoring.refreshFixChats().then(() => undefined);
        }
        if (!isAtomCommandInterrupted(result)) {
          setError(formatEnvironmentQueryError(result.cause));
        }
        return undefined;
      })
      .finally(() => {
        setPendingIds((current) => {
          const next = new Set(current);
          next.delete(threadId);
          return next;
        });
      });
  };

  return {
    available,
    error,
    isPending: (threadId: ThreadId) => pendingIds.has(threadId),
    toggle,
  };
}

export function useMonitoringRefresh() {
  const registry = useContext(RegistryContext);
  const [operation] = useState(createMonitoringOperation);
  const state = useAtomValue(operation.state);
  return {
    refreshing: state === "pending",
    timedOut: state === "timed-out",
    run: (refresh: () => Promise<boolean>) => operation.run(registry, refresh),
  };
}

export async function refreshMonitoringThread(environmentId: EnvironmentId, threadId: ThreadId) {
  const [detail, other] = await Promise.all([
    executeMonitoringQuery(
      appAtomRegistry,
      serverEnvironment.monitoringThread({ environmentId, input: { threadId } }),
      environmentId,
      { refresh: true },
    ),
    monitoring.refresh({}),
  ]);
  return monitoringRefreshTimedOut(detail) || other.some(monitoringRefreshTimedOut);
}
