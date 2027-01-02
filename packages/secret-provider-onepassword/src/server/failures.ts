import { DEFAULT_SECRET_READ_HINT } from "@t3tools/contracts/secretReference";
import type {
  SecretReadFailure,
  SecretReadFailureReason,
} from "@t3tools/secret-provider-core/server/driver";

import { ONE_PASSWORD_AUTH_MODES, type OnePasswordAuth } from "../shared/definition.ts";

// op has one exit code for every failure, so its text is all there is to tell them apart. The
// patterns are the messages of op 2.42.0. Clients and logs get only the reason and the hint.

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

export const emptyField = failure("not_found", "This field is empty in 1Password.");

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
  readonly message: RegExp;
  readonly failure: (auth: OnePasswordAuth) => SecretReadFailure;
  readonly isAbout: (parts: ReferenceParts, names: ReadonlyArray<string>) => boolean;
}

const noItem = () =>
  failure("not_found", "1Password has no such item in this vault. Check the reference.");

// What these say is true of the references they name and of no other.
const NAMED_FAILURES: ReadonlyArray<NamedFailure> = [
  {
    message: /could not find items: (\S+) in batch/,
    failure: noItem,
    isAbout: ({ item }, [ids = ""]) => ids.split(",").includes(item),
  },
  {
    message: /could not find item (.+) in vault /,
    failure: noItem,
    isAbout: ({ item }, [name]) => item === name,
  },
  {
    message: /"([^"]+)" isn't an item in the "([^"]+)" vault/,
    failure: noItem,
    isAbout: ({ vault, item }, names) => item === names[0] && vault === names[1],
  },
  {
    message: /More than one item matches "([^"]+)"/,
    failure: () =>
      failure("not_found", "More than one item has this name. Use the item's ID in the reference."),
    isAbout: ({ item }, [name]) => item === name,
  },
  {
    message: /item '([^'/]+)\/([^'/]+)' does not have a field '([^']+)'/,
    failure: () =>
      failure("not_found", "This 1Password item has no such field. Check the reference."),
    isAbout: ({ vault, item, field }, names) =>
      vault === names[0] && item === names[1] && field === names[2],
  },
  {
    message: /"([^"]+)" isn't a vault in this account/,
    failure: () =>
      failure(
        "not_found",
        "1Password has no such vault, or this sign-in may not read it. Check the reference.",
      ),
    isAbout: ({ vault }, [name]) => vault === name,
  },
  {
    message: /don't have read access to the "([^"]+)" vault/,
    failure: (auth) => failure("permission_denied", noAccess[auth]),
    isAbout: ({ vault }, [name]) => vault === name,
  },
];

// The first match wins: starting the client can fail on the limit, the network or the token.
const OTHER_FAILURES: ReadonlyArray<{
  readonly message: RegExp;
  readonly failure: (auth: OnePasswordAuth) => SecretReadFailure;
}> = [
  {
    message: /rate limit exceeded|rate-limited|too many requests/i,
    failure: () =>
      failure("rate_limited", "1Password limits how often this server can read. Try again later."),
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
    failure: () =>
      failure(
        "provider_unavailable",
        "The server could not reach 1Password. Check its network connection.",
      ),
  },
  {
    message: /error initializing client/i,
    failure: () =>
      failure(
        "provider_unavailable",
        "1Password did not accept the service account token. Renew it on the server.",
      ),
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
  /** The references op named. Without them, the failure is about every reference it was given. */
  readonly references?: ReadonlyArray<string>;
}

/** What a failed op command was about, from its error output. */
export function diagnose(
  auth: OnePasswordAuth,
  stderr: string,
  references: ReadonlyArray<string>,
): OnePasswordDiagnosis {
  for (const { message, failure, isAbout } of NAMED_FAILURES) {
    const names = message.exec(stderr)?.slice(1);
    if (names === undefined) continue;
    const named = references.filter((reference) => isAbout(partsOf(reference), names));
    if (named.length > 0) return { failure: failure(auth), references: named };
  }
  // op quotes references, and a name in one could read like another failure.
  const text = references.reduce((rest, reference) => rest.replaceAll(reference, ""), stderr);
  const other = OTHER_FAILURES.find(({ message }) => message.test(text));
  return { failure: other?.failure(auth) ?? unknownError };
}
