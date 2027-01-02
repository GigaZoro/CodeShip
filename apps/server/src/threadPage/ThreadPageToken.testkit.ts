import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Settings from "../serverSettings.ts";
import * as ThreadPageToken from "./ThreadPageToken.ts";

export const TOKEN_REFERENCE: SecretReference = {
  provider: SecretProviderId.make("vault"),
  reference: "op://Agents/ThreadPage/credential",
};

/**
 * A secret provider holding `vault.token`, held like the real resolver does: a read reaches the
 * vault (and counts) the first time and on `refreshUnattended`, which a vault that asks a person
 * refuses. While `vault.gate` is set, a read that reaches the vault waits for it.
 */
export function fakeVault(token: string | undefined, { asksPerson = false } = {}) {
  const vault: {
    token: string | undefined;
    reads: number;
    gate: Deferred.Deferred<void> | undefined;
  } = {
    token,
    reads: 0,
    gate: undefined,
  };
  const held = new Map<string, string | undefined>();
  const ask = Effect.fnUntraced(function* ({ reference }: SecretReference) {
    vault.reads += 1;
    if (vault.gate !== undefined) yield* Deferred.await(vault.gate);
    const value = reference === TOKEN_REFERENCE.reference ? vault.token : undefined;
    held.set(reference, value ?? held.get(reference));
    return value;
  });
  const resolver = SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) =>
      Effect.forEach(references, (reference) =>
        held.has(reference.reference)
          ? Effect.sync(() => held.get(reference.reference))
          : ask(reference),
      ),
    readFailureHint: () => Effect.undefined,
    refreshUnattended: (references) =>
      asksPerson
        ? Effect.succeedNone
        : Effect.forEach(references, ask).pipe(
            Effect.map((values) =>
              values.every((value) => value !== undefined) ? Option.some(values) : Option.none(),
            ),
          ),
  });
  return { vault, resolver };
}

/** The token service over test settings saving `apiToken`, reading references from `resolver`. */
export const tokenLayer = (
  apiToken: string | SecretReference,
  resolver: SecretResolver.SecretResolver["Service"] = fakeVault(undefined).resolver,
) =>
  ThreadPageToken.layer.pipe(
    Layer.provideMerge(Settings.ServerSettingsService.layerTest({ threadPage: { apiToken } })),
    Layer.provide(Layer.succeed(SecretResolver.SecretResolver, resolver)),
  );
