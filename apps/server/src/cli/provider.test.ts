// @effect-diagnostics nodeBuiltinImport:off -- sha256 assertion and temp paths in CLI tests.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  ClaudeOAuthTokenInvalidExpiresAtError,
  ClaudeOAuthTokenInvalidTokenError,
  ClaudeOAuthTokenNotClaudeInstanceError,
  ClaudeOAuthTokenUnknownInstanceError,
  type ClaudeOAuthTokenStatusResult,
  type SetClaudeOAuthTokenResult,
} from "@t3tools/contracts/provider";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderAuthRespondInput,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderAuthTargetInput,
} from "@t3tools/contracts/providerSetup";
import { WS_METHODS } from "@t3tools/contracts/wsMethods";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { Rpc, RpcGroup, RpcServer, RpcSerialization } from "effect/rpc";
import { vi } from "vite-plus/test";

import { cli } from "../binCli.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { PROVIDER_CLI_EXIT_CODES, providerCommand } from "./provider.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("provider-cli-test-session"),
          token: "synthetic-cli-bearer-token",
          method: "bearer-access-token" as const,
          scopes: [AuthProvidersManageScope],
          subject: "cli",
          client: { deviceType: "bot" as const },
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const SECRET_TOKEN = "sk-ant-oat01-super-secret-cli-token_987654321";
const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const encodeUnknownInstanceError = Schema.encodeSync(ClaudeOAuthTokenUnknownInstanceError);
const encodeNotClaudeInstanceError = Schema.encodeSync(ClaudeOAuthTokenNotClaudeInstanceError);
const encodeInvalidTokenError = Schema.encodeSync(ClaudeOAuthTokenInvalidTokenError);
const encodeInvalidExpiresAtError = Schema.encodeSync(ClaudeOAuthTokenInvalidExpiresAtError);

const makeStdioLayer = (input: string | Stream.Stream<Uint8Array>, isTty: boolean) =>
  Layer.succeed(
    Stdio.Stdio,
    Stdio.make({
      args: Effect.succeed([]),
      stdin: typeof input === "string" ? Stream.make(new TextEncoder().encode(input)) : input,
      stdinIsTerminal: Effect.succeed(isTty),
      stdout: () => Sink.drain,
      stderr: () => Sink.drain,
    }),
  );

const exitCodeOf = (exit: Exit.Exit<unknown, unknown>): number | undefined => {
  if (Exit.isSuccess(exit)) return 0;
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (failure === undefined) return undefined;
  return (failure.error as { readonly [Runtime.errorExitCode]?: number })[Runtime.errorExitCode];
};

const runProviderCli = (options: {
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string | Stream.Stream<Uint8Array>;
  readonly isTty?: boolean;
  readonly fetch?: typeof globalThis.fetch;
}) =>
  Effect.gen(function* () {
    const logged: Array<string> = [];
    const captureLogger = Logger.make((opts) => {
      logged.push(String(opts.message));
      logged.push(String(opts.cause));
      for (const value of Object.values(opts.fiber.getRef(References.CurrentLogAnnotations))) {
        logged.push(String(value));
      }
    });
    const baseRuntime = Layer.mergeAll(
      NodeServices.layer,
      NodeCryptoLayer.layer,
      NetService.layer,
      Logger.layer([captureLogger]),
      Layer.fresh(TestConsole.layer),
    );
    const stdinLayer = makeStdioLayer(options.stdin ?? "", options.isTty ?? false);
    const fetchLayer =
      options.fetch !== undefined
        ? Layer.succeed(FetchHttpClient.Fetch, options.fetch)
        : Layer.empty;

    return yield* Effect.gen(function* () {
      const exit = yield* Command.runWith(providerCommand, { version: "0.0.0" })(options.args).pipe(
        Effect.exit,
      );
      const stdoutLines = (yield* TestConsole.logLines).map(String);
      const stderrLines = (yield* TestConsole.errorLines).map(String);
      return {
        exit,
        exitCode: exitCodeOf(exit),
        stdout: stdoutLines.join("\n"),
        stdoutLines,
        stderr: stderrLines.join("\n"),
        stderrLines,
        logs: logged.join("\n"),
      };
    }).pipe(Effect.provide(Layer.mergeAll(baseRuntime, stdinLayer, fetchLayer)));
  });

const seedRunningServer = (baseDir: string, port = 3_773) =>
  Effect.gen(function* () {
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port,
      }),
    });
  });

const signInGroup = RpcGroup.make(
  Rpc.make(WS_METHODS.providerAuthStart, {
    payload: ProviderAuthStartInput,
    success: ProviderAuthState,
  }),
  Rpc.make(WS_METHODS.providerAuthSubscribe, {
    payload: ProviderAuthTargetInput,
    success: ProviderAuthState,
    stream: true,
  }),
  Rpc.make(WS_METHODS.providerAuthRespond, {
    payload: ProviderAuthRespondInput,
    success: ProviderAuthState,
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))("t3 provider sign-in", (it) => {
  const instanceId = ProviderInstanceId.make("stub");
  const accountHash = sha256("stub");
  const args = ["sign-in", instanceId, "--json", "--expect-account", accountHash];

  it.effect("refuses a code argument without echoing it or starting a flow", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "sign-in-args-" });
      const marker = NodeCrypto.randomUUID();
      for (const extra of [[marker], ["--code", marker], [`--code=${marker}`]]) {
        const run = yield* runProviderCli({ args: [...args, "--base-dir", baseDir, ...extra] });
        assert.equal(run.exitCode, 4);
        assert.isFalse([run.stdout, run.stderr, run.logs].some((s) => s.includes(marker)));
      }
    }),
  );

  it.effect.each([
    "success",
    "mismatch",
    "unverified-server",
    "early-failure",
    "unreachable",
    "runtime",
    "private-message",
    "expiry",
  ] as const)("signs in over loopback with stdin (%s)", (result) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "sign-in-" });
      const serverLogs: string[] = [];
      const capture = Logger.make((event) => {
        serverLogs.push(
          JSON.stringify([
            event.message,
            event.cause,
            event.fiber.getRef(References.CurrentLogAnnotations),
          ]),
        );
      });
      const input = NodeCrypto.randomUUID();
      const query = NodeCrypto.randomUUID();
      const authorizationUrl = `https://accounts.google.com/o/oauth2/auth?state=${query}`;
      const diagnostics: Partial<Record<typeof result, string>> = {
        "early-failure": "Could not verify the Google account.",
        unreachable:
          "Antigravity could not reach Google. Check this machine's network connection, then start sign-in again.",
        runtime: "Antigravity did not respond. Its runtime may not run on this machine.",
        "private-message": authorizationUrl,
      };
      const errorMessage = diagnostics[result];
      // Expire before the first RPC heartbeat. The test clock can outrun a real loopback reply.
      const lifetimeMs = result === "expiry" ? 1_000 : 5 * 60_000;
      const expiresAt = DateTime.formatIso(
        yield* DateTime.now.pipe(Effect.map(DateTime.add({ milliseconds: lifetimeMs }))),
      );
      const submitted = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const state = {
        instanceId,
        flowId: "flow",
        expiresAt,
        authorizationUrl: null,
        message: null,
        expectedAccountHash: accountHash,
      };
      const handlers = signInGroup.toLayer({
        [WS_METHODS.providerAuthStart]: (request) =>
          Effect.sync(() => {
            assert.equal(request.instanceId, instanceId);
            assert.equal(request.expectedAccountHash, accountHash);
            return result === "unverified-server"
              ? {
                  instanceId,
                  flowId: state.flowId,
                  expiresAt,
                  authorizationUrl: null,
                  message: null,
                  phase: "starting" as const,
                }
              : { ...state, phase: "starting" as const };
          }),
        [WS_METHODS.providerAuthSubscribe]: () =>
          Stream.succeed<ProviderAuthState>({
            ...state,
            phase: "waiting",
            authorizationUrl,
            interaction: {
              type: "credentials",
              id: "flow",
              fields: [{ name: "code", label: "Code", secret: true }],
            },
          }).pipe(
            Stream.concat(
              Stream.fromEffect(
                Deferred.await(errorMessage ? reading : submitted).pipe(
                  Effect.as<ProviderAuthState>(
                    errorMessage
                      ? {
                          ...state,
                          phase: "failed",
                          message: errorMessage,
                        }
                      : result === "success"
                        ? { ...state, phase: "succeeded", accountHash }
                        : { ...state, phase: "failed", accountMismatch: true },
                  ),
                ),
              ),
            ),
          ),
        [WS_METHODS.providerAuthRespond]: (request) =>
          Effect.gen(function* () {
            assert.equal(request.flowId, state.flowId);
            assert.equal(request.interactionId, state.flowId);
            assert.isTrue(
              request.response.type === "credentials" && request.response.values.code === input,
            );
            yield* Effect.logInfo("Stub received sign-in response.");
            yield* Deferred.succeed(submitted, undefined);
            return { ...state, phase: "verifying" as const };
          }),
      });
      const routes = RpcServer.layerHttp({
        group: signInGroup,
        path: "/ws",
        protocol: "websocket",
      }).pipe(Layer.provide(handlers), Layer.provide(RpcSerialization.layerJson));
      const server = yield* Layer.build(
        HttpRouter.serve(routes, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
          Layer.provide(Logger.layer([capture])),
        ),
      );
      const address = Context.get(server, HttpServer.HttpServer).address;
      if (!("port" in address)) return yield* Effect.die("Expected TCP server");
      yield* seedRunningServer(baseDir, address.port);
      const command = runProviderCli({
        args: [...args, "--base-dir", baseDir],
        stdin:
          errorMessage || result === "expiry"
            ? Stream.fromEffect(
                Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)),
              )
            : `${input}\n`,
        fetch: async () => Response.json({ ticket: NodeCrypto.randomUUID(), expiresAt }),
      });
      const running = yield* command.pipe(Effect.forkScoped());
      if (result === "expiry") {
        yield* Deferred.await(reading);
        yield* TestClock.adjust(lifetimeMs - 1);
        assert.isUndefined(running.pollUnsafe());
        yield* TestClock.adjust(1);
      }
      const run = yield* Fiber.join(running);
      if (errorMessage || result === "expiry") {
        assert.equal(run.exitCode, 1);
        const expected =
          result === "private-message"
            ? "Provider sign-in failed."
            : (errorMessage ?? "Google sign-in expired. Start sign-in again.");
        assert.isTrue(run.stderr.includes(expected));
        assert.isFalse(yield* Deferred.isDone(submitted));
        assert.isFalse(run.stderr.includes(query));
        return;
      }
      if (result === "unverified-server") {
        assert.equal(run.exitCode, 1);
        assert.equal(run.stdoutLines.length, 0);
        assert.isFalse(yield* Deferred.isDone(submitted));
        return;
      }
      assert.equal(run.exitCode, result === "success" ? 0 : 5);
      assert.isTrue(serverLogs.some((line) => line.includes("Stub received sign-in response.")));
      assert.isTrue(yield* Deferred.isDone(submitted));
      assert.isTrue(
        run.stdoutLines[0] === JSON.stringify({ type: "approval", authorizationUrl, expiresAt }),
      );
      assert.equal(run.stdoutLines.length, result === "success" ? 2 : 1);
      if (result === "success") {
        assert.isTrue(run.stdoutLines[1] === JSON.stringify({ type: "signed-in", accountHash }));
      }
      assert.isFalse(run.stdout.includes(input));
      for (const line of [...serverLogs, run.stderr, run.logs]) {
        assert.isFalse(line.includes(input) || line.includes(query));
      }
    }),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))(
  "t3 provider claude-token CLI",
  (it) => {
    it.effect(
      "reads token only from stdin, prints one JSON line for installed and unchanged, and never leaks token in argv, stdout, stderr, or logs",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12, 0, 0));
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-cli-ok-" });
          yield* seedRunningServer(baseDir);

          let seenTokens = new Map<string, string>();
          let receivedExpiresAt: string | undefined;
          const fetch: typeof globalThis.fetch = async (input, init) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/api/providers/claude-token") && init?.method === "POST") {
              const payload = JSON.parse(String(init.body)) as {
                instanceId: string;
                token: string;
                expiresAt?: string;
              };
              receivedExpiresAt = payload.expiresAt;
              const previous = seenTokens.get(payload.instanceId);
              seenTokens.set(payload.instanceId, payload.token);
              const result: SetClaudeOAuthTokenResult = {
                instanceId: ProviderInstanceId.make(payload.instanceId),
                status: previous === payload.token ? "unchanged" : "installed",
              };
              return Response.json(result);
            }
            return new Response("Not Found", { status: 404 });
          };

          const args = [
            "claude-token",
            "set",
            "--instance",
            "claudeAgent",
            "--expires",
            "2027-06-15",
            "--base-dir",
            baseDir,
          ];
          // Token is never in argv.
          assert.notInclude(args.join(" "), SECRET_TOKEN);

          const first = yield* runProviderCli({
            args,
            stdin: `${SECRET_TOKEN}\n`,
            fetch,
          });
          assert.equal(first.exitCode, 0);
          assert.equal(receivedExpiresAt, "2027-06-15");
          assert.equal(first.stdoutLines.length, 1);
          assert.equal(first.stdoutLines[0], '{"instance":"claudeAgent","status":"installed"}');
          assert.notInclude(first.stdout, SECRET_TOKEN);
          assert.notInclude(first.stderr, SECRET_TOKEN);
          assert.notInclude(first.logs, SECRET_TOKEN);

          const second = yield* runProviderCli({
            args,
            stdin: `${SECRET_TOKEN}\r\n`,
            fetch,
          });
          assert.equal(second.exitCode, 0);
          assert.equal(second.stdoutLines.length, 1);
          assert.equal(second.stdoutLines[0], '{"instance":"claudeAgent","status":"unchanged"}');
          assert.notInclude(second.stdout, SECRET_TOKEN);
          assert.notInclude(second.stderr, SECRET_TOKEN);
          assert.notInclude(second.logs, SECRET_TOKEN);
        }),
    );

    it.effect("refuses TTY stdin and rejects token passed as CLI argument or flag", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12, 0, 0));
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-cli-tty-" });
        yield* seedRunningServer(baseDir);

        let fetchCalled = false;
        const fetch: typeof globalThis.fetch = async () => {
          fetchCalled = true;
          return new Response("unexpected", { status: 500 });
        };

        const ttyResult = yield* runProviderCli({
          args: ["claude-token", "set", "--instance", "claudeAgent", "--base-dir", baseDir],
          stdin: SECRET_TOKEN,
          isTty: true,
          fetch,
        });
        assert.equal(ttyResult.exitCode, PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID);
        assert.isFalse(fetchCalled);
        assert.notInclude(ttyResult.stdout, SECRET_TOKEN);
        assert.notInclude(ttyResult.stderr, SECRET_TOKEN);
        assert.notInclude(ttyResult.logs, SECRET_TOKEN);

        // Token passed as positional argument or --token flag must be rejected by CLI parser.
        const positionalExit = yield* Command.runWith(cli, { version: "0.0.0" })([
          "provider",
          "claude-token",
          "set",
          "--instance",
          "claudeAgent",
          SECRET_TOKEN,
        ]).pipe(
          Effect.provide(
            Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer, NetService.layer),
          ),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(positionalExit));

        const tokenFlagExit = yield* Command.runWith(cli, { version: "0.0.0" })([
          "provider",
          "claude-token",
          "set",
          "--instance",
          "claudeAgent",
          "--token",
          SECRET_TOKEN,
        ]).pipe(
          Effect.provide(
            Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer, NetService.layer),
          ),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(tokenFlagExit));
      }),
    );

    it.effect(
      "exits with distinct documented codes and never writes settings.json when no server runs",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.UTC(2026, 11, 8, 12, 0, 0));
          const fs = yield* FileSystem.FileSystem;
          const noServerDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-provider-cli-nosrv-",
          });
          const userdataDir = NodePath.join(noServerDir, "userdata");
          const settingsPath = NodePath.join(userdataDir, "settings.json");

          // 1. No running server -> SERVER_NOT_RUNNING, neither userdata nor settings.json is created.
          const noServer = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "claudeAgent", "--base-dir", noServerDir],
            stdin: SECRET_TOKEN,
          });
          assert.equal(noServer.exitCode, PROVIDER_CLI_EXIT_CODES.SERVER_NOT_RUNNING);
          assert.isFalse(yield* fs.exists(userdataDir));
          assert.isFalse(yield* fs.exists(settingsPath));
          assert.notInclude(noServer.stderr, SECRET_TOKEN);
          assert.notInclude(noServer.stdout, SECRET_TOKEN);
          assert.notInclude(noServer.logs, SECRET_TOKEN);

          // 1b. Corrupt server-runtime.json -> SERVER_NOT_RUNNING with no stdout log pollution.
          const corruptDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-provider-cli-corrupt-",
          });
          yield* fs.makeDirectory(NodePath.join(corruptDir, "userdata"), { recursive: true });
          yield* fs.writeFileString(
            NodePath.join(corruptDir, "userdata", "server-runtime.json"),
            "{not-valid-json",
          );
          const corruptServer = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "claudeAgent", "--base-dir", corruptDir],
            stdin: SECRET_TOKEN,
          });
          assert.equal(corruptServer.exitCode, PROVIDER_CLI_EXIT_CODES.SERVER_NOT_RUNNING);
          assert.equal(corruptServer.stdout, "");
          assert.equal(corruptServer.logs, "");

          const liveDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-cli-errors-" });
          yield* seedRunningServer(liveDir);

          // 2. Unknown instance -> INSTANCE_INVALID
          const unknown = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "missing_claude", "--base-dir", liveDir],
            stdin: SECRET_TOKEN,
            fetch: async () =>
              Response.json(
                encodeUnknownInstanceError(
                  new ClaudeOAuthTokenUnknownInstanceError({ instanceId: "missing_claude" }),
                ),
                { status: 404 },
              ),
          });
          assert.equal(unknown.exitCode, PROVIDER_CLI_EXIT_CODES.INSTANCE_INVALID);
          assert.notInclude(unknown.stderr, SECRET_TOKEN);

          // 3. Non-Claude instance -> INSTANCE_INVALID
          const nonClaude = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "codex", "--base-dir", liveDir],
            stdin: SECRET_TOKEN,
            fetch: async () =>
              Response.json(
                encodeNotClaudeInstanceError(
                  new ClaudeOAuthTokenNotClaudeInstanceError({
                    instanceId: "codex",
                    driver: ProviderDriverKind.make("codex"),
                  }),
                ),
                { status: 400 },
              ),
          });
          assert.equal(nonClaude.exitCode, PROVIDER_CLI_EXIT_CODES.INSTANCE_INVALID);
          assert.notInclude(nonClaude.stderr, SECRET_TOKEN);

          // 4. Invalid token rejected locally without contacting the server, never echoed.
          const badToken = "sk-ant-api03-definitely-wrong-secret";
          let invalidTokenFetchCalled = false;
          const invalidToken = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "claudeAgent", "--base-dir", liveDir],
            stdin: badToken,
            fetch: async () => {
              invalidTokenFetchCalled = true;
              return new Response("unexpected", { status: 500 });
            },
          });
          assert.equal(invalidToken.exitCode, PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID);
          assert.isFalse(invalidTokenFetchCalled);
          assert.notInclude(invalidToken.stderr, badToken);
          assert.notInclude(invalidToken.stdout, badToken);
          assert.notInclude(invalidToken.logs, badToken);

          // 4a. Server-returned invalid token / expiresAt errors also map to TOKEN_INVALID.
          const serverInvalidToken = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "claudeAgent", "--base-dir", liveDir],
            stdin: SECRET_TOKEN,
            fetch: async () =>
              Response.json(
                encodeInvalidTokenError(
                  new ClaudeOAuthTokenInvalidTokenError({ reason: "invalid_format" }),
                ),
                { status: 400 },
              ),
          });
          assert.equal(serverInvalidToken.exitCode, PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID);
          assert.notInclude(serverInvalidToken.stderr, SECRET_TOKEN);

          const serverInvalidExpires = yield* runProviderCli({
            args: [
              "claude-token",
              "set",
              "--instance",
              "claudeAgent",
              "--expires",
              "2027-06-15",
              "--base-dir",
              liveDir,
            ],
            stdin: SECRET_TOKEN,
            fetch: async () =>
              Response.json(
                encodeInvalidExpiresAtError(
                  new ClaudeOAuthTokenInvalidExpiresAtError({ reason: "in_past" }),
                ),
                { status: 400 },
              ),
          });
          assert.equal(serverInvalidExpires.exitCode, PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID);
          assert.notInclude(serverInvalidExpires.stderr, SECRET_TOKEN);

          // 4b. Oversized stdin (> 8192 chars) -> TOKEN_INVALID without leaking.
          const oversizedToken = `sk-ant-oat01-${"x".repeat(9000)}`;
          const oversized = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "claudeAgent", "--base-dir", liveDir],
            stdin: oversizedToken,
          });
          assert.equal(oversized.exitCode, PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID);
          assert.notInclude(oversized.stderr, oversizedToken);
          assert.notInclude(oversized.stdout, oversizedToken);
          assert.notInclude(oversized.logs, oversizedToken);

          // 5. Past --expires -> TOKEN_INVALID
          const pastExpires = yield* runProviderCli({
            args: [
              "claude-token",
              "set",
              "--instance",
              "claudeAgent",
              "--expires",
              "2020-01-01",
              "--base-dir",
              liveDir,
            ],
            stdin: SECRET_TOKEN,
          });
          assert.equal(pastExpires.exitCode, PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID);
          assert.notInclude(pastExpires.stderr, SECRET_TOKEN);

          // 6. Server unreachable -> SERVER_ERROR
          const unreachable = yield* runProviderCli({
            args: ["claude-token", "set", "--instance", "claudeAgent", "--base-dir", liveDir],
            stdin: SECRET_TOKEN,
            fetch: () =>
              Promise.reject(
                new TypeError("fetch failed", {
                  cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
                }),
              ),
          });
          assert.equal(unreachable.exitCode, PROVIDER_CLI_EXIT_CODES.SERVER_ERROR);
          assert.notInclude(unreachable.stderr, SECRET_TOKEN);
          assert.notInclude(unreachable.logs, SECRET_TOKEN);

          // All four error exit codes must be distinct and non-zero.
          const codes = new Set<number>([
            PROVIDER_CLI_EXIT_CODES.SERVER_ERROR,
            PROVIDER_CLI_EXIT_CODES.SERVER_NOT_RUNNING,
            PROVIDER_CLI_EXIT_CODES.INSTANCE_INVALID,
            PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID,
          ]);
          assert.equal(codes.size, 4);
          assert.isFalse(codes.has(0));
        }),
    );

    it.effect("prints one row per Claude instance for status without tokens or emails", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-cli-status-" });
        yield* seedRunningServer(baseDir);

        const prefix = sha256(SECRET_TOKEN).slice(0, 12);
        const statusPayload: ClaudeOAuthTokenStatusResult = {
          instances: [
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              tokenSet: true,
              fingerprintPrefix: prefix,
              expiresAt: "2027-06-15T00:00:00.000Z",
            },
            {
              instanceId: ProviderInstanceId.make("claudeAgent_backup"),
              tokenSet: false,
              fingerprintPrefix: null,
              expiresAt: null,
            },
          ],
        };

        const fetch: typeof globalThis.fetch = async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/providers/claude-token/status")) {
            return Response.json(statusPayload);
          }
          return new Response("Not Found", { status: 404 });
        };

        const table = yield* runProviderCli({
          args: ["claude-token", "status", "--base-dir", baseDir],
          fetch,
        });
        assert.equal(table.exitCode, 0);
        assert.include(table.stdout, "claudeAgent");
        assert.include(table.stdout, prefix);
        assert.include(table.stdout, "2027-06-15T00:00:00.000Z");
        assert.include(table.stdout, "claudeAgent_backup");
        assert.notInclude(table.stdout, SECRET_TOKEN);
        assert.notInclude(table.stdout, "@");

        const json = yield* runProviderCli({
          args: ["claude-token", "status", "--json", "--base-dir", baseDir],
          fetch,
        });
        assert.equal(json.exitCode, 0);
        assert.deepEqual(JSON.parse(json.stdout), [
          {
            instance: "claudeAgent",
            tokenSet: true,
            fingerprintPrefix: prefix,
            expiresAt: "2027-06-15T00:00:00.000Z",
          },
          {
            instance: "claudeAgent_backup",
            tokenSet: false,
            fingerprintPrefix: null,
            expiresAt: null,
          },
        ]);
      }),
    );
  },
);
