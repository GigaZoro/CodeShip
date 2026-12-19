import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  connectLinkedEnvironment,
  type LinkedEnvironmentConnection,
} from "@t3tools/client-runtime/linked-thread";
import {
  type LinkThroughRoute,
  pairingRouteTo,
  proofKeyRecoveriesDue,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent, useRef } from "react";

import { connectPairingUrl, reachesEnvironment } from "../connection/onboarding";
import { linkedEnvironmentPrefillAtom } from "../features/connection/linkedEnvironmentPrefill";
import { buildPairingUrl } from "../features/connection/pairing";
import { useNowMinuteMs } from "../lib/clock";
import { useEnvironments } from "./environments";
import { peerLinkEnvironment, useLinkHosts } from "./peerLinks";
import { useAtomCommand } from "./use-atom-command";

/** Environments this app is pairing with again right now, so every Pair again action shows it. */
const pairingAgainAtom = Atom.make<ReadonlySet<EnvironmentId>>(new Set<EnvironmentId>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("proof-key:pairing-again"),
);

/** Pairs this app with `route`'s environment through the environment that links to it. */
function usePairThroughLink() {
  const registry = useContext(RegistryContext);
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairingUrl, quiet);
  const mark = (environmentId: EnvironmentId, pairing: boolean) =>
    registry.update(pairingAgainAtom, (current) => {
      const next = new Set(current);
      if (pairing) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  return async (route: LinkThroughRoute): Promise<LinkedEnvironmentConnection> => {
    mark(route.environmentId, true);
    return connectLinkedEnvironment({
      label: route.label,
      requestPairing: async () => {
        const result = await requestPairing({
          environmentId: route.viaEnvironmentId,
          input: { environmentId: route.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: route.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          pairingUrl: buildPairingUrl(host, pairingCode),
          expectedEnvironmentId: route.environmentId,
        });
        return result._tag === "Success";
      },
    }).finally(() => mark(route.environmentId, false));
  };
}

/**
 * Pairs this app again, without asking, with each environment whose sign-in this device's key no
 * longer proves, once per loss, wherever a connected environment's full-access link can get it a
 * pairing. The rest wait for the user's Pair again.
 */
export function ProofKeyRecoveryCoordinator() {
  const { environments } = useEnvironments();
  const lost = environments
    .filter((environment) => environment.needsPairing === true)
    .map((environment) => environment.environmentId);
  const hosts = useLinkHosts(lost.length > 0);
  const now = DateTime.makeUnsafe(useNowMinuteMs());
  const pairThroughLink = usePairThroughLink();
  const tried = useRef<ReadonlySet<EnvironmentId>>(new Set());
  const routable = lost.filter(
    (environmentId) => pairingRouteTo({ environmentId, hosts, now }) !== null,
  );
  const recover = useEffectEvent(() => {
    const recoveries = proofKeyRecoveriesDue({ lost, hosts, now, tried: tried.current });
    tried.current = recoveries.tried;
    for (const route of recoveries.due) void pairThroughLink(route);
  });
  const recoveryKey = `${lost.join("\n")}|${routable.join("\n")}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pairing asks the linking host over the network once a lost key and a link to pair through are both known
  useEffect(() => {
    recover();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new loss or a new link to pair through is the trigger, not a value the body reads
  }, [recoveryKey]);
  return null;
}

/**
 * The Pair again action for an environment this device lost the key for: through a connected
 * environment's full-access link when one can get a pairing, otherwise on the add-environment
 * screen, with the machine filled in, for a pairing link from it.
 */
export function usePairAgain(): (environmentId: EnvironmentId) => Promise<void> {
  const { environments } = useEnvironments();
  const hosts = useLinkHosts(environments.some((environment) => environment.needsPairing === true));
  const pairThroughLink = usePairThroughLink();
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const navigation = useNavigation();
  return async (environmentId) => {
    const environment = environments.find((saved) => saved.environmentId === environmentId);
    if (environment === undefined) return;
    const route = pairingRouteTo({ environmentId, hosts, now: DateTime.nowUnsafe() });
    const outcome = route === null ? null : await pairThroughLink(route);
    if (outcome?.type === "connected") return;
    setPrefill({
      environmentId,
      label: outcome?.label ?? environment.label,
      host: (outcome?.type === "manual" ? outcome.host : null) ?? environment.displayUrl,
    });
    navigation.navigate("ConnectionsNew", { linked: environmentId });
  };
}

/** Whether this app is pairing with `environmentId` again right now. */
export function usePairingAgain(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    pairingAgainAtom,
    (current) => environmentId !== null && current.has(environmentId),
  );
}
