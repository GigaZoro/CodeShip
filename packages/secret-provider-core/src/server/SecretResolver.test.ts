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

const resolverLayer = (
  driver: ReturnType<typeof fakeDriver>["driver"],
  secretProviders: () => ServerSettings["secretProviders"] = () => ({ [personal]: fake("a") }),
) =>
  SecretResolver.layer({
    drivers: [driver],
    secretProviders: Effect.sync(secretProviders),
  }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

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
      assert.deepStrictEqual(yield* resolver.read([token], { fresh: true }), ["sk-live"]);
      assert.isUndefined(yield* resolver.readFailureHint(token));

      outcome = missing;
      assert.deepStrictEqual(yield* resolver.read([token], { fresh: true }), [undefined]);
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

  it.effect("holds a failed read until invalidated, then reads again", () => {
    let outcome: string | SecretReadFailure = locked;
    const { driver, reads } = fakeDriver(() => outcome);
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);
      outcome = "sk-live";
      assert.deepStrictEqual(yield* resolver.read([token]), [undefined]);
      assert.strictEqual(reads.length, 1);

      yield* resolver.invalidate([token]);
      assert.deepStrictEqual(yield* resolver.read([token]), ["sk-live"]);
      assert.strictEqual(reads.length, 2);
    }).pipe(Effect.provide(resolverLayer(driver)));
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

  it.effect("invalidates every reference when none are named", () => {
    const { driver, reads } = fakeDriver(() => "sk-live");
    return Effect.gen(function* () {
      const resolver = yield* SecretResolver.SecretResolver;
      const token = ref("fake://openai");

      yield* resolver.read([token]);
      yield* resolver.invalidate();
      yield* resolver.read([token]);
      assert.strictEqual(reads.length, 2);
    }).pipe(Effect.provide(resolverLayer(driver)));
  });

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
