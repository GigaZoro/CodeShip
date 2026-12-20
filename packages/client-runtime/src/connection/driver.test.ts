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
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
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
});
