// @effect-diagnostics nodeBuiltinImport:off -- sha256 fingerprint assertion and temp dir paths.
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentProvidersHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  CLAUDE_OAUTH_TOKEN_MAX_LENGTH,
  type ClaudeOAuthTokenStatusResult,
  type SetClaudeOAuthTokenResult,
} from "@t3tools/contracts/provider";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderHttp from "./http.ts";
import * as ProviderInstanceRegistrySync from "./ProviderInstanceRegistrySync.ts";

class ProvidersTestApi extends HttpApi.make("environment").add(EnvironmentProvidersHttpApi) {}

const VALID_TOKEN = "sk-ant-oat01-synthetic-valid-token_ABC-123";
const SECOND_VALID_TOKEN = "sk-ant-oat01-synthetic-rotated-token_XYZ-999";

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const principalWith = (...scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: AuthSessionId.make("providers-http-test"),
        subject: "cli",
        method: "bearer-access-token",
        scopes: new Set(scopes),
      }),
    ),
  );

const makeHarness = (options?: {
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly onCatchUp?: Effect.Effect<void>;
  readonly onUpdateProviderInstance?: Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const catchUpCount = yield* Ref.make(0);
    const clock = yield* Clock.Clock;
    const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer);
    const configLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-claude-token-http-",
    }).pipe(Layer.provide(baseLayer));
    const secretStoreLayer = ServerSecretStore.layer.pipe(
      Layer.provide(configLayer),
      Layer.provide(baseLayer),
    );
    const settingsLayer = ServerSettings.layer.pipe(
      Layer.provide(secretStoreLayer),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(configLayer),
      Layer.provide(baseLayer),
    );
    const syncLayer = Layer.succeed(ProviderInstanceRegistrySync.ProviderInstanceRegistrySync, {
      catchUp: Ref.update(catchUpCount, (count) => count + 1).pipe(
        Effect.andThen(options?.onCatchUp ?? Effect.void),
      ),
    });

    const envContext = yield* Layer.build(
      Layer.mergeAll(configLayer, secretStoreLayer, settingsLayer, syncLayer, baseLayer),
    );
    const settings = yield* ServerSettings.ServerSettingsService.pipe(Effect.provide(envContext));
    yield* settings.start;
    const exposedSettings =
      options?.onUpdateProviderInstance === undefined
        ? settings
        : {
            ...settings,
            updateProviderInstance: (...args: Parameters<typeof settings.updateProviderInstance>) =>
              options.onUpdateProviderInstance!.pipe(
                Effect.andThen(settings.updateProviderInstance(...args)),
              ),
          };

    const routesLayer = HttpApiBuilder.layer(ProvidersTestApi).pipe(
      Layer.provide(ProviderHttp.layer),
      Layer.provide(principalWith(...(options?.scopes ?? [AuthProvidersManageScope]))),
      Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, exposedSettings)),
      Layer.provide(Layer.succeedContext(envContext)),
      Layer.provide(Layer.succeed(Clock.Clock, clock)),
      Layer.provideMerge(
        HttpPlatform.layer.pipe(Layer.provideMerge(baseLayer), Layer.provideMerge(Etag.layerWeak)),
      ),
    );

    const web = HttpRouter.toWebHandler(routesLayer, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));

    const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(envContext));
    const secretStore = yield* ServerSecretStore.ServerSecretStore.pipe(Effect.provide(envContext));
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(envContext));
    const path = yield* Path.Path.pipe(Effect.provide(envContext));

    const postSetToken = (body: unknown) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request("http://127.0.0.1/api/providers/claude-token", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
        const text = await response.text();
        return {
          status: response.status,
          text,
          json: text.length > 0 ? (JSON.parse(text) as unknown) : undefined,
        };
      });

    const getStatus = () =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request("http://127.0.0.1/api/providers/claude-token/status", {
            method: "GET",
          }),
        );
        const text = await response.text();
        return {
          status: response.status,
          text,
          json: text.length > 0 ? (JSON.parse(text) as unknown) : undefined,
        };
      });

    return {
      config,
      settings,
      secretStore,
      fs,
      path,
      catchUpCount,
      postSetToken,
      getStatus,
    };
  });

it.effect("installs a token, reports unchanged without rewriting, and enforces auth scope", () =>
  Effect.gen(function* () {
    // 2026-12-08T12:00:00.000Z
    yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12, 0, 0));

    // Auth scope check: settings:write and orchestration:read are not enough.
    const unauthorized = yield* makeHarness({
      scopes: [AuthSettingsWriteScope, AuthOrchestrationReadScope],
    });
    const forbiddenSet = yield* unauthorized.postSetToken({
      instanceId: "claudeAgent",
      token: VALID_TOKEN,
    });
    assert.equal(forbiddenSet.status, 403);
    assert.deepInclude(forbiddenSet.json as Record<string, unknown>, {
      code: "insufficient_scope",
      requiredPermission: AuthProvidersManageScope,
    });
    assert.notInclude(forbiddenSet.text, VALID_TOKEN);

    const forbiddenStatus = yield* unauthorized.getStatus();
    assert.equal(forbiddenStatus.status, 403);

    // Authorized install on default claudeAgent instance.
    const harness = yield* makeHarness();
    const issuedAt = yield* Clock.currentTimeMillis;
    const first = yield* harness.postSetToken({
      instanceId: "claudeAgent",
      token: VALID_TOKEN,
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.json as SetClaudeOAuthTokenResult, {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      status: "installed",
    });
    assert.notInclude(first.text, VALID_TOKEN);
    assert.equal(yield* Ref.get(harness.catchUpCount), 1);

    // Secret lives in the secret store, never plaintext in settings.json.
    const rawSettings = yield* harness.fs.readFileString(harness.config.settingsPath);
    assert.notInclude(rawSettings, VALID_TOKEN);
    const secretName = `provider-env-${Buffer.from("claudeAgent").toString("base64url")}-${Buffer.from("CLAUDE_CODE_OAUTH_TOKEN").toString("base64url")}`;
    const storedSecret = yield* harness.secretStore.get(secretName);
    assert.equal(new TextDecoder().decode(Option.getOrThrow(storedSecret)), VALID_TOKEN);

    const effective = yield* harness.settings.getSettings;
    const claude = effective.providerInstances[ProviderInstanceId.make("claudeAgent")];
    assert.isDefined(claude);
    const oauthToken = (
      claude!.config as { oauthToken: { issuedAt: string; expiresAt: string; fingerprint: string } }
    ).oauthToken;
    assert.equal(oauthToken.fingerprint, sha256(VALID_TOKEN));
    assert.equal(Date.parse(oauthToken.issuedAt), issuedAt);
    assert.equal(
      oauthToken.expiresAt,
      DateTime.formatIso(DateTime.makeUnsafe(issuedAt + 365 * 24 * 60 * 60 * 1000)),
    );

    // Advance time and send the exact same token: must return unchanged and NOT write or catchUp.
    yield* TestClock.adjust("5 minutes");
    const beforeMtime = (yield* harness.fs.stat(harness.config.settingsPath)).mtime;
    const beforeRaw = yield* harness.fs.readFileString(harness.config.settingsPath);

    const second = yield* harness.postSetToken({
      instanceId: "claudeAgent",
      token: VALID_TOKEN,
    });
    assert.equal(second.status, 200);
    assert.deepEqual(second.json as SetClaudeOAuthTokenResult, {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      status: "unchanged",
    });
    assert.equal(yield* Ref.get(harness.catchUpCount), 1);
    const afterRaw = yield* harness.fs.readFileString(harness.config.settingsPath);
    assert.equal(afterRaw, beforeRaw);
    const afterMtime = (yield* harness.fs.stat(harness.config.settingsPath)).mtime;
    assert.deepEqual(afterMtime, beforeMtime);

    // If the stored secret drifts while settings metadata still has token A's fingerprint,
    // reinstalling token A must detect the mismatch and restore the secret instead of returning unchanged.
    yield* harness.secretStore.set(secretName, new TextEncoder().encode(SECOND_VALID_TOKEN));
    const repaired = yield* harness.postSetToken({
      instanceId: "claudeAgent",
      token: VALID_TOKEN,
    });
    assert.equal(repaired.status, 200);
    assert.deepEqual(repaired.json as SetClaudeOAuthTokenResult, {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      status: "installed",
    });
    assert.equal(yield* Ref.get(harness.catchUpCount), 2);
    assert.equal(
      new TextDecoder().decode(Option.getOrThrow(yield* harness.secretStore.get(secretName))),
      VALID_TOKEN,
    );
  }),
);

it.effect(
  "returns typed errors for unknown instance, non-Claude instance, invalid token, and invalid expiresAt",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12, 0, 0));
      const harness = yield* makeHarness();

      yield* harness.settings.updateProviderInstance({
        operation: "create",
        instanceId: ProviderInstanceId.make("my_codex"),
        instance: { driver: ProviderDriverKind.make("codex"), displayName: "My Codex" },
      });

      // Unknown instance
      const unknown = yield* harness.postSetToken({
        instanceId: "claudeAgent_missing",
        token: VALID_TOKEN,
      });
      assert.equal(unknown.status, 404);
      assert.equal(
        (unknown.json as { _tag?: string })._tag,
        "ClaudeOAuthTokenUnknownInstanceError",
      );
      assert.notInclude(unknown.text, VALID_TOKEN);

      // Explicit non-Claude instance
      const nonClaudeExplicit = yield* harness.postSetToken({
        instanceId: "my_codex",
        token: VALID_TOKEN,
      });
      assert.equal(nonClaudeExplicit.status, 400);
      assert.equal(
        (nonClaudeExplicit.json as { _tag?: string })._tag,
        "ClaudeOAuthTokenNotClaudeInstanceError",
      );
      assert.notInclude(nonClaudeExplicit.text, VALID_TOKEN);

      // Built-in default non-Claude instance
      const nonClaudeDefault = yield* harness.postSetToken({
        instanceId: "codex",
        token: VALID_TOKEN,
      });
      assert.equal(nonClaudeDefault.status, 400);
      assert.equal(
        (nonClaudeDefault.json as { _tag?: string })._tag,
        "ClaudeOAuthTokenNotClaudeInstanceError",
      );

      // Invalid tokens: wrong prefix, empty, spaces, bare prefix, > 8192 chars.
      const invalidTokens = [
        "",
        "sk-ant-api03-secret-not-oauth",
        "sk-ant-oat01-",
        "sk-ant-oat01-has spaces inside",
        `sk-ant-oat01-${"a".repeat(CLAUDE_OAUTH_TOKEN_MAX_LENGTH)}`,
      ];
      for (const badToken of invalidTokens) {
        const response = yield* harness.postSetToken({
          instanceId: "claudeAgent",
          token: badToken,
        });
        assert.equal(response.status, 400);
        assert.equal(
          (response.json as { _tag?: string })._tag,
          "ClaudeOAuthTokenInvalidTokenError",
        );
        if (badToken.length > 0) {
          assert.notInclude(response.text, badToken);
        }
      }

      // Malformed expiresAt (including invalid calendar rollover like Feb 30)
      for (const badDate of ["not-a-date", "2027-02-30", "2027/06/01", "2027-6-1", ""]) {
        const response = yield* harness.postSetToken({
          instanceId: "claudeAgent",
          token: VALID_TOKEN,
          expiresAt: badDate,
        });
        assert.equal(response.status, 400);
        assert.deepInclude(response.json as Record<string, unknown>, {
          _tag: "ClaudeOAuthTokenInvalidExpiresAtError",
          reason: "malformed",
        });
        assert.notInclude(response.text, VALID_TOKEN);
      }

      // Past expiresAt (date-only and timestamp)
      for (const pastDate of ["2020-01-01", "2026-12-08", "2026-12-08T12:00:00.000Z"]) {
        const response = yield* harness.postSetToken({
          instanceId: "claudeAgent",
          token: VALID_TOKEN,
          expiresAt: pastDate,
        });
        assert.equal(response.status, 400);
        assert.deepInclude(response.json as Record<string, unknown>, {
          _tag: "ClaudeOAuthTokenInvalidExpiresAtError",
          reason: "in_past",
        });
        assert.notInclude(response.text, VALID_TOKEN);
      }
    }),
);

it.effect("applies expiresAt override and returns status without tokens or emails", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12, 0, 0));
    const harness = yield* makeHarness();

    const workId = ProviderInstanceId.make("claudeAgent_work");
    yield* harness.settings.updateProviderInstance({
      operation: "create",
      instanceId: workId,
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "alice@example.com (Work)",
      },
    });
    yield* harness.settings.updateProviderInstance({
      operation: "create",
      instanceId: ProviderInstanceId.make("codex_extra"),
      instance: {
        driver: ProviderDriverKind.make("codex"),
        displayName: "bob@example.com",
      },
    });

    const installWork = yield* harness.postSetToken({
      instanceId: workId,
      token: VALID_TOKEN,
      expiresAt: "2027-06-15",
    });
    assert.equal(installWork.status, 200);
    assert.deepEqual(installWork.json as SetClaudeOAuthTokenResult, {
      instanceId: workId,
      status: "installed",
    });

    // Re-sending the same token with the same expiresAt is unchanged; changing expiresAt updates it.
    const unchangedWork = yield* harness.postSetToken({
      instanceId: workId,
      token: VALID_TOKEN,
      expiresAt: "2027-06-15",
    });
    assert.deepEqual(unchangedWork.json as SetClaudeOAuthTokenResult, {
      instanceId: workId,
      status: "unchanged",
    });

    const updatedExpiry = yield* harness.postSetToken({
      instanceId: workId,
      token: VALID_TOKEN,
      expiresAt: "2027-08-20",
    });
    assert.deepEqual(updatedExpiry.json as SetClaudeOAuthTokenResult, {
      instanceId: workId,
      status: "installed",
    });

    const installDefault = yield* harness.postSetToken({
      instanceId: "claudeAgent",
      token: SECOND_VALID_TOKEN,
      expiresAt: "2027-09-01T18:30:00.000Z",
    });
    assert.equal(installDefault.status, 200);

    const statusResponse = yield* harness.getStatus();
    assert.equal(statusResponse.status, 200);
    assert.notInclude(statusResponse.text, VALID_TOKEN);
    assert.notInclude(statusResponse.text, SECOND_VALID_TOKEN);
    assert.notInclude(statusResponse.text, "alice@example.com");
    assert.notInclude(statusResponse.text, "bob@example.com");

    const parsed = statusResponse.json as ClaudeOAuthTokenStatusResult;
    assert.deepEqual(parsed.instances, [
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        tokenSet: true,
        fingerprintPrefix: sha256(SECOND_VALID_TOKEN).slice(0, 12),
        expiresAt: "2027-09-01T18:30:00.000Z",
      },
      {
        instanceId: workId,
        tokenSet: true,
        fingerprintPrefix: sha256(VALID_TOKEN).slice(0, 12),
        expiresAt: "2027-08-20T00:00:00.000Z",
      },
    ]);
  }),
);

it.effect("preserves a concurrent settings edit during token save without lost updates", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12, 0, 0));
    const editEnteredLock = yield* Deferred.make<void>();
    const installReachedLock = yield* Deferred.make<void>();
    const releaseEdit = yield* Deferred.make<void>();
    const harness = yield* makeHarness({
      onUpdateProviderInstance: Deferred.succeed(installReachedLock, undefined).pipe(Effect.asVoid),
    });

    // Hold the settings write semaphore with a concurrent edit touching both global settings and
    // the same claudeAgent instance while the HTTP token install blocks on the semaphore.
    const concurrentEdit = yield* harness.settings
      .updateProviderInstance(
        {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("claudeAgent"),
          instance: {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Concurrent Edit",
            environment: [{ name: "KEEP_CONCURRENT", value: "yes", sensitive: false }],
          },
        },
        { defaultTheme: "nord" },
        {
          prepare: () =>
            Deferred.succeed(editEnteredLock, undefined).pipe(
              Effect.andThen(Deferred.await(releaseEdit)),
              Effect.as({ patch: { defaultTheme: "nord" } }),
            ),
        },
      )
      .pipe(Effect.forkChild);

    yield* Deferred.await(editEnteredLock);

    const tokenInstall = yield* harness
      .postSetToken({
        instanceId: "claudeAgent",
        token: VALID_TOKEN,
        expiresAt: "2027-07-01",
      })
      .pipe(Effect.forkChild);

    // Wait until the HTTP token install has actually reached updateProviderInstance before releasing.
    yield* Deferred.await(installReachedLock);
    yield* Deferred.succeed(releaseEdit, undefined);
    yield* Fiber.join(concurrentEdit);
    const installResult = yield* Fiber.join(tokenInstall);

    assert.equal(installResult.status, 200);
    assert.deepEqual(installResult.json as SetClaudeOAuthTokenResult, {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      status: "installed",
    });

    const finalSettings = yield* harness.settings.getSettings;
    assert.equal(finalSettings.defaultTheme, "nord");
    const claude = finalSettings.providerInstances[ProviderInstanceId.make("claudeAgent")];
    assert.equal(claude?.displayName, "Concurrent Edit");
    assert.equal(
      claude?.environment?.find((variable) => variable.name === "KEEP_CONCURRENT")?.value,
      "yes",
    );
    assert.equal(
      claude?.environment?.find((variable) => variable.name === "CLAUDE_CODE_OAUTH_TOKEN")?.value,
      VALID_TOKEN,
    );
    assert.equal(
      (claude?.config as { oauthToken?: { expiresAt: string } })?.oauthToken?.expiresAt,
      "2027-07-01T00:00:00.000Z",
    );
  }),
);
