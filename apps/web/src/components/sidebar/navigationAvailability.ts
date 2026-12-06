import {
  CAPABILITY_DEPENDENT_GO_DESTINATION_IDS,
  GO_DESTINATION_IDS,
  type GoDestinationId,
} from "@t3tools/shared/navigationDestinations";

/** What this client can open: pull requests need a forge, ThreadPage needs desktop. */
export interface NavigationCapabilities {
  readonly pullRequests: boolean;
  readonly threadPage: boolean;
}

/** The one decision every surface (rail, palette, desktop Go menu) shares. */
export function isNavigationAvailable(
  id: GoDestinationId,
  capabilities: NavigationCapabilities,
): boolean {
  if (id === "pull-requests") return capabilities.pullRequests;
  if (id === "thread-page") return capabilities.threadPage;
  return true;
}

export function availableGoDestinationIds(
  capabilities: NavigationCapabilities,
): ReadonlyArray<GoDestinationId> {
  return GO_DESTINATION_IDS.filter((id) => isNavigationAvailable(id, capabilities));
}

/** What the desktop Go menu hides: the complement of `availableGoDestinationIds`. */
export function hiddenGoDestinationIds(
  capabilities: NavigationCapabilities,
): ReadonlyArray<GoDestinationId> {
  return GO_DESTINATION_IDS.filter((id) => !isNavigationAvailable(id, capabilities));
}

// Read by the desktop menu-action handler, which runs outside React. Starts conservative so a
// menu click before the first report cannot open a page the environments may not support.
let unavailableDestinations: ReadonlySet<GoDestinationId> = new Set(
  CAPABILITY_DEPENDENT_GO_DESTINATION_IDS,
);

export function recordNavigationAvailability(capabilities: NavigationCapabilities) {
  unavailableDestinations = new Set(hiddenGoDestinationIds(capabilities));
}

export function isGoDestinationAvailable(id: GoDestinationId): boolean {
  return !unavailableDestinations.has(id);
}
