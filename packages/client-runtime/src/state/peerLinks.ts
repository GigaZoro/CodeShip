import {
  type EnvironmentId,
  type PeerLinkSummary,
  type PeerLinkThreadInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  connectLinkedEnvironment,
  followLinkedThread,
  keepLinkedThreadView,
  type LinkedEnvironmentConnection,
  type LinkedThreadView,
} from "../linkedThread.ts";
import { request, subscribe } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
} from "./runtime.ts";

/** The environment a client reads through, and the linked environment's thread it reads. */
export interface LinkedThreadViewTarget {
  readonly environmentId: EnvironmentId;
  readonly input: PeerLinkThreadInput;
}

const threadViewKey = ({ environmentId, input }: LinkedThreadViewTarget) =>
  JSON.stringify({
    environmentId,
    input: { environmentId: input.environmentId, threadId: input.threadId },
  });

export function createPeerLinkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:list",
    tag: WS_METHODS.peerLinksList,
    // Listing probes every linked environment, so a list stays fresh briefly.
    staleTimeMs: 10_000,
  });
  // Names only, for opening linked threads with thread read access; it probes nothing.
  const names = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:names",
    tag: WS_METHODS.peerLinksNames,
    staleTimeMs: 10_000,
  });
  const refreshLinks = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: {} }));
      registry.refresh(names({ environmentId, input: {} }));
    });
  /**
   * What a view of the thread last showed. It outlives the subscription for a while, so coming
   * back to the view shows the thread at once while the stream starts again.
   */
  const lastThreadView = Atom.family((key: string) =>
    Atom.make<LinkedThreadView | null>(null).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`environment-data:peer-links:last-thread-view:${key}`),
    ),
  );
  /**
   * A linked environment's thread, streamed while a view reads it. The subscription ends with its
   * last reader, which closes the stream at the linked environment too.
   */
  const threadView = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as LinkedThreadViewTarget;
    const kept = lastThreadView(key);
    const stream = runtime
      .atom(({ registry }) =>
        followStreamInEnvironment(
          environmentId,
          Stream.suspend(() =>
            followLinkedThread({
              items: subscribe(WS_METHODS.peerLinksSubscribeThread, input),
              historyPage: (cursor) =>
                request(WS_METHODS.peerLinksThreadHistoryPage, { ...input, cursor }),
              previous: registry.get(kept),
            }),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-stream:${key}`));
    return Atom.readable(
      (get) => {
        const live = get(stream);
        if (AsyncResult.isSuccess(live)) {
          get.set(kept, keepLinkedThreadView(get.once(kept), live.value));
        }
        return live;
      },
      (refresh) => refresh(stream),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-view:${key}`));
  });
  const settlements = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:settlements",
    tag: WS_METHODS.listSettlementRequests,
  });
  return {
    settlements,
    decideSettlement: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:decide-settlement",
      tag: WS_METHODS.decideSettlementRequest,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(settlements({ environmentId, input: {} }))),
    }),
    list,
    names,
    /**
     * Rereads `environmentId`'s link names when they lack one of `wanted`, however fresh they
     * are. Links made elsewhere (the CLI, another client, a batch) are not pushed, so a reader
     * that meets a machine the names lack asks once more; a read under way already answers it.
     */
    refreshNamesLacking: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      wanted: ReadonlyArray<EnvironmentId>,
    ) => {
      const atom = names({ environmentId, input: {} });
      const result = registry.get(atom);
      if (!AsyncResult.isSuccess(result) || result.waiting) return;
      const known = new Set(result.value.links.map((link) => link.environmentId));
      if (wanted.every((id) => known.has(id))) return;
      registry.refresh(atom);
    },
    link: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link",
      tag: WS_METHODS.peerLinksLink,
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
    // Leaves the list alone: a batch refreshes it once, when it ends (`runLinkBatch`).
    linkInBatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link-in-batch",
      tag: WS_METHODS.peerLinksLink,
    }),
    unlink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:unlink",
      tag: WS_METHODS.peerLinksUnlink,
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
    threadView: (target: LinkedThreadViewTarget) => threadView(threadViewKey(target)),
    lastThreadView: (target: LinkedThreadViewTarget) => lastThreadView(threadViewKey(target)),
    /** One item of a linked environment's thread in full, for a row the reader opened. */
    threadItem: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:peer-links:thread-item",
      tag: WS_METHODS.peerLinksThreadItem,
      idleTtlMs: 0,
    }),
    /** Asks for a one-time pairing with a linked environment. Its answer is a credential: never cached. */
    pairClient: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-client",
      tag: WS_METHODS.peerLinksPairClient,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.environmentId]),
      },
    }),
    /** Asks for a pairing code from a linked environment, to link another one there. Never cached. */
    pairLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-link",
      tag: WS_METHODS.peerLinksPairLink,
    }),
    // An agent's link card. One answer per card at a time.
    answerRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:answer-request",
      tag: WS_METHODS.peerLinksAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
  };
}

const EXPIRY_WARNING_DAYS = 5;

export type PeerLinkHealth =
  | { readonly kind: "reachable"; readonly expiresInDays: number | null }
  | { readonly kind: "unreachable"; readonly detail: string | null }
  | { readonly kind: "failing"; readonly detail: string }
  | { readonly kind: "expired" };

/**
 * Listing only checks that the peer answers, so a link whose last call failed
 * (the peer revoked it, say) is `failing` with the recorded reason; the next
 * successful call clears it. `versionWarning` is shown on its own whatever the
 * health, so a last error that repeats it is not a second detail.
 */
export function peerLinkHealth(link: PeerLinkSummary, now: DateTime.Utc): PeerLinkHealth {
  if (link.status === "expired" || DateTime.isLessThanOrEqualTo(link.expiresAt, now)) {
    return { kind: "expired" };
  }
  const lastError = link.lastError === link.versionWarning ? null : link.lastError;
  // The peer refuses the token: only the recorded reason, which says to link again, helps.
  if (link.status === "rejected") {
    return {
      kind: "failing",
      detail: link.lastError ?? "",
    };
  }
  if (link.status === "unreachable") return { kind: "unreachable", detail: lastError };
  if (lastError !== null) return { kind: "failing", detail: lastError };
  const days = Math.ceil(Duration.toDays(DateTime.distance(now, link.expiresAt)));
  return { kind: "reachable", expiresInDays: days <= EXPIRY_WARNING_DAYS ? days : null };
}

/** A linked machine, and the environment that can get a pairing code from it. */
export interface LinkThroughRoute {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}

/**
 * The machines `sourceEnvironmentId` can link to without a pasted code: those another of the
 * client's environments reaches over a full-access link that answers. For this client
 * itself there is no source environment to exclude. `hosts` are environments
 * the client is connected to and manages access on, the only ones it may ask.
 */
export function linkThroughRoutes(input: {
  readonly sourceEnvironmentId: EnvironmentId | null;
  readonly hosts: ReadonlyArray<LinkHost>;
  readonly now: DateTime.Utc;
}): ReadonlyMap<EnvironmentId, LinkThroughRoute> {
  const routes = new Map<EnvironmentId, LinkThroughRoute>();
  for (const host of input.hosts) {
    if (host.environmentId === input.sourceEnvironmentId) continue;
    for (const link of host.links) {
      if (
        link.environmentId === input.sourceEnvironmentId ||
        routes.has(link.environmentId) ||
        !pairsThroughLink(link, input.now)
      ) {
        continue;
      }
      routes.set(link.environmentId, linkThroughRoute(host, link));
    }
  }
  return routes;
}

/** An environment the client is connected to and manages access on, with the links it holds. */
export interface LinkHost {
  readonly environmentId: EnvironmentId;
  readonly links: ReadonlyArray<PeerLinkSummary>;
}

export const pairsThroughLink = (link: PeerLinkSummary, now: DateTime.Utc) =>
  link.access === "full-access" && peerLinkHealth(link, now).kind === "reachable";

const linkThroughRoute = (host: LinkHost, link: PeerLinkSummary): LinkThroughRoute => ({
  viaEnvironmentId: host.environmentId,
  environmentId: link.environmentId,
  label: link.label,
  urls: link.urls,
});

/** The first of `hosts` that can get this client a pairing with `environmentId`, as `linkThroughRoutes` decides. */
export function pairingRouteTo(input: {
  readonly environmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<LinkHost>;
  readonly now: DateTime.Utc;
}): LinkThroughRoute | null {
  for (const host of input.hosts) {
    if (host.environmentId === input.environmentId) continue;
    const link = host.links.find(
      (link) => link.environmentId === input.environmentId && pairsThroughLink(link, input.now),
    );
    if (link !== undefined) return linkThroughRoute(host, link);
  }
  return null;
}

/**
 * Lost environments a host can pair again through a link, not yet tried this app session. `lost`
 * holds only proven key losses, never a revoked or expired sign-in, so a link never undoes a
 * revocation. Windows of one app can hold different keys, so each pairing would lose the other's:
 * an environment lost again after its pairing waits for the user's Pair again.
 */
export function proofKeyRecoveriesDue(input: {
  readonly lost: ReadonlyArray<EnvironmentId>;
  readonly hosts: ReadonlyArray<LinkHost>;
  readonly now: DateTime.Utc;
  readonly tried: ReadonlySet<EnvironmentId>;
}): {
  readonly due: ReadonlyArray<LinkThroughRoute>;
  readonly tried: ReadonlySet<EnvironmentId>;
} {
  const tried = new Set(input.tried);
  const due: Array<LinkThroughRoute> = [];
  for (const environmentId of input.lost) {
    if (tried.has(environmentId)) continue;
    const route = pairingRouteTo({ environmentId, hosts: input.hosts, now: input.now });
    if (route === null) continue;
    tried.add(environmentId);
    due.push(route);
  }
  return { due, tried };
}

/** Environments this client is pairing with again right now, each with the attempt under way. */
export const pairingAgainAtom = Atom.make<
  ReadonlyMap<EnvironmentId, Promise<LinkedEnvironmentConnection>>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("proof-key:pairing-again"));

/**
 * Pairs this client with `route`'s environment through the environment that links to it. A
 * pairing already under way is joined, so a second action never asks the host for another code.
 */
export function pairAgainThroughLink(
  registry: AtomRegistry.AtomRegistry,
  route: LinkThroughRoute,
  steps: Omit<Parameters<typeof connectLinkedEnvironment>[0], "label">,
): Promise<LinkedEnvironmentConnection> {
  const underWay = registry.get(pairingAgainAtom).get(route.environmentId);
  if (underWay !== undefined) return underWay;
  const attempt: Promise<LinkedEnvironmentConnection> = connectLinkedEnvironment({
    label: route.label,
    ...steps,
  }).finally(() =>
    registry.update(pairingAgainAtom, (current) => {
      if (current.get(route.environmentId) !== attempt) return current;
      const next = new Map(current);
      next.delete(route.environmentId);
      return next;
    }),
  );
  registry.update(pairingAgainAtom, (current) =>
    new Map(current).set(route.environmentId, attempt),
  );
  return attempt;
}
