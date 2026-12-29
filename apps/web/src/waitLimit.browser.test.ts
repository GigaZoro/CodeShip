import { expect, it, vi } from "vite-plus/test";

// Vitest checks every 50 ms, so its own 1 s limit ends a wait after about 20 checks.
it("a wait in a browser test outlasts Vitest's 1 s without asking for it", async () => {
  let checks = 0;
  await vi.waitFor(() => expect(++checks).toBeGreaterThan(25));
});
