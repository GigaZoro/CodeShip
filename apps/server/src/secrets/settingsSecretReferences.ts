import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { type ServerSettings, ThreadPageSettings } from "@t3tools/contracts/settings";
import {
  isSecretReference,
  secretReferencesInSettings,
} from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";

import { disallowedDriverReason } from "../policy/managedProviders.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { activeSecretReferencesOf } from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { collectSourceControlHostSecretReferences } from "../sourceControl/sourceControlHostSecrets.ts";

const driversByKind = new Map(BUILT_IN_DRIVERS.map((driver) => [driver.driverKind, driver]));

/** What the server reads by itself when it starts: its enabled providers and usage sources. */
export const startupSecretReferences = Effect.fn("SettingsSecrets.startupReferences")(function* (
  settings: ServerSettings,
  managedPolicy?: ManagedPolicySummary,
) {
  const providers = yield* Effect.forEach(
    Object.values(deriveProviderInstanceConfigMap(settings)).filter(
      (entry) => disallowedDriverReason(managedPolicy, entry.driver) === undefined,
    ),
    (entry) => activeSecretReferencesOf(driversByKind, entry),
  );
  return [
    ...providers.flat(),
    ...Object.values(settings.usageLimitSources)
      .filter(({ enabled }) => enabled)
      .map(({ managementKey }) => managementKey)
      .filter(isSecretReference),
  ];
});

/**
 * Every secret the settings name whose value the server holds. Cloud speech keys are not among
 * them: they are read live for each recording, so a refresh would ask for them for nothing.
 */
export const heldSecretReferences = Effect.fn("SettingsSecrets.heldReferences")(function* (
  settings: ServerSettings,
  managedPolicy?: ManagedPolicySummary,
) {
  return [
    ...(yield* startupSecretReferences(settings, managedPolicy)),
    ...collectSourceControlHostSecretReferences(settings.sourceControlHosts),
    ...[
      ...Object.values(settings.textGenerators).map(({ apiKey }) => apiKey),
      ...settings.easDeviceHosts.map(({ accessToken }) => accessToken),
      ...settings.simlockDeviceHosts.map(({ agentToken }) => agentToken),
    ].filter(isSecretReference),
    ...secretReferencesInSettings(ThreadPageSettings, settings.threadPage).map(
      ({ reference }): SecretReference => reference,
    ),
  ];
});
