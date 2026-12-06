import { useEffect } from "react";

import { isElectron } from "../../env";
import { usePullRequestsSupported } from "../../state/environments";
import {
  hiddenGoDestinationIds,
  recordNavigationAvailability,
  type NavigationCapabilities,
} from "./navigationAvailability";

export function useNavigationCapabilities(): NavigationCapabilities {
  const pullRequests = usePullRequestsSupported();
  return { pullRequests, threadPage: isElectron };
}

/**
 * Keeps the desktop Go menu and the menu-action handler in step with what the rail and palette
 * offer. Mount it once, in the app shell.
 */
export function useSyncNavigationAvailability() {
  const { pullRequests, threadPage } = useNavigationCapabilities();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the capability-derived availability to the desktop host's native menu, which React cannot observe
  useEffect(() => {
    const capabilities = { pullRequests, threadPage };
    recordNavigationAvailability(capabilities);
    window.desktopBridge
      ?.setNavigationAvailability?.(hiddenGoDestinationIds(capabilities))
      .catch((error: unknown) => {
        console.error("Could not update the desktop Go menu.", error);
      });
  }, [pullRequests, threadPage]);
}
