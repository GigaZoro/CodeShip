import type { ProviderMcpServer } from "@t3tools/contracts";

import {
  compareItems,
  type ItemComparison,
  type ItemDifference,
  type PeerItems,
} from "../extensions/compareItems";

/** Another machine's copy of the same provider; `servers` is null until its list answers. */
export interface McpPeerServers {
  readonly label: string;
  readonly servers: ReadonlyArray<ProviderMcpServer> | null;
}

export type McpServerDifference = ItemDifference<ProviderMcpServer>;
export type McpServerComparison = ItemComparison<ProviderMcpServer>;

export interface McpServersComparison {
  readonly byName: ReadonlyMap<string, McpServerComparison>;
  /** Servers other machines have that this one lacks, with the machines that have each. */
  readonly onlyElsewhere: ReadonlyArray<{
    readonly name: string;
    readonly labels: ReadonlyArray<string>;
  }>;
}

const isOn = (server: ProviderMcpServer) => server.status !== "disabled";

/** Status like "needs sign-in" is the machine's own state; only what is set up is compared. */
const differs = (left: ProviderMcpServer, right: ProviderMcpServer) =>
  left.transport !== right.transport || left.target !== right.target || isOn(left) !== isOn(right);

export function compareMcpServers(
  servers: ReadonlyArray<ProviderMcpServer>,
  peers: ReadonlyArray<McpPeerServers>,
): McpServersComparison {
  const peerItems: ReadonlyArray<PeerItems<ProviderMcpServer>> = peers.map((peer) => ({
    label: peer.label,
    items: peer.servers,
  }));
  const comparison = compareItems(servers, peerItems, { key: (server) => server.name, differs });
  return {
    byName: comparison.byKey,
    onlyElsewhere: comparison.onlyElsewhere.map(({ key, labels }) => ({ name: key, labels })),
  };
}
