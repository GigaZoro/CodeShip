import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { installClaudeOAuthToken, listClaudeOAuthTokenStatus } from "./claudeOAuthToken.ts";
import * as ProviderInstanceRegistrySync from "./ProviderInstanceRegistrySync.ts";

const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const appendNoStoreHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, NO_STORE_HEADERS)),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "providers",
  Effect.fnUntraced(function* (handlers) {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const registrySync = yield* ProviderInstanceRegistrySync.ProviderInstanceRegistrySync;

    return handlers
      .handle(
        "setClaudeToken",
        Effect.fn("environment.providers.setClaudeToken")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthProvidersManageScope);
          yield* appendNoStoreHeaders;
          const result = yield* installClaudeOAuthToken(args.payload).pipe(
            Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
            Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
            Effect.catchTags({
              ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
            }),
          );
          if (result.status === "installed") {
            yield* registrySync.catchUp.pipe(
              Effect.catchTags({
                ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
              }),
            );
          }
          return result;
        }),
      )
      .handle(
        "claudeTokenStatus",
        Effect.fn("environment.providers.claudeTokenStatus")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthProvidersManageScope);
          yield* appendNoStoreHeaders;
          return yield* listClaudeOAuthTokenStatus().pipe(
            Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
            Effect.catchTags({
              ServerSettingsError: (error) => failEnvironmentInternal("internal_error", error),
            }),
          );
        }),
      );
  }),
);
