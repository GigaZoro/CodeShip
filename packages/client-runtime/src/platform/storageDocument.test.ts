import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as TokenStore from "../authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  DpopConnectionCredential,
  RelayConnectionRegistration,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "../connection/model.ts";
import {
  PullRequestRoutingPermissions,
  makePullRequestRoutingPermissions,
} from "../connection/pullRequestRoutingPermissions.ts";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  catalogRoutes,
  setRoutesInCatalog,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
} from "./storageDocument.ts";

const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocument);

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const decodeCatalogDocument = Schema.decodeUnknownSync(ConnectionCatalogDocument);

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
});
const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  connectionId: "bearer-1",
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: ENVIRONMENT_ID,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://remote.example.test",
  wsBaseUrl: "wss://remote.example.test",
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({
  token: "bearer-token",
});
const REMOTE_TOKEN = new TokenStore.RemoteDpopAccessToken({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  endpoint: {
    httpBaseUrl: "https://remote.example.test",
    wsBaseUrl: "wss://remote.example.test",
    providerKind: "cloudflare_tunnel",
  },
  accessToken: "dpop-token",
  expiresAtEpochMs: 1_000_000,
  dpopThumbprint: "thumbprint",
});

describe("ConnectionCatalogDocument", () => {
  it.effect("persists explicit GitHub trust and forgets it when a connection is removed", () =>
    Effect.gen(function* () {
      let document = EMPTY_CONNECTION_CATALOG_DOCUMENT;
      const entry = { target: BEARER_TARGET, profile: Option.some(BEARER_PROFILE), enabled: true };
      const storage = {
        read: Effect.sync(() => document.githubRoutingPermissions ?? []),
        write: (githubRoutingPermissions: NonNullable<typeof document.githubRoutingPermissions>) =>
          Effect.gen(function* () {
            document = yield* decodeConnectionCatalogDocument({
              ...document,
              githubRoutingPermissions,
            }).pipe(Effect.orDie);
          }),
      };
      const permissions = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* permissions.get(entry)).toBe("off");
      yield* permissions.set(entry, "read");
      const restarted = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* restarted.get(entry)).toBe("read");

      const changedEndpoint = {
        ...entry,
        profile: Option.some(
          new BearerConnectionProfile({
            ...BEARER_PROFILE,
            httpBaseUrl: "https://different.example.test",
          }),
        ),
      };
      expect(yield* restarted.get(changedEndpoint)).toBe("off");
      expect(
        yield* restarted.get({
          ...entry,
          profile: Option.some(
            new BearerConnectionProfile({
              ...BEARER_PROFILE,
              wsBaseUrl: "wss://different.example.test",
            }),
          ),
        }),
      ).toBe("off");
      expect(
        yield* restarted.get({ target: RELAY_TARGET, profile: Option.none(), enabled: true }),
      ).toBe("off");
      yield* restarted.set(entry, "read-write");
      expect(yield* restarted.get(entry)).toBe("read-write");
      yield* restarted.forget(ENVIRONMENT_ID);
      expect(yield* restarted.get(entry)).toBe("off");
      const afterRemoval = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* afterRemoval.get(entry)).toBe("off");

      yield* permissions.set(entry, "read");
      document = removeConnectionFromCatalog(document, ENVIRONMENT_ID);
      const afterCatalogRemoval = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* afterCatalogRemoval.get(entry)).toBe("off");
    }),
  );

  it.effect("requires explicit trust for primary, relay, and SSH connections independently", () =>
    Effect.gen(function* () {
      const permissions = yield* makePullRequestRoutingPermissions({
        read: Effect.succeed([]),
        write: () => Effect.void,
      });
      const entries = [
        {
          target: new PrimaryConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Local",
            httpBaseUrl: "http://localhost:3000",
            wsBaseUrl: "ws://localhost:3000",
          }),
          profile: Option.none(),
          enabled: true,
        },
        { target: RELAY_TARGET, profile: Option.none(), enabled: true },
        {
          enabled: true,
          target: new SshConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "SSH",
            connectionId: "ssh-1",
          }),
          profile: Option.some(
            new SshConnectionProfile({
              environmentId: ENVIRONMENT_ID,
              label: "SSH",
              connectionId: "ssh-1",
              target: { alias: "work", hostname: "work.example.test", username: "maria", port: 22 },
            }),
          ),
        },
      ];
      for (const entry of entries) {
        expect(yield* permissions.get(entry)).toBe("off");
        yield* permissions.set(entry, "read");
        expect(yield* permissions.get(entry)).toBe("read");
        yield* permissions.set(entry, "off");
        expect(yield* permissions.get(entry)).toBe("off");
      }
    }),
  );

  it.effect("does not enable GitHub routing when permission persistence fails", () =>
    Effect.gen(function* () {
      const entry = { target: BEARER_TARGET, profile: Option.some(BEARER_PROFILE), enabled: true };
      expect(yield* (yield* PullRequestRoutingPermissions).get(entry)).toBe("off");
      const permissions = yield* makePullRequestRoutingPermissions({
        read: Effect.succeed([]),
        write: () =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: "storage unavailable",
            }),
          ),
      });
      yield* permissions.set(entry, "read-write").pipe(Effect.flip);
      expect(yield* permissions.get(entry)).toBe("off");
    }),
  );

  it("replaces obsolete connection metadata without discarding a reusable DPoP token", () => {
    const bearer = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const relayTarget = new RelayConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Remote",
    });
    const relay = registerConnectionInCatalog(
      bearer,
      new RelayConnectionRegistration({ target: relayTarget }),
    );

    expect(relay.targets).toEqual([relayTarget]);
    expect(relay.profiles).toEqual([]);
    expect(relay.credentials).toEqual([]);
    expect(relay.remoteDpopTokens).toEqual([REMOTE_TOKEN]);
  });

  it("removes every catalog record owned by an explicit disconnect", () => {
    const registered = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    expect(removeConnectionFromCatalog(registered, ENVIRONMENT_ID)).toEqual(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
    );
  });

  it("stores a DPoP token for a registered relay environment", () => {
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new RelayConnectionRegistration({ target: RELAY_TARGET }),
    );

    expect(putRemoteDpopTokenInCatalog(registered, REMOTE_TOKEN)).toEqual({
      ...registered,
      remoteDpopTokens: [REMOTE_TOKEN],
    });
  });

  it("ignores a late DPoP token after the environment is removed", () => {
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new RelayConnectionRegistration({ target: RELAY_TARGET }),
    );
    const removed = removeConnectionFromCatalog(registered, ENVIRONMENT_ID);

    expect(putRemoteDpopTokenInCatalog(removed, REMOTE_TOKEN)).toEqual(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
    );
  });

  it("does not store DPoP tokens for a different environment or connection kind", () => {
    const bearer = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const otherRelay = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: EnvironmentId.make("environment-2"),
          label: "Other relay",
        }),
      }),
    );

    expect(putRemoteDpopTokenInCatalog(bearer, REMOTE_TOKEN)).toBe(bearer);
    expect(putRemoteDpopTokenInCatalog(otherRelay, REMOTE_TOKEN)).toBe(otherRelay);
  });

  it("decodes a document written before the disabled list existed", () => {
    const decoded = decodeCatalogDocument({
      schemaVersion: 1,
      targets: [],
      profiles: [],
      credentials: [],
      remoteDpopTokens: [],
    });

    expect(decoded.disabledEnvironmentIds).toEqual([]);
  });

  it("switches a saved environment off and back on without touching its records", () => {
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    const disabled = setConnectionEnabledInCatalog(registered, ENVIRONMENT_ID, false);
    expect(disabled.disabledEnvironmentIds).toEqual([ENVIRONMENT_ID]);
    expect(disabled.targets).toEqual(registered.targets);
    expect(disabled.credentials).toEqual(registered.credentials);
    expect(
      setConnectionEnabledInCatalog(disabled, ENVIRONMENT_ID, false).disabledEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);

    expect(
      setConnectionEnabledInCatalog(disabled, ENVIRONMENT_ID, true).disabledEnvironmentIds,
    ).toEqual([]);
    expect(
      registerConnectionInCatalog(
        disabled,
        new BearerConnectionRegistration({
          target: BEARER_TARGET,
          profile: BEARER_PROFILE,
          credential: BEARER_CREDENTIAL,
        }),
      ).disabledEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);
    expect(removeConnectionFromCatalog(disabled, ENVIRONMENT_ID).disabledEnvironmentIds).toEqual(
      [],
    );
  });

  it("persists the normalized SSH profile and its paired token beside its target", () => {
    const target = new SshConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "SSH",
      connectionId: "ssh-1",
    });
    const profile = new SshConnectionProfile({
      connectionId: target.connectionId,
      environmentId: target.environmentId,
      label: target.label,
      target: {
        alias: "devbox",
        hostname: "devbox.example.test",
        username: "developer",
        port: 22,
      },
    });
    const document = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new SshConnectionRegistration({ target, profile, credential: BEARER_CREDENTIAL }),
    );

    expect(document.targets).toEqual([target]);
    expect(document.profiles).toEqual([profile]);
    expect(document.credentials).toEqual([
      { connectionId: target.connectionId, credential: BEARER_CREDENTIAL },
    ]);
    // Removing the route forgets its token too.
    expect(removeConnectionFromCatalog(document, ENVIRONMENT_ID).credentials).toEqual([]);
  });

  describe("pairing one address of a host again", () => {
    const address = (connectionId: string, httpBaseUrl: string, extra: object = {}) => {
      const target = new BearerConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Remote",
        connectionId,
      });
      const profile = new BearerConnectionProfile({
        connectionId,
        environmentId: ENVIRONMENT_ID,
        label: "Remote",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
        ...extra,
      });
      return { target, profile };
    };
    const https = address("https-1", "https://remote.example.test/");
    const magicDns = address("https-2", "https://remote.tailnet-1.ts.net/");
    const lan = address("lan-1", "http://192.168.1.20:3773/");
    const loopback = address("loopback-1", "http://127.0.0.1:3773/");
    const learned = address(
      "learned:environment-1:https://other.example.test@https-1",
      "https://other.example.test/",
      { learned: true },
    );
    const connect = address("connect-1", "https://tunnel.example.test/", {
      authorization: "t3-connect",
    });
    const deadCredential = new DpopConnectionCredential({
      accessToken: "dead-token",
      expiresAtEpochMs: 1_000,
      proofKeyThumbprint: "old-key",
    });
    const newCredential = new DpopConnectionCredential({
      accessToken: "new-token",
      expiresAtEpochMs: 2_000,
      proofKeyThumbprint: "new-key",
    });
    const all = [lan, https, magicDns, loopback, learned, connect];
    const routes = all.map((route) => route.target);
    const saved = all.reduce(
      (document, route) =>
        registerConnectionInCatalog(
          document,
          new BearerConnectionRegistration({ ...route, credential: deadCredential }),
          routes.slice(0, routes.indexOf(route.target) + 1),
        ),
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
    );
    const credentialOf = (document: ConnectionCatalogDocument, connectionId: string) =>
      document.credentials.find((value) => value.connectionId === connectionId)?.credential;

    it("gives a sign-in paired over HTTPS to the host's other encrypted addresses only", () => {
      const repaired = registerConnectionInCatalog(
        saved,
        new BearerConnectionRegistration({ ...https, credential: newCredential }),
        routes,
      );

      expect(credentialOf(repaired, https.target.connectionId)).toEqual(newCredential);
      expect(credentialOf(repaired, magicDns.target.connectionId)).toEqual(newCredential);
      expect(credentialOf(repaired, learned.target.connectionId)).toEqual(deadCredential);
      expect(credentialOf(repaired, connect.target.connectionId)).toEqual(deadCredential);
    });

    it("drops the dead sign-in of plain HTTP addresses the new one may not travel to", () => {
      const repaired = registerConnectionInCatalog(
        saved,
        new BearerConnectionRegistration({ ...https, credential: newCredential }),
        routes,
      );

      expect(credentialOf(repaired, loopback.target.connectionId)).toBeUndefined();
      expect(credentialOf(repaired, lan.target.connectionId)).toBeUndefined();
    });

    it("keeps a plain HTTP address's live sign-in once another proves the key was lost", () => {
      const boundToNewKey = new DpopConnectionCredential({
        accessToken: "lan-token",
        expiresAtEpochMs: 3_000,
        proofKeyThumbprint: "new-key",
      });
      const live: Record<string, BearerConnectionCredential | DpopConnectionCredential> = {
        [lan.target.connectionId]: boundToNewKey,
        [loopback.target.connectionId]: BEARER_CREDENTIAL,
      };

      const repaired = registerConnectionInCatalog(
        {
          ...saved,
          credentials: saved.credentials.map((value) => ({
            ...value,
            credential: live[value.connectionId] ?? value.credential,
          })),
        },
        new BearerConnectionRegistration({ ...https, credential: newCredential }),
        routes,
      );

      expect([
        credentialOf(repaired, lan.target.connectionId),
        credentialOf(repaired, loopback.target.connectionId),
      ]).toEqual([boundToNewKey, BEARER_CREDENTIAL]);
    });

    it("gives a sign-in paired over plain HTTP on the LAN to every paired address", () => {
      const repaired = registerConnectionInCatalog(
        saved,
        new BearerConnectionRegistration({ ...lan, credential: newCredential }),
        routes,
      );

      expect(credentialOf(repaired, lan.target.connectionId)).toEqual(newCredential);
      expect(credentialOf(repaired, https.target.connectionId)).toEqual(newCredential);
      expect(credentialOf(repaired, magicDns.target.connectionId)).toEqual(newCredential);
      expect(credentialOf(repaired, loopback.target.connectionId)).toEqual(newCredential);
      expect(credentialOf(repaired, learned.target.connectionId)).toEqual(deadCredential);
      expect(credentialOf(repaired, connect.target.connectionId)).toEqual(deadCredential);
    });

    const savedWith = (
      credentialFor: (connectionId: string) => DpopConnectionCredential,
    ): ConnectionCatalogDocument => {
      const document = [https, magicDns].reduce(
        (current, route) =>
          registerConnectionInCatalog(
            current,
            new BearerConnectionRegistration({ ...route, credential: deadCredential }),
            [https.target, magicDns.target],
          ),
        EMPTY_CONNECTION_CATALOG_DOCUMENT,
      );
      return {
        ...document,
        credentials: [https, magicDns].map(({ target }) => ({
          connectionId: target.connectionId,
          credential: credentialFor(target.connectionId),
        })),
      };
    };
    const unrecordedKey = new DpopConnectionCredential({
      accessToken: "unrecorded-key-token",
      expiresAtEpochMs: 1_000,
    });

    it("keeps another address's sign-in when this device's key did not change", () => {
      const healthy = new DpopConnectionCredential({
        accessToken: "full-access-token",
        expiresAtEpochMs: 3_000,
        proofKeyThumbprint: "new-key",
      });
      const repaired = registerConnectionInCatalog(
        savedWith(() => healthy),
        new BearerConnectionRegistration({ ...https, credential: newCredential }),
        [https.target, magicDns.target],
      );

      expect(credentialOf(repaired, https.target.connectionId)).toEqual(newCredential);
      expect(credentialOf(repaired, magicDns.target.connectionId)).toEqual(healthy);
    });

    it("keeps a sign-in with no recorded key while nothing proves the key was lost", () => {
      const repaired = registerConnectionInCatalog(
        savedWith(() => unrecordedKey),
        new BearerConnectionRegistration({ ...https, credential: newCredential }),
        [https.target, magicDns.target],
      );

      expect(credentialOf(repaired, magicDns.target.connectionId)).toEqual(unrecordedKey);
    });

    it("replaces a sign-in with no recorded key once another proves the key was lost", () => {
      const repaired = registerConnectionInCatalog(
        savedWith((connectionId) =>
          connectionId === https.target.connectionId ? deadCredential : unrecordedKey,
        ),
        new BearerConnectionRegistration({ ...https, credential: newCredential }),
        [https.target, magicDns.target],
      );

      expect(credentialOf(repaired, magicDns.target.connectionId)).toEqual(newCredential);
    });

    it("proves a lost key from a pre-thumbprint token's jkt claim and replaces sibling encrypted and MagicDNS routes", () => {
      const oldThumbprint = "a".repeat(43);
      const newThumbprint = "b".repeat(43);
      const makeLegacyToken = (jkt: string) => {
        const payload = Buffer.from(
          JSON.stringify({
            v: 1,
            kind: "session",
            sid: "session-1",
            sub: "one-time-token",
            method: "dpop-access-token",
            jkt,
            rnw: 1,
            iat: 0,
            exp: 1,
          }),
        ).toString("base64url");
        return new DpopConnectionCredential({
          accessToken: `${payload}.signature`,
          expiresAtEpochMs: 1_000,
        });
      };
      const legacyDead = makeLegacyToken(oldThumbprint);
      const legacyLive = makeLegacyToken(newThumbprint);
      const legacyMalformed = makeLegacyToken("   ");
      const replacementCredential = new DpopConnectionCredential({
        accessToken: "new-token",
        expiresAtEpochMs: 2_000,
        proofKeyThumbprint: newThumbprint,
      });
      const peerRelay = address("https-relay", "https://prod-peer.t3coderelay.com/");
      const magicDnsHttp = address("magic-http", "http://remote.tailnet-1.ts.net:3773/");
      const initial = [https, magicDnsHttp, lan].reduce(
        (current, route) =>
          registerConnectionInCatalog(
            current,
            new BearerConnectionRegistration({ ...route, credential: legacyDead }),
            [https.target, magicDnsHttp.target, lan.target].slice(
              0,
              [https, magicDnsHttp, lan].indexOf(route) + 1,
            ),
          ),
        EMPTY_CONNECTION_CATALOG_DOCUMENT,
      );

      const repaired = registerConnectionInCatalog(
        initial,
        new BearerConnectionRegistration({ ...peerRelay, credential: replacementCredential }),
        [https.target, magicDnsHttp.target, lan.target, peerRelay.target],
      );

      expect(credentialOf(repaired, peerRelay.target.connectionId)).toEqual(replacementCredential);
      expect(credentialOf(repaired, https.target.connectionId)).toEqual(replacementCredential);
      expect(credentialOf(repaired, magicDnsHttp.target.connectionId)).toEqual(
        replacementCredential,
      );
      expect(credentialOf(repaired, lan.target.connectionId)).toBeUndefined();

      const keptUnchanged = registerConnectionInCatalog(
        savedWith(() => legacyLive),
        new BearerConnectionRegistration({ ...https, credential: replacementCredential }),
        [https.target, magicDns.target],
      );
      expect(credentialOf(keptUnchanged, magicDns.target.connectionId)).toEqual(legacyLive);

      const keptMalformed = registerConnectionInCatalog(
        savedWith(() => legacyMalformed),
        new BearerConnectionRegistration({ ...https, credential: replacementCredential }),
        [https.target, magicDns.target],
      );
      expect(credentialOf(keptMalformed, magicDns.target.connectionId)).toEqual(legacyMalformed);
    });
  });

  it("keeps every route of an environment and drops only a removed route's records", () => {
    const withBearer = registerConnectionInCatalog(
      { ...EMPTY_CONNECTION_CATALOG_DOCUMENT, remoteDpopTokens: [REMOTE_TOKEN] },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const withRelay = registerConnectionInCatalog(
      withBearer,
      new RelayConnectionRegistration({ target: RELAY_TARGET }),
      [BEARER_TARGET, RELAY_TARGET],
    );
    expect(catalogRoutes(withRelay, ENVIRONMENT_ID)).toEqual([BEARER_TARGET, RELAY_TARGET]);
    expect(withRelay.credentials).toHaveLength(1);

    const relayOnly = setRoutesInCatalog(withRelay, ENVIRONMENT_ID, [RELAY_TARGET]);
    expect(relayOnly.targets).toEqual([RELAY_TARGET]);
    expect(relayOnly.profiles).toEqual([]);
    expect(relayOnly.credentials).toEqual([]);
    expect(relayOnly.remoteDpopTokens).toEqual([REMOTE_TOKEN]);

    const bearerOnly = setRoutesInCatalog(withRelay, ENVIRONMENT_ID, [BEARER_TARGET]);
    expect(bearerOnly.credentials).toHaveLength(1);
    expect(bearerOnly.remoteDpopTokens).toEqual([]);
  });

  it("keeps an environment's position in the catalog when its routes change", () => {
    const other = new RelayConnectionTarget({
      environmentId: EnvironmentId.make("environment-2"),
      label: "Other",
    });
    const document = {
      ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
      targets: [RELAY_TARGET, other],
    };
    expect(
      setRoutesInCatalog(document, ENVIRONMENT_ID, [BEARER_TARGET, RELAY_TARGET]).targets,
    ).toEqual([BEARER_TARGET, RELAY_TARGET, other]);
  });
});
