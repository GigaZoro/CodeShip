import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PayloadSigner from "./PayloadSigner.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "./utils.ts";

/**
 * Every shape of session claims a released server signed, written out as it was signed. A client
 * keeps its token across updates, so each must still verify, or be refused with a code its client
 * acts on and then upgrade. Add the shape a release starts to sign; never edit or remove one.
 */
const RELEASED_CLAIMS: ReadonlyArray<{
  readonly name: string;
  readonly claims: Record<string, unknown>;
  /** Admitted as it is, or refused everywhere but the renewal that reissues it as current. */
  readonly outcome: "admitted" | "renews";
  /** What the row it was issued with holds. */
  readonly session: Parameters<SessionStore.SessionStore["Service"]["issue"]>[0];
}> = [
  {
    name: "browser session, claims v2 from older releases",
    outcome: "admitted",
    claims: {
      v: 2,
      kind: "session",
      sub: "browser",
      scopes: ["orchestration:read", "orchestration:operate"],
      method: "browser-session-cookie",
    },
    session: { scopes: ["orchestration:read", "orchestration:operate"] },
  },
  {
    name: "browser session",
    outcome: "admitted",
    claims: {
      v: 1,
      kind: "session",
      sub: "browser",
      scopes: ["orchestration:read", "orchestration:operate"],
      method: "browser-session-cookie",
    },
    session: { scopes: ["orchestration:read", "orchestration:operate"] },
  },
  {
    name: "renewable DPoP session",
    outcome: "admitted",
    claims: {
      v: 1,
      kind: "session",
      sub: "managed-relay-bootstrap",
      scopes: ["orchestration:read"],
      method: "dpop-access-token",
      jkt: "relay-proof-key",
      rnw: 1,
    },
    session: {
      subject: "managed-relay-bootstrap",
      method: "dpop-access-token",
      scopes: ["orchestration:read"],
      proofKeyThumbprint: "relay-proof-key",
      renewalWindow: Duration.days(30),
    },
  },
  {
    name: "MCP client with a mode ceiling",
    outcome: "admitted",
    claims: {
      v: 1,
      kind: "session",
      sub: "mcp-client",
      scopes: ["orchestration:read", "orchestration:operate"],
      method: "bearer-access-token",
      rtc: "auto-accept-edits",
    },
    session: {
      subject: "mcp-client",
      method: "bearer-access-token",
      scopes: ["orchestration:read", "orchestration:operate"],
      runtimeModeCeiling: "auto-accept-edits",
    },
  },
  {
    name: "peer link, plk 1 (before v2026.1202.4)",
    outcome: "renews",
    claims: {
      v: 1,
      kind: "session",
      sub: "mcp-client",
      scopes: ["orchestration:read", "orchestration:operate"],
      method: "bearer-access-token",
      rtc: "auto-accept-edits",
      plk: 1,
      ple: "environment-laptop",
    },
    session: {
      subject: "mcp-client",
      method: "bearer-access-token",
      scopes: ["orchestration:read", "orchestration:operate"],
      runtimeModeCeiling: "auto-accept-edits",
      peerLink: true,
      peerEnvironmentId: EnvironmentId.make("environment-laptop"),
    },
  },
  {
    name: "peer link, plk 2",
    outcome: "admitted",
    claims: {
      v: 1,
      kind: "session",
      sub: "mcp-client",
      scopes: ["orchestration:read"],
      method: "bearer-access-token",
      plk: 2,
      ple: "environment-laptop",
    },
    session: {
      subject: "mcp-client",
      method: "bearer-access-token",
      scopes: ["orchestration:read"],
      peerLink: true,
      peerEnvironmentId: EnvironmentId.make("environment-laptop"),
    },
  },
];

const layerSessionStore = SessionStore.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-box")),
    }),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-session-claims-compat-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect.each(RELEASED_CLAIMS)(
  "still admits a token a released server signed: $name",
  (released) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const signer = yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("server-signing-key", 32),
      );
      const issued = yield* sessions.issue(released.session);
      const now = yield* DateTime.now;
      const payload = base64UrlEncode(
        JSON.stringify({
          ...released.claims,
          sid: issued.sessionId,
          iat: now.epochMilliseconds,
          exp: DateTime.add(now, { days: 1 }).epochMilliseconds,
        }),
      );
      const token = `${payload}.${yield* signer.sign(payload)}`;

      const admitted =
        released.outcome === "admitted"
          ? yield* sessions.verify(token)
          : yield* Effect.gen(function* () {
              const refused = yield* sessions.verify(token).pipe(Effect.flip);
              expect(refused._tag).toBe("PeerLinkTokenOutdatedError");
              const legacy = yield* sessions.verify(token, { acceptLegacyPeerLink: true });
              if (!SessionStore.isLegacyPeerLinkSession(legacy)) {
                return yield* Effect.die("An outdated peer link verified as a current one.");
              }
              const renewed = yield* sessions.reissuePeerLinkToken(
                legacy,
                DateTime.add(now, { days: 2 }),
              );
              return yield* sessions.verify(renewed);
            });

      expect({
        sessionId: admitted.sessionId,
        subject: admitted.subject,
        method: admitted.method,
        scopes: admitted.scopes as ReadonlyArray<AuthEnvironmentScope>,
        runtimeModeCeiling: admitted.runtimeModeCeiling,
        peerEnvironmentId: admitted.peerEnvironmentId,
      }).toEqual({
        sessionId: issued.sessionId,
        subject: released.claims.sub,
        method: released.claims.method,
        scopes: released.claims.scopes,
        runtimeModeCeiling: released.claims.rtc,
        peerEnvironmentId: released.claims.ple,
      });
    }).pipe(Effect.provide(layerSessionStore)),
);

/** The claims that decide which format a token is: changing one of them changes the format. */
const formatOf = (claims: Record<string, unknown>) => ({
  v: claims.v,
  kind: claims.kind,
  method: claims.method,
  plk: claims.plk,
  rnw: claims.rnw,
});

// A release that starts signing a new format must list it above, which keeps the old ones admitted.
it.effect.each(RELEASED_CLAIMS)("signs only a released format today: $name", (released) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const issued = yield* sessions.issue(released.session);
    const [payload = ""] = issued.token.split(".");
    const signed = JSON.parse(base64UrlDecodeUtf8(payload)) as Record<string, unknown>;

    expect(RELEASED_CLAIMS.map(({ claims }) => formatOf(claims))).toContainEqual(formatOf(signed));
  }).pipe(Effect.provide(layerSessionStore)),
);
