import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  type LinkThroughRoute,
  pairAgainThroughLink,
  pairingAgainAtom,
  pairingRouteTo,
  proofKeyRecoveriesDue,
} from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { useContext, useEffect, useEffectEvent, useRef } from "react";

import { connectPairing, reachesEnvironment } from "../connection/onboarding";
import { useNowMinute } from "../hooks/useNowMinute";
import { environmentIdsKey } from "./environmentAtomList";
import { readEnvironment, useEnvironments } from "./environments";
import { addEnvironmentPrefillAtom } from "./linkedThreadView";
import { peerLinkEnvironment, readLinkHosts, useLinkHosts } from "./peerLinks";
import { useAtomCommand } from "./use-atom-command";

/** Pairs this client with `route`'s environment through the environment that links to it. */
export function usePairThroughLink() {
  const registry = useContext(RegistryContext);
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairing, quiet);
  return (route: LinkThroughRoute) =>
    pairAgainThroughLink(registry, route, {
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
          host,
          pairingCode,
          expectedEnvironmentId: route.environmentId,
        });
        return result._tag === "Success";
      },
    });
}

/**
 * Pairs this client again, without asking, with each environment whose sign-in this device's key
 * no longer proves, once per app session, wherever a connected environment's full-access link can
 * get it a pairing. The rest wait for the user's Pair again.
 */
export function ProofKeyRecoveryCoordinator() {
  const { environments } = useEnvironments();
  const lost = environments
    .filter((environment) => environment.needsPairing === true)
    .map((environment) => environment.environmentId);
  const hosts = useLinkHosts(lost.length > 0);
  const now = DateTime.makeUnsafe(useNowMinute());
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
  const recoveryKey = `${environmentIdsKey(lost)}|${environmentIdsKey(routable)}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pairing asks the linking host over the network once a lost key and a link to pair through are both known
  useEffect(() => {
    recover();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new loss or a new link to pair through is the trigger, not a value the body reads
  }, [recoveryKey]);
  return null;
}

/**
 * The Pair again action for an environment this device lost the key for: through a connected
 * environment's full-access link when one can get a pairing, otherwise in the add-environment
 * dialog, with the machine filled in, for a pairing link from it. `onLeave` runs just before it
 * opens that dialog's page, so a popover the action sits in can close.
 */
export function usePairAgain(options?: {
  readonly onLeave?: (() => void) | undefined;
}): (environmentId: EnvironmentId) => Promise<void> {
  const pairThroughLink = usePairThroughLink();
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const navigate = useNavigate();
  return async (environmentId) => {
    const environment = readEnvironment(environmentId);
    if (environment === null) return;
    const route = pairingRouteTo({
      environmentId,
      hosts: readLinkHosts(),
      now: DateTime.nowUnsafe(),
    });
    const outcome = route === null ? null : await pairThroughLink(route);
    if (outcome?.type === "connected") return;
    setPrefill({
      environmentId,
      label: outcome?.label ?? environment.label,
      host: (outcome?.type === "manual" ? outcome.host : null) ?? environment.displayUrl,
    });
    options?.onLeave?.();
    void navigate({ to: "/settings/connections" });
  };
}

/** Whether this client is pairing with `environmentId` again right now. */
export function usePairingAgain(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    pairingAgainAtom,
    (current) => environmentId !== null && current.has(environmentId),
  );
}
