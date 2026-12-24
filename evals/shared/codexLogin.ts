// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { makeResolvedCommand, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { openAiConnection } from "./openAiConnection.ts";

/** The Codex home whose login the evals use. */
export interface CodexLoginHome {
  /** How messages name it. */
  readonly name: string;
  readonly directory: string;
}

/** The home that codex uses for this `CODEX_HOME`. Codex does not expand a `~`, so the full path shows one that is left. */
export const codexLoginHome = (codexHome: string | undefined): CodexLoginHome => {
  if (!codexHome) return { name: "~/.codex", directory: NodePath.join(NodeOS.homedir(), ".codex") };
  const directory = NodePath.resolve(codexHome);
  return { name: directory, directory };
};

/** A start error that Node threw, by its code: the spawner's own error holds only those Node reports. */
class CodexStartError extends Schema.TaggedError<CodexStartError>()("CodexStartError", {
  code: Schema.String,
}) {}

const thrownCode = (cause: unknown) => {
  if (!(cause instanceof Error)) return "unknown error";
  return "code" in cause && typeof cause.code === "string" ? cause.code : cause.name;
};

/** Starts `codex app-server`, also where npm installed codex as a Windows batch file. */
export const startCodexAppServer = Effect.fn("evals.startCodexAppServer")(function* (
  codex: string,
  flags: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const launch = yield* resolveSpawnCommand(codex, ["app-server", ...flags]);
  return yield* spawner
    .spawn(makeResolvedCommand(launch, { forceKillAfter: "1 second", ...options }))
    .pipe(
      // Node throws some start errors, such as ENOTDIR, and they arrive as defects.
      Effect.catchDefect((cause) => Effect.fail(new CodexStartError({ code: thrownCode(cause) }))),
    );
});

/** Why the evals cannot use the Codex login in `home`. */
export class CodexLoginError extends Schema.TaggedError<CodexLoginError>()("CodexLoginError", {
  home: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `The Codex login in ${this.home} cannot be used: ${this.reason}.`;
  }
}

/** Codex reports no account in `home`. A model provider that takes no OpenAI sign-in hides one that is there. */
export const noAccount = (home: CodexLoginHome, requiresOpenaiAuth: boolean | null) =>
  new CodexLoginError({
    home: home.name,
    reason:
      requiresOpenaiAuth === false
        ? "the model_provider in its config.toml takes no OpenAI sign-in. Set CODEX_HOME to a home without it"
        : `it is signed out. Run codex login with CODEX_HOME set to ${home.name}`,
  });

/** The connection that the login in `home` gives, from its answer to `getAuthStatus`. */
export const codexLoginConnection = Effect.fn("evals.codexLoginConnection")(function* (
  home: CodexLoginHome,
  auth: Parameters<typeof openAiConnection>[0] & { readonly requiresOpenaiAuth: boolean | null },
) {
  if (!auth.authToken) return yield* noAccount(home, auth.requiresOpenaiAuth);
  const connection = yield* Effect.try({
    try: () => openAiConnection(auth),
    // The parser's error quotes the token, so it is dropped.
    catch: () =>
      new CodexLoginError({ home: home.name, reason: "its token names no ChatGPT account" }),
  });
  if (connection) return connection;
  return yield* new CodexLoginError({
    home: home.name,
    reason: `the evals do not support its sign-in method, ${String(auth.authMethod)}`,
  });
});

const isCodexLoginError = Schema.is(CodexLoginError);
const isCodexStartError = Schema.is(CodexStartError);

const notStarted = (why: string) =>
  `codex could not be started (${why}). Check CODEX_BIN, or the codex on your PATH`;

const reasonOf = (home: CodexLoginHome, error: unknown): string => {
  if (Cause.isTimeoutError(error)) return "codex did not answer within 20 seconds";
  if (error instanceof PlatformError.PlatformError)
    return error.reason._tag === "NotFound"
      ? "codex was not found. Put it on your PATH, or set CODEX_BIN to it"
      : notStarted(error.reason._tag);
  if (isCodexStartError(error)) return notStarted(error.code);
  // Codex refuses a home that does not exist, except its default one.
  if (!NodeFS.existsSync(home.directory)) {
    if (home.directory.split(NodePath.sep).includes("~"))
      return "codex does not expand the ~ in CODEX_HOME. Set it to the full path of the home";
    return "that folder does not exist. Create it, then run codex login with CODEX_HOME set to it";
  }
  // The tag alone: the text of these errors can hold what codex printed or answered.
  const tag = error instanceof Error ? error.name : "unknown error";
  return `codex could not read its account (${tag})`;
};

/** Runs `read` on the Codex login in `home`. Every failure names that home and the reason. */
export const readCodexLogin = <A, E, R>(home: CodexLoginHome, read: Effect.Effect<A, E, R>) =>
  read.pipe(
    // Sign-in's 15 seconds plus the usage read's own 5, so a slow read cannot cost the sign-in.
    Effect.timeout("20 seconds"),
    Effect.mapError((error) =>
      isCodexLoginError(error)
        ? error
        : new CodexLoginError({ home: home.name, reason: reasonOf(home, error) }),
    ),
  );
