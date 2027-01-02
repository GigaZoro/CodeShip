import {
  SecretProviderId,
  SecretProviderKind,
  SecretProviderLabel,
  type SecretProviderConfig,
  type ServerConfig,
} from "@t3tools/contracts";
import {
  OnePasswordAccount,
  OnePasswordSecretProviderConfig,
  type OnePasswordAuth,
  type OnePasswordUnattendedConfig,
} from "@t3tools/secret-provider-onepassword/shared/definition";
import { t } from "~/i18n";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const decodeSecretProviderId = Schema.decodeOption(SecretProviderId);
const decodeOnePasswordConfig = Schema.decodeUnknownOption(OnePasswordSecretProviderConfig);

type ClassifiedOnePasswordProvider =
  | {
      readonly kind: "one_password";
      readonly auth: "desktop";
      readonly account: OnePasswordAccount;
    }
  | { readonly kind: "one_password"; readonly auth: OnePasswordUnattendedConfig["auth"] };

/** The ways this server can read without a prompt, the one to prefer first. */
export function unattendedConfigs(
  config:
    | Pick<
        ServerConfig,
        "onePasswordVaultReader" | "onePasswordServiceAccount" | "onePasswordLocalServiceAccount"
      >
    | null
    | undefined,
): ReadonlyArray<OnePasswordUnattendedConfig> {
  return [
    { auth: "vault-reader", vault: config?.onePasswordVaultReader },
    config?.onePasswordLocalServiceAccount === true && { auth: "service-account" },
    config?.onePasswordServiceAccount === true && { auth: "linux-service-account" },
  ].flatMap((offer) => {
    const decoded = decodeOnePasswordConfig(offer);
    return Option.isSome(decoded) && decoded.value.auth !== undefined ? [decoded.value] : [];
  });
}

export function authLabel(auth: OnePasswordAuth) {
  switch (auth) {
    case "desktop":
      return t("Desktop integration");
    case "vault-reader":
      return t("Vault reader");
    case "service-account":
      return t("Service account");
    case "linux-service-account":
      return t("Linux service account");
  }
}

/** Unknown kinds and configs that no longer decode are shown read-only; removal stays available. */
export function classifySecretProvider(
  provider: SecretProviderConfig,
): ClassifiedOnePasswordProvider | { readonly kind: "unsupported" } {
  if (provider.kind !== "one_password") return { kind: "unsupported" };
  const decoded = decodeOnePasswordConfig(provider.config);
  if (Option.isNone(decoded)) return { kind: "unsupported" };
  return decoded.value.auth === undefined
    ? { kind: "one_password", auth: "desktop", account: decoded.value.account }
    : { kind: "one_password", auth: decoded.value.auth };
}

/** Stable and readable in settings.json, so re-adding a provider under the same name restores its variables. */
function secretProviderIdFromName(name: string): SecretProviderId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return Option.getOrNull(decodeSecretProviderId(slug));
}

export interface SecretProviderDraft {
  readonly name: string;
  /** Undefined reads through the desktop app, with `account`. */
  readonly unattended: OnePasswordUnattendedConfig | undefined;
  readonly account: string;
}

/** A new source starts with the vault reader where the server has one. */
export function draftFromSecretProvider(
  provider: SecretProviderConfig | undefined,
  offered: ReadonlyArray<OnePasswordUnattendedConfig>,
): SecretProviderDraft {
  if (provider === undefined) {
    return {
      name: "",
      unattended: offered.find(({ auth }) => auth === "vault-reader"),
      account: "",
    };
  }
  const config = Option.getOrUndefined(decodeOnePasswordConfig(provider.config));
  return {
    name: provider.label,
    unattended: config?.auth === undefined ? undefined : config,
    account: config !== undefined && config.auth === undefined ? config.account : "",
  };
}

export type SecretProviderTarget =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly id: SecretProviderId };

export interface SecretProviderDraftIssues {
  readonly name?: string;
  readonly account?: string;
}

function decodeField<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
  emptyMessage: string,
): Result.Result<S["Type"], string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return Result.fail(emptyMessage);
  return Result.mapError(Schema.decodeResult(schema)(trimmed), (error) => error.message);
}

/** The settings entry a draft adds or replaces, or every field that blocks it, one message each. */
export function secretProviderFromDraft(
  draft: SecretProviderDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
): Result.Result<
  { readonly id: SecretProviderId; readonly config: SecretProviderConfig },
  SecretProviderDraftIssues
> {
  const label = decodeField(SecretProviderLabel, draft.name, t("Enter a name."));
  const config: Result.Result<OnePasswordSecretProviderConfig, string> =
    draft.unattended !== undefined
      ? Result.succeed(draft.unattended)
      : Result.map(
          decodeField(OnePasswordAccount, draft.account, t("Enter the 1Password account.")),
          (account) => ({ account }),
        );

  let id: SecretProviderId | null = null;
  let nameIssue: string | undefined;
  if (Result.isFailure(label)) {
    nameIssue = label.failure;
  } else {
    id = target.mode === "edit" ? target.id : secretProviderIdFromName(label.success);
    if (id === null) nameIssue = t("The name needs at least one letter or digit.");
    else if (target.mode === "add" && existingIds.has(id))
      nameIssue = t("A secret provider with this name exists.");
  }

  if (
    id === null ||
    nameIssue !== undefined ||
    Result.isFailure(label) ||
    Result.isFailure(config)
  ) {
    return Result.fail({
      ...(nameIssue === undefined ? {} : { name: nameIssue }),
      ...(Result.isFailure(config) ? { account: config.failure } : {}),
    });
  }
  return Result.succeed({
    id,
    config: {
      kind: SecretProviderKind.make("one_password"),
      label: label.success,
      config: config.success,
    },
  });
}
