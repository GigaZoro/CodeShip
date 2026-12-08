import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  MonitoringListFixChatsInput,
  MonitoringOverviewInput,
  ThreadId,
} from "@t3tools/contracts";
import {
  presentMonitoringChats,
  presentMonitoringOverview,
  type MonitoringChatsRequest,
} from "@t3tools/client-runtime/monitoring";
import {
  createMonitoringAtoms,
  createMonitoringOperation,
  executeMonitoringQuery,
  monitoringRefreshTimedOut,
} from "@t3tools/client-runtime/monitoring/atoms";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useContext, useState } from "react";

import { environmentCatalog } from "../connection/catalog";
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

  const toggle = async (threadId: ThreadId, dismissed: boolean) => {
    if (!available || pendingIds.has(threadId)) return;
    setError(null);
    setPendingIds((current) => new Set(current).add(threadId));
    try {
      const result = await run({ environmentId, input: { threadId, dismissed } });
      if (result._tag === "Success") {
        await monitoring.refreshFixChats();
      } else if (!isAtomCommandInterrupted(result)) {
        setError(formatEnvironmentQueryError(result.cause));
      }
    } finally {
      setPendingIds((current) => {
        const next = new Set(current);
        next.delete(threadId);
        return next;
      });
    }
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
