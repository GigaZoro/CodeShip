import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Settings from "../serverSettings.ts";

// A 1Password service account allows 1,000 reads a day for the whole account. Doubling the wait
// after each read that found nothing new keeps a revoked token to about 30 reads a day.
const FIRST_REREAD_WAIT = Duration.toNanosUnsafe(Duration.minutes(1));
const LONGEST_REREAD_WAIT = Duration.toNanosUnsafe(Duration.hours(1));

/** The token names a secret its secret provider did not return. */
export class ThreadPageTokenUnreadableError extends Schema.TaggedError<ThreadPageTokenUnreadableError>()(
  "ThreadPageTokenUnreadableError",
  {},
) {
  override get message(): string {
    return "Could not read the ThreadPage token from its secret provider.";
  }
}

/**
 * The ThreadPage token, typed in Settings or read from a secret provider. A token kept in a secret
 * provider is read again when ThreadPage refuses it, so rotating it there needs no change here.
 */
export class ThreadPageToken extends Context.Service<
  ThreadPageToken,
  {
    /** The token to send; `""` when none is saved. */
    readonly current: Effect.Effect<string, ThreadPageTokenUnreadableError | ServerSettingsError>;
    /**
     * After ThreadPage refused `rejected`, reads a secret provider's token again, at most once a
     * minute and less often while it keeps returning the refused one. Some newer token, or none.
     */
    readonly afterRejection: (rejected: string) => Effect.Effect<Option.Option<string>>;
  }
>()("t3/threadPage/ThreadPageToken") {}

const make = Effect.gen(function* () {
  const settingsService = yield* Settings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const rereadLock = yield* Semaphore.make(1);
  let nextRereadAt: bigint | null = null;
  let rereadWait = FIRST_REREAD_WAIT;

  const savedToken = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.threadPage.apiToken),
  );
  const readSecret = (reference: SecretReference) =>
    resolver.read([reference]).pipe(Effect.map(([value]) => value || undefined));

  const reread = (reference: SecretReference, rejected: string | undefined) =>
    rereadLock.withPermits(1)(
      Effect.gen(function* () {
        // A caller that waited here may find the read it needed already done.
        const cached = yield* readSecret(reference);
        if (cached !== undefined && cached !== rejected) return Option.some(cached);
        const now = yield* Clock.monotonicTimeNanos;
        if (nextRereadAt !== null && now < nextRereadAt) return Option.none();
        yield* resolver.invalidate([reference]);
        const value = yield* readSecret(reference);
        const renewed = value !== undefined && value !== rejected;
        rereadWait = renewed
          ? FIRST_REREAD_WAIT
          : rereadWait * 2n > LONGEST_REREAD_WAIT
            ? LONGEST_REREAD_WAIT
            : rereadWait * 2n;
        nextRereadAt = now + rereadWait;
        yield* Effect.logInfo("ThreadPage token read again from its secret provider", {
          provider: reference.provider,
          renewed,
        });
        return renewed ? Option.some(value) : Option.none();
      }),
    );

  const current = Effect.gen(function* () {
    const saved = yield* savedToken;
    if (!isSecretReference(saved)) return saved;
    const value = yield* readSecret(saved);
    if (value !== undefined) return value;
    // A failed read stays cached, so only a read again can bring the token back.
    const renewed = yield* reread(saved, undefined);
    if (Option.isSome(renewed)) return renewed.value;
    return yield* new ThreadPageTokenUnreadableError();
  }).pipe(Effect.withSpan("ThreadPageToken.current"));

  const afterRejection: ThreadPageToken["Service"]["afterRejection"] = Effect.fn(
    "ThreadPageToken.afterRejection",
  )(function* (rejected) {
    const saved = yield* savedToken.pipe(Effect.option);
    if (Option.isNone(saved) || !isSecretReference(saved.value)) return Option.none();
    return yield* reread(saved.value, rejected);
  });

  return ThreadPageToken.of({ current, afterRejection });
});

export const layer = Layer.effect(ThreadPageToken, make);

/**
 * Runs `use` with `token`, and once more with a newer token when ThreadPage refused it and the
 * secret provider now holds another one.
 */
export const retryWithNewerToken = <A, E, R>(
  tokens: ThreadPageToken["Service"],
  token: string,
  use: (token: string) => Effect.Effect<A, E, R>,
  isRejected: (error: E) => boolean,
): Effect.Effect<A, E, R> =>
  use(token).pipe(
    Effect.catchIf(isRejected, (error) =>
      tokens
        .afterRejection(token)
        .pipe(
          Effect.flatMap(
            Option.match({ onNone: () => Effect.fail(error), onSome: (newer) => use(newer) }),
          ),
        ),
    ),
  );
