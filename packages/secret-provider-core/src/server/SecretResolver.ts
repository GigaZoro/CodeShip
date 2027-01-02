// Reads secrets that settings point at through a configured secret provider. Answers are held for
// the server's life so rebuilds never re-prompt an unlock. Each read says how it treats what is
// held (`SecretReadMode`); nothing outside can clear it, so no caller can make every other one ask
// for its secret again.
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type {
  SecretProviderDriver,
  SecretProviderDriverServices,
  SecretReadFailure,
  SecretReadOutcome,
} from "./driver.ts";

export type SecretReadMode =
  /** What is held, failed reads included until their wait ends; asks for the rest. */
  | "cached"
  /** Asks again for what has no value, and for everything in a source that asks nobody. */
  | "refresh_missing"
  /** Asks for everything and returns only what came back; a failure keeps the value held. */
  | "refresh_all_keep_good"
  /** The same, but never starts to hold a value. */
  | "live_verify_uncached";

export class SecretResolver extends Context.Service<
  SecretResolver,
  {
    /** Values in input order; `undefined` marks a reference that could not be read. */
    readonly read: (
      references: ReadonlyArray<SecretReference>,
      options?: { readonly mode?: SecretReadMode },
    ) => Effect.Effect<ReadonlyArray<string | undefined>>;
    /** The name the user gave a secret provider, or its id when it has none or is gone. */
    readonly label: (provider: SecretReference["provider"]) => Effect.Effect<string>;
    /** What to do about the last read of `reference`, if that read failed. */
    readonly readFailureHint: (reference: SecretReference) => Effect.Effect<string | undefined>;
    /** Asks again only when every source asks nobody; none when one does or any read fails. */
    readonly refreshUnattended: (
      references: ReadonlyArray<SecretReference>,
    ) => Effect.Effect<Option.Option<ReadonlyArray<string>>>;
  }
>()("@t3tools/secret-provider-core/server/SecretResolver") {}

/** How a source that asks nobody has been doing. */
export interface SecretSourceHistory {
  /** The UTC day `reads` counts, as `YYYY-MM-DD`. */
  readonly day: string;
  readonly reads: number;
  /** Reads in a row that got nothing out of the source. */
  readonly failures: number;
  /** Epoch milliseconds until which reads nobody asked for leave the source alone. */
  readonly retryAt: number;
  /** What to do about the last of those failures. */
  readonly hint: string | null;
}

/** Keeps the history over restarts, so a server that keeps restarting still backs off. */
export interface SecretSourceHistoryStore {
  readonly load: (
    provider: SecretReference["provider"],
  ) => Effect.Effect<SecretSourceHistory | undefined>;
  readonly save: (
    provider: SecretReference["provider"],
    history: SecretSourceHistory,
  ) => Effect.Effect<void>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 1Password allows a service account 1,000 reads a day, shared by every machine that uses it. */
export const MAX_AUTOMATIC_READS_PER_DAY = 500;
const DAILY_READS_HINT = `CodeShip already read this source ${MAX_AUTOMATIC_READS_PER_DAY} times today and stops until tomorrow.`;

interface HeldSecret {
  readonly value: string | undefined;
  /** Why the last read failed; `value` is then the one an earlier read got, if any did. */
  readonly failure: SecretReadFailure | undefined;
  /** When `cached` may ask again after a failure, in epoch milliseconds as the stored history. */
  readonly retryAt: number;
  /** Position among all answers, so a caller that waited can use one that came after it asked. */
  readonly answer: number;
}

interface Source {
  /** One read at a time, so callers that want the same secret share one answer. */
  readonly queue: Semaphore.Semaphore;
  /** The config `held` came from: another account or vault starts over. */
  config: string | undefined;
  held: Map<string, HeldSecret>;
  history: SecretSourceHistory | undefined;
}

interface ReadablePlan {
  readonly driver: SecretProviderDriver;
  readonly config: unknown;
  readonly configKey: string;
  /** Reading it never asks a person. */
  readonly unattended: boolean;
}

const decodeConfigWith = Schema.decodeUnknownOption<Schema.Codec<unknown, unknown>>;

/** About the reference itself, so the source and its other secrets are fine. */
const isReferenceFailure = ({ reason }: SecretReadFailure) =>
  reason === "not_found" || reason === "invalid_reference_for_auth_mode";

const isHeldAt = (entry: HeldSecret, now: number) =>
  entry.value !== undefined || entry.retryAt > now;

const historyAfter = (
  before: SecretSourceHistory | undefined,
  outcomes: ReadonlyArray<SecretReadOutcome>,
  now: number,
): SecretSourceHistory => {
  const day = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(now));
  const reads = (before?.day === day ? before.reads : 0) + 1;
  const failure = outcomes.every((outcome) => outcome._tag === "Failed")
    ? outcomes.find((outcome) => outcome._tag === "Failed" && !isReferenceFailure(outcome))
    : undefined;
  if (failure?._tag !== "Failed") return { day, reads, failures: 0, retryAt: 0, hint: null };
  const failures = (before?.failures ?? 0) + 1;
  const wait = Math.min(MINUTE * 2 ** Math.min(failures - 1, 10), HOUR);
  return { day, reads, failures, retryAt: now + wait, hint: failure.hint };
};

/** One failure can be the network going away with the restart, so only a repeated one still waits. */
const historyAtStart = (saved: SecretSourceHistory | undefined) =>
  saved?.failures === 1 ? { ...saved, retryAt: 0 } : saved;

/** Why a read nobody asked for has to leave the source alone for now. */
const automaticReadPause = (
  history: SecretSourceHistory | undefined,
  now: number,
): { readonly retryAt: number; readonly hint: string } | undefined => {
  if (history === undefined) return undefined;
  if (history.retryAt > now) return { retryAt: history.retryAt, hint: history.hint ?? "" };
  const today = DateTime.makeUnsafe(now);
  return history.day === DateTime.formatIsoDateUtc(today) &&
    history.reads >= MAX_AUTOMATIC_READS_PER_DAY
    ? {
        retryAt: DateTime.toEpochMillis(DateTime.add(DateTime.startOf(today, "day"), { days: 1 })),
        hint: DAILY_READS_HINT,
      }
    : undefined;
};

export const make = Effect.fn("SecretResolver.make")(function* (options: {
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  /** Undefined while the settings cannot be read, which forgets nothing. */
  readonly secretProviders: Effect.Effect<ServerSettings["secretProviders"] | undefined>;
  /**
   * What the server reads by itself when it starts. The first read of a source takes them along,
   * so several readers that start together cause one read, and one approval, per source.
   */
  readonly startupReferences: Effect.Effect<ReadonlyArray<SecretReference>>;
  readonly history: SecretSourceHistoryStore;
}) {
  const context = yield* Effect.context<SecretProviderDriverServices>();
  const driversByKind = new Map(
    options.drivers.map((driver) => [
      driver.kind,
      { driver, decodeConfig: decodeConfigWith(driver.definition.configSchema) },
    ]),
  );
  const sources = new Map<SecretReference["provider"], Source>();
  let answers = 0;

  // Only a provider this build can read is held; anything else fails fast and is checked again
  // on the next read.
  const planFor = (
    providers: ServerSettings["secretProviders"] | undefined,
    provider: SecretReference["provider"],
  ): ReadablePlan | undefined => {
    const settings = providers?.[provider];
    const entry = settings === undefined ? undefined : driversByKind.get(settings.kind);
    if (settings === undefined || entry === undefined) return undefined;
    const { driver, decodeConfig } = entry;
    const config = decodeConfig(settings.config);
    return Option.isNone(config)
      ? undefined
      : {
          driver,
          config: config.value,
          configKey: JSON.stringify(config.value),
          unattended: driver.unattended?.(config.value) === true,
        };
  };

  const heldWith = (
    provider: SecretReference["provider"],
    plan: ReadablePlan | undefined,
    reference: string,
  ) => {
    const source = sources.get(provider);
    return plan !== undefined && source?.config === plan.configKey
      ? source.held.get(reference)
      : undefined;
  };

  const currentProviders = options.secretProviders.pipe(
    Effect.tap((providers) =>
      Effect.sync(() => {
        if (providers === undefined) return;
        for (const provider of sources.keys()) {
          if (!Object.hasOwn(providers, provider)) sources.delete(provider);
        }
      }),
    ),
  );

  const ask = Effect.fn("SecretResolver.ask")(function* (
    provider: SecretReference["provider"],
    { driver, config }: ReadablePlan,
    references: ReadonlyArray<string>,
  ) {
    const outcomes = yield* driver.read(config, references);
    const counts = new Map<string, number>();
    for (const outcome of outcomes) {
      if (outcome._tag === "Resolved") continue;
      const failure = `${outcome.reason}: ${outcome.hint}`;
      counts.set(failure, (counts.get(failure) ?? 0) + 1);
    }
    if (counts.size > 0) {
      yield* Effect.logWarning("Could not read secrets", {
        provider,
        kind: driver.kind,
        failures: Object.fromEntries(counts),
      });
    }
    return outcomes;
  });

  /** The value of each reference after the read, or what the provider just answered for it. */
  const readSource = Effect.fn("SecretResolver.readSource")(function* (
    provider: SecretReference["provider"],
    references: ReadonlyArray<string>,
    mode: SecretReadMode,
    // Nobody is waiting for a retry, so the source's wait and daily limit apply.
    automatic: boolean,
  ) {
    const askedAt = answers;
    const valueOf = (entry: HeldSecret | undefined) =>
      entry === undefined || (mode !== "cached" && mode !== "refresh_missing" && entry.failure)
        ? undefined
        : entry.value;

    // What is held answers without the queue, so a read waiting on an unlock never stalls it.
    if (mode === "cached") {
      const plan = planFor(yield* currentProviders, provider);
      const now = yield* Clock.currentTimeMillis;
      const entries = references.map((reference) => heldWith(provider, plan, reference));
      if (
        plan === undefined ||
        entries.every((entry) => entry !== undefined && isHeldAt(entry, now))
      ) {
        return new Map(references.map((reference, index) => [reference, valueOf(entries[index])]));
      }
    }

    const source: Source = sources.get(provider) ?? {
      queue: Semaphore.makeUnsafe(1),
      config: undefined,
      held: new Map(),
      history: undefined,
    };
    sources.set(provider, source);

    return yield* source.queue.withPermits(1)(
      Effect.gen(function* () {
        // The settings may have changed while another read had the source.
        const plan = planFor(yield* currentProviders, provider);
        if (plan === undefined) return new Map<string, string | undefined>();
        const first = source.config === undefined;
        if (source.config !== plan.configKey) {
          source.held = new Map();
          source.history =
            first && plan.unattended
              ? historyAtStart(yield* options.history.load(provider))
              : undefined;
          source.config = plan.configKey;
        }
        const now = yield* Clock.currentTimeMillis;
        const isDue = (reference: string) => {
          const entry = source.held.get(reference);
          if (entry === undefined) return true;
          if (entry.answer > askedAt) return false;
          if (mode === "cached") return !isHeldAt(entry, now);
          return mode !== "refresh_missing" || plan.unattended || entry.value === undefined;
        };
        const due = references.filter(isDue);
        const answered = new Map<string, string | undefined>();
        const pause =
          automatic && plan.unattended ? automaticReadPause(source.history, now) : undefined;
        if (due.length > 0 && pause !== undefined) {
          for (const reference of due) {
            source.held.set(reference, {
              value: source.held.get(reference)?.value,
              failure: { _tag: "Failed", reason: "provider_unavailable", hint: pause.hint },
              retryAt: pause.retryAt,
              answer: ++answers,
            });
          }
        } else if (due.length > 0) {
          const startup =
            first && mode === "cached"
              ? (yield* options.startupReferences)
                  .filter((reference) => reference.provider === provider)
                  .map(({ reference }) => reference)
              : [];
          const wanted = [...new Set([...due, ...startup])];
          const outcomes = yield* ask(provider, plan, wanted);
          const answeredAt = yield* Clock.currentTimeMillis;
          const answer = ++answers;
          if (plan.unattended) {
            source.history = historyAfter(source.history, outcomes, answeredAt);
            yield* options.history.save(provider, source.history);
          }
          // A source that asks a person is left alone until someone asks for a retry.
          const retryAt = plan.unattended
            ? // oxlint-disable-next-line t3code/no-wall-clock-duration -- Shares the clock of the stored history.
              source.history?.retryAt || answeredAt + HOUR
            : Number.POSITIVE_INFINITY;
          wanted.forEach((reference, index) => {
            const outcome = outcomes[index];
            const before = source.held.get(reference);
            if (outcome?._tag === "Resolved") {
              if (mode === "live_verify_uncached" && before?.value === undefined) {
                answered.set(reference, outcome.value);
                source.held.delete(reference);
                return;
              }
              source.held.set(reference, {
                value: outcome.value,
                failure: undefined,
                retryAt: 0,
                answer,
              });
              return;
            }
            source.held.set(reference, {
              value: before?.value,
              failure: outcome,
              retryAt,
              answer,
            });
          });
        }
        return new Map(
          references.map((reference) => [
            reference,
            answered.get(reference) ?? valueOf(source.held.get(reference)),
          ]),
        );
      }),
    );
  });

  const readAll = Effect.fn("SecretResolver.readAll")(function* (
    references: ReadonlyArray<SecretReference>,
    mode: SecretReadMode,
    automatic: boolean,
  ) {
    const wanted = new Map<SecretReference["provider"], Set<string>>();
    for (const { provider, reference } of references) {
      wanted.set(provider, (wanted.get(provider) ?? new Set()).add(reference));
    }
    const values = new Map(
      yield* Effect.forEach(
        wanted,
        ([provider, named]) =>
          readSource(provider, [...named], mode, automatic).pipe(
            Effect.map((read) => [provider, read] as const),
          ),
        { concurrency: "unbounded" },
      ),
    );
    return references.map(({ provider, reference }) => values.get(provider)?.get(reference));
  }, Effect.provideContext(context));

  const read: SecretResolver["Service"]["read"] = (references, readOptions) => {
    const mode = readOptions?.mode ?? "cached";
    return readAll(references, mode, mode === "cached");
  };

  const label: SecretResolver["Service"]["label"] = (provider) =>
    options.secretProviders.pipe(
      Effect.map(
        (providers = {}) =>
          (Object.hasOwn(providers, provider) ? providers[provider]?.label.trim() : undefined) ||
          provider,
      ),
    );

  const refreshUnattended: SecretResolver["Service"]["refreshUnattended"] = Effect.fn(
    "SecretResolver.refreshUnattended",
  )(function* (references) {
    const providers = yield* options.secretProviders;
    if (
      references.length === 0 ||
      !references.every(({ provider }) => planFor(providers, provider)?.unattended)
    ) {
      return Option.none();
    }
    const values = yield* readAll(references, "refresh_all_keep_good", true);
    const read = values.filter((value) => value !== undefined);
    return read.length === values.length ? Option.some(read) : Option.none();
  });

  const readFailureHint: SecretResolver["Service"]["readFailureHint"] = ({ provider, reference }) =>
    options.secretProviders.pipe(
      Effect.map(
        (providers) => heldWith(provider, planFor(providers, provider), reference)?.failure?.hint,
      ),
    );

  return SecretResolver.of({ read, label, readFailureHint, refreshUnattended });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(SecretResolver, make(options));

export const failureDetails = Effect.fn("SecretResolver.failureDetails")(function* (
  resolver: SecretResolver["Service"],
  reference: SecretReference,
) {
  const provider = yield* resolver.label(reference.provider);
  const readFailureHint = yield* resolver.readFailureHint(reference);
  return { provider, ...(readFailureHint ? { readFailureHint } : {}) };
});
