import {
  machineAvailability,
  machineShowsLastKnownState,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PendingBackgroundWorkItem } from "@t3tools/client-runtime/state/thread-execution";
import {
  heldWorkItemState,
  heldWorkItemStateLabel,
  offlineWorkHeadline,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useNowMinute } from "../hooks/useNowMinute";
import { useThreadShell } from "../state/entities";
import { useEnvironmentConnectionSummaries } from "../state/environments";

/** Reads whether a linked machine shows last-known state, as a thread row does for its own. */
function useIsEnvironmentOffline(): (environmentId: string) => boolean {
  const summaries = useEnvironmentConnectionSummaries();
  return (environmentId) => {
    const summary = summaries.find((candidate) => candidate.environmentId === environmentId);
    return summary !== undefined
      ? machineShowsLastKnownState(machineAvailability(summary.connectionState))
      : false;
  };
}

/** The need of one held child, as text: its machine offline, an approval, an answer, a failure or a stall. */
export function HeldWorkStateText(props: {
  readonly item: Pick<PendingBackgroundWorkItem, "remote">;
  readonly environmentId: EnvironmentId;
  readonly childThreadId: ThreadId | undefined;
  readonly className?: string;
}) {
  const { item } = props;
  const isOffline = useIsEnvironmentOffline();
  const nowMinute = useNowMinute();
  const child = useThreadShell(
    item.remote !== undefined
      ? scopeThreadRef(item.remote.environmentId, item.remote.threadId)
      : props.childThreadId !== undefined
        ? scopeThreadRef(props.environmentId, props.childThreadId)
        : null,
  );
  const state = heldWorkItemState({
    remoteOffline: item.remote !== undefined && isOffline(item.remote.environmentId),
    child,
    now: Date.parse(`${nowMinute}:00.000Z`),
  });
  if (state === null) return null;
  return (
    <span className={props.className}>{heldWorkItemStateLabel(state, item.remote?.label)}</span>
  );
}

/** "Waiting on <machine> · offline" when all the held work is stuck on one machine, else the count line. */
export function HeldWorkHeadline(props: {
  readonly items: ReadonlyArray<Pick<PendingBackgroundWorkItem, "remote">>;
  readonly fallback: string;
}) {
  const isOffline = useIsEnvironmentOffline();
  return <>{offlineWorkHeadline(props.items, isOffline) ?? props.fallback}</>;
}
