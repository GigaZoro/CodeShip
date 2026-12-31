import { memo, useLayoutEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { AuthAccessReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { peerLinkEnvironment, useOffersLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { MachineBadge } from "../MachineBadge";
import { MachineRows, machineStateLabel } from "../machines/MachineRows";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import type { SidebarNavDestination } from "@t3tools/shared/navigationDestinations";
import { sidebarMachineLocalTailscaleReason, type SidebarMachine } from "./SidebarFolderHeader";
import { SidebarMachinesLink, useLeaveSidebar } from "./SidebarMachinesLink";
import { useSidebarMachines } from "./useSidebarMachines";
import { t, tn } from "~/i18n";

const FLEET_DESTINATION: SidebarNavDestination = "fleet";

/**
 * The names query probes no machines. Only the open popover loads live links and resources.
 * Older hosts omit the presence hint and expired links have no live name. Leave the list
 * accessible unless the host has told us it has no stored links. What the host last answered
 * holds while it reconnects, so a dropped connection never closes a list someone is using.
 */
export const SidebarMachineStrip = memo(function SidebarMachineStrip() {
  const machines = useSidebarMachines();
  const onlyMachineId = machines.length === 1 ? machines[0]!.environmentId : null;
  const offersLinks = useOffersLinkedEnvironments(onlyMachineId);
  const mayReadLinks = useEnvironmentScope(onlyMachineId, AuthAccessReadScope);
  const hostId = offersLinks && mayReadLinks ? onlyMachineId : null;
  const mayReadNames = useEnvironmentScope(hostId, AuthOrchestrationReadScope);
  const names = useEnvironmentQuery(
    hostId && mayReadNames ? peerLinkEnvironment.names({ environmentId: hostId, input: {} }) : null,
  );
  useLiveRefresh(names.isPending ? null : names.refresh, {
    key: `sidebar-link-names:${hostId}`,
    enabled: hostId !== null && mayReadNames,
  });
  const firstRead = names.isPending && names.data === null && names.error === null;
  if (machines.length < 2 && (hostId === null || names.data?.hasStoredLinks === false || firstRead))
    return null;
  return <MachineStripPopover machines={machines} />;
});

// Owns the open state, so hiding the strip discards it: a returning machine
// must not reopen the popover (and restart its polling) without the user asking.
function MachineStripPopover({ machines }: { machines: readonly SidebarMachine[] }) {
  const [open, setOpen] = useState(false);
  const leave = useLeaveSidebar(() => setOpen(false));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  // When a machine leaves and the strip goes with it, focus would fall to the page body;
  // the rail's Fleet button opens the same machines list, so it takes focus instead.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus off this subtree as it unmounts
  useLayoutEffect(
    () => () => {
      const focused = document.activeElement;
      if (!focused) return;
      if (!triggerRef.current?.contains(focused) && !popupRef.current?.contains(focused)) return;
      document.querySelector<HTMLElement>(`[data-ui-usage="${FLEET_DESTINATION}"]`)?.focus();
    },
    [],
  );
  // A machine the user switched off is not a problem to report.
  const unreachable = machines.filter((machine) => machine.disconnected && machine.enabled);
  const singleUnreachable = unreachable.length === 1 ? unreachable[0]! : null;
  const summary =
    unreachable.length === 0
      ? t("All connected")
      : singleUnreachable !== null
        ? sidebarMachineLocalTailscaleReason(singleUnreachable) !== null
          ? t("{name}: {state}", {
              name: singleUnreachable.label,
              state: machineStateLabel(singleUnreachable),
            })
          : t("{name} {state}", {
              name: singleUnreachable.label,
              state: machineStateLabel(singleUnreachable).toLocaleLowerCase(),
            })
        : tn(unreachable.length, "{count} unreachable", "{count} unreachable");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            aria-label={t("Machines: {states}", {
              states: machines
                .map((machine) => `${machine.label} ${machineStateLabel(machine)}`)
                .join(", "),
            })}
            className="flex h-8 w-full min-w-0 cursor-pointer items-center gap-1 rounded-md px-2 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {machines.map((machine) => (
          <MachineBadge
            key={machine.environmentId}
            environmentId={machine.environmentId}
            label={machine.label}
            className={cn(machine.disconnected && "opacity-40 grayscale")}
          />
        ))}
        <span
          className={cn(
            "ms-1.5 min-w-0 flex-1 truncate text-xs",
            unreachable.length === 0 ? "text-sidebar-muted-foreground" : "text-sidebar-foreground",
          )}
        >
          {summary}
        </span>
      </PopoverTrigger>
      <PopoverPopup ref={popupRef} side="top" align="start" width="lg" padding="compact">
        <div className="flex flex-col gap-2 py-1">
          <PopoverTitle>{t("Machines")}</PopoverTitle>
          <MachineRows machines={machines} onLeave={leave} />
          <div className="flex justify-end border-t border-border/60 pt-2">
            <SidebarMachinesLink onFollow={() => setOpen(false)} />
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
