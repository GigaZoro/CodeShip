import type { AuthMcpClientAccess, AuthMcpTokenError } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import type * as SqlClient from "effect/sql/SqlClient";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as PeerHttp from "./http.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

class PeerTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink) {}

export const descriptorOf = (
  environmentId: string,
  label: string,
  capabilities: Partial<ExecutionEnvironmentDescriptor["capabilities"]> = {},
): ExecutionEnvironmentDescriptor => ({
  environmentId: EnvironmentId.make(environmentId),
  label,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
    ...capabilities,
  },
});

/** An environment's own sessions and pairing links, on a database and secret store of its own. */
export const layerEnvironmentAuth = (
  prefix: string,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true, ...settings })),
    Layer.provide(Sqlite.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

/**
 * The environment a link points at, as it runs: its descriptor, MCP OAuth,
 * and `/mcp` with `tools` behind the real client authenticator, on a real
 * socket. The descriptor can be swapped, as when its address comes to answer
 * as another environment, and every bearer it receives is recorded.
 */
export const servePeer = <E, R, E2 = never, R2 = never>(
  initial: ExecutionEnvironmentDescriptor,
  tools: Layer.Layer<never, E, R>,
  /** More of its HTTP routes, whose handlers get the same auth and settings. */
  routes: Layer.Layer<never, E2, R2> = Layer.empty,
  options: {
    readonly threads?: typeof McpToolAccessTestkit.liveThreadsLayer;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  } = {},
) =>
  Effect.gen(function* () {
    const descriptor = yield* Ref.make(initial);
    const bearers = yield* Ref.make<ReadonlyArray<string>>([]);
    const probes = yield* Ref.make(0);
    const renewalError = yield* Ref.make<AuthMcpTokenError["error"] | undefined>(undefined);
    const asleep = yield* Ref.make(false);
    const unanswered = yield* Queue.unbounded<void>();
    const wake = yield* Deferred.make<void>();
    const contacts = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
    const layerRecordContacts = Layer.mock(PeerLinks.PeerLinks)({
      renewOnContact: (environmentId) => Ref.update(contacts, (seen) => [...seen, environmentId]),
    });
    const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Ref.get(descriptor).pipe(Effect.map((current) => current.environmentId)),
      getDescriptor: Ref.get(descriptor),
    });
    const authContext = yield* Layer.build(
      layerEnvironmentAuth("t3-peer-link-peer-", options.settings),
    );
    const layerRecordBearers = HttpRouter.middleware(
      (httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.url === "/oauth/mcp/token") {
            const error = yield* Ref.get(renewalError);
            if (
              error !== undefined &&
              new URLSearchParams(yield* request.text).get("grant_type") ===
                "urn:ietf:params:oauth:grant-type:token-exchange"
            ) {
              return yield* HttpServerResponse.json(
                { error, error_description: "Renewal refused." },
                { status: 400 },
              );
            }
          }
          if (request.url.startsWith("/.well-known/t3/environment")) {
            yield* Ref.update(probes, (count) => count + 1);
            if (yield* Ref.get(asleep)) {
              yield* Queue.offer(unanswered, undefined);
              yield* Deferred.await(wake);
              return yield* Effect.die("the peer was closed while asleep");
            }
          }
          const authorization = request.headers.authorization;
          if (authorization !== undefined) {
            yield* Ref.update(bearers, (seen) => [...seen, authorization]);
          }
          return yield* httpEffect;
        }),
      { global: true },
    );
    const layerRoutes = Layer.mergeAll(
      HttpApiBuilder.layer(PeerTestApi).pipe(
        Layer.provide(
          McpOAuthHttp.layer.pipe(
            Layer.provide(McpOAuth.layer.pipe(Layer.provide(layerRecordContacts))),
            Layer.provide(
              Layer.mock(CloudLink.CloudLink)({
                linkState: () =>
                  Effect.succeed({
                    linked: false,
                    cloudUserId: null,
                    relayUrl: null,
                    relayIssuer: null,
                    publishAgentActivity: false,
                  }),
              }),
            ),
          ),
        ),
        Layer.provide(PeerHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      McpHttpServer.layerMcpTransport(tools).pipe(
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        Layer.provide(
          McpOAuth.layerMcpClientAuthenticator.pipe(Layer.provide(layerRecordContacts)),
        ),
        // Read tools check a calling thread; a linked environment calls with none.
        Layer.provide(options.threads ?? McpToolAccessTestkit.liveThreadsLayer),
      ),
      routes,
    ).pipe(
      Layer.provide(layerRecordBearers),
      Layer.provide(layerEnvironment),
      Layer.provide(Layer.succeedContext(authContext)),
    );
    // Its own socket, so two peers in one test answer at two addresses.
    const socket = yield* Layer.build(NodeHttpServer.layerTest.pipe(Layer.fresh));
    // Fresh, so the peer never shares a toolkit or MCP server with the
    // environment that links to it in the same test.
    yield* HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provide(Layer.succeedContext(authContext)),
      Layer.fresh,
      Layer.provide(Layer.succeedContext(socket)),
      Layer.build,
    );
    yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
    const address = Context.get(socket, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    const url = `http://127.0.0.1:${address.port}`;
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    return {
      url,
      auth,
      /** `token` as a release before v2026.1202.4 signed it: the same session, marked `plk: 1`. */
      legacyLinkToken: (token: string) =>
        Effect.gen(function* () {
          const secrets = Context.get(authContext, ServerSecretStore.ServerSecretStore);
          const signer = yield* PayloadSigner.fromSecret(
            yield* secrets.getOrCreateRandom("server-signing-key", 32),
          );
          const payload = base64UrlEncode(
            base64UrlDecodeUtf8(token.split(".")[0]!).replace(/"plk":\d+/, '"plk":1'),
          );
          return `${payload}.${yield* signer.sign(payload)}`;
        }).pipe(Effect.provideContext(authContext)),
      /** Its settings, as for turning its Linked environments beta off. */
      settings: Context.get(authContext, ServerSettings.ServerSettingsService),
      descriptor,
      bearers,
      renewalError,
      /** The linked environments that called in or renewed here, in order, as a renewal trigger. */
      contacts,
      /** How often its descriptor was asked for, as a probe of whether it answers. */
      probes,
      /** While set, its descriptor never answers, as a machine that is asleep. */
      asleep,
      /** One entry per descriptor request it left unanswered while asleep. */
      unanswered,
      /** The sessions linking created there, which its Connections lists. */
      linkedSessions: auth
        .listSessions()
        .pipe(
          Effect.map((sessions) =>
            sessions.filter((session) => session.client.label?.startsWith("T3.CodeShip · ")),
          ),
        ),
    };
  });

export type ServedPeer = Effect.Success<ReturnType<typeof servePeer>>;

/**
 * The environment that links: its own database and secret store, reaching
 * peers over plain HTTP. Provide it to anything built on its links.
 */
export const layerLinkingEnvironment = <E = never>(
  descriptor: ExecutionEnvironmentDescriptor,
  secrets: typeof ServerSecretStore.layer = ServerSecretStore.layer,
  database: Layer.Layer<
    SqlClient.SqlClient,
    E | Layer.Error<typeof Sqlite.layerMemory>
  > = Sqlite.layerMemory,
) =>
  PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provideMerge(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
    Layer.provideMerge(database),
    Layer.provideMerge(Layer.mergeAll(secrets, FetchHttpClient.layer)),
    // Peers here are served on 127.0.0.1, so only `localhost` stands for this machine.
    Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
    // Services that act for this environment, such as delegation, name it too.
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(descriptor.environmentId),
        getDescriptor: Effect.succeed(descriptor),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-here-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

/** Links `links` to `peer` with a fresh pairing code from it. */
export const linkTo = (
  links: PeerLinks.PeerLinks["Service"],
  peer: ServedPeer,
  access: AuthMcpClientAccess = "auto",
) =>
  peer.auth
    .issuePairingCredential()
    .pipe(
      Effect.flatMap((pairing) =>
        links.link({ url: peer.url, pairingCode: pairing.credential, access }),
      ),
    );

/**
 * Swaps the token the linking environment holds for its link to `peer` for the form a release
 * before v2026.1202.4 signed, as a link made then still holds, and returns that form.
 */
export const outdateStoredLinkToken = Effect.fn("outdateStoredLinkToken")(function* (
  linking: {
    readonly sql: SqlClient.SqlClient;
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
  },
  peer: ServedPeer,
  environmentId: EnvironmentId,
) {
  const [row] = yield* linking.sql<{ readonly secret_name: string }>`
    SELECT secret_name FROM peer_environment_links WHERE environment_id = ${environmentId}
  `;
  const stored = Option.getOrThrow(yield* linking.secrets.get(row!.secret_name));
  const legacy = yield* peer.legacyLinkToken(new TextDecoder().decode(stored));
  yield* linking.secrets.set(row!.secret_name, new TextEncoder().encode(legacy));
  return legacy;
});

/**
 * Runs `effect` with a failed probe retrying at once: the retry waits from when the
 * failure arrives, which a test on the test clock cannot await.
 */
export const retryProbesAtOnce = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    return yield* effect.pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: (duration) =>
          Duration.equals(duration, PeerLinks.PROBE_RETRY_DELAY)
            ? Effect.void
            : clock.sleep(duration),
      }),
    );
  });
