import { expect, it } from "vite-plus/test";
import { isBusyFileFailure } from "./install-worktree-dependencies.ts";

it.each([
  'failed to import "store" to "node_modules/a.ts": The process cannot access the file because it is being used by another process. (os error 32)',
  "EBUSY: resource busy or locked, rename 'node_modules/.pnpm/a_tmp' -> 'node_modules/.pnpm/a'",
])("treats an install that found a file in use as worth rerunning (%s)", (output) => {
  expect(isBusyFileFailure(output)).toBe(true);
});

it.each([
  "EPERM: operation not permitted, rename 'node_modules/.pnpm/a_tmp' -> 'node_modules/.pnpm/a'",
  'failed to import "store" to "node_modules/a.ts": Access is denied. (os error 5)',
  "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile",
  "failed (os error 321)",
])("fails at once on any other install error (%s)", (output) => {
  expect(isBusyFileFailure(output)).toBe(false);
});
