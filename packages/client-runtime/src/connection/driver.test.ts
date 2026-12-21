import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import { credentialMissingError, proofKeyLostError } from "./errors.ts";
import {
  BearerConnectionTarget,
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("connectOverRoutes", () => {
  const failEachRoute = (failures: Record<string, ConnectionAttemptError>) =>
    ConnectionDriver.connectOverRoutes(
      ENTRY,
      () => Effect.succeed("answered" as const),
      (route) => Effect.fail(failures[(route.target as SshConnectionTarget).connectionId]!),
    ).pipe(Effect.scoped, Effect.flip);
  const unreachable = new ConnectionTransientError({ reason: "network", detail: "Unreachable." });
  const keyLost = { _tag: "ConnectionTransientError", hop: "device", failureCause: "key_lost" };

  it.effect("retries another route but shows the key this device lost, whichever fails first", () =>
    Effect.gen(function* () {
      const failures = yield* Effect.forEach(
        [
          { "ssh-first": proofKeyLostError(), "ssh-second": unreachable },
          { "ssh-first": unreachable, "ssh-second": proofKeyLostError() },
        ],
        failEachRoute,
      );

      expect(failures).toMatchObject([keyLost, keyLost]);
    }),
  );

  it.effect("keeps a pending approval and its code on show, since approving connects", () =>
    Effect.gen(function* () {
      const approval = new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Waiting for approval.",
        verificationCode: "code-shown-on-host",
      });
      const threeRoutes: ConnectionCatalogEntry = {
        ...ENTRY,
        alternateRoutes: [
          ...(ENTRY.alternateRoutes ?? []),
          { target: sshTarget("ssh-third"), profile: Option.none() },
        ],
      };
      const lost = proofKeyLostError();
      const orderings: ReadonlyArray<ReadonlyArray<ConnectionAttemptError>> = [
        [approval, unreachable, lost],
        [approval, lost, unreachable],
        [unreachable, approval, lost],
        [unreachable, lost, approval],
        [lost, approval, unreachable],
        [lost, unreachable, approval],
      ];

      const failures = yield* Effect.forEach(orderings, ([first, second, third]) => {
        const byId: Record<string, ConnectionAttemptError> = {
          "ssh-first": first!,
          "ssh-second": second!,
          "ssh-third": third!,
        };
        return ConnectionDriver.connectOverRoutes(
          threeRoutes,
          () => Effect.succeed("answered" as const),
          (route) => Effect.fail(byId[(route.target as SshConnectionTarget).connectionId]!),
        ).pipe(Effect.scoped, Effect.flip);
      });

      expect(failures).toEqual(orderings.map(() => approval));
    }),
  );

  it.effect("shows the host's refusal over an address with no sign-in of its own", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        detail: "The host revoked this sign-in.",
        hop: "server",
      });

      const failure = yield* failEachRoute({
        "ssh-first": credentialMissingError("ssh-first"),
        "ssh-second": refused,
      });

      expect(failure).toBe(refused);
    }),
  );

  it.effect(
    "shows a lost proof key over another route's blocked refusal, whichever fails first",
    () =>
      Effect.gen(function* () {
        const refused = new ConnectionBlockedError({
          reason: "authentication",
          detail: "The environment credential is invalid.",
          hop: "server",
          via: "direct",
        });
        const mismatch = new ConnectionBlockedError({
          reason: "configuration",
          detail: "Different environment.",
        });
        const lost = proofKeyLostError("trace-lost");

        const failures = yield* Effect.forEach(
          [
            { "ssh-first": refused, "ssh-second": lost },
            { "ssh-first": lost, "ssh-second": refused },
            { "ssh-first": mismatch, "ssh-second": lost },
          ],
          failEachRoute,
        );

        expect(failures).toEqual([lost, lost, lost]);
      }),
  );

  it.effect("retries an unreachable host as before when no route lost its key", () =>
    Effect.gen(function* () {
      const failure = yield* failEachRoute({ "ssh-first": unreachable, "ssh-second": unreachable });

      expect(failure).toBe(unreachable);
    }),
  );
});

describe("ConnectionDriver", () => {
  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (entry) =>
                Effect.succeed({
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "http://127.0.0.1:1",
                  socketUrl: "ws://127.0.0.1:1/ws",
                  httpAuthorization: null,
                  target: entry.target,
                } satisfies PreparedConnection),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
            // SSH routes have no HTTP check, so the driver never sends a request.
            FetchHttpClient.layer,
          ),
        ),
      );

      yield* driver
        .connect(ENTRY, (progress) => Ref.update(stages, (all) => [...all, progress.stage]))
        .pipe(Effect.scoped, Effect.flip);

      expect(yield* Ref.get(stages)).toEqual([
        "preparing",
        "preparing",
        "opening",
        "preparing",
        "opening",
      ]);
    }),
  );

  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target
            ? Effect.fail(refused)
            : Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "Timed out." }),
              );
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  describe("publish-only relay", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const relay = {
      target: new RelayConnectionTarget(environment),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
        detail: "The host only publishes activity.",
      }),
    };
    const unlinkedRelay = {
      ...relay,
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "relay",
        failureCause: "not_linked",
        detail: "The host is not linked to T3 Connect.",
      }),
    };
    const unreachable = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "unreachable" }),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };
    const refused = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "refused" }),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      }),
    };

    it.effect.each([
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
      {
        name: "allows retries when the relay refuses for another reason",
        primary: unreachable,
        alternates: [unlinkedRelay],
        expected: unreachable.failure,
      },
      {
        name: "keeps a direct route's host refusal when a second direct route is unreachable",
        primary: refused,
        alternates: [unreachable, relay],
        expected: refused.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );

    it.effect("still tries a later silent direct route after the first one fails", () =>
      Effect.gen(function* () {
        const usable = new BearerConnectionTarget({ ...environment, connectionId: "usable" });
        const connection = {
          prepared: { target: usable } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: unreachable.target,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [{ target: usable, profile: Option.none() }, relay],
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) =>
            route.target === usable
              ? Effect.succeed(connection)
              : Effect.fail(route.target === relay.target ? relay.failure : unreachable.failure),
        ).pipe(Effect.scoped);

        expect(lease.prepared).toBe(connection.prepared);
      }),
    );
  });
});
