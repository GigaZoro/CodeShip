import { expect, it, vi } from "vite-plus/test";

// Vitest checks every 50 ms, so its own 1 s limit ends a wait after about 20 checks.
it("a wait that sets no limit outlasts Vitest's 1 s", async () => {
  let checks = 0;
  await vi.waitFor(() => expect(++checks).toBeGreaterThan(25));
  let looks = 0;
  await vi.waitUntil(() => ++looks > 25);
});

it.each([{ timeout: 200 }, 200])("a wait given %j ends there", async (limit) => {
  let looks = 0;
  const never = () => {
    looks++;
    return false;
  };
  await expect(vi.waitUntil(never, limit)).rejects.toThrow("Timed out in waitUntil!");
  expect(looks).toBeLessThan(10);
});
