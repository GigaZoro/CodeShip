import {
  connectionShowsLastKnownState,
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
import type { ReactNode } from "react";

import { useThreadStall } from "../hooks/useThreadStall";
import { useThreadShell } from "../state/entities";
import { useEnvironmentConnectionSummary } from "../state/environments";

type HeldWorkRemote = NonNullable<PendingBackgroundWorkItem["remote"]>;

interface StateTextProps {
  readonly className?: string | undefined;
  /** Closes the text with a "·" when it shows, for a slot that follows it. */
  readonly trailingSeparator?: boolean | undefined;
}

function StateLabel(props: StateTextProps & { readonly label: string | null }) {
  if (props.label === null) return null;
  return (
    <>
      <span className={props.className ?? "shrink-0"}>{props.label}</span>
      {props.trailingSeparator ? <span aria-hidden>·</span> : null}
    </>
  );
}

function RemoteHeldWorkState(props: StateTextProps & { readonly remote: HeldWorkRemote }) {
  const { remote } = props;
  const machine = useEnvironmentConnectionSummary(remote.environmentId);
  const shell = useThreadShell(scopeThreadRef(remote.environmentId, remote.threadId));
  // A shell read from an unreachable or switched-off machine is last-known, so it says nothing.
  const frozen =
    machine !== null && machineShowsLastKnownState(machineAvailability(machine.connectionState));
  const child = frozen ? null : shell;
  const stalled = useThreadStall(child) !== null;
  const state = heldWorkItemState({
    remoteOffline: connectionShowsLastKnownState(machine),
    child,
    stalled,
  });
  return (
    <StateLabel
      {...props}
      label={state === null ? null : heldWorkItemStateLabel(state, remote.label)}
    />
  );
}

function LocalHeldWorkState(
  props: StateTextProps & {
    readonly environmentId: EnvironmentId;
    readonly childThreadId: ThreadId;
  },
) {
  const parentMachine = useEnvironmentConnectionSummary(props.environmentId);
  const shell = useThreadShell(scopeThreadRef(props.environmentId, props.childThreadId));
  // A child shell read from an unreachable machine is last-known, so none of its state is current.
  const parentUnreachable =
    parentMachine !== null &&
    machineShowsLastKnownState(machineAvailability(parentMachine.connectionState));
  const child = parentUnreachable ? null : shell;
  const stalled = useThreadStall(child) !== null;
  const state = heldWorkItemState({ remoteOffline: false, child, stalled });
  return <StateLabel {...props} label={state === null ? null : heldWorkItemStateLabel(state)} />;
}

/** The need of one held child, as text: its machine offline, an approval, an answer, a failure or a stall. */
export function HeldWorkStateText(
  props: StateTextProps & {
    readonly item: Pick<PendingBackgroundWorkItem, "remote">;
    readonly environmentId: EnvironmentId;
    readonly childThreadId: ThreadId | undefined;
  },
) {
  if (props.item.remote !== undefined) {
    return <RemoteHeldWorkState {...props} remote={props.item.remote} />;
  }
  if (props.childThreadId === undefined) return null;
  return <LocalHeldWorkState {...props} childThreadId={props.childThreadId} />;
}

function OfflineHeadline(props: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<Pick<PendingBackgroundWorkItem, "remote">>;
  readonly fallback: ReactNode;
}) {
  const machine = useEnvironmentConnectionSummary(props.environmentId);
  const offline = connectionShowsLastKnownState(machine);
  return <>{offlineWorkHeadline(props.items, () => offline) ?? props.fallback}</>;
}

/** "Waiting on <machine> · offline" when all the held work is stuck on one machine, else the count line. */
export function HeldWorkHeadline(props: {
  readonly items: ReadonlyArray<Pick<PendingBackgroundWorkItem, "remote">>;
  readonly fallback: ReactNode;
}) {
  const environmentId = props.items[0]?.remote?.environmentId;
  if (
    environmentId === undefined ||
    !props.items.every((item) => item.remote?.environmentId === environmentId)
  ) {
    return <>{props.fallback}</>;
  }
  return <OfflineHeadline {...props} environmentId={environmentId} />;
}
