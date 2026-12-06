import { distinctEnvironmentLabels, machineAvailability } from "@t3tools/client-runtime/connection";

import {
  useEnvironmentConnectionSummaries,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { isSidebarEnvironmentDisconnected, sortSidebarMachines } from "../Sidebar.logic";
import type { SidebarMachine } from "./SidebarFolderHeader";

/** Every connected machine, this one first, with names told apart when two match. */
export function useSidebarMachines(): readonly SidebarMachine[] {
  const environments = useEnvironmentConnectionSummaries();
  const machineById = useEnvironmentMachines();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const labels = distinctEnvironmentLabels(
    environments.map((environment) => ({
      label: environment.environmentLabel,
      displayUrl: environment.displayUrl,
    })),
  );
  return sortSidebarMachines(
    environments.map((environment, index) => ({
      environmentId: environment.environmentId,
      name: environment.environmentLabel,
      label: labels[index] ?? environment.environmentLabel,
      machineKind: machineById.get(environment.environmentId) ?? "server",
      // A machine still syncing its threads is answering, so it is not offline.
      disconnected: isSidebarEnvironmentDisconnected(environment.connectionState, true),
      availability: machineAvailability(environment.connectionState),
      enabled: environment.isEnabled,
      lastSeenAt: environment.lastSeenAt,
    })),
    primaryEnvironmentId,
  );
}
