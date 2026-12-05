import { useAtomValue } from "@effect/atom-react";
import { machineAvailabilityLabel } from "@t3tools/client-runtime/connection";
import {
  describeFreeSpace,
  describeUptime,
  describeUsedSpace,
  machineExceptions,
  type HostResourcesView,
  type MachineException,
  type MachineResource,
} from "@t3tools/client-runtime/host-resources";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking, threadAwaitsUser } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatPercent } from "@t3tools/shared/usageFormat";
import {
  collectLimitAccounts,
  collectLimitPools,
  nearLimitWindow,
} from "@t3tools/shared/usageLimits";
import { ChevronRightIcon, TriangleAlertIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { useReconnectEnvironment } from "../../hooks/useReconnectEnvironment";
import { useUsageLimitNow } from "../../hooks/useUsageNow";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { MachineBadge, MachineLastSeen } from "../MachineBadge";
import type { SidebarMachine } from "../sidebar/SidebarFolderHeader";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { MeterCell } from "../ui/meter-cell";
import { limitPoolLabel, limitTone, limitWindowLabel } from "../usage/UsageLimitsGlance";
import { type MachineLoad, ResourceMeters, useMachineLoads } from "./MachineResources";
import { t, tn } from "~/i18n";

export function machineStateLabel(machine: SidebarMachine): string {
  return machine.enabled ? machineAvailabilityLabel(machine.availability) : t("Switched off");
}

type NearLimit = ReturnType<typeof nearLimitWindow>;

/** A machine the user switched off is "off", not a problem to report. */
type MachineHealth = "normal" | "attention" | "checking" | "off";

function machineHealth(
  machine: SidebarMachine,
  load: MachineLoad | undefined,
  exceptions: ReadonlyArray<MachineException>,
  nearLimit: NearLimit,
): MachineHealth {
  if (!machine.enabled) return "off";
  if (machine.disconnected || load?.failed || exceptions.length > 0 || nearLimit) {
    return "attention";
  }
  return load?.view ? "normal" : "checking";
}

function healthSummary(health: ReadonlyArray<MachineHealth>): string {
  const count = (kind: MachineHealth) => health.filter((entry) => entry === kind).length;
  const attention = count("attention");
  const normal = count("normal");
  const off = count("off");
  return [
    attention > 0
      ? tn(attention, "{count} machine needs attention", "{count} machines need attention")
      : count("checking") > 0
        ? t("Checking machines…")
        : normal > 0
          ? tn(normal, "{count} machine normal", "All {count} normal")
          : null,
    off > 0 ? tn(off, "{count} switched off", "{count} switched off") : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

function resourceLabel(resource: MachineResource): string {
  switch (resource) {
    case "cpu":
      return t("CPU");
    case "memory":
      return t("Memory");
    case "swap":
      return t("Swap");
    case "disk":
      return t("Disk");
  }
}

function exceptionText(view: HostResourcesView, exception: MachineException): string {
  const space = exception.resource === "cpu" ? null : view[exception.resource];
  if (!space) return formatPercent(exception.fraction, 0);
  return exception.resource === "disk" ? describeFreeSpace(space) : describeUsedSpace(space);
}

function quietReadings(view: HostResourcesView): string[] {
  return (
    [
      [t("CPU"), view.cpuFraction],
      [t("Mem"), view.memory?.fraction ?? null],
      [t("Disk"), view.disk?.fraction ?? null],
    ] as const
  ).flatMap(([label, fraction]) =>
    fraction === null ? [] : [`${label} ${formatPercent(fraction, 0)}`],
  );
}

function useThreadCounts(environmentId: EnvironmentId): string[] {
  const threads = useAtomValue(environmentThreadShells.environmentThreadsAtom(environmentId));
  let working = 0;
  let needsYou = 0;
  for (const raw of threads) {
    if (raw.archivedAt !== null) continue;
    const thread = presentThreadShell(environmentId, raw, null);
    if (threadAwaitsUser(thread)) needsYou += 1;
    else if (isThreadWorking(thread)) working += 1;
  }
  return [
    working > 0 ? tn(working, "{count} working", "{count} working") : null,
    needsYou > 0 ? tn(needsYou, "{count} needs you", "{count} need you") : null,
  ].filter((part) => part !== null);
}

function WarningLine(props: { readonly children: ReactNode }) {
  return (
    <p className="flex items-start gap-1 text-warning-foreground">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      <span className="min-w-0">{props.children}</span>
    </p>
  );
}

function MachineRow(props: {
  readonly machine: SidebarMachine;
  readonly load: MachineLoad | undefined;
  readonly exceptions: ReadonlyArray<MachineException>;
  readonly nearLimit: NearLimit;
  readonly detailed: boolean;
}) {
  const { machine, load, nearLimit } = props;
  const reconnect = useReconnectEnvironment();
  const nameId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const counts = useThreadCounts(machine.environmentId);
  const view = load?.view ?? null;
  const live = machine.availability === "live";
  const countText = counts.join(" · ");
  const facts = [
    ...(view ? quietReadings(view) : live && !load?.failed ? [t("Loading…")] : []),
    ...(countText === ""
      ? []
      : [machine.disconnected ? t("{counts} (last known)", { counts: countText }) : countText]),
  ].join(" · ");
  const state = live ? null : (
    <>
      {machineStateLabel(machine)}
      {machine.lastSeenAt !== null ? (
        <>
          {" · "}
          <MachineLastSeen lastSeenAt={machine.lastSeenAt} />
        </>
      ) : null}
    </>
  );
  // The open details already show every resource, so its bars are not repeated above them.
  const resourceBars = detailsOpen ? [] : props.exceptions;
  return (
    <li className="flex min-w-0 items-start gap-2.5 py-2 first:pt-0 last:pb-0">
      <MachineBadge
        environmentId={machine.environmentId}
        label={machine.label}
        className="mt-0.5"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1 text-xs">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span id={nameId} className="max-w-full truncate text-sm font-medium text-foreground">
            {machine.label}
          </span>
          {facts === "" ? null : (
            <span className="text-muted-foreground tabular-nums">{facts}</span>
          )}
        </p>
        {state === null ? null : machine.disconnected && machine.enabled ? (
          <WarningLine>{state}</WarningLine>
        ) : (
          <p className="text-muted-foreground">{state}</p>
        )}
        {load?.failed ? (
          <WarningLine>{t("Couldn't read this machine's resources.")}</WarningLine>
        ) : null}
        {resourceBars.length > 0 || nearLimit ? (
          <div className="grid grid-cols-[auto_minmax(2rem,1fr)_auto] items-center gap-x-2 gap-y-1">
            {view
              ? resourceBars.map((exception) => (
                  <MeterCell
                    key={exception.resource}
                    label={resourceLabel(exception.resource)}
                    value={exception.fraction * 100}
                    valueText={exceptionText(view, exception)}
                    tone={exception.tone}
                    layout="subgrid"
                  />
                ))
              : null}
            {nearLimit ? (
              <MeterCell
                label={`${limitPoolLabel(nearLimit.pool)} ${limitWindowLabel(nearLimit.pool, nearLimit.window)}`}
                value={nearLimit.window.usedPercent}
                valueText={t("{percent}% left", { percent: nearLimit.window.remainingPercent })}
                tone={limitTone(nearLimit.window.remainingPercent)}
                layout="subgrid"
              />
            ) : null}
          </div>
        ) : null}
        {props.detailed && view ? (
          <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
            <CollapsibleTrigger
              render={<Button size="xs" variant="ghost" aria-describedby={nameId} />}
            >
              <ChevronRightIcon aria-hidden className={cn(detailsOpen && "rotate-90")} />
              {t("Details")}
            </CollapsibleTrigger>
            <CollapsiblePanel animate={false}>
              <div className="flex flex-col gap-2.5 pt-2">
                <ResourceMeters view={view} />
                {view.uptimeSeconds === null ? null : (
                  <p className="text-muted-foreground">{describeUptime(view.uptimeSeconds)}</p>
                )}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        ) : null}
      </div>
      {machine.disconnected ? (
        <Button
          size="xs"
          variant="outline"
          aria-describedby={nameId}
          onClick={() => void reconnect(machine.environmentId)}
        >
          {machine.enabled ? t("Reconnect") : t("Switch on")}
        </Button>
      ) : null}
    </li>
  );
}

/**
 * Every machine at a glance: a healthy one is a quiet line and only an exception draws a bar.
 * Machines are polled only while this is mounted.
 */
export function MachineRows(props: {
  readonly machines: readonly SidebarMachine[];
  /** Offers each connected machine's full meters, for the page that has room for them. */
  readonly detailed?: boolean;
}) {
  const loads = useMachineLoads(props.machines);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = useUsageLimitNow(undefined, false);
  const rows = props.machines.map((machine) => {
    const load = loads.get(machine.environmentId);
    const presentation = presentations.get(machine.environmentId);
    const exceptions = load?.view ? machineExceptions(load.view) : [];
    const nearLimit =
      machine.enabled && presentation
        ? nearLimitWindow(
            collectLimitPools(
              collectLimitAccounts(new Map([[machine.environmentId, presentation]])),
              now,
            ),
            now,
          )
        : null;
    return {
      machine,
      load,
      exceptions,
      nearLimit,
      health: machineHealth(machine, load, exceptions, nearLimit),
    };
  });
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p
        role="status"
        className={cn(
          "text-xs",
          rows.some((row) => row.health === "attention")
            ? "font-medium text-foreground"
            : "text-muted-foreground",
        )}
      >
        {healthSummary(rows.map((row) => row.health))}
      </p>
      <ul className="flex flex-col divide-y divide-border/60">
        {rows.map(({ health: _health, ...row }) => (
          <MachineRow key={row.machine.environmentId} {...row} detailed={props.detailed ?? false} />
        ))}
      </ul>
    </div>
  );
}
