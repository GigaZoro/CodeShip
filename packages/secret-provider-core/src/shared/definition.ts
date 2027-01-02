import type { SecretProviderKind } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

/** The references one configuration can read, and what to tell someone who entered another. */
export interface SecretReferenceRule {
  readonly isReference: (reference: string) => boolean;
  readonly invalidReferenceMessage: string;
}

/** What clients and the server both need to know about one kind of secret provider. */
export interface SecretProviderDefinition<Config = unknown> {
  readonly kind: SecretProviderKind;
  readonly label: string;
  readonly configSchema: Schema.Codec<Config, unknown>;
  /** Undefined when `config` is not a configuration of this kind. */
  readonly referenceRule: (config: unknown) => SecretReferenceRule | undefined;
  readonly referencePlaceholder: string;
}

export const defineSecretProvider = <Config>(
  definition: Omit<SecretProviderDefinition<Config>, "referenceRule"> & {
    readonly referenceRule: (config: Config) => SecretReferenceRule;
  },
): SecretProviderDefinition<Config> => {
  const isConfig = Schema.is(definition.configSchema);
  return {
    ...definition,
    referenceRule: (config) => (isConfig(config) ? definition.referenceRule(config) : undefined),
  };
};

export interface SecretProviderDefinitionRegistry {
  readonly definitions: ReadonlyArray<SecretProviderDefinition>;
  readonly find: (kind: string) => SecretProviderDefinition | undefined;
}

export function makeSecretProviderDefinitionRegistry(
  definitions: ReadonlyArray<SecretProviderDefinition>,
): SecretProviderDefinitionRegistry {
  const byKind = new Map<string, SecretProviderDefinition>();
  for (const definition of definitions) {
    if (byKind.has(definition.kind)) {
      throw new Error(`Secret provider '${definition.kind}' is defined more than once.`);
    }
    byKind.set(definition.kind, definition);
  }
  return { definitions, find: (kind) => byKind.get(kind) };
}
