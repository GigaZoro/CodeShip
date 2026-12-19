import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
  ownLinkUrls,
} from "@t3tools/client-runtime/link-request";
import {
  createPeerLinkEnvironmentAtoms,
  type LinkHost,
} from "@t3tools/client-runtime/state/peerLinks";
import { AuthAccessWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironments } from "./environments";
import { environmentPresentations } from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";
import { useEnvironmentQuery } from "./query";
import { environmentSession, sessionHasScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

/** Each environment's link list, in the order of the newline-joined ids, so equal lists share one atom. */
const peerLinkListsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    key === ""
      ? []
      : (key.split("\n") as EnvironmentId[]).map((environmentId) =>
          get(peerLinkEnvironment.list({ environmentId, input: {} })),
        ),
  ).pipe(Atom.withLabel(`peer-links:lists:${key}`)),
);

/**
 * The environments this app may ask for a pairing with another machine, with the links each
 * holds: connected, offering links, and managed by this app.
 */
const linkHostsAtom = Atom.make((get): ReadonlyArray<LinkHost> => {
  const hosts = [...get(environmentPresentations.presentationsAtom)]
    .filter(
      ([environmentId, presentation]) =>
        presentation.connection.phase === "connected" &&
        offersLinkedEnvironments(presentation.serverConfig) &&
        sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthAccessWriteScope,
        ),
    )
    .map(([environmentId]) => environmentId);
  const lists = get(peerLinkListsAtom(hosts.join("\n")));
  return hosts.map((environmentId, index) => {
    const list = lists[index];
    return { environmentId, links: list?._tag === "Success" ? list.value.links : [] };
  });
}).pipe(Atom.withLabel("peer-links:hosts"));

const noLinkHostsAtom = Atom.make<ReadonlyArray<LinkHost>>([]).pipe(
  Atom.withLabel("peer-links:hosts:none"),
);

/** The link hosts, read only while `enabled`: listing links asks every linked machine whether it answers. */
export function useLinkHosts(enabled: boolean): ReadonlyArray<LinkHost> {
  return useAtomValue(enabled ? linkHostsAtom : noLinkHostsAtom);
}

/** The link hosts now, for handlers; their links are loaded while `useLinkHosts` reads them. */
export function readLinkHosts(): ReadonlyArray<LinkHost> {
  return appAtomRegistry.get(linkHostsAtom);
}

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine this app is not connected to and the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
): ReadonlyMap<EnvironmentId, string> {
  const { environments } = useEnvironments();
  const offered = offersLinkedEnvironments(
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig,
  );
  const queried = offered ? environmentId : null;
  const links = useEnvironmentQuery(
    queried === null ? null : peerLinkEnvironment.names({ environmentId: queried, input: {} }),
  );
  const connected = new Set(
    environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
  );
  const missing = [...new Set(wanted)].filter((id) => id !== environmentId && !connected.has(id));
  const refreshKey =
    queried === null || missing.length === 0 ? "" : [queried, ...[...missing].sort()].join(" ");
  const registry = useContext(RegistryContext);
  const refreshLacking = useEffectEvent(() => {
    if (queried !== null) peerLinkEnvironment.refreshNamesLacking(registry, queried, missing);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this app are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (refreshKey !== "") refreshLacking();
  }, [refreshKey]);
  return useMemo(
    () => linkedEnvironmentNames({ links: offered ? (links.data?.links ?? []) : [], environments }),
    [environments, links.data, offered],
  );
}

/**
 * The user's other machines, for picking one to link `environmentId` to,
 * including those only on their T3 Connect account. Reads that environment's
 * links only while `enabled`, since listing them asks every linked machine
 * whether it answers.
 */
export function useLinkableMachines(environmentId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // Connect hosts are listed only once something asked for them, so ask on open.
  const discoverIfUnasked = useEffectEvent(() => {
    if (discovery.environments.size === 0 && !discovery.refreshing)
      void refreshDiscovery(undefined);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discovery follows the picker's visibility, which a card's mount or a dialog's open sets
  useEffect(() => {
    if (enabled) discoverIfUnasked();
  }, [enabled]);
  const links = useEnvironmentQuery(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links: links.data?.links ?? [],
    connect: discovery.environments,
  });
}

/**
 * Where another machine may reach `environmentId`, for linking back to it. The server adds the
 * direct addresses it finds on its own, so these are the ones only a client knows.
 */
export function useOwnLinkUrls(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  return ownLinkUrls({
    environment: environments.find((environment) => environment.environmentId === environmentId),
    connect: discovery.environments,
  });
}
