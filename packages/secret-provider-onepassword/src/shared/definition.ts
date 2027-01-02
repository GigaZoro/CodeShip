import { SecretProviderKind } from "@t3tools/contracts/settings";
import {
  defineSecretProvider,
  type SecretReferenceRule,
} from "@t3tools/secret-provider-core/shared/definition";
import * as Schema from "effect/Schema";

const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Any value `op --account` accepts: shorthand, sign-in address, account ID, or user ID.
 * It is passed to the CLI as an argument, so it can never start with `-`.
 */
export const OnePasswordAccount = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.makeFilter((value: string) =>
    ACCOUNT_PATTERN.test(value)
      ? true
      : "1Password account must be a shorthand, sign-in address, or ID with no spaces.",
  ),
).pipe(Schema.brand("OnePasswordAccount"));
export type OnePasswordAccount = typeof OnePasswordAccount.Type;

const hasOnly = <Key extends string>(
  value: unknown,
  keys: ReadonlyArray<Key>,
): value is Readonly<Record<Key, unknown>> =>
  typeof value === "object" &&
  value !== null &&
  Reflect.ownKeys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const ServiceAccountConfig = Schema.declare(
  (value): value is { readonly auth: "linux-service-account" | "service-account" } =>
    hasOnly(value, ["auth"]) &&
    (value.auth === "linux-service-account" || value.auth === "service-account"),
);

// 1Password writes the ID of a vault or an item this way.
const ID = "[a-z0-9]{26}";
const ID_ONLY = new RegExp(`^${ID}$`);
export const isOnePasswordId = (value: unknown): value is string =>
  typeof value === "string" && ID_ONLY.test(value);

/** Only the IDs of this vault's items are read, so a source names the vault its server reads. */
export interface OnePasswordVaultReaderConfig {
  readonly auth: "vault-reader";
  readonly vault: string;
}
const VaultReaderConfig = Schema.declare(
  (value): value is OnePasswordVaultReaderConfig =>
    hasOnly(value, ["auth", "vault"]) &&
    value.auth === "vault-reader" &&
    isOnePasswordId(value.vault),
);

export const OnePasswordSecretProviderConfig = Schema.Union([
  Schema.Struct({
    account: OnePasswordAccount,
    auth: Schema.optionalKey(Schema.Never),
  }),
  ServiceAccountConfig,
  VaultReaderConfig,
]);
export type OnePasswordSecretProviderConfig = typeof OnePasswordSecretProviderConfig.Type;
/** Settings of a source that nobody at the server has to approve. */
export type OnePasswordUnattendedConfig = Exclude<
  OnePasswordSecretProviderConfig,
  { readonly account: OnePasswordAccount }
>;

// 1Password secret reference syntax: names outside this charset must be written as item ids.
// It also keeps `{{`, `}}`, and line breaks out of the `op inject` template the server builds.
const NAME = String.raw`[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?`;
const REFERENCE = new RegExp(
  String.raw`^op://${NAME}(?:/${NAME}){2,3}(?:\?[a-z-]+=[A-Za-z0-9_-]+)?$`,
);
const MAX_REFERENCE_LENGTH = 1024;
const isReference = (reference: string) =>
  reference.length <= MAX_REFERENCE_LENGTH && REFERENCE.test(reference);

/** What differs between the ways a server can sign in to 1Password. */
export interface OnePasswordAuthMode {
  /** Reads without anyone at the server to approve them. */
  readonly unattended: boolean;
  /** One command can read every reference; without it each reference needs its own. */
  readonly supportsInject: boolean;
  readonly supportedPlatforms: ReadonlyArray<"darwin" | "win32" | "linux">;
}

export const ONE_PASSWORD_AUTH_MODES = {
  desktop: {
    unattended: false,
    supportsInject: true,
    supportedPlatforms: ["darwin", "win32", "linux"],
  },
  "service-account": {
    unattended: true,
    supportsInject: true,
    supportedPlatforms: ["darwin", "win32"],
  },
  "linux-service-account": {
    unattended: true,
    supportsInject: false,
    supportedPlatforms: ["linux"],
  },
  "vault-reader": {
    unattended: true,
    supportsInject: true,
    supportedPlatforms: ["darwin", "linux"],
  },
} as const satisfies Readonly<Record<string, OnePasswordAuthMode>>;
export type OnePasswordAuth = keyof typeof ONE_PASSWORD_AUTH_MODES;

export const onePasswordAuth = (config: OnePasswordSecretProviderConfig): OnePasswordAuth =>
  config.auth ?? "desktop";

const ANY_REFERENCE: SecretReferenceRule = {
  isReference,
  invalidReferenceMessage: "Use a 1Password reference like op://vault/item/field.",
};

const SUDO_REFERENCE: SecretReferenceRule = {
  // sudoers matches the joined argument string, so a grant must contain a single literal reference.
  isReference: (reference) => isReference(reference) && !/[\s?]/.test(reference),
  invalidReferenceMessage:
    "Use a 1Password reference without spaces or query parameters. Use IDs for names with spaces.",
};

// The reader takes an item's ID and refuses a longer name. It reads one vault, so a reference to
// another one would name a field that it never finds.
const SHORT_NAME = String.raw`[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,98}[A-Za-z0-9._-])?`;
const vaultReference = (vault: string): SecretReferenceRule => {
  const pattern = new RegExp(
    String.raw`^op://${vault}/${ID}/${SHORT_NAME}(?:/${SHORT_NAME})?(?:\?attribute=otp)?$`,
  );
  return {
    isReference: (reference) => pattern.test(reference),
    invalidReferenceMessage:
      "Use a reference with the IDs of an item and of this source's own vault, like op://vault-id/item-id/field.",
  };
};

const referenceRule = (config: OnePasswordSecretProviderConfig): SecretReferenceRule => {
  if (config.auth === "vault-reader") return vaultReference(config.vault);
  return config.auth === "linux-service-account" ? SUDO_REFERENCE : ANY_REFERENCE;
};

export const definition = defineSecretProvider({
  kind: SecretProviderKind.make("one_password"),
  label: "1Password",
  configSchema: OnePasswordSecretProviderConfig,
  referenceRule,
  referencePlaceholder: "op://vault/item/field",
});
