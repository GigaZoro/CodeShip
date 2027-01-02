import { DEFAULT_SECRET_READ_HINT } from "@t3tools/contracts/secretReference";
import type {
  SecretReadFailure,
  SecretReadFailureReason,
  SecretReadOutcome,
} from "@t3tools/secret-provider-core/server/driver";

import { ONE_PASSWORD_AUTH_MODES, type OnePasswordAuth } from "../shared/definition.ts";

// op has one exit code for every failure, so its text is all there is to tell them apart. The
// patterns are the messages of op 2.42.0. The vault reader says its reasons itself. Clients and
// logs get only the reason and the hint.

const failure = (reason: SecretReadFailureReason, hint: string): SecretReadFailure => ({
  _tag: "Failed",
  reason,
  hint,
});

const PLATFORM_NAMES = { darwin: "macOS", win32: "Windows", linux: "Linux" };

export const unsupportedPlatform = (auth: OnePasswordAuth) =>
  failure(
    "provider_unavailable",
    `This sign-in method needs a server on ${ONE_PASSWORD_AUTH_MODES[auth].supportedPlatforms
      .map((platform) => PLATFORM_NAMES[platform])
      .join(" or ")}.`,
  );

export const noTrustedCli = failure(
  "provider_unavailable",
  "Install the 1Password CLI on the server in one of the folders the setup guide names.",
);

export const cliNotStarted = failure(
  "provider_unavailable",
  "The server could not start the 1Password CLI. Check that it is installed.",
);

export const noToken = failure(
  "provider_unavailable",
  "The server has no readable 1Password service account token. Save it again as the setup guide shows.",
);

const emptyField = failure("not_found", "This field is empty in 1Password.");

// A secret is passed on verbatim; surrounding whitespace can be part of it.
export const outcomeOf = (value: string): SecretReadOutcome =>
  value.trim().length > 0 ? { _tag: "Resolved", value } : emptyField;

export const isFailure = (result: object): result is SecretReadFailure => "_tag" in result;

export const unknownError = failure("unknown_error", DEFAULT_SECRET_READ_HINT);

const needsApproval = "Unlock 1Password on the server and approve the request.";

export const noAnswerInTime = (auth: OnePasswordAuth) =>
  failure(
    "timeout",
    `1Password did not answer in time. ${
      ONE_PASSWORD_AUTH_MODES[auth].unattended
        ? "Check the server's network connection."
        : needsApproval
    }`,
  );

const noAccess: Readonly<Record<OnePasswordAuth, string>> = {
  desktop: "This 1Password account may not read this item.",
  "service-account": "Give the service account read access to this vault in 1Password.",
  "linux-service-account":
    "Allow this field in the server's sudo policy and give the service account read access to its vault.",
  "vault-reader": "The vault reader never shows this item. Use another login.",
};

interface ReferenceParts {
  readonly vault: string;
  readonly item: string;
  /** As op names it: a field in a section is `section.field`. */
  readonly field: string;
}

const partsOf = (reference: string): ReferenceParts => {
  const [vault = "", item = "", ...field] = reference
    .slice("op://".length)
    .replace(/\?.*$/, "")
    .split("/");
  return { vault, item, field: field.join(".") };
};

interface NamedFailure {
  /** Its groups `vault`, `item`, `items` (with commas) and `field` are the names op gives. */
  readonly message: RegExp;
  readonly failure: (auth: OnePasswordAuth) => SecretReadFailure;
}

const noItem = () =>
  failure("not_found", "1Password has no such item in this vault. Check the reference.");

const rateLimited = failure(
  "rate_limited",
  "1Password limits how often this server can read. Try again later.",
);

const notReached = failure(
  "provider_unavailable",
  "The server could not reach 1Password. Check its network connection.",
);

const tokenRefused = failure(
  "provider_unavailable",
  "1Password did not accept the service account token. Renew it on the server.",
);

// What these say is true of the references they name and of no other.
const NAMED_FAILURES: ReadonlyArray<NamedFailure> = [
  {
    message:
      /could not find items: (?<items>\S+) in batch(?: vault item response for vault (?<vault>[^\s,:]+))?/,
    failure: noItem,
  },
  {
    message: /could not find item (?<item>.+) in vault (?<vault>[^\s,:]+)/,
    failure: noItem,
  },
  {
    message: /"(?<item>[^"]+)" isn't an item in the "(?<vault>[^"]+)" vault/,
    failure: noItem,
  },
  {
    message: /More than one item matches "(?<item>[^"]+)"/,
    failure: () =>
      failure("not_found", "More than one item has this name. Use the item's ID in the reference."),
  },
  {
    message: /item '(?<vault>[^'/]+)\/(?<item>[^'/]+)' does not have a field '(?<field>[^']+)'/,
    failure: () =>
      failure("not_found", "This 1Password item has no such field. Check the reference."),
  },
  {
    message: /"(?<vault>[^"]+)" isn't a vault in this account/,
    failure: () =>
      failure(
        "not_found",
        "1Password has no such vault, or this sign-in may not read it. Check the reference.",
      ),
  },
  {
    message: /don't have read access to the "(?<vault>[^"]+)" vault/,
    failure: (auth) => failure("permission_denied", noAccess[auth]),
  },
];

// op finds a vault and an item by name in any case.
const isSameName = (name: string, other: string | undefined) =>
  name.toLowerCase() === other?.toLowerCase();

/**
 * The references a message of op is about. It can show a vault's name for the ID in a reference and
 * the other way round, so a reference it quotes counts too. Without either, the item decides.
 */
function referencesIn(
  stderr: string,
  names: Readonly<Record<string, string | undefined>>,
  references: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const items = names.items?.split(",") ?? (names.item === undefined ? undefined : [names.item]);
  const ofItem = references.filter((reference) => {
    const { item, field } = partsOf(reference);
    return (
      (items === undefined || items.some((name) => isSameName(item, name))) &&
      (names.field === undefined || names.field === field)
    );
  });
  const certain = references.filter(
    (reference) =>
      stderr.includes(`'${reference}'`) ||
      (ofItem.includes(reference) && isSameName(partsOf(reference).vault, names.vault)),
  );
  if (certain.length > 0 || items === undefined) return certain;
  return ofItem;
}

// The first match wins: starting the client can fail on the limit, the network or the token.
const OTHER_FAILURES: ReadonlyArray<{
  readonly message: RegExp;
  readonly failure: (auth: OnePasswordAuth) => SecretReadFailure;
}> = [
  {
    message: /rate limit exceeded|rate-limited|too many requests/i,
    failure: () => rateLimited,
  },
  {
    message: /authorization (?:prompt dismissed|timeout)|is locked/i,
    failure: () => failure("locked", needsApproval),
  },
  {
    message: /not (?:currently )?signed in|no account found/i,
    failure: () =>
      failure("provider_unavailable", "Sign in to this account in 1Password on the server."),
  },
  {
    message: /connecting to desktop app/i,
    failure: () =>
      failure(
        "provider_unavailable",
        "Open 1Password on the server and turn on its integration with the 1Password CLI.",
      ),
  },
  {
    message: /request timeout|deadline exceeded|i\/o timeout/i,
    failure: noAnswerInTime,
  },
  {
    message: /\bdial tcp\b|no such host|connection refused|network is unreachable/i,
    failure: () => notReached,
  },
  {
    message: /error initializing client/i,
    failure: () => tokenRefused,
  },
  {
    message: /unknown user/i,
    failure: () =>
      failure(
        "provider_unavailable",
        "The server has no OS user for 1Password. Set it up as the guide shows.",
      ),
  },
  {
    message: /do not have permission|forbidden|a password is required|not allowed to execute/i,
    failure: (auth) => failure("permission_denied", noAccess[auth]),
  },
];

export interface OnePasswordDiagnosis {
  readonly failure: SecretReadFailure;
  /** The references op named. Without them, the failure stands for every reference it was given. */
  readonly references?: ReadonlyArray<string>;
}

/** What a failed op command was about, from its error output. */
export function diagnose(
  auth: OnePasswordAuth,
  stderr: string,
  references: ReadonlyArray<string>,
): OnePasswordDiagnosis {
  for (const { message, failure } of NAMED_FAILURES) {
    const names = message.exec(stderr)?.groups;
    if (names === undefined) continue;
    const named = referencesIn(stderr, names, references);
    return { failure: failure(auth), ...(named.length > 0 ? { references: named } : {}) };
  }
  // op quotes references, and a name in one could read like another failure.
  const text = references.reduce((rest, reference) => rest.replaceAll(reference, ""), stderr);
  const other = OTHER_FAILURES.find(({ message }) => message.test(text));
  return { failure: other?.failure(auth) ?? unknownError };
}

const noReader = failure(
  "provider_unavailable",
  "This server has no vault reader. Set it up, or choose another sign-in method.",
);

export const readerNotStarted = failure(
  "provider_unavailable",
  "The server could not start the vault reader.",
);

const readerNotAllowed = failure(
  "provider_unavailable",
  "The server's sudo policy does not let CodeShip start the vault reader. Set the reader up again.",
);

/** Why sudo did not start the reader, which always answers when it runs. */
export const sudoFailure = (stderr: string): SecretReadFailure => {
  if (/unknown user|command not found/i.test(stderr)) return noReader;
  if (/a password is required|not allowed to execute|not in the sudoers file/i.test(stderr)) {
    return readerNotAllowed;
  }
  return readerNotStarted;
};

/** A reason the reader gave, for one field or for a whole call. */
export const readerFailure = (reason: string): SecretReadFailure => {
  switch (reason) {
    case "missing":
      return failure(
        "not_found",
        "The vault has no such item, or the item has no such field. Check the reference.",
      );
    case "empty":
      return emptyField;
    case "not_text":
      return failure("not_found", "This field holds no text, so it cannot be used as a secret.");
    case "refused":
    case "denied":
      return failure("permission_denied", noAccess["vault-reader"]);
    case "rate_limited":
    case "reserve":
      return rateLimited;
    case "timeout":
      return noAnswerInTime("vault-reader");
    case "unreachable":
      return notReached;
    case "token":
      return tokenRefused;
    default:
      return unknownError;
  }
};
