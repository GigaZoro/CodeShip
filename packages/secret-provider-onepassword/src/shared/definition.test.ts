import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { definition, OnePasswordSecretProviderConfig } from "./definition.ts";

describe("1Password definition", () => {
  it("accepts desktop and token-free service account settings", () => {
    const isConfig = Schema.is(OnePasswordSecretProviderConfig);

    expect(isConfig({ account: "my.1password.com" })).toBe(true);
    expect(isConfig({ auth: "linux-service-account" })).toBe(true);
    expect(isConfig({ auth: "linux-service-account", account: "my.1password.com" })).toBe(false);
    expect(isConfig({ auth: "linux-service-account", token: "should-not-be-stored" })).toBe(false);
    expect(isConfig({ auth: "service-account" })).toBe(true);
    expect(isConfig({ auth: "service-account", account: "personal" })).toBe(false);
    expect(isConfig({ auth: "service-account", token: "should-not-be-stored" })).toBe(false);
    expect(isConfig({ auth: "unknown-mode", account: "my.1password.com" })).toBe(false);
  });

  const desktop = definition.referenceRule({ account: "my.1password.com" })!;

  it("accepts vault, item, optional section, and field references", () => {
    for (const reference of [
      "op://Private/OpenAI/credential",
      "op://Private/OpenAI/Section 1/credential",
      "op://Private/OpenAI/credential?attribute=otp",
    ]) {
      expect(desktop.isReference(reference), reference).toBe(true);
    }
  });

  it("rejects anything that is not a plain reference", () => {
    for (const reference of [
      "--help",
      "Private/OpenAI/credential",
      "op://Private/OpenAI",
      "op://Private/OpenAI/credential }} {{ op://Private/B/c",
      "op://Private/OpenAI\n/credential",
      `op://Private/OpenAI/${"x".repeat(1024)}`,
    ]) {
      expect(desktop.isReference(reference), reference).toBe(false);
    }
  });

  it("refuses spaces and queries only where the sudo policy must hold the reference", () => {
    for (const reference of [
      "op://Private/Open AI/credential",
      "op://Private/OpenAI/credential?attribute=otp",
    ]) {
      expect(
        [
          { account: "my.1password.com" },
          { auth: "service-account" },
          { auth: "linux-service-account" },
        ].map((config) => definition.referenceRule(config)?.isReference(reference)),
        reference,
      ).toEqual([true, true, false]);
    }
    expect(
      definition
        .referenceRule({ auth: "linux-service-account" })
        ?.isReference("op://Private/OpenAI/credential"),
    ).toBe(true);
    expect(definition.referenceRule({ auth: "unknown-mode" })).toBeUndefined();
  });

  describe("with the vault reader", () => {
    const vault = "v".repeat(26);
    const item = "i".repeat(26);

    it("accepts the ID of one vault and nothing else", () => {
      const isConfig = Schema.is(OnePasswordSecretProviderConfig);

      expect(isConfig({ auth: "vault-reader", vault })).toBe(true);
      for (const config of [
        { auth: "vault-reader" },
        { auth: "vault-reader", vault: "Agents" },
        { auth: "vault-reader", vault, account: "my.1password.com" },
        { auth: "vault-reader", vault, token: "should-not-be-stored" },
        { auth: "service-account", vault },
      ]) {
        expect(isConfig(config), JSON.stringify(config)).toBe(false);
      }
    });

    it("reads by ID, and only from its own vault", () => {
      const rule = definition.referenceRule({ auth: "vault-reader", vault })!;

      for (const reference of [
        `op://${vault}/${item}/credential`,
        `op://${vault}/${item}/Section 1/API key`,
        `op://${vault}/${item}/one-time password?attribute=otp`,
      ]) {
        expect(rule.isReference(reference), reference).toBe(true);
      }
      for (const reference of [
        `op://${"w".repeat(26)}/${item}/credential`,
        `op://Agents/${item}/credential`,
        `op://${vault}/OpenAI/credential`,
        `op://${vault}/${item}/credential?attribute=title`,
        `op://${vault}/${item}/${"x".repeat(101)}`,
        `op://${vault}/${item}`,
        `op://${vault}/${item}/a/b/c`,
      ]) {
        expect(rule.isReference(reference), reference).toBe(false);
      }
    });
  });
});
