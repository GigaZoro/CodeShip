import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type PeerIntroductionExchange,
  type PeerIntroductionExchangeResult,
  type PeerIntroductionRequest,
  type PeerIntroductionResult,
  PeerLinkError,
} from "@t3tools/contracts/peerLink";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { issueLinkCode, LINK_CODE_TTL, revokeLinkCode } from "./PeerLinkBack.ts";
import { makeRecovery } from "./PeerIntroductionRecovery.ts";
import * as PeerLinks from "./PeerLinks.ts";

const MAX_PENDING_INTRODUCTIONS = 256;

export const mayIntroduce = (
  caller: EnvironmentAuth.McpClientSession,
  ceiling: RuntimeMode | undefined,
) => caller.peerEnvironmentId !== undefined && PeerLinks.mayPair(caller, ceiling);

export class PeerIntroduction extends Context.Service<
  PeerIntroduction,
  {
    readonly request: (
      caller: EnvironmentAuth.McpClientSession,
      input: PeerIntroductionRequest,
    ) => Effect.Effect<PeerIntroductionResult>;
    readonly exchange: (
      input: PeerIntroductionExchange,
    ) => Effect.Effect<PeerIntroductionExchangeResult, PeerLinkError>;
  }
>()("t3/peer/PeerIntroduction") {}

interface Preparation {
  readonly run: string;
  readonly owner: AuthSessionId;
  readonly via: EnvironmentId;
  readonly introducer: string;
  readonly other: EnvironmentId;
  readonly url: string;
  readonly access: AuthMcpClientAccess;
  readonly existing: boolean;
  readonly verifier: Redacted.Redacted<string>;
  readonly lock: Semaphore.Semaphore;
  issued?: { readonly label: string; readonly digest: string };
  session?: AuthSessionId;
  stored?: boolean;
  finished: boolean;
}

const refused = () =>
  new PeerLinkError({
    reason: "pairing_rejected",
    message: "The machines did not agree to this introduction.",
  });

const isLinkError = Schema.is(PeerLinkError);

const failureReason = (error: {
  readonly _tag: string;
}): Extract<PeerIntroductionResult, { status: "failed" }>["reason"] => {
  if (isLinkError(error)) {
    if (error.answeredAs !== undefined) return "wrong_environment";
    if (error.certificateRejected) return "certificate";
    if (
      error.reason === "unreachable" ||
      error.reason === "incompatible" ||
      error.reason === "storage"
    )
      return error.reason;
  }
  if (PeerLinks.certificateErrorCode(error)) return "certificate";
  if (error._tag === "HttpClientError" || error._tag === "TimeoutError") return "unreachable";
  if (EnvironmentAuth.isServerAuthInternalError(error)) return "storage";
  return "refused";
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const scope = yield* Effect.scope;
  const recovery = yield* makeRecovery;
  const pending = new Map<string, Preparation>();
  const hash = (value: Redacted.Redacted<string>) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(Redacted.value(value)))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const rollback = Effect.fn("PeerIntroduction.rollback")(function* (entry: Preparation) {
    if (pending.get(entry.run) !== entry && !entry.finished) return false;
    const confirmed = yield* recovery.rollback(entry.run, entry.owner);
    if (pending.get(entry.run) === entry) pending.delete(entry.run);
    return confirmed;
  });

  const prepare = Effect.fn("PeerIntroduction.prepare")(function* (
    caller: EnvironmentAuth.McpClientSession,
    input: Extract<PeerIntroductionRequest, { action: "prepare" }>,
  ) {
    const self = yield* environment.getEnvironmentId;
    const via = caller.peerEnvironmentId;
    if (!via || self === via || self === input.other || input.other === via)
      return yield* refused();
    const stored = yield* links.get(input.other);
    if (Option.isSome(stored) && !PeerLinks.isCurrentLink(stored.value, yield* DateTime.now))
      return { status: "stale" } as const;
    const existing = Option.isSome(stored);
    const verifier = Redacted.make(Hex.encode(yield* random.randomBytes(32).pipe(Effect.orDie)));
    const entry: Preparation = {
      ...input,
      owner: caller.sessionId,
      via,
      introducer: PeerLinks.linkingMachineName(caller.label),
      existing,
      verifier,
      lock: Semaphore.makeUnsafe(1),
      finished: false,
    };
    if (pending.has(input.run) || pending.size >= MAX_PENDING_INTRODUCTIONS)
      return yield* refused();
    pending.set(input.run, entry);
    yield* entry.lock
      .withPermits(1)(recovery.begin(entry.run, entry.owner))
      .pipe(Effect.onError(() => Effect.sync(() => pending.delete(entry.run))));
    // If the coordinator disappears, a provisional link must not become permanent.
    yield* Effect.sleep(LINK_CODE_TTL).pipe(
      Effect.andThen(
        entry.lock.withPermits(1)(
          Effect.suspend(() => {
            if (pending.get(input.run) !== entry) return Effect.void;
            return rollback(entry).pipe(Effect.asVoid);
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Peer introduction expiry failed.", { reason: error.reason }),
      ),
      Effect.forkIn(scope, { uninterruptible: false }),
    );
    return { status: "ready", existing } as const;
  });

  const contact = Effect.fn("PeerIntroduction.contact")(function* (entry: Preparation) {
    const target = yield* links.introductionTarget(entry.url, entry.other);
    const api = yield* PeerLinks.clientForLink(http, target.origin);
    const parties = {
      run: entry.run,
      from: yield* environment.getEnvironmentId,
      to: entry.other,
      via: entry.via,
      access: entry.access,
    };
    return { ...target, api, parties };
  });

  const issue = Effect.fn("PeerIntroduction.issue")(function* (entry: Preparation) {
    if (entry.issued) return yield* refused();
    const { api, parties, label, origin } = yield* contact(entry);
    const answer = yield* api
      .exchangeIntroduction({ payload: { ...parties, action: "confirm" } })
      .pipe(Effect.timeout(PeerLinks.probeTimeout(origin)));
    if (answer.status !== "confirmed") return yield* refused();
    const client = `${PeerLinks.LINK_CLIENT_NAME_PREFIX}${label} · via ${entry.introducer}`;
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const code = yield* issueLinkCode(auth, entry.access, {
          label: client,
          proofKeyThumbprint: `introduction:${entry.run}:${answer.challenge}`,
        });
        const credential = Redacted.make(code.credential);
        yield* recovery
          .remember(entry.run, { pairing_id: code.id })
          .pipe(Effect.onError(() => revokeLinkCode(auth, code.id).pipe(Effect.ignore)));
        entry.issued = { label: client, digest: yield* hash(credential) };
        return { status: "issued", credential } as const;
      }),
    );
  });

  const accept = Effect.fn("PeerIntroduction.accept")(function* (
    entry: Preparation,
    credential: Redacted.Redacted<string>,
  ) {
    if (entry.existing || entry.stored || Option.isSome(yield* links.get(entry.other)))
      return yield* refused();
    const { api, parties, label, origin } = yield* contact(entry);
    const answer = yield* api
      .exchangeIntroduction({
        payload: { ...parties, action: "redeem", credential, verifier: entry.verifier },
      })
      .pipe(Effect.timeout(PeerLinks.probeTimeout(origin)));
    if (answer.status !== "linked") return yield* refused();
    const probe = yield* api
      .introduce({
        headers: { authorization: `Bearer ${Redacted.value(answer.token)}` },
        payload: { action: "probe", run: entry.run },
      })
      .pipe(Effect.timeout(PeerLinks.probeTimeout(origin)));
    if (probe.status !== "ok" || !(yield* links.enabled)) return yield* refused();
    const now = yield* DateTime.now;
    yield* links
      .storeIntroduction(
        {
          environmentId: entry.other,
          label,
          urls: [origin],
          access: entry.access,
          linkedAt: now,
          expiresAt: answer.expiresAt,
          lastReachedAt: now,
          lastError: null,
        },
        answer.token,
        (secret_name) => recovery.remember(entry.run, { secret_name }),
      )
      .pipe(
        Effect.map(() => {
          entry.stored = true;
        }),
        Effect.uninterruptible,
      );
    return { status: "ok" } as const;
  });

  const exchange: PeerIntroduction["Service"]["exchange"] = Effect.fn("PeerIntroduction.exchange")(
    function* (input) {
      const entry = pending.get(input.run);
      if (
        !entry ||
        entry.finished ||
        entry.via !== input.via ||
        entry.other !== input.from ||
        input.to !== (yield* environment.getEnvironmentId) ||
        entry.access !== input.access ||
        !(yield* links.enabled)
      )
        return yield* refused();
      if (input.action === "confirm") {
        if (entry.existing) return yield* refused();
        return { status: "confirmed", challenge: yield* hash(entry.verifier) } as const;
      }
      return yield* entry.lock.withPermits(1)(
        Effect.gen(function* () {
          if (
            pending.get(input.run) !== entry ||
            entry.finished ||
            !entry.issued ||
            entry.session ||
            entry.issued.digest !== (yield* hash(input.credential))
          )
            return yield* refused();
          const approvedAtRevocationCount = yield* auth.otherSessionRevocationCount;
          const proof = `introduction:${entry.run}:${yield* hash(input.verifier)}`;
          yield* auth.consumeMcpApprovalCode(
            Redacted.value(input.credential),
            entry.access,
            true,
            proof,
          );
          const session = yield* auth.issueMcpClientSession({
            label: entry.issued.label,
            access: entry.access,
            peerLink: true,
            peerEnvironmentId: entry.other,
            client: { deviceType: "bot" },
            beforeCreate: (session_id) => recovery.remember(entry.run, { session_id }),
            approvedAtRevocationCount,
          });
          entry.session = session.sessionId;
          return {
            status: "linked",
            token: Redacted.make(session.token),
            expiresAt: DateTime.toUtc(session.expiresAt),
          } as const;
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.tapError((error) =>
      Effect.logWarning("Peer introduction exchange refused.", { reason: error._tag }),
    ),
    Effect.mapError(refused),
  );

  const request: PeerIntroduction["Service"]["request"] = Effect.fn("PeerIntroduction.request")(
    function* (caller, input) {
      const entry = pending.get(input.run);
      const allowed = mayIntroduce(caller, settings.managedPolicy?.limits?.maxRuntimeMode);
      if (input.action === "cancel" && allowed) {
        if (entry && entry.owner !== caller.sessionId) return yield* refused();
        const confirmed = yield* Effect.uninterruptible(
          entry
            ? entry.lock.withPermits(1)(rollback(entry))
            : recovery.rollback(input.run, caller.sessionId),
        );
        if (!confirmed) return yield* refused();
        return { status: "ok" } as const;
      }
      if (!(yield* links.enabled)) return { status: "disabled" } as const;
      if (
        input.action === "probe" &&
        caller.peerLink &&
        entry?.session === caller.sessionId &&
        entry.other === caller.peerEnvironmentId &&
        caller.access === entry.access
      )
        return { status: "ok" } as const;
      if (!allowed) {
        const status =
          caller.peerLink && caller.peerEnvironmentId === undefined ? "relink" : "denied";
        yield* Effect.logWarning("Peer introduction denied.", { reason: status });
        return { status } as const;
      }
      if (input.action === "prepare") return yield* Effect.uninterruptible(prepare(caller, input));
      if (!entry || entry.owner !== caller.sessionId) return yield* refused();
      return yield* entry.lock.withPermits(1)(
        Effect.gen(function* () {
          if (pending.get(input.run) !== entry || entry.finished) return yield* refused();
          if (input.action === "issue") return yield* issue(entry);
          if (input.action === "accept") return yield* accept(entry, input.credential);
          if (input.action !== "finish" || (!entry.existing && !entry.stored))
            return yield* refused();
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* recovery.remember(entry.run, { finished_at: yield* Clock.currentTimeMillis });
              entry.finished = true;
              pending.delete(input.run);
            }),
          );
          return { status: "ok" } as const;
        }),
      );
    },
    // Transport errors can include the credential-bearing request or response.
    Effect.catch((error) => {
      const reason = failureReason(error);
      return Effect.logWarning("Peer introduction failed.", { reason, type: error._tag }).pipe(
        Effect.as({ status: "failed", reason } as const),
      );
    }),
  );

  return PeerIntroduction.of({ request, exchange });
});

export const layer = Layer.effect(PeerIntroduction, make);
