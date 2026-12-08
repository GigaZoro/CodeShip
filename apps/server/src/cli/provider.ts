import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  CLAUDE_OAUTH_TOKEN_MAX_LENGTH,
  type ClaudeOAuthTokenInstanceStatus,
} from "@t3tools/contracts/provider";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import {
  parseClaudeOAuthTokenExpiresAt,
  validateClaudeOAuthToken,
} from "../provider/claudeOAuthToken.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

export const PROVIDER_CLI_EXIT_CODES = {
  SERVER_ERROR: 1,
  SERVER_NOT_RUNNING: 2,
  INSTANCE_INVALID: 3,
  TOKEN_INVALID: 4,
} as const;

const REQUEST_TIMEOUT = Duration.seconds(30);
const MAX_STDIN_BYTES = CLAUDE_OAUTH_TOKEN_MAX_LENGTH + 1024;
const textDecoder = new TextDecoder();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const envT3Home = Config.String("T3CODE_HOME").pipe(Config.option);
const envDevUrl = Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option);

class ProviderCliServerNotRunningError extends Schema.TaggedError<ProviderCliServerNotRunningError>()(
  "ProviderCliServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = PROVIDER_CLI_EXIT_CODES.SERVER_NOT_RUNNING;

  override get message(): string {
    return `No running T3.CodeShip server uses ${this.baseDir}. Start T3.CodeShip, then retry.`;
  }
}

class ProviderCliInstanceInvalidError extends Schema.TaggedError<ProviderCliInstanceInvalidError>()(
  "ProviderCliInstanceInvalidError",
  { detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = PROVIDER_CLI_EXIT_CODES.INSTANCE_INVALID;

  override get message(): string {
    return this.detail;
  }
}

class ProviderCliTokenInvalidError extends Schema.TaggedError<ProviderCliTokenInvalidError>()(
  "ProviderCliTokenInvalidError",
  { detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = PROVIDER_CLI_EXIT_CODES.TOKEN_INVALID;

  override get message(): string {
    return this.detail;
  }
}

class ProviderCliServerUnreachableError extends Schema.TaggedError<ProviderCliServerUnreachableError>()(
  "ProviderCliServerUnreachableError",
  { origin: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = PROVIDER_CLI_EXIT_CODES.SERVER_ERROR;

  override get message(): string {
    return `Could not complete the request against the T3.CodeShip server at ${this.origin}.`;
  }
}

const ProviderCliError = Schema.Union([
  ProviderCliServerNotRunningError,
  ProviderCliInstanceInvalidError,
  ProviderCliTokenInvalidError,
  ProviderCliServerUnreachableError,
]);
const isProviderCliError = Schema.is(ProviderCliError);

const reportProviderErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(References.MinimumLogLevel, "Error"),
    Effect.tapError((error) =>
      isProviderCliError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

const readTokenFromStdin = Effect.fn("cli.provider.readTokenFromStdin")(function* () {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) {
    return yield* new ProviderCliTokenInvalidError({
      detail:
        "Refusing to read a Claude OAuth token from an interactive terminal. Pipe the token via stdin.",
    });
  }
  const collected = yield* stdio.stdin.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Array<Uint8Array>, totalBytes: 0 }),
      (state, chunk) => {
        const nextBytes = state.totalBytes + chunk.byteLength;
        if (nextBytes > MAX_STDIN_BYTES) {
          return Effect.fail(
            new ProviderCliTokenInvalidError({
              detail: `Invalid Claude OAuth token: exceeds ${CLAUDE_OAUTH_TOKEN_MAX_LENGTH} characters.`,
            }),
          );
        }
        state.chunks.push(chunk);
        return Effect.succeed({ chunks: state.chunks, totalBytes: nextBytes });
      },
    ),
    Effect.mapError((error) =>
      isProviderCliError(error)
        ? error
        : new ProviderCliTokenInvalidError({
            detail: "Failed to read the Claude OAuth token from stdin.",
          }),
    ),
  );
  const buffer = new Uint8Array(collected.totalBytes);
  let offset = 0;
  for (const chunk of collected.chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const token = textDecoder.decode(buffer).trim();
  const validated = yield* validateClaudeOAuthToken(token).pipe(
    Effect.mapError((error) => new ProviderCliTokenInvalidError({ detail: error.message })),
  );
  return Redacted.make(validated);
});

const resolveLiveServerTarget = Effect.fn("cli.provider.resolveLiveServerTarget")(function* (
  flags: CliAuthLocationFlags,
) {
  const envHome = yield* envT3Home;
  const envDev = yield* envDevUrl;
  const explicitBaseDir = Option.orElse(flags.baseDir, () => envHome).pipe(
    Option.filter((value) => value.trim().length > 0),
  );
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(explicitBaseDir));
  const devUrl = Option.getOrUndefined(Option.orElse(flags.devUrl ?? Option.none(), () => envDev));
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: Option.isSome(explicitBaseDir),
  });
  const runtimeState = yield* readLiveServerRuntimeState(derivedPaths.serverRuntimeStatePath);
  if (
    Option.isNone(runtimeState) ||
    (runtimeState.value.ownerId !== undefined &&
      !isServerOwnershipHeld(derivedPaths.serverRuntimeStatePath))
  ) {
    return yield* new ProviderCliServerNotRunningError({ baseDir });
  }
  return runtimeState.value;
});

const withRunningProviderClient = Effect.fn("cli.provider.withRunningProviderClient")(function* <
  A,
  E,
  R,
>(
  flags: CliAuthLocationFlags,
  run: (client: RunningServer.ServerClient, origin: string) => Effect.Effect<A, E, R>,
) {
  const runtimeState = yield* resolveLiveServerTarget(flags);
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  return yield* Effect.gen(function* () {
    const origin = runtimeState.origin;
    const response = yield* RunningServer.serverClient(origin, [AuthProvidersManageScope]).pipe(
      Effect.mapError(() => new ProviderCliServerUnreachableError({ origin })),
      Effect.flatMap((client) => run(client, origin)),
      Effect.timeoutOption(REQUEST_TIMEOUT),
      Effect.scoped,
    );
    if (Option.isNone(response)) {
      return yield* new ProviderCliServerUnreachableError({ origin });
    }
    return response.value;
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const formatClaudeTokenStatusTable = (
  instances: ReadonlyArray<ClaudeOAuthTokenInstanceStatus>,
): string => {
  const rows = [
    ["INSTANCE", "TOKEN", "FINGERPRINT", "EXPIRES"],
    ...instances.map((row) => [
      row.instanceId,
      row.tokenSet ? "set" : "unset",
      row.fingerprintPrefix ?? "-",
      row.expiresAt ?? "-",
    ]),
  ];
  const widths = [0, 1, 2].map((col) => Math.max(...rows.map((row) => row[col]!.length)));
  return rows
    .map((row) =>
      [
        row[0]!.padEnd(widths[0]!),
        row[1]!.padEnd(widths[1]!),
        row[2]!.padEnd(widths[2]!),
        row[3]!,
      ].join("  "),
    )
    .join("\n");
};

const instanceFlag = Flag.String("instance").pipe(
  Flag.withDescription("Claude provider instance id (for example `claudeAgent`)."),
);

const expiresFlag = Flag.String("expires").pipe(
  Flag.withDescription("Optional expiry override as YYYY-MM-DD or an ISO-8601 timestamp."),
  Flag.optional,
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const claudeTokenSetCommand = Command.make("set", {
  ...authLocationFlags,
  instance: instanceFlag,
  expires: expiresFlag,
}).pipe(
  Command.withDescription(
    'Install a Claude OAuth token on a running server from stdin (never from arguments). Prints one JSON line `{"instance":"<id>","status":"installed"|"unchanged"}`. Exit codes: 0 ok, 1 server error/unreachable, 2 no running server, 3 unknown or non-Claude instance, 4 invalid token or expiry.',
  ),
  Command.withHandler((flags) =>
    reportProviderErrors(
      Effect.gen(function* () {
        const token = yield* readTokenFromStdin();
        const expiresAt = Option.getOrUndefined(flags.expires);
        if (expiresAt !== undefined) {
          const nowMs = yield* Clock.currentTimeMillis;
          yield* parseClaudeOAuthTokenExpiresAt(expiresAt, nowMs).pipe(
            Effect.mapError((error) => new ProviderCliTokenInvalidError({ detail: error.message })),
          );
        }
        const result = yield* withRunningProviderClient(flags, (client, origin) =>
          client.providers
            .setClaudeToken({
              headers: {},
              payload: {
                instanceId: flags.instance,
                token,
                ...(expiresAt === undefined ? {} : { expiresAt }),
              },
            })
            .pipe(
              Effect.catchTags({
                ClaudeOAuthTokenUnknownInstanceError: (error) =>
                  Effect.fail(new ProviderCliInstanceInvalidError({ detail: error.message })),
                ClaudeOAuthTokenNotClaudeInstanceError: (error) =>
                  Effect.fail(new ProviderCliInstanceInvalidError({ detail: error.message })),
                ClaudeOAuthTokenInvalidTokenError: (error) =>
                  Effect.fail(new ProviderCliTokenInvalidError({ detail: error.message })),
                ClaudeOAuthTokenInvalidExpiresAtError: (error) =>
                  Effect.fail(new ProviderCliTokenInvalidError({ detail: error.message })),
              }),
              Effect.mapError((error) =>
                isProviderCliError(error)
                  ? error
                  : new ProviderCliServerUnreachableError({ origin }),
              ),
            ),
        );
        yield* Console.log(encodeJson({ instance: result.instanceId, status: result.status }));
      }),
    ),
  ),
);

const claudeTokenStatusCommand = Command.make("status", {
  ...authLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show Claude OAuth token status for each Claude provider instance without revealing tokens or emails.",
  ),
  Command.withHandler((flags) =>
    reportProviderErrors(
      Effect.gen(function* () {
        const result = yield* withRunningProviderClient(flags, (client, origin) =>
          client.providers
            .claudeTokenStatus({ headers: {} })
            .pipe(Effect.mapError(() => new ProviderCliServerUnreachableError({ origin }))),
        );
        if (flags.json) {
          yield* Console.log(
            encodeJson(
              result.instances.map((row) => ({
                instance: row.instanceId,
                tokenSet: row.tokenSet,
                fingerprintPrefix: row.fingerprintPrefix,
                expiresAt: row.expiresAt,
              })),
            ),
          );
          return;
        }
        yield* Console.log(formatClaudeTokenStatusTable(result.instances));
      }),
    ),
  ),
);

const claudeTokenCommand = Command.make("claude-token").pipe(
  Command.withDescription("Install or inspect Claude OAuth tokens through the running server."),
  Command.withSubcommands([claudeTokenSetCommand, claudeTokenStatusCommand]),
);

export const providerCommand = Command.make("provider").pipe(
  Command.withDescription("Manage provider credentials through the running server."),
  Command.withSubcommands([claudeTokenCommand]),
);
