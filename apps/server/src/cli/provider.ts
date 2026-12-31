import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  CLAUDE_OAUTH_TOKEN_MAX_LENGTH,
  type ClaudeOAuthTokenInstanceStatus,
} from "@t3tools/contracts/provider";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderAccountHash,
  type ProviderAuthState,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import { WS_METHODS } from "@t3tools/contracts/wsMethods";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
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
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import {
  ANTIGRAVITY_CODE_MAX_LENGTH,
  antigravitySignInErrors,
  isAntigravityLoginCode,
} from "../provider/antigravityAuthSupport.ts";
import {
  parseClaudeOAuthTokenExpiresAt,
  validateClaudeOAuthToken,
} from "../provider/claudeOAuthToken.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import { resolveStateLocation } from "./stateLocation.ts";

export const PROVIDER_CLI_EXIT_CODES = {
  SERVER_ERROR: 1,
  SERVER_NOT_RUNNING: 2,
  INSTANCE_INVALID: 3,
  TOKEN_INVALID: 4,
  ACCOUNT_MISMATCH: 5,
} as const;

const REQUEST_TIMEOUT = Duration.seconds(30);
// Cover the provider's five-minute window plus the ticket exchange and final reply.
const SIGN_IN_TIMEOUT = Duration.minutes(6);
const MAX_STDIN_BYTES = CLAUDE_OAUTH_TOKEN_MAX_LENGTH + 1024;
const textDecoder = new TextDecoder();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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

class ProviderCliSignInError extends Schema.TaggedError<ProviderCliSignInError>()(
  "ProviderCliSignInError",
  { mismatch: Schema.Boolean, detail: Schema.optionalKey(Schema.String) },
) {
  override readonly [Runtime.errorReported] = false;
  override get [Runtime.errorExitCode]() {
    return this.mismatch
      ? PROVIDER_CLI_EXIT_CODES.ACCOUNT_MISMATCH
      : PROVIDER_CLI_EXIT_CODES.SERVER_ERROR;
  }
  override get message(): string {
    return this.mismatch
      ? "The approved account did not match. The existing sign-in is unchanged."
      : (this.detail ?? "Provider sign-in did not complete.");
  }
}

const ProviderCliError = Schema.Union([
  ProviderCliSignInError,
  ProviderCliServerNotRunningError,
  ProviderCliInstanceInvalidError,
  ProviderCliTokenInvalidError,
  ProviderCliServerUnreachableError,
]);
const isProviderCliError = Schema.is(ProviderCliError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAccountHash = Schema.is(ProviderAccountHash);
const decodeInstanceId = Schema.decodeEffect(ProviderInstanceId);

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
  const { baseDir, derivedPaths } = yield* resolveStateLocation(flags);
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
  timeout?: Duration.Duration,
) {
  const runtimeState = yield* resolveLiveServerTarget(flags);
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  return yield* Effect.gen(function* () {
    const origin = runtimeState.origin;
    const response = yield* RunningServer.serverClient(
      origin,
      [AuthProvidersManageScope],
      timeout,
    ).pipe(
      Effect.mapError(() => new ProviderCliServerUnreachableError({ origin })),
      Effect.flatMap((client) => run(client, origin)),
      Effect.timeoutOption(timeout ?? REQUEST_TIMEOUT),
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

const invalidSignInInput = () =>
  new ProviderCliTokenInvalidError({
    detail:
      "Use --json and --expect-account with a SHA-256 hash. Send the sign-in code only through piped stdin.",
  });

const readSignInCode = Effect.fn("cli.provider.readSignInCode")(function* () {
  const stdio = yield* Stdio.Stdio;
  // Stop at the newline so a caller can keep its pipe open while it waits for the result.
  const value = yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.takeUntil((chunk) => chunk.includes("\n")),
    Stream.runFoldEffect(
      () => "",
      (text, chunk) =>
        text.length + chunk.length > ANTIGRAVITY_CODE_MAX_LENGTH + 2
          ? Effect.fail(invalidSignInInput())
          : Effect.succeed(text + chunk),
    ),
    Effect.mapError(invalidSignInInput),
    // NodeStdio leaves the pipe open. A caller waiting for exit need not close its writer.
    Effect.ensuring(
      Effect.sync(() => {
        process.stdin.unref?.();
      }),
    ),
  );
  const code = value.replace(/\r?\n$/, "");
  if (!isAntigravityLoginCode(code)) return yield* invalidSignInInput();
  return Redacted.make(code);
});

// Only relay known public diagnostics. A provider can include private data in an arbitrary message.
const safeSignInMessages = new Set<string>(Object.values(antigravitySignInErrors));
const expiredSignIn = () =>
  new ProviderCliSignInError({ mismatch: false, detail: antigravitySignInErrors.expired });

const signIn = Effect.fn("cli.provider.signIn")(
  function* (
    client: RunningServer.ServerClient,
    origin: string,
    instanceId: ProviderInstanceId,
    expectedAccountHash: string,
  ) {
    const rpc = yield* RunningServer.rpcClient(client, origin);
    const failed = () => new ProviderCliSignInError({ mismatch: false });
    const start = yield* rpc[WS_METHODS.providerAuthStart]({ instanceId, expectedAccountHash });
    // Older servers can ignore new input fields. Never give one the approval response.
    if (!start.flowId || start.expectedAccountHash !== expectedAccountHash) return yield* failed();
    const approval = yield* Deferred.make<ProviderAuthState>();
    let submitted = false;
    const submit = Effect.gen(function* () {
      const { authorizationUrl, expiresAt, interaction, flowId } = yield* Deferred.await(approval);
      if (!flowId || !authorizationUrl || !expiresAt || interaction?.type !== "credentials")
        return yield* failed();
      const remaining = Date.parse(expiresAt) - (yield* Clock.currentTimeMillis);
      if (!Number.isFinite(remaining)) return yield* failed();
      if (remaining <= 0) return yield* expiredSignIn();
      yield* Console.log(encodeJson({ type: "approval", authorizationUrl, expiresAt }));
      const code = yield* readSignInCode().pipe(
        Effect.timeoutOrElse({
          duration: remaining,
          orElse: () => Effect.fail(expiredSignIn()),
        }),
      );
      submitted = true;
      yield* rpc[WS_METHODS.providerAuthRespond]({
        instanceId,
        flowId,
        interactionId: interaction.id,
        response: { type: "credentials", values: { code: Redacted.value(code) } },
      });
      return yield* Effect.never;
    });
    const terminal = rpc[WS_METHODS.providerAuthSubscribe]({ instanceId }).pipe(
      Stream.tap((state) =>
        Effect.gen(function* () {
          if (state.flowId !== start.flowId || state.expectedAccountHash !== expectedAccountHash)
            return yield* failed();
          if (state.phase === "waiting") yield* Deferred.succeed(approval, state);
        }),
      ),
      Stream.filter(
        (state) =>
          state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
      ),
      Stream.runHead,
    );
    // A server failure or closed subscription must interrupt even a blocked stdin read.
    const result = yield* Effect.raceFirst(terminal, submit);
    if (Option.isNone(result)) return yield* failed();
    if (result.value.accountMismatch) return yield* new ProviderCliSignInError({ mismatch: true });
    const { message, phase } = result.value;
    if (phase === "failed" || phase === "cancelled") {
      const detail =
        message && safeSignInMessages.has(message)
          ? message
          : phase === "cancelled"
            ? "Provider sign-in was cancelled."
            : "Provider sign-in failed. Start sign-in again.";
      return yield* new ProviderCliSignInError({ mismatch: false, detail });
    }
    if (
      !submitted ||
      result.value.phase !== "succeeded" ||
      result.value.accountHash !== expectedAccountHash
    )
      return yield* failed();
    yield* Console.log(encodeJson({ type: "signed-in", accountHash: result.value.accountHash }));
  },
  Effect.mapError((error) => {
    if (isProviderCliError(error)) return error;
    if (isProviderSetupError(error) && error.operation === "verifyAccount") {
      return new ProviderCliInstanceInvalidError({
        detail: "This provider does not support verified account sign-in.",
      });
    }
    return new ProviderCliSignInError({ mismatch: false });
  }),
);

const signInCommand = Command.make("sign-in", {
  ...authLocationFlags,
  instance: Argument.String("instance"),
  json: jsonFlag,
  expected: Flag.String("expect-account"),
  // Capture forbidden inputs as redacted values before the CLI parser can echo them.
  code: Flag.Redacted("code").pipe(Flag.withHidden, Flag.optional),
  extra: Argument.Redacted("unexpected").pipe(Argument.variadic),
}).pipe(
  Command.withDescription(
    "Sign in to Antigravity using piped stdin and verify the account before saving it.",
  ),
  Command.withHandler((flags) =>
    reportProviderErrors(
      Effect.gen(function* () {
        const stdio = yield* Stdio.Stdio;
        if (
          !flags.json ||
          flags.extra.length ||
          Option.isSome(flags.code) ||
          !isAccountHash(flags.expected) ||
          (yield* stdio.stdinIsTerminal)
        ) {
          return yield* invalidSignInInput();
        }
        const instanceId = yield* decodeInstanceId(flags.instance).pipe(
          Effect.mapError(
            () => new ProviderCliInstanceInvalidError({ detail: "Invalid provider instance." }),
          ),
        );
        yield* withRunningProviderClient(
          flags,
          (client, origin) => signIn(client, origin, instanceId, flags.expected),
          SIGN_IN_TIMEOUT,
        );
      }),
    ),
  ),
);

export const providerCommand = Command.make("provider").pipe(
  Command.withDescription("Manage provider credentials through the running server."),
  Command.withSubcommands([claudeTokenCommand, signInCommand]),
);
