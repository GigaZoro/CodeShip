import { cdp } from "vite-plus/test/browser";

export type EmulatedMediaFeature = { readonly name: string; readonly value: string };

const activeScopes: Array<ReadonlyArray<EmulatedMediaFeature>> = [];

// Later scopes win per feature name; an empty result is sent as [] so the host setting takes over.
// Clearing, rather than resetting to an explicit value, is what stops an override leaking into later
// tests on a high-contrast or reduced-motion host.
async function applyActiveScopes(): Promise<void> {
  const merged = new Map<string, string>();
  for (const scope of activeScopes) {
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
