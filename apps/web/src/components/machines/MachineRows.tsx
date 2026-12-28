import { useAtomValue } from "@effect/atom-react";
import {
  localTailscaleHeadline,
  localTailscaleStatusLabel,
  machineAvailabilityLabel,
} from "@t3tools/client-runtime/connection";
import {
  describeDatabaseWarning,
  describeFreeSpace,
  describeUsedSpace,
  machineExceptions,
  type HostResourcesView,
  type MachineException,
  type MachineResource,
} from "@t3tools/client-runtime/host-resources";
import { formatPercent } from "@t3tools/shared/usageFormat";
import {
  collectLimitAccounts,
  collectLimitPools,
  tightestLimitWindow,
  usageLimitTone,
} from "@t3tools/shared/usageLimits";
import { TriangleAlertIcon } from "lucide-react";
import { useId, type ReactNode } from "react";

import { useReconnectEnvironment } from "../../hooks/useReconnectEnvironment";
import { useUsageLimitNow } from "../../hooks/useUsageNow";
import { cn } from "../../lib/utils";
import { databaseStatusesAtom } from "../../state/databaseStorage";
import { environmentPresentations } from "../../state/presentation";
import { usePairAgain, usePairingAgain } from "../../state/proofKeyRecovery";
import { MachineBadge, MachineLastSeen } from "../MachineBadge";
import {
  sidebarMachineLocalTailscaleReason,
  sidebarMachineNeedsPairing,
  type SidebarMachine,
} from "../sidebar/SidebarFolderHeader";
import { Button } from "../ui/button";
import { MeterCell } from "../ui/meter-cell";
import {
  LimitCountdown,
  limitPoolLabel,
  limitTone,
  limitWindowLabel,
} from "../usage/UsageLimitsGlance";
import { type MachineLoad, useMachineLoads } from "./MachineResources";
import { LinkedMachineSuggestions } from "./LinkedMachineSuggestions";
import type { MachineThreadCounts } from "./machineTable";
import { machineThreadCountsAtom } from "./machineThreadCounts";
import { t, tn } from "~/i18n";

export function machineStateLabel(machine: SidebarMachine): string {
  if (!machine.enabled) return t("Switched off");
  if (sidebarMachineNeedsPairing(machine)) return t("Needs pairing");
  const localTailscaleReason = sidebarMachineLocalTailscaleReason(machine);
  if (localTailscaleReason !== null) {
    return localTailscaleStatusLabel(localTailscaleReason);
  }
  return machineAvailabilityLabel(machine.availability);
}

/**
 * The action for a machine this client is not connected to: Pair again when this device lost the
 * key its sign-in depends on, since reconnecting cannot help then; otherwise Reconnect or Switch on.
 */
export function MachineConnectButton(props: {
  readonly machine: SidebarMachine;
  readonly describedBy: string;
  readonly onLeave?: (() => void) | undefined;
}) {
  const { machine } = props;
  const reconnect = useReconnectEnvironment();
  const pairAgain = usePairAgain({ onLeave: props.onLeave });
  const pairing = usePairingAgain(machine.environmentId);
  if (sidebarMachineNeedsPairing(machine)) {
    return (
      <Button
        size="xs"
        variant="outline"
        aria-describedby={props.describedBy}
        disabled={pairing}
        onClick={() => void pairAgain(machine.environmentId)}
      >
        {pairing ? t("Pairing…") : t("Pair again")}
      </Button>
    );
  }
  return (
    <Button
      size="xs"
      variant="outline"
      aria-describedby={props.describedBy}
      onClick={() => void reconnect(machine.environmentId)}
    >
      {machine.enabled ? t("Reconnect") : t("Switch on")}
    </Button>
  );
}

type TightestLimit = ReturnType<typeof tightestLimitWindow>;

/** A machine the user switched off is "off", not a problem to report. */
export type MachineHealth = "normal" | "attention" | "checking" | "off";

function machineHealth(
  machine: SidebarMachine,
  load: MachineLoad | undefined,
  exceptions: ReadonlyArray<MachineException>,
  nearLimit: TightestLimit,
  databaseWarning: string | null,
): MachineHealth {
  if (!machine.enabled) return "off";
  if (
    machine.disconnected ||
    load?.failed ||
    exceptions.length > 0 ||
    nearLimit ||
    databaseWarning !== null
  ) {
    return "attention";
  }
  return load?.view ? "normal" : "checking";
}

export function healthSummary(health: ReadonlyArray<MachineHealth>): string {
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

function threadCountParts(counts: MachineThreadCounts | null): string[] {
  if (counts === null) return [];
  return [
    counts.working > 0 ? tn(counts.working, "{count} working", "{count} working") : null,
    counts.needsYou > 0 ? tn(counts.needsYou, "{count} needs you", "{count} need you") : null,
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
  readonly nearLimit: TightestLimit;
  readonly nextResetAt: number | null;
  readonly databaseWarning: string | null;
  /** Null while this client has no thread snapshot for the machine. */
  readonly counts: MachineThreadCounts | null;
  readonly onLeave: (() => void) | undefined;
}) {
  const { machine, load, nearLimit } = props;
  const nameId = useId();
  const view = load?.view ?? null;
  const live = machine.availability === "live";
  const countText = threadCountParts(props.counts).join(" · ");
  const facts = [
    ...(view ? quietReadings(view) : live && !load?.failed ? [t("Loading…")] : []),
    ...(countText === ""
      ? []
      : [machine.disconnected ? t("{counts} (last known)", { counts: countText }) : countText]),
  ].join(" · ");
  const localTailscaleReason = sidebarMachineNeedsPairing(machine)
    ? null
    : sidebarMachineLocalTailscaleReason(machine);
  const state = live ? null : (
    <>
      {localTailscaleReason !== null
        ? localTailscaleHeadline(localTailscaleReason)
        : machineStateLabel(machine)}
      {machine.lastSeenAt !== null ? (
        <>
          {" · "}
          <MachineLastSeen lastSeenAt={machine.lastSeenAt} />
        </>
      ) : null}
    </>
  );
  const resourceBars = props.exceptions;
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
        {props.databaseWarning === null ? null : <WarningLine>{props.databaseWarning}</WarningLine>}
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
                value={nearLimit.window.remainingPercent}
                valueText={t("{percent}% left", { percent: nearLimit.window.remainingPercent })}
                tone={limitTone(nearLimit.window.remainingPercent)}
                layout="subgrid"
              />
            ) : null}
            {nearLimit && props.nextResetAt !== null ? (
              <span className="col-span-full text-end text-muted-foreground tabular-nums">
                <LimitCountdown at={props.nextResetAt} />
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      {machine.disconnected ? (
        <MachineConnectButton machine={machine} describedBy={nameId} onLeave={props.onLeave} />
      ) : null}
    </li>
  );
}

export interface MachineRowData {
  readonly machine: SidebarMachine;
  readonly load: MachineLoad | undefined;
  readonly exceptions: ReadonlyArray<MachineException>;
  /** The window closest to running out, however much room it has left. */
  readonly tightest: TightestLimit;
  readonly nextResetAt: number | null;
  /** The tightest window, only once it is near its limit. */
  readonly nearLimit: TightestLimit;
  /** What to say while the machine's database could soon fill its disk. */
  readonly databaseWarning: string | null;
  /** Null while this client has no thread snapshot for the machine. */
  readonly counts: MachineThreadCounts | null;
  readonly health: MachineHealth;
}

/** Polls every connected machine while the caller is mounted; shared by the lists and the page. */
export function useMachineRowData(machines: readonly SidebarMachine[]): MachineRowData[] {
  const loads = useMachineLoads(machines);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const databases = useAtomValue(databaseStatusesAtom);
  const now = useUsageLimitNow(undefined, false);
  const threadCounts = useAtomValue(
    machineThreadCountsAtom(machines.map((machine) => machine.environmentId).join("\n")),
  );
  return machines.map((machine) => {
    const load = loads.get(machine.environmentId);
    const presentation = presentations.get(machine.environmentId);
    const exceptions = load?.view ? machineExceptions(load.view) : [];
    const tightest =
      machine.enabled && presentation
        ? tightestLimitWindow(
            collectLimitPools(
              collectLimitAccounts(new Map([[machine.environmentId, presentation]])),
              now,
            ),
            now,
          )
        : null;
    const nearLimit =
      tightest && usageLimitTone(tightest.window.remainingPercent) ? tightest : null;
    const database = databases.find((entry) => entry.environmentId === machine.environmentId);
    const databaseWarning =
      database && machine.availability === "live" ? describeDatabaseWarning(database.status) : null;
    return {
      machine,
      load,
      exceptions,
      tightest,
      nextResetAt: tightest?.window.resets.find((reset) => reset.at > now)?.at ?? null,
      nearLimit,
      databaseWarning,
      counts: threadCounts.get(machine.environmentId) ?? null,
      health: machineHealth(machine, load, exceptions, nearLimit, databaseWarning),
    };
  });
}

/**
 * Every machine at a glance: a healthy one is a quiet line and only an exception draws a bar.
 * Machines are polled only while this is mounted. `onLeave` runs when a row's action opens
 * another page, so the popover holding the rows can close.
 */
export function MachineRows(props: {
  readonly machines: readonly SidebarMachine[];
  readonly onLeave?: () => void;
}) {
  const rows = useMachineRowData(props.machines);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {/* Both popovers grow upward. Keep the saved actions in place and in reading order. */}
      <ul className="flex flex-col divide-y divide-border/60 empty:hidden">
        <LinkedMachineSuggestions machines={props.machines} onLeave={props.onLeave} />
      </ul>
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
        {rows.map(({ health: _health, tightest: _tightest, ...row }) => (
          <MachineRow key={row.machine.environmentId} {...row} onLeave={props.onLeave} />
        ))}
      </ul>
    </div>
  );
}
