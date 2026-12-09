import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServer } from "effect/http";
import {
  disableTailscaleServe,
  ensureTailscaleServe,
  readTailscaleServeRootHolder,
  readTailscaleServeRoutesTo,
  readTailscaleStatus,
  type TailscaleCommandError,
  type TailscaleServeHttpsDisabledError,
  type TailscaleStatusParseError,
} from "@t3tools/tailscale";

import { loopbackUrlHostForAddress } from "./startupAccess.ts";

export const TAILSCALE_SERVE_REPAIR_INTERVAL = Duration.seconds(30);

type TailscaleServeFailure =
  | TailscaleCommandError
  | TailscaleStatusParseError
  | TailscaleServeHttpsDisabledError;

const isUnsupportedTargetError = (cause: TailscaleServeFailure): boolean =>
  cause._tag === "TailscaleCommandExitError" && cause.stderrDiagnostic === "unsupported-target";

const unsupportedTargetMessage = (localHost: string): string =>
  `Tailscale Serve left off; this Tailscale install can only proxy to localhost, not ${localHost}. Bind --host 127.0.0.1 or 0.0.0.0 instead`;

const tailscaleFailureKey = (stage: "holder" | "ensure", cause: TailscaleServeFailure): string =>
  cause._tag === "TailscaleCommandExitError"
    ? `${stage}:${cause._tag}:${cause.stderrDiagnostic ?? String(cause.exitCode)}`
    : `${stage}:${cause._tag}`;

export const makeTailscaleServeLayer = (input: {
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleServePort: number;
  readonly tailscaleParked: Deferred.Deferred<void>;
  readonly awaitActivation: Effect.Effect<void>;
}) => {
  if (!input.tailscaleServeEnabled) {
    return Layer.empty;
  }

  return Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.gen(function* () {
        yield* Deferred.succeed(input.tailscaleParked, undefined).pipe(Effect.orDie);
        yield* input.awaitActivation;
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) {
          return null;
        }

        const localPort = address.port;
        const localHost = loopbackUrlHostForAddress(address);
        const route = {
          localPort,
          urlHost: localHost,
          localHost: localHost.replace(/^\[|\]$/gu, ""),
          servePort: input.tailscaleServePort,
        };
        const holderResult = yield* readTailscaleServeRootHolder(route.servePort, {
          host: route.localHost,
          port: localPort,
        }).pipe(Effect.result);
        if (holderResult._tag === "Failure") {
          yield* Effect.logWarning(
            "Tailscale Serve left off; its current routes could not be read",
            {
              cause: holderResult.failure,
              localPort,
              servePort: route.servePort,
            },
          );
          return {
            ...route,
            initialFailureKey: tailscaleFailureKey("holder", holderResult.failure),
          };
        }
        if (holderResult.success === "other") {
          yield* Effect.logWarning(
            "Tailscale Serve left off; its port already serves another server or app",
            { localPort, servePort: route.servePort },
          );
          return { ...route, initialFailureKey: undefined };
        }
        return yield* ensureTailscaleServe({
          localPort,
          servePort: route.servePort,
          localHost,
        }).pipe(
          Effect.as({ ...route, initialFailureKey: undefined as string | undefined }),
          Effect.tap(() =>
            Effect.logInfo("Tailscale Serve configured", {
              localPort,
              servePort: route.servePort,
            }),
          ),
          Effect.catch((cause) => {
            const unsupportedTarget = isUnsupportedTargetError(cause);
            return Effect.logWarning(
              unsupportedTarget
                ? unsupportedTargetMessage(localHost)
                : "Failed to configure Tailscale Serve",
              { cause, localPort, servePort: route.servePort },
            ).pipe(
              // Keep the route on transient startup failures (e.g. Tailscale stopped at boot)
              // so the periodic repair loop registers Serve once Tailscale recovers.
              Effect.as(
                unsupportedTarget
                  ? null
                  : { ...route, initialFailureKey: tailscaleFailureKey("ensure", cause) },
              ),
            );
          }),
        );
      }),
      (configured) =>
        configured
          ? Effect.all(
              [
                readTailscaleServeRoutesTo({
                  host: configured.localHost,
                  port: configured.localPort,
                }),
                readTailscaleStatus,
              ],
              { concurrency: 2 },
            ).pipe(
              // Another service may hold the root route by now, or it may sit under a
              // former name, where `off` would act on the current one; only ours goes.
              Effect.map(([routes, status]) =>
                routes.some(
                  (route) =>
                    route.servePort === configured.servePort &&
                    route.mount === "/" &&
                    route.owner === undefined &&
                    route.ambiguous === undefined &&
                    route.host?.toLowerCase() === status.magicDnsName?.toLowerCase(),
                ),
              ),
              Effect.result,
              Effect.flatMap((ownership) => {
                if (ownership._tag === "Failure") {
                  return Effect.logWarning(
                    "Tailscale Serve not disabled; could not verify root route ownership",
                    {
                      cause: ownership.failure,
                      servePort: configured.servePort,
                    },
                  );
                }
                if (!ownership.success) {
                  return Effect.logInfo(
                    "Tailscale Serve not disabled; no root route on this port is ours",
                    {
                      servePort: configured.servePort,
                    },
                  );
                }
                return disableTailscaleServe({ servePort: configured.servePort }).pipe(
                  Effect.tap(() =>
                    Effect.logInfo("Tailscale Serve disabled", {
                      servePort: configured.servePort,
                    }),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to disable Tailscale Serve", {
                      cause,
                      servePort: configured.servePort,
                    }),
                  ),
                );
              }),
            )
          : Effect.void,
    ).pipe(
      // Startup is not the only time the route can go missing or stale (Tailscale stopped at
      // boot, a retiring server finishing clean shutdown after this one activated, a crash, or
      // a Serve reset), so repair both missing and dead-port routes while leaving live routes
      // untouched.
      Effect.tap((configured) =>
        configured === null
          ? Effect.void
          : Effect.gen(function* () {
              let lastFailureKey = configured.initialFailureKey;
              while (true) {
                yield* Effect.sleep(TAILSCALE_SERVE_REPAIR_INTERVAL);
                const holderResult = yield* readTailscaleServeRootHolder(configured.servePort, {
                  host: configured.localHost,
                  port: configured.localPort,
                }).pipe(Effect.result);
                if (holderResult._tag === "Failure") {
                  const failureKey = tailscaleFailureKey("holder", holderResult.failure);
                  if (failureKey !== lastFailureKey) {
                    lastFailureKey = failureKey;
                    yield* Effect.logWarning("Tailscale Serve routes could not be read; retrying", {
                      cause: holderResult.failure,
                      localPort: configured.localPort,
                      servePort: configured.servePort,
                    });
                  }
                  continue;
                }
                const holder = holderResult.success;
                if (holder !== "dead" && holder !== "none") {
                  lastFailureKey = undefined;
                  continue;
                }
                const outcome = yield* ensureTailscaleServe({
                  localPort: configured.localPort,
                  servePort: configured.servePort,
                  localHost: configured.urlHost,
                }).pipe(
                  Effect.as("repaired" as const),
                  Effect.catch((cause) => {
                    if (isUnsupportedTargetError(cause)) {
                      return Effect.logWarning(unsupportedTargetMessage(configured.urlHost), {
                        cause,
                        localPort: configured.localPort,
                        servePort: configured.servePort,
                      }).pipe(Effect.as("stop" as const));
                    }
                    const failureKey = tailscaleFailureKey("ensure", cause);
                    if (failureKey !== lastFailureKey) {
                      lastFailureKey = failureKey;
                      return Effect.logWarning("Failed to repair Tailscale Serve", {
                        cause,
                        localPort: configured.localPort,
                        servePort: configured.servePort,
                      }).pipe(Effect.as("retry" as const));
                    }
                    return Effect.succeed("retry" as const);
                  }),
                );
                if (outcome === "repaired") {
                  lastFailureKey = undefined;
                  yield* Effect.logInfo("Tailscale Serve repaired", {
                    localPort: configured.localPort,
                    servePort: configured.servePort,
                  });
                } else if (outcome === "stop") {
                  return;
                }
              }
            }).pipe(Effect.forkScoped),
      ),
    ),
  );
};
