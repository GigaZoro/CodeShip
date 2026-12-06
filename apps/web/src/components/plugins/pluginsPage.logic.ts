import type { ProviderPlugin } from "@t3tools/contracts";

import { compareItems, type ItemsComparison, type PeerItems } from "../extensions/compareItems";

/**
 * Claude lists a plugin once per install scope (user, project, synced) under the same id, and
 * the scope does not reach the client. Fold those into one row that is on if any copy is on and
 * removable if any copy is.
 */
export function uniquePluginsById(
  plugins: ReadonlyArray<ProviderPlugin>,
): ReadonlyArray<ProviderPlugin> {
  const byId = new Map<string, ProviderPlugin>();
  for (const plugin of plugins) {
    const first = byId.get(plugin.id);
    byId.set(
      plugin.id,
      first
        ? {
            ...first,
            enabled: first.enabled || plugin.enabled,
            removable: first.removable || plugin.removable,
          }
        : plugin,
    );
  }
  return [...byId.values()];
}

/** What is set up is compared; whether the provider lets the person remove it is not. */
const differs = (here: ProviderPlugin, there: ProviderPlugin) =>
  here.version !== there.version || here.enabled !== there.enabled;

/** Installed plugins that another machine's same provider lacks, or has another way. */
export function comparePlugins(
  installed: ReadonlyArray<ProviderPlugin>,
  peers: ReadonlyArray<PeerItems<ProviderPlugin>>,
): ItemsComparison<ProviderPlugin> {
  return compareItems(
    uniquePluginsById(installed),
    peers.map((peer) => ({
      label: peer.label,
      items: peer.items === null ? null : uniquePluginsById(peer.items),
    })),
    { key: (plugin) => plugin.id, differs },
  );
}
