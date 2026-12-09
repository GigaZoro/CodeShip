import { useAtomValue } from "@effect/atom-react";
import { distinctEnvironmentLabels, machineAvailability } from "@t3tools/client-runtime/connection";
import { Atom } from "effect/reactivity";

import { useLocalTailscaleUnavailableReason } from "../../state/desktopNetworkAccess";
import {
  useEnvironmentConnectionSummaries,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { environmentSummaries } from "../../state/presentation";
import { isSidebarEnvironmentDisconnected, sortSidebarMachines } from "../Sidebar.logic";
import type { SidebarMachine } from "./SidebarFolderHeader";

const hasDisconnectedTailnetOnlyAtom = Atom.make((get) =>
  get(environmentSummaries.environmentsAtom).some(
    (environment) =>
      environment.isEnabled &&
      environment.isTailnetOnly === true &&
      isSidebarEnvironmentDisconnected(environment.connectionState, true),
  ),
).pipe(Atom.withLabel("web-has-disconnected-tailnet-only"));

/** Every connected machine, this one first, with names told apart when two match. */
export function useSidebarMachines(): readonly SidebarMachine[] {
  const environments = useEnvironmentConnectionSummaries();
  const machineById = useEnvironmentMachines();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hasDisconnectedTailnetOnly = useAtomValue(hasDisconnectedTailnetOnlyAtom);
  const localTailscaleUnavailableReason = useLocalTailscaleUnavailableReason(
    hasDisconnectedTailnetOnly,
  );
  const labels = distinctEnvironmentLabels(
    environments.map((environment) => ({
      label: environment.environmentLabel,
      displayUrl: environment.displayUrl,
    })),
  );
  return sortSidebarMachines(
    environments.map((environment, index) => {
      // A machine still syncing its threads is answering, so it is not offline.
      const disconnected = isSidebarEnvironmentDisconnected(environment.connectionState, true);
      const localTailscaleReason =
        environment.isEnabled && disconnected && environment.isTailnetOnly === true
          ? localTailscaleUnavailableReason
          : null;
      return {
        environmentId: environment.environmentId,
        name: environment.environmentLabel,
        label: labels[index] ?? environment.environmentLabel,
        machineKind: machineById.get(environment.environmentId) ?? "server",
        disconnected,
        availability: machineAvailability(environment.connectionState),
        enabled: environment.isEnabled,
        lastSeenAt: environment.lastSeenAt,
        ...(localTailscaleReason !== null
          ? { localTailscaleUnavailableReason: localTailscaleReason }
          : {}),
      };
    }),
    primaryEnvironmentId,
  );
}
