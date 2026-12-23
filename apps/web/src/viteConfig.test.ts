import { afterEach, expect, it, vi } from "vite-plus/test";

import webConfig from "../vite.config";

// The license manifest reads every installed package, and nothing here looks at it.
vi.mock("../../../scripts/lib/third-party-licenses", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../scripts/lib/third-party-licenses")>()),
  shippedThirdPartyLicenses: () => ({ web: [] }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

const warmup = () => webConfig({ command: "serve", mode: "development" }).server?.warmup;

it("compiles the app ahead of the first page load in dev", () => {
  vi.stubEnv("VITEST", undefined);
  expect(warmup()).toEqual({ clientFiles: ["./src/main.tsx"] });
});

// A warmed app makes every web source file and release note an input of each cached test group.
it("compiles no app module ahead of a test run", () => {
  expect(warmup()).toBeUndefined();
});
