import { expect, it } from "vite-plus/test";
import { isBusyFileFailure } from "./install-worktree-dependencies.ts";

it("recognizes pnpm's sharing violation only on Windows, even with localized system text", () => {
  const failure =
    '  - failed to import "store" to "node_modules/a.ts": Datei in Verwendung. (os error 32)';
  expect(isBusyFileFailure(failure, true)).toBe(true);
  expect(isBusyFileFailure(failure, false)).toBe(false);
});

it.each([
  "EBUSY: resource busy or locked, rename 'node_modules/.pnpm/a_tmp' -> 'node_modules/.pnpm/a'",
  "Error: EBUSY: resource busy or locked, open 'node_modules/a.ts'",
])("treats an install that found a file in use as worth rerunning (%s)", (output) => {
  expect(isBusyFileFailure(output)).toBe(true);
});

it.each([
  "Broken pipe (os error 32)",
  "getaddrinfo EBUSY registry.npmjs.org",
  "EPERM: operation not permitted, rename 'EBUSY/a_tmp' -> 'EBUSY/a'",
  "EPERM: operation not permitted, rename 'node_modules/.pnpm/a_tmp' -> 'node_modules/.pnpm/a'",
  'failed to import "store" to "node_modules/a.ts": Access is denied. (os error 5)',
  "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile",
  'failed to import "store" to "node_modules/a.ts": unknown (os error 321)',
])("fails at once on any other install error (%s)", (output) => {
  expect(isBusyFileFailure(output, true)).toBe(false);
  expect(isBusyFileFailure(output, false)).toBe(false);
});
