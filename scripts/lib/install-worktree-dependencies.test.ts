import { expect, it } from "vite-plus/test";
import { isBusyFileFailure } from "./install-worktree-dependencies.ts";

const pnpmNoGraphicsWindowsSharingViolation = [
  "Error: installing dependencies",
  "    Diagnostic severity: error",
  '    Caused by: failed to import "C:\\\\Users\\\\Admin\\\\AppData\\\\Local\\\\pnpm\\\\store\\\\v11\\\\files\\\\01\\\\ba1c5f69c18a6f7f17f9e73e75ab309349689ef450ef4bc5f9c02bc" to "C:\\\\Users\\\\Admin\\\\.t3\\\\worktrees\\\\CodeShip\\\\cs-b65b548e\\\\.t3\\\\setup-stage\\\\repo\\\\node_modules\\\\.pnpm\\\\react-native-gesture-handler\\\\src\\\\v3\\\\detectors\\\\utils.ts": The process cannot access the file because it is being used by another process. (os error 32)',
].join("\r\n");

const pnpmWrappedWindowsSharingViolation = [
  "Error:   × installing dependencies",
  '  ╰─▶ failed to import "C:\\\\Users\\\\Admin\\\\AppData\\\\Local\\\\pnpm\\\\store\\\\v11\\\\',
  '      files\\\\01\\\\ba1c5f69c18a6f7f17f9e73e75ab309349689ef450ef4bc5f9c02bc" to',
  '      "C:\\\\Users\\\\Admin\\\\.t3\\\\worktrees\\\\CodeShip\\\\cs-b65b548e\\\\.t3\\\\',
  "      setup-stage\\\\repo\\\\node_modules\\\\.pnpm\\\\react-native-gesture-handler\\\\",
  '      src\\\\v3\\\\detectors\\\\utils.ts": The process cannot access the file because',
  "      it is being used by another process. (os error 32)",
].join("\n");

it.each([
  pnpmNoGraphicsWindowsSharingViolation,
  '    Caused by: failed to import "store" to "node_modules/a.ts": Datei in Verwendung. (os error 32)',
])(
  "recognizes pnpm 12 NO_GRAPHICS=1 sharing violations only on Windows, including localized text",
  (failure) => {
    expect(isBusyFileFailure(failure, true)).toBe(true);
    expect(isBusyFileFailure(failure, false)).toBe(false);
  },
);

it("does not match default miette-wrapped pnpm 12 output (which is why setup sets NO_GRAPHICS=1)", () => {
  expect(isBusyFileFailure(pnpmWrappedWindowsSharingViolation, true)).toBe(false);
  expect(isBusyFileFailure(pnpmWrappedWindowsSharingViolation, false)).toBe(false);
});

it.each([
  "EBUSY: resource busy or locked, rename 'node_modules/.pnpm/a_tmp' -> 'node_modules/.pnpm/a'",
  "Error: EBUSY: resource busy or locked, open 'node_modules/a.ts'",
  "EBUSY: resource busy or locked, chmod 'node_modules/a.ts'",
  "EBUSY: resource busy or locked, utime 'node_modules/a.ts'",
  "EBUSY: resource busy or locked, rm 'node_modules/a'",
  "EBUSY: resource busy or locked, lstat 'node_modules/a'",
  "EBUSY: resource busy or locked, scandir 'node_modules/a'",
])("treats an install that found a file in use as worth rerunning (%s)", (output) => {
  expect(isBusyFileFailure(output, true)).toBe(true);
  expect(isBusyFileFailure(output, false)).toBe(true);
});

it.each([
  "Broken pipe (os error 32)",
  'failed to import "store" to "node_modules/a.ts": Access is denied. (os error 5)\nBroken pipe (os error 32)',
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
