import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Effect from "effect/Effect";

import { heldSecretReferences, startupSecretReferences } from "./settingsSecretReferences.ts";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const ref = (reference: string): SecretReference => ({
  provider: SecretProviderId.make("vault"),
  reference,
});
const account = (driver: ProviderDriverKind, reference: string, enabled = true) => ({
  driver,
  enabled,
  config: {},
  environment: [{ name: "API_KEY", value: ref(reference), sensitive: true }],
});
const usageSource = (reference: string, enabled = true) => ({
  kind: "cliproxy" as const,
  url: "https://hub.test",
  managementKey: ref(reference),
  enabled,
});

const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("codex_work")]: account(codex, "codex"),
    [ProviderInstanceId.make("claude_work")]: account(claude, "claude"),
    [ProviderInstanceId.make("codex_off")]: account(codex, "codex off", false),
  },
  usageLimitSources: {
    [UsageLimitSourceId.make("hub")]: usageSource("usage"),
    [UsageLimitSourceId.make("hub_off")]: usageSource("usage off", false),
  },
  sourceControlHosts: {
    bitbucket: { email: "me@example.test", accessToken: ref("bitbucket") },
  },
  textGenerators: {
    [ProviderInstanceId.make("titles")]: {
      kind: "openaiCompatible",
      baseUrl: "https://titles.test/v1",
      apiKey: ref("titles"),
      enabled: true,
    },
  },
  easDeviceHosts: [
    {
      kind: "eas",
      id: "eas",
      label: "EAS",
      maxSessionMinutes: 30,
      idleMinutes: 10,
      maxConcurrentSessions: 2,
      accessToken: ref("eas"),
    },
  ],
  simlockDeviceHosts: [
    {
      kind: "simlock",
      id: "pool",
      label: "Pool",
      gatewayUrl: "https://simlock.test:4700",
      agentToken: ref("simlock"),
      maxLeases: 2,
      maxLeaseMinutes: 60,
    },
  ],
  threadPage: { ...DEFAULT_SERVER_SETTINGS.threadPage, apiToken: ref("threadpage") },
  cloudSpeechCredentials: { openai: ref("speech"), xai: "", openrouter: "" },
};
const names = (references: ReadonlyArray<SecretReference>) =>
  references.map(({ reference }) => reference).sort();

describe("settingsSecretReferences", () => {
  it.effect("reads the keys of enabled providers and usage sources at startup", () =>
    Effect.gen(function* () {
      assert.deepEqual(names(yield* startupSecretReferences(settings)), [
        "claude",
        "codex",
        "usage",
      ]);
    }),
  );

  it.effect("leaves out a provider the organization's policy does not allow", () =>
    Effect.gen(function* () {
      const references = yield* startupSecretReferences(settings, {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { providers: { allowedDrivers: [codex], lockedInstanceFields: {} } },
      });
      assert.deepEqual(names(references), ["codex", "usage"]);
    }),
  );

  it.effect("refreshes every held secret, and no cloud speech key", () =>
    Effect.gen(function* () {
      assert.deepEqual(names(yield* heldSecretReferences(settings)), [
        "bitbucket",
        "claude",
        "codex",
        "eas",
        "simlock",
        "threadpage",
        "titles",
        "usage",
      ]);
    }),
  );
});
