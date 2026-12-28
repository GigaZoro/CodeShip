// @effect-diagnostics nodeBuiltinImport:off - A maintainer helper outside the Effect runtime.
import { missingVitePlusTestEnv } from "./cached-tests.ts";

/**
 * Runs Vitest test-file discovery with the same default environment variables `vp test` injects
 * before Node loads Vitest. Afterwards the caller's process environment is as it was, also where the
 * package's own config wrote to it: apps/web's loads the repository's env files into it, which would
 * otherwise decide which tests the next package discovers.
 */
export async function withVitestDiscoveryEnv<T>(run: () => Promise<T>): Promise<T> {
  const before = { ...process.env };
  Object.assign(process.env, {
    ...Object.fromEntries(missingVitePlusTestEnv()),
    TEST: "true",
    VITEST: "true",
    NODE_ENV: process.env.NODE_ENV ?? "test",
  });
  try {
    return await run();
  } finally {
    for (const name of Object.keys(process.env)) {
      if (!Object.hasOwn(before, name)) delete process.env[name];
    }
    Object.assign(process.env, before);
  }
}
