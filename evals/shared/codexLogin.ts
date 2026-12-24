import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { openAiConnection } from "./openAiConnection.ts";

/** Why the evals cannot use the Codex login in `home`. */
export class CodexLoginError extends Schema.TaggedError<CodexLoginError>()("CodexLoginError", {
  home: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `The Codex login in ${this.home} cannot be used: ${this.reason}.`;
  }
}

export const signedOut = (home: string) =>
  new CodexLoginError({
    home,
    reason: `it is signed out. Run codex login with CODEX_HOME set to ${home}`,
  });

/** The connection that the login in `home` gives, from its answer to `getAuthStatus`. */
export const codexLoginConnection = Effect.fn("evals.codexLoginConnection")(function* (
  home: string,
  auth: Parameters<typeof openAiConnection>[0],
) {
  if (!auth.authToken) return yield* signedOut(home);
  const connection = yield* Effect.try({
    try: () => openAiConnection(auth),
    // The parser's error quotes the token, so it is dropped.
    catch: () => new CodexLoginError({ home, reason: "its token names no ChatGPT account" }),
  });
  if (connection) return connection;
  return yield* new CodexLoginError({
    home,
    reason: `the evals do not support its sign-in method, ${String(auth.authMethod)}`,
  });
});

const isCodexLoginError = Schema.is(CodexLoginError);

const reasonOf = (error: unknown): string => {
  if (Cause.isTimeoutError(error)) return "codex did not answer within 20 seconds";
  if (error instanceof PlatformError.PlatformError && error.reason._tag === "NotFound")
    return "codex was not found. Put it on your PATH, or set CODEX_BIN to it";
  // The tag alone: the text of these errors can hold what codex printed or answered.
  const tag = error instanceof Error ? error.name : "unknown error";
  return `codex could not read its account (${tag})`;
};

/** Runs `read` on the Codex login in `home`. Every failure names that home and the reason. */
export const readCodexLogin = <A, E, R>(home: string, read: Effect.Effect<A, E, R>) =>
  read.pipe(
    // Sign-in's 15 seconds plus the usage read's own 5, so a slow read cannot cost the sign-in.
    Effect.timeout("20 seconds"),
    Effect.mapError((error) =>
      isCodexLoginError(error) ? error : new CodexLoginError({ home, reason: reasonOf(error) }),
    ),
  );
