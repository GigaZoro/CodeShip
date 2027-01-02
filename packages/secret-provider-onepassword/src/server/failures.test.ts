import { describe, expect, it } from "@effect/vitest";

import { diagnose } from "./failures.ts";

const NAMED = "op://Agents/GitHub/login/token";
const references = [NAMED, "op://Agents/NPM/token", "op://Other/GitHub/token"];
const reasonOf = (stderr: string) => diagnose("service-account", stderr, references).failure.reason;

// The messages of op 2.42.0.
describe("1Password failures", () => {
  it.each([
    ["not_found", "could not find items: GONE,GitHub in batch vault item response for vault abc"],
    [
      "not_found",
      "could not resolve item UUID for item GitHub: could not find item GitHub in vault abc",
    ],
    ["not_found", 'More than one item matches "GitHub". Try again and specify the item by its ID:'],
  ])("finds the references to an item in every vault it can be in: %s, %s", (reason, text) => {
    const { failure, references: named } = diagnose("service-account", text, references);
    expect(failure.reason).toBe(reason);
    expect(named).toEqual([NAMED, "op://Other/GitHub/token"]);
  });

  it.each([
    ["not_found", "item 'Agents/GitHub' does not have a field 'login.token'"],
    [
      "not_found",
      `could not read secret '${NAMED}': could not get item Agents/GitHub: "GitHub" isn't an item in the "Agents" vault. Specify the item with its UUID, name, or domain.`,
    ],
  ])("finds the one reference that failed: %s, %s", (reason, text) => {
    const { failure, references: named } = diagnose("service-account", text, references);
    expect(failure.reason).toBe(reason);
    expect(named).toEqual([NAMED]);
  });

  it.each([
    [
      "the vault by its ID",
      "op://7a8b9c/Gone/key",
      `could not read secret 'op://7a8b9c/Gone/key': could not get item 7a8b9c/Gone: "Gone" isn't an item in the "Agents" vault.`,
    ],
    [
      "both by their IDs",
      "op://7a8b9c/4d5e6f/gone",
      "could not read secret 'op://7a8b9c/4d5e6f/gone': item 'Agents/GitHub' does not have a field 'gone'",
    ],
    ["both in another case", "op://agents/gone/key", `"Gone" isn't an item in the "Agents" vault.`],
  ])("finds the reference that names %s", (_, gone, text) => {
    const { failure, references: named } = diagnose("service-account", text, [...references, gone]);
    expect(failure.reason).toBe("not_found");
    expect(named).toEqual([gone]);
  });

  it.each([
    "could not find items: OpenAI in batch vault item response for vault 7a8b9c",
    "could not resolve item UUID for item OpenAI: could not find item OpenAI in vault 7a8b9c",
  ])("leaves an item of that name in another vault alone: %s", (text) => {
    const gone = "op://7a8b9c/OpenAI/key";
    expect(diagnose("service-account", text, [gone, "op://9z8y7x/OpenAI/key"]).references).toEqual([
      gone,
    ]);
  });

  it.each([
    [
      "not_found",
      '"Agents" isn\'t a vault in this account. Specify the vault with its ID or name.',
    ],
    ["permission_denied", 'you don\'t have read access to the "Agents" vault'],
  ])("finds every reference to a vault: %s, %s", (reason, text) => {
    const { failure, references: named } = diagnose("service-account", text, references);
    expect(failure.reason).toBe(reason);
    expect(named).toEqual([NAMED, "op://Agents/NPM/token"]);
  });

  it.each([
    ["rate_limited", "rate limit exceeded"],
    ["rate_limited", "Too many requests. Your client has been rate-limited."],
    [
      "rate_limited",
      "The 1Password service is receiving too many requests by multiple customers from this IP address.",
    ],
    ["locked", "authorization prompt dismissed, please try again"],
    ["locked", "authorization timeout"],
    ["locked", "1Password app is locked. Please open 1Password, unlock it and try again."],
    ["locked", "the account my is locked, please unlock it in the 1Password app"],
    ["timeout", "request timeout"],
    ["provider_unavailable", "account is not signed in"],
    ["provider_unavailable", "You are not currently signed in. Please run `op signin --help`"],
    ["provider_unavailable", "no account found for filter my"],
    ["provider_unavailable", "connecting to desktop app timed out, make sure it is running"],
    [
      "provider_unavailable",
      'error initializing client: Authentication: (failed to auth.LookupAuth), Network: (failed to request.DoUnencrypted), Post "https://my.1password.com/api/v3/auth/start": dial tcp 127.0.0.1:443: connect: connection refused',
    ],
    [
      "provider_unavailable",
      "error initializing client: Validation: (failed to session.DecodeSACredentials), Server: (failed to crypto.DecodeB64)",
    ],
    ["provider_unavailable", "sudo: unknown user codeship-op"],
    ["permission_denied", "sudo: a password is required"],
    ["permission_denied", "You do not have permission to perform this action"],
    ["permission_denied", "Forbidden (403)"],
    ["unknown_error", "something new"],
    ["not_found", "could not find items: UNASKED in batch vault item response for vault abc"],
  ])("applies to every reference: %s, %s", (reason, text) => {
    const { failure, references: named } = diagnose("service-account", text, references);
    expect(failure.reason).toBe(reason);
    expect(named).toBeUndefined();
  });

  it("reads no failure out of a reference", () => {
    const reference = "op://Agents/rate limit exceeded/is locked";
    expect(
      diagnose("desktop", `could not read secret '${reference}': something new`, [reference])
        .failure.reason,
    ).toBe("unknown_error");
    expect(reasonOf("something new")).toBe("unknown_error");
  });

  it("shows nothing that op wrote", () => {
    const { failure } = diagnose("desktop", `you don't have read access to the "Agents" vault`, [
      NAMED,
    ]);
    expect(JSON.stringify(failure)).not.toContain("Agents");
  });
});
