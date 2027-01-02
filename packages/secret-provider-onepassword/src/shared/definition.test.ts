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
});
