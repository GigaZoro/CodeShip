import { cdp } from "vite-plus/test/browser";

import { BROWSER_MEDIA_BASELINE_FEATURES } from "./mediaBaseline";

export type EmulatedMediaFeature = { readonly name: string; readonly value: string };

const activeScopes: Array<ReadonlyArray<EmulatedMediaFeature>> = [];

// The CDP call replaces every emulated feature at once, so each change sends the harness baseline
// with the active scopes over it (later scopes win per feature). Sending only the scopes, or [],
// would hand the other features to the host and leak its settings into later tests.
async function applyActiveScopes(): Promise<void> {
  const merged = new Map<string, string>();
  for (const scope of [BROWSER_MEDIA_BASELINE_FEATURES, ...activeScopes]) {
    for (const { name, value } of scope) merged.set(name, value);
  }
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [...merged].map(([name, value]) => ({ name, value })),
  });
}

export async function emulateMediaFeatures(
  features: ReadonlyArray<EmulatedMediaFeature>,
): Promise<AsyncDisposable> {
  activeScopes.push(features);
  await applyActiveScopes();
  return {
    async [Symbol.asyncDispose]() {
      activeScopes.splice(activeScopes.lastIndexOf(features), 1);
      await applyActiveScopes();
    },
  };
}

export function emulateMotionPreference(
  value: "reduce" | "no-preference",
): Promise<AsyncDisposable> {
  return emulateMediaFeatures([{ name: "prefers-reduced-motion", value }]);
}
