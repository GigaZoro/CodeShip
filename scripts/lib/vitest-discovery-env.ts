// @effect-diagnostics nodeBuiltinImport:off - A maintainer helper outside the Effect runtime.
import { missingVitePlusTestEnv } from "./cached-tests.ts";

/**
 * Runs Vitest test-file discovery with the same default environment variables `vp test` injects
 * before Node loads Vitest, restoring the caller's process environment afterward.
 */
export async function withVitestDiscoveryEnv<T>(run: () => Promise<T>): Promise<T> {
  const discoveryEnv: Record<string, string> = {
    ...Object.fromEntries(missingVitePlusTestEnv()),
    TEST: "true",
    VITEST: "true",
    NODE_ENV: process.env.NODE_ENV ?? "test",
  };
  const previous = Object.keys(discoveryEnv).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, discoveryEnv);
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
