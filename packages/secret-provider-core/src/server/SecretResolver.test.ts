import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import { SecretProviderKind, type ServerSettings } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  defineSecretProviderDriver,
  type SecretReadFailure,
  type SecretReadOutcome,
} from "./driver.ts";
import * as SecretResolver from "./SecretResolver.ts";
import { defineSecretProvider } from "../shared/definition.ts";

const FAKE_KIND = SecretProviderKind.make("fake");
const FakeConfig = Schema.Struct({ account: Schema.String });

const personal = SecretProviderId.make("personal");
const work = SecretProviderId.make("work");
const fake = (account: string) => ({
  kind: FAKE_KIND,
  label: account,
  config: { account },
});
const ref = (reference: string, provider = personal): SecretReference => ({ provider, reference });

const locked: SecretReadFailure = { _tag: "Failed", reason: "locked", hint: "Unlock the app." };
const missing: SecretReadFailure = { _tag: "Failed", reason: "not_found", hint: "Check the item." };

function fakeDriver(
  answer: (account: string, reference: string) => string | SecretReadFailure,
  wait: (references: ReadonlyArray<string>) => Effect.Effect<void> = () => Effect.void,
) {
  const reads: Array<{ readonly account: string; readonly references: ReadonlyArray<string> }> = [];
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: FakeConfig,
      referenceRule: () => ({
        isReference: (reference) => reference.startsWith("fake://"),
        invalidReferenceMessage: "Use fake://item.",
      }),
      referencePlaceholder: "fake://item",
    }),
    unattended: ({ account }) => account === "unattended",
    read: ({ account }, references) =>
      wait(references).pipe(
        Effect.andThen(
          Effect.sync(() => {
            reads.push({ account, references });
            return references.map((reference): SecretReadOutcome => {
              const outcome = answer(account, reference);
              return typeof outcome === "string" ? { _tag: "Resolved", value: outcome } : outcome;
            });
          }),
        ),
      ),
  });
  return { driver, reads };
}

/** What a database would keep between two servers. */
const historyStore = () => {
  const saved = new Map<string, SecretResolver.SecretSourceHistory>();
  const store: SecretResolver.SecretSourceHistoryStore = {
    load: (provider) => Effect.sync(() => saved.get(provider)),
    save: (provider, history) => Effect.sync(() => void saved.set(provider, history)),
  };
  return store;
};

const resolverLayer = (
  driver: ReturnType<typeof fakeDriver>["driver"],
  secretProviders: () => ServerSettings["secretProviders"] | undefined = () => ({
    [personal]: fake("a"),
  }),
  {
    startupReferences = [],
    history = historyStore(),
  }: {
    readonly startupReferences?: ReadonlyArray<SecretReference>;
    readonly history?: SecretResolver.SecretSourceHistoryStore;
  } = {},
) =>
  SecretResolver.layer({
    drivers: [driver],
    secretProviders: Effect.sync(secretProviders),
    startupReferences: Effect.succeed(startupReferences),
    history,
  }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const unattended = () => ({ [personal]: fake("unattended") });

describe("SecretResolver", () => {
  it.effect("tells what to do about the last read until one works or the provider changes", () => {
    let outcome: string | SecretReadFailure = locked;
    let account = "a";
    const { driver } = fakeDriver(() => outcome);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://key");
      assert.isUndefined(yield* resolver.readFailureHint(token));

      yield* resolver.read([token, ref("key")]);
      assert.equal(yield* resolver.readFailureHint(token), "Unlock the app.");
      assert.equal(yield* resolver.readFailureHint(ref("key")), "Use fake://item.");

      outcome = "sk-live";
      assert.deepStrictEqual(yield* resolver.read([token], { mode: "refresh_all_keep_good" }), [
        "sk-live",
      ]);
      assert.isUndefined(yield* resolver.readFailureHint(token));

      outcome = missing;
      assert.deepStrictEqual(yield* resolver.read([token], { mode: "refresh_all_keep_good" }), [
        undefined,
      ]);
      assert.equal(yield* resolver.readFailureHint(token), "Check the item.");
      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-live"]);

      account = "b";
      assert.isUndefined(yield* resolver.readFailureHint(token));
    }).pipe(Effect.provide(resolverLayer(driver, () => ({ [personal]: fake(account) }))));
  });

  it.effect("logs which source failed and why, without its references", () => {
    const { driver } = fakeDriver((_, reference) =>
      reference === "fake://ok" ? "sk-live" : reference === "fake://gone" ? missing : locked,
    );
    const messages: Array<unknown> = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      yield* resolver.read([ref("fake://ok")]);
      assert.isEmpty(messages);

      yield* resolver.read(["ok", "gone", "one", "two"].map((item) => ref(`fake://${item}`)));
      assert.deepStrictEqual(messages, [
        [
          "Could not read secrets",
          {
            provider: personal,
            kind: FAKE_KIND,
            failures: { "not_found: Check the item.": 1, "locked: Unlock the app.": 2 },
          },
        ],
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(resolverLayer(driver), Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("refreshes an unattended batch and keeps cached values when any read fails", () => {
    let value: string | SecretReadFailure = "sk-original";
    const { driver, reads } = fakeDriver(() => value);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://token");
      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-original"]);
      value = "sk-rotated";
      assert.isTrue(
        Option.isNone(yield* resolver.refreshUnattended([token, ref("fake://interactive", work)])),
      );
      assert.strictEqual(reads.length, 1);
      assert.deepStrictEqual(
        yield* resolver.refreshUnattended([token]),
        Option.some(["sk-rotated"]),
      );
      value = missing;
      assert.isTrue(Option.isNone(yield* resolver.refreshUnattended([token])));
      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-rotated"]);
    }).pipe(
      Effect.provide(
        resolverLayer(driver, () => ({
          [personal]: fake("unattended"),
          [work]: fake("interactive"),
        })),
      ),
    );
  });
  it.effect("reads a reference once and holds it", () => {
    const { driver, reads } = fakeDriver(() => "sk-live");
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-live"]);
      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-live"]);
      assert.deepStrictEqual(reads, [{ account: "a", references: ["fake://openai"] }]);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("holds a failed read that asked a person until someone retries", () => {
    let outcome: string | SecretReadFailure = locked;
    const { driver, reads } = fakeDriver(() => outcome);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);
      outcome = "sk-live";
      assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);
      assert.strictEqual(reads.length, 1);

      assert.deepStrictEqual(yield* resolver.read([token], { mode: "refresh_missing" }), [
        "sk-live",
      ]);
      assert.strictEqual(reads.length, 2);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("asks a person only for what is missing, and a source that asks nobody for all", () => {
    let version = 1;
    const { driver, reads } = fakeDriver((account, reference) =>
      version === 1 && reference === "fake://missing" ? locked : `${account} ${version}`,
    );
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const references = [
        ref("fake://held"),
        ref("fake://missing"),
        ref("fake://held", work),
        ref("fake://missing", work),
      ];
      yield* resolver.read(references);
      version = 2;
      reads.length = 0;

      assert.deepStrictEqual(yield* resolver.read(references, { mode: "refresh_missing" }), [
        "a 1",
        "a 2",
        "unattended 2",
        "unattended 2",
      ]);
      assert.sameDeepMembers(reads, [
        { account: "a", references: ["fake://missing"] },
        { account: "unattended", references: ["fake://held", "fake://missing"] },
      ]);
    }).pipe(
      Effect.provide(
        resolverLayer(driver, () => ({ [personal]: fake("a"), [work]: fake("unattended") })),
      ),
    );
  });

  it.effect("keeps every good value when a locked source is asked for all of them", () => {
    let outcome: string | SecretReadFailure = "sk-live";
    const { driver } = fakeDriver(() => outcome);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const references = [ref("fake://a"), ref("fake://b")];
      yield* resolver.read(references);
      outcome = locked;

      yield* resolver.read(references, { mode: "refresh_all_keep_good" });

      assert.deepStrictEqual(yield* resolver.read(references), ["sk-live", "sk-live"]);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("verifies a value live without holding it or touching the others", () => {
    const { driver, reads } = fakeDriver((_, reference) => `${reference} ${reads.length}`);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      yield* resolver.read([ref("fake://held")]);

      const live = { mode: "live_verify_uncached" } as const;
      assert.deepStrictEqual(yield* resolver.read([ref("fake://once")], live), ["fake://once 2"]);
      assert.deepStrictEqual(yield* resolver.read([ref("fake://held")]), ["fake://held 1"]);
      assert.deepStrictEqual(yield* resolver.read([ref("fake://once")]), ["fake://once 3"]);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("answers callers that ask for the same fresh value together with one read", () =>
    Effect.gen(function* () {
      const unlock = yield* Deferred.make<void>();
      const { driver, reads } = fakeDriver(
        () => "sk-live",
        () => Deferred.await(unlock),
      );
      yield* Effect.gen(function* () {
        const resolver = yield* SecretResolver.SecretResolver;
        const callers = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: 10 }, () =>
              resolver.read([ref("fake://openai")], { mode: "refresh_all_keep_good" }),
            ),
            { concurrency: "unbounded" },
          ),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(unlock, undefined);

        assert.deepStrictEqual(
          yield* Fiber.join(callers),
          Array.from({ length: 10 }, () => ["sk-live"]),
        );
        assert.strictEqual(reads.length, 1);
      }).pipe(Effect.provide(resolverLayer(driver)));
    }),
  );

  it.effect("asks the account that is set when a waiting read gets its turn", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      let account = "a";
      const { driver } = fakeDriver(
        (from, reference) => `${from}:${reference}`,
        (references) =>
          references.includes("fake://slow")
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(unlock)))
            : Effect.void,
      );
      yield* Effect.gen(function* () {
        const resolver = yield* SecretResolver.SecretResolver;
        const slow = yield* Effect.forkChild(resolver.read([ref("fake://slow")]));
        yield* Deferred.await(started);
        const waiting = yield* Effect.forkChild(resolver.read([ref("fake://openai")]));
        yield* Effect.yieldNow;
        account = "b";
        yield* Deferred.succeed(unlock, undefined);

        yield* Fiber.join(slow);
        assert.deepStrictEqual(yield* Fiber.join(waiting), ["b:fake://openai"]);
      }).pipe(Effect.provide(resolverLayer(driver, () => ({ [personal]: fake(account) }))));
    }),
  );

  it.effect("reads one source while another waits for its unlock", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const { driver } = fakeDriver(
        () => "sk-live",
        (references) =>
          references.includes("fake://slow")
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(unlock)))
            : Effect.void,
      );
      yield* Effect.gen(function* () {
        const resolver = yield* SecretResolver.SecretResolver;
        const slow = yield* Effect.forkChild(resolver.read([ref("fake://slow")]));
        yield* Deferred.await(started);

        assert.deepStrictEqual(yield* resolver.read([ref("fake://openai", work)]), ["sk-live"]);
        yield* Deferred.succeed(unlock, undefined);
        yield* Fiber.join(slow);
      }).pipe(
        Effect.provide(resolverLayer(driver, () => ({ [personal]: fake("a"), [work]: fake("b") }))),
      );
    }),
  );

  it.effect("reads what every starting reader needs in one go, once per source", () => {
    const { driver, reads } = fakeDriver(() => "sk-live");
    const startupReferences = [ref("fake://provider"), ref("fake://usage"), ref("fake://x", work)];
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;

      yield* Effect.forEach(
        startupReferences.slice(0, 2),
        (reference) => resolver.read([reference]),
        { concurrency: "unbounded" },
      );

      assert.deepStrictEqual(reads, [
        { account: "a", references: ["fake://provider", "fake://usage"] },
      ]);
    }).pipe(
      Effect.provide(
        resolverLayer(driver, () => ({ [personal]: fake("a"), [work]: fake("b") }), {
          startupReferences,
        }),
      ),
    );
  });

  it.effect("waits longer after each failure of a source that asks nobody", () => {
    const { driver, reads } = fakeDriver(() => locked);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");
      const readsAfter = (minutes: number) =>
        TestClock.adjust(`${minutes} minutes`).pipe(
          Effect.andThen(resolver.read([token])),
          Effect.andThen(resolver.refreshUnattended([token])),
          Effect.map(() => reads.length),
        );

      assert.deepStrictEqual(
        yield* Effect.forEach([0, 0.9, 0.1, 1.9, 0.1, 4, 8, 16, 32, 59, 1], readsAfter),
        [1, 1, 2, 2, 3, 4, 5, 6, 7, 7, 8],
      );
    }).pipe(Effect.provide(resolverLayer(driver, unattended)));
  });

  it.effect("asks a waiting source at once when someone retries", () => {
    let outcome: string | SecretReadFailure = locked;
    const { driver } = fakeDriver(() => outcome);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");
      yield* resolver.read([token]);
      outcome = "sk-live";
      assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);

      assert.deepStrictEqual(yield* resolver.read([token], { mode: "refresh_missing" }), [
        "sk-live",
      ]);
    }).pipe(Effect.provide(resolverLayer(driver, unattended)));
  });

  it.effect("reads other secrets of a source while a missing one waits an hour", () => {
    const { driver, reads } = fakeDriver((_, reference) =>
      reference === "fake://gone" ? missing : "sk-live",
    );
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      yield* resolver.read([ref("fake://gone")]);

      assert.deepStrictEqual(yield* resolver.read([ref("fake://gone"), ref("fake://openai")]), [
        undefined,
        "sk-live",
      ]);
      yield* TestClock.adjust("1 hour");
      yield* resolver.read([ref("fake://gone")]);

      assert.deepStrictEqual(
        reads.map((read) => read.references),
        [["fake://gone"], ["fake://openai"], ["fake://gone"]],
      );
    }).pipe(Effect.provide(resolverLayer(driver, unattended)));
  });

  describe("after a restart", () => {
    it.effect("still waits for a source that kept failing, and says why", () => {
      const { driver, reads } = fakeDriver(() => locked);
      const history = historyStore();
      const token = ref("fake://openai");
      const server = resolverLayer(driver, unattended, { history });
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const resolver = yield* SecretResolver.SecretResolver;
          yield* resolver.read([token]);
          yield* resolver.read([token], { mode: "refresh_missing" });
        }).pipe(Effect.provide(server, { local: true }));

        yield* Effect.gen(function* () {
          const resolver = yield* SecretResolver.SecretResolver;
          assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);
          assert.equal(yield* resolver.readFailureHint(token), "Unlock the app.");
          assert.strictEqual(reads.length, 2);
        }).pipe(Effect.provide(server, { local: true }));
      });
    });

    it.effect("reads at once when the source had failed only once", () => {
      let outcome: string | SecretReadFailure = locked;
      const { driver } = fakeDriver(() => outcome);
      const history = historyStore();
      const readOnce = Effect.gen(function* () {
        return yield* (yield* SecretResolver.SecretResolver).read([ref("fake://openai")]);
      }).pipe(Effect.provide(resolverLayer(driver, unattended, { history }), { local: true }));
      return Effect.gen(function* () {
        yield* readOnce;
        outcome = "sk-live";

        assert.deepStrictEqual(yield* readOnce, ["sk-live"]);
      });
    });

    it.effect("keeps counting the day's reads, and stops by itself until the next day", () => {
      const { driver, reads } = fakeDriver(() => "sk-live");
      const history = historyStore();
      const readOnce = (mode: SecretResolver.SecretReadMode) =>
        Effect.gen(function* () {
          return yield* (yield* SecretResolver.SecretResolver).read([ref("fake://openai")], {
            mode,
          });
        }).pipe(Effect.provide(resolverLayer(driver, unattended, { history }), { local: true }));
      return Effect.gen(function* () {
        yield* Effect.forEach(
          Array.from({ length: SecretResolver.MAX_AUTOMATIC_READS_PER_DAY }),
          () => readOnce("cached"),
          { discard: true },
        );
        assert.deepStrictEqual(yield* readOnce("cached"), [undefined]);
        assert.strictEqual(reads.length, SecretResolver.MAX_AUTOMATIC_READS_PER_DAY);
        assert.deepStrictEqual(yield* readOnce("refresh_missing"), ["sk-live"]);

        yield* TestClock.adjust("1 day");
        assert.deepStrictEqual(yield* readOnce("cached"), ["sk-live"]);
      });
    });
  });

  it.effect("forgets a removed source, but nothing while the settings cannot be read", () => {
    let providers: ServerSettings["secretProviders"] | undefined = { [personal]: fake("a") };
    const { driver, reads } = fakeDriver(() => "sk-live");
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const readWith = (next: typeof providers) => {
        providers = next;
        return resolver.read([ref("fake://openai")]).pipe(Effect.map(() => reads.length));
      };

      assert.deepStrictEqual(
        yield* Effect.forEach(
          [
            { [personal]: fake("a") },
            undefined,
            { [personal]: fake("a") },
            {},
            { [personal]: fake("a") },
          ],
          readWith,
        ),
        [1, 1, 1, 1, 2],
      );
    }).pipe(Effect.provide(resolverLayer(driver, () => providers)));
  });

  it.effect("answers a cached reference while another reference waits on its provider", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const { driver } = fakeDriver(
        () => "sk-live",
        (references) =>
          references.includes("fake://slow")
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(unlock)))
            : Effect.void,
      );
      yield* Effect.gen(function* () {
        const resolver = yield* SecretResolver.SecretResolver;
        yield* resolver.read([ref("fake://cached")]);
        const slow = yield* Effect.forkChild(resolver.read([ref("fake://slow")]));
        yield* Deferred.await(started);

        assert.deepStrictEqual(yield* resolver.read([ref("fake://cached")]), ["sk-live"]);
        yield* Deferred.succeed(unlock, undefined);
        assert.deepStrictEqual(yield* Fiber.join(slow), ["sk-live"]);
      }).pipe(Effect.provide(resolverLayer(driver)));
    }),
  );

  it.effect("reads each distinct reference of a provider in one call, in input order", () => {
    const { driver, reads } = fakeDriver((_, reference) => reference.toUpperCase());
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;

      const values = yield* resolver.read([ref("fake://a"), ref("fake://b"), ref("fake://a")]);

      assert.deepStrictEqual(values, ["FAKE://A", "FAKE://B", "FAKE://A"]);
      assert.deepStrictEqual(reads, [{ account: "a", references: ["fake://a", "fake://b"] }]);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

  it.effect("reads each provider separately", () => {
    const { driver, reads } = fakeDriver((account, reference) => `${account}:${reference}`);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;

      const values = yield* resolver.read([ref("fake://a"), ref("fake://a", work)]);

      assert.deepStrictEqual(values, ["a:fake://a", "b:fake://a"]);
      assert.strictEqual(reads.length, 2);
    }).pipe(
      Effect.provide(resolverLayer(driver, () => ({ [personal]: fake("a"), [work]: fake("b") }))),
    );
  });

  it.effect("reads again when the provider's config changes", () => {
    let account = "a";
    const { driver, reads } = fakeDriver((account, reference) => `${account}:${reference}`);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      assert.deepStrictEqual(yield* resolver.read([token]), ["a:fake://openai"]);
      account = "b";
      assert.deepStrictEqual(yield* resolver.read([token]), ["b:fake://openai"]);
      assert.deepStrictEqual(
        reads.map((read) => read.account),
        ["a", "b"],
      );
    }).pipe(Effect.provide(resolverLayer(driver, () => ({ [personal]: fake(account) }))));
  });

  it.effect("does not call a driver for what it cannot read, and reads it later", () => {
    const { driver, reads } = fakeDriver(() => "sk-live");
    const providers: ServerSettings["secretProviders"] = {
      [personal]: fake("a"),
      [SecretProviderId.make("vault")]: {
        kind: SecretProviderKind.make("openbao"),
        label: "Vault",
      },
      [SecretProviderId.make("broken")]: { kind: FAKE_KIND, label: "Broken", config: {} },
    };
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;

      const values = yield* resolver.read([
        ref("fake://openai", SecretProviderId.make("missing")),
        ref("fake://openai", SecretProviderId.make("vault")),
        ref("fake://openai", SecretProviderId.make("broken")),
        ref("openai"),
      ]);

      assert.deepStrictEqual(values, [undefined, undefined, undefined, undefined]);
      assert.strictEqual(reads.length, 0);
    }).pipe(Effect.provide(resolverLayer(driver, () => providers)));
  });
});
