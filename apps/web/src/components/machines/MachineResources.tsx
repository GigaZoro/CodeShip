import { useAtomValue } from "@effect/atom-react";
import {
  describeCpu,
  describeFreeSpace,
  describeUsedSpace,
  presentHostResources,
  resourceTone,
  type HostResourcesView,
} from "@t3tools/client-runtime/host-resources";
import type { EnvironmentId, HostResourcesSnapshot } from "@t3tools/contracts";
import { formatPercent } from "@t3tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";
import { useSidebarMachines } from "../sidebar/useSidebarMachines";
import { MeterCell } from "../ui/meter-cell";
import { Skeleton } from "../ui/skeleton";
import { t } from "~/i18n";

export interface MachineLoad {
  /** Null until the machine's first answer, or when reading it failed. */
  readonly view: HostResourcesView | null;
  readonly failed: boolean;
}

function readLoad(result: AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>): MachineLoad {
  if (result._tag === "Success") {
    return { view: presentHostResources(result.value), failed: false };
  }
  return { view: null, failed: result._tag === "Failure" };
}

function MeterRow(props: {
  readonly label: string;
  readonly fraction: number | null;
  readonly value: string;
  readonly detail?: ReactNode;
}) {
  return (
    <>
      <MeterCell
        label={props.label}
        value={props.fraction === null ? null : props.fraction * 100}
        valueText={props.value}
        tone={resourceTone(props.fraction)}
        layout="subgrid"
      />
      {props.detail ? (
        <span className="col-span-2 col-start-2 -mt-1.5 text-muted-foreground tabular-nums">
          {props.detail}
        </span>
      ) : null}
    </>
  );
}

export function ResourceMeters(props: {
  readonly view: HostResourcesView;
  readonly narrow?: boolean;
}) {
  const { view } = props;
  const notReported = t("Not reported");
  return (
    <div
      className={cn(
        "grid items-center gap-y-2.5 text-xs",
        // A side panel is too narrow for the fixed label column, so labels and values take their width.
        props.narrow
          ? "grid-cols-[auto_minmax(2rem,1fr)_auto] gap-x-2"
          : "grid-cols-[4.5rem_minmax(3rem,1fr)_auto] gap-x-3",
      )}
    >
      <MeterRow
        label={t("CPU")}
        fraction={view.cpuFraction}
        value={view.cpuFraction === null ? notReported : formatPercent(view.cpuFraction, 0)}
        detail={describeCpu(view)}
      />
      <MeterRow
        label={t("Memory")}
        fraction={view.memory?.fraction ?? null}
        value={view.memory ? describeUsedSpace(view.memory) : notReported}
      />
      {view.swap ? (
        <MeterRow
          label={t("Swap")}
          fraction={view.swap.totalBytes > 0 ? view.swap.fraction : null}
          value={view.swap.totalBytes > 0 ? describeUsedSpace(view.swap) : t("None in use")}
        />
      ) : null}
      <MeterRow
        label={t("Disk")}
        fraction={view.disk?.fraction ?? null}
        value={view.disk ? describeFreeSpace(view.disk) : notReported}
      />
    </div>
  );
}

/** Only a connected machine answers; one still connecting would leave its meters loading. */
function machineAnswersLoad(machine: Pick<SidebarMachine, "availability">): boolean {
  return machine.availability === "live";
}

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** A background tab or minimized window shows nothing, so its machines are not polled. */
function usePageVisible() {
  return useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible");
}

// Keyed by content: callers derive the list every render.
const machineLoadsAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make(
    (get) =>
      new Map(
        (environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])).map(
          (environmentId) => [
            environmentId,
            readLoad(get(serverEnvironment.liveHostResources({ environmentId, input: {} }))),
          ],
        ),
      ),
  ),
);

/** Polls every connected machine while mounted and the page is visible; others have no entry. */
export function useMachineLoads(
  machines: readonly SidebarMachine[],
): ReadonlyMap<EnvironmentId, MachineLoad> {
  const pageVisible = usePageVisible();
  const polled = pageVisible ? machines.filter(machineAnswersLoad) : [];
  return useAtomValue(machineLoadsAtom(polled.map((machine) => machine.environmentId).join("\n")));
}

/** True while the machine is connected and the page is visible, the only time its load is polled. */
export function useMachineLoadPollable(environmentId: EnvironmentId): boolean {
  const machine = useSidebarMachines().find((entry) => entry.environmentId === environmentId);
  const pageVisible = usePageVisible();
  return machine !== undefined && machineAnswersLoad(machine) && pageVisible;
}

/** One machine's meters for a narrow side panel; mount only while it is pollable. */
export function MachineLoadMeters(props: { readonly environmentId: EnvironmentId }) {
  const { view, failed } = readLoad(
    useAtomValue(
      serverEnvironment.liveHostResources({ environmentId: props.environmentId, input: {} }),
    ),
  );
  if (view) return <ResourceMeters view={view} narrow />;
  if (failed) {
    return (
      <p className="text-xs text-muted-foreground">
        {t("Couldn't read this machine's resources.")}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3" aria-hidden>
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-full" />
    </div>
  );
}
