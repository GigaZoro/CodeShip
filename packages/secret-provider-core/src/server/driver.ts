import { DEFAULT_SECRET_READ_HINT } from "@t3tools/contracts/secretReference";
import type { SecretProviderKind } from "@t3tools/contracts/settings";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { ChildProcessSpawner } from "effect/process";

import type { SecretProviderDefinition } from "../shared/definition.ts";

/** What the server gives every driver. A driver builds anything else it needs itself. */
export type SecretProviderDriverServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom;

export type SecretReadFailureReason =
  | "locked"
  | "timeout"
  | "permission_denied"
  | "not_found"
  | "provider_unavailable"
  | "invalid_reference_for_auth_mode"
  | "rate_limited"
  | "unknown_error";

export interface SecretReadFailure {
  readonly _tag: "Failed";
  readonly reason: SecretReadFailureReason;
  /** What to do about it, safe to show to clients: never the provider's own output. */
  readonly hint: string;
}

/** A resolved value is never blank. */
export type SecretReadOutcome =
  | { readonly _tag: "Resolved"; readonly value: string }
  | SecretReadFailure;

export interface SecretProviderDriver {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition;
  /** Whether this configuration can be used without an unlock prompt. */
  readonly unattended?: (config: unknown) => boolean;
  /** Outcomes in input order. `config` has decoded with the definition's `configSchema`. */
  readonly read: (
    config: unknown,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<SecretReadOutcome>, never, SecretProviderDriverServices>;
}

export const defineSecretProviderDriver = <Config>(driver: {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition<Config>;
  readonly unattended?: (config: Config) => boolean;
  /** Gets at least one reference, and only ones the definition accepts for `config`. */
  readonly read: (
    config: Config,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<SecretReadOutcome>, never, SecretProviderDriverServices>;
}): SecretProviderDriver => {
  const isConfig = Schema.is(driver.definition.configSchema);
  return {
    kind: driver.kind,
    definition: driver.definition,
    unattended: (config) => isConfig(config) && driver.unattended?.(config) === true,
    read: Effect.fn("SecretProviderDriver.read")(function* (config, references) {
      const rule = driver.definition.referenceRule(config);
      if (!isConfig(config) || rule === undefined) {
        const failure: SecretReadFailure = {
          _tag: "Failed",
          reason: "unknown_error",
          hint: DEFAULT_SECRET_READ_HINT,
        };
        return references.map(() => failure);
      }
      const readable = references.filter(rule.isReference);
      const outcomes = readable.length === 0 ? [] : yield* driver.read(config, readable);
      const byReference = new Map(readable.map((reference, index) => [reference, outcomes[index]]));
      return references.map(
        (reference) =>
          byReference.get(reference) ?? {
            _tag: "Failed",
            reason: "invalid_reference_for_auth_mode",
            hint: rule.invalidReferenceMessage,
          },
      );
    }),
  };
};
