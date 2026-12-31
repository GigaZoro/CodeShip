import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  type PeerIntroductionRequest,
  type PeerLink,
  PeerLinkError,
} from "@t3tools/contracts/peerLink";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

import * as PeerLinks from "./PeerLinks.ts";

const findLink = (links: ReadonlyArray<PeerLink>, name: string) => {
  const match = links.find((link) => link.environmentId === name);
  if (match) return Effect.succeed(match);
  const named = links.filter((link) => link.label === name);
  if (named.length === 1 && named[0]) return Effect.succeed(named[0]);
  return Effect.fail(
    new PeerLinkError({
      reason: "unknown_link",
      message:
        named.length === 0
          ? `This machine has no link to ${name}.`
          : `Several links are named ${name}. Use the environment id from t3 environment list.`,
    }),
  );
};

const unavailable = (peer: PeerLinks.ResolvedPeerLink) =>
  new PeerLinkError({
    reason: "unreachable",
    message: `This machine could not reach ${peer.link.label} at ${peer.url} for the introduction.`,
  });

export const introduce = Effect.fn("IntroducePeers.introduce")(function* (
  first: string,
  second: string,
  access: AuthMcpClientAccess,
) {
  const links = yield* PeerLinks.PeerLinks;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  if (!(yield* links.enabled))
    return yield* new PeerLinkError({
      reason: "disabled",
      message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
    });
  const stored = yield* links.listStored;
  const left = yield* findLink(stored, first);
  const right = yield* findLink(stored, second);
  if (left.environmentId === right.environmentId)
    return yield* new PeerLinkError({
      reason: "self",
      message: "Choose two different linked machines.",
    });
  const resolve = Effect.fn("IntroducePeers.resolve")(function* (link: PeerLink) {
    const peer = yield* links.resolve(link.environmentId);
    if (peer.link.access !== "full-access")
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `Introducing machines requires full access to ${peer.link.label}.`,
      });
    if (!peer.capabilities.peerIntroduction)
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `Update T3.CodeShip on ${peer.link.label} to introduce machines.`,
      });
    return peer;
  });
  const [b, c] = yield* Effect.all([resolve(left), resolve(right)], { concurrency: 2 });
  const run = Hex.encode(yield* random.randomBytes(32).pipe(Effect.orDie));

  const send = Effect.fn("IntroducePeers.send")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    other: PeerLinks.ResolvedPeerLink,
    payload: PeerIntroductionRequest,
  ) {
    const api = yield* PeerLinks.clientForLink(http, peer.url);
    const response = yield* api
      .introduce({
        headers: { authorization: `Bearer ${peer.token}` },
        payload,
      })
      .pipe(
        Effect.timeout("30 seconds"),
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (
              error._tag === "EnvironmentHttpUnauthorizedError" ||
              (HttpClientError.isHttpClientError(error) && error.response?.status === 401)
            ) {
              yield* links.recordRejected(peer.link.environmentId);
              return yield* new PeerLinkError({
                reason: "expired",
                message: `${peer.link.label} no longer accepts this link. Link ${peer.link.label} again from this machine.`,
              });
            }
            if (
              error._tag === "EnvironmentHttpForbiddenError" ||
              error._tag === "EnvironmentHttpInternalServerError"
            )
              return yield* new PeerLinkError({
                reason: "pairing_rejected",
                message: `${peer.link.label} could not authorize this introduction.`,
              });
            return yield* unavailable(peer);
          }),
        ),
      );
    switch (response.status) {
      case "disabled":
        return yield* new PeerLinkError({
          reason: "disabled",
          message: `Linked environments is off on ${peer.link.label}.`,
        });
      case "stale":
        return yield* new PeerLinkError({
          reason: "expired",
          message: `The link from ${peer.link.label} to ${other.link.label} has expired or was rejected. Unlink ${other.link.label} on ${peer.link.label} first, then try again.`,
        });
      case "relink":
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `This link predates introductions. Link ${peer.link.label} again from this machine.`,
        });
      case "denied":
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: `${peer.link.label} refused the introduction. Check full access and managed policy.`,
        });
      case "failed": {
        const from = peer.link.label;
        const to = `${other.link.label} at ${other.url}`;
        const messages = {
          unreachable: `${from} could not reach ${to}.`,
          wrong_environment: `${from} reached a different machine when connecting to ${to}.`,
          certificate: `${from} rejected the certificate for ${to}.`,
          incompatible: `Update T3.CodeShip on ${other.link.label} to introduce machines.`,
          storage: `${from} could not save or recover the introduction. Check storage on ${from}.`,
          refused: `${from} could not verify the introduction with ${to}.`,
        };
        return yield* new PeerLinkError({
          reason:
            response.reason === "refused"
              ? "pairing_rejected"
              : response.reason === "certificate" || response.reason === "wrong_environment"
                ? "unreachable"
                : response.reason,
          message: messages[response.reason],
        });
      }
      default:
        return response;
    }
  });

  const prepared: Array<readonly [PeerLinks.ResolvedPeerLink, PeerLinks.ResolvedPeerLink]> = [];
  const prepare = Effect.fn("IntroducePeers.prepare")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    other: PeerLinks.ResolvedPeerLink,
  ) {
    const answer = yield* send(peer, other, {
      action: "prepare",
      run,
      other: other.link.environmentId,
      url: other.url,
      access,
    });
    if (answer.status !== "ready") return yield* unavailable(peer);
    prepared.push([peer, other]);
    return answer.existing;
  });
  const direction = Effect.fn("IntroducePeers.direction")(function* (
    from: PeerLinks.ResolvedPeerLink,
    to: PeerLinks.ResolvedPeerLink,
    existing: boolean,
  ) {
    if (!existing) {
      const issued = yield* send(to, from, { action: "issue", run });
      if (issued.status !== "issued") return yield* unavailable(to);
      const accepted = yield* send(from, to, {
        action: "accept",
        run,
        credential: issued.credential,
      });
      if (accepted.status !== "ok") return yield* unavailable(from);
    }
    return { from: from.link.label, to: to.link.label, existing };
  });

  const unconfirmed: string[] = [];
  return yield* Effect.gen(function* () {
    const hasC = yield* prepare(b, c);
    const hasB = yield* prepare(c, b);
    const results = [yield* direction(c, b, hasB), yield* direction(b, c, hasC)];
    for (const [peer, other] of prepared) {
      const answer = yield* send(peer, other, { action: "finish", run });
      if (answer.status !== "ok") return yield* unavailable(peer);
    }
    return results;
  }).pipe(
    // Reserve the last 30 seconds of each two-minute preparation for cancellation.
    Effect.timeoutOrElse({
      duration: "90 seconds",
      orElse: () =>
        Effect.fail(
          new PeerLinkError({
            reason: "unreachable",
            message: `The introduction between ${b.link.label} at ${b.url} and ${c.link.label} at ${c.url} timed out.`,
          }),
        ),
    }),
    Effect.onError(() =>
      Effect.forEach(
        prepared,
        ([peer, other]) =>
          send(peer, other, { action: "cancel", run }).pipe(
            Effect.flatMap((answer) =>
              answer.status === "ok" ? Effect.void : Effect.fail(unavailable(peer)),
            ),
            Effect.catch(() =>
              Effect.sync(() => {
                unconfirmed.push(peer.link.label);
              }),
            ),
          ),
        { concurrency: 2, discard: true },
      ),
    ),
    Effect.mapError((error) =>
      unconfirmed.length === 0
        ? error
        : new PeerLinkError({
            reason: error.reason,
            message: `${error.message} Could not confirm cleanup on ${unconfirmed.join(", ")}. Check Linked environments and Authorized clients there.`,
          }),
    ),
  );
});
