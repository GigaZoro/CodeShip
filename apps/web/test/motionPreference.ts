import { cdp } from "vite-plus/test/browser";

export async function emulateMotionPreference(
  value: "reduce" | "no-preference",
): Promise<AsyncDisposable> {
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value }],
  });
  return {
    async [Symbol.asyncDispose]() {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
}
