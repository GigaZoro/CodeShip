import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerIntroduction from "./PeerIntroduction.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * The introducer uses its link session. Its peers exchange a recipient-bound grant directly.
 * These credentials stay outside agent tools and their stored arguments and results.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const introductions = yield* PeerIntroduction.PeerIntroduction;
    const peerRequest = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* noStore;
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      return request;
    });
    const authenticate = Effect.gen(function* () {
      const request = yield* peerRequest;
      return yield* auth.authenticateMcpClient(request).pipe(
        Effect.mapError((error) =>
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              })
            : new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
        ),
      );
    });
    return handlers
      .handle(
        "introduce",
        Effect.fn("environment.peerLink.introduce")(function* ({ payload }) {
          return yield* introductions.request(yield* authenticate, payload);
        }),
      )
      .handle(
        "exchangeIntroduction",
        Effect.fn("environment.peerLink.exchangeIntroduction")(function* ({ payload }) {
          yield* peerRequest;
          return yield* introductions
            .exchange(payload)
            .pipe(
              Effect.mapError(
                () => new EnvironmentHttpForbiddenError({ message: "Introduction refused." }),
              ),
            );
        }),
      )
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const caller = yield* authenticate;
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      );
  }),
);
