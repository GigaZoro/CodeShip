import { expect, it } from "vite-plus/test";
import { createInstallFailureClassifier } from "./install-worktree-dependencies.ts";

const isBusyFileFailure = (output: string, windows?: boolean) => {
  const classifier = createInstallFailureClassifier(windows);
  const stream = classifier.createStream();
  stream.push(output);
  classifier.flush();
  return classifier.isBusyFileFailure();
};

const classifyInChunks = (output: string, chunkSize: number, windows: boolean) => {
  const classifier = createInstallFailureClassifier(windows);
  const stream = classifier.createStream();
  for (let i = 0; i < output.length; i += chunkSize) {
    stream.push(output.slice(i, i + chunkSize));
  }
  classifier.flush();
  return classifier.isBusyFileFailure();
};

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
  "packages/warning-lib postinstall: Error: EBUSY: resource busy or locked, open 'node_modules/warning/a.ts'",
])("treats an install that found a file in use as worth rerunning (%s)", (output) => {
  expect(isBusyFileFailure(output, true)).toBe(true);
  expect(isBusyFileFailure(output, false)).toBe(true);
});

it("keeps a fatal busy-file error retryable across a deep stack trace and pnpm lifecycle wrapper", () => {
  const output = [
    ". postinstall: Error: EBUSY: resource busy or locked, open 'node_modules/a.ts'",
    ...Array.from(
      { length: 40 },
      (_, i) => `. postinstall:     at frame${i} (/proj/index.js:${i + 1}:1)`,
    ),
    ". postinstall: {",
    ". postinstall:   errno: -4082,",
    ". postinstall:   code: 'EBUSY',",
    ". postinstall:   syscall: 'open',",
    ". postinstall:   path: 'node_modules/a.ts'",
    ". postinstall: }",
    ". postinstall: Node.js v25.8.1",
    ". postinstall: Failed",
    "Error: installing dependencies",
    "    Diagnostic severity: error",
    "    Caused by: /proj postinstall: `node post.mjs` exited with exit status: 1",
    "diagnostic code: ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED",
  ].join("\n");
  expect(isBusyFileFailure(output, true)).toBe(true);
  expect(isBusyFileFailure(output, false)).toBe(true);
});

it("handles chunk boundaries across separate stdout and stderr streams", () => {
  const classifier = createInstallFailureClassifier(true);
  const stdout = classifier.createStream();
  const stderr = classifier.createStream();
  stderr.push('    Caused by: failed to import "C:\\\\store\\\\a" to ');
  stdout.push("Progress: resolved 10, reused 10\r");
  stderr.push('"C:\\\\worktree\\\\a.ts": busy (os error 32)\r');
  stderr.push("\n");
  classifier.flush();
  expect(classifier.isBusyFileFailure()).toBe(true);
});

it("keeps miette warning state per stream and across split CRLF", () => {
  // Split CRLF inside a miette busy warning must not emit a blank line that clears warning state.
  const splitCrlf = createInstallFailureClassifier(true);
  const splitStderr = splitCrlf.createStream();
  splitStderr.push("Error: EPERM: operation not permitted, open 'a'\r\n");
  splitStderr.push("Warning: transient import\r\n    Diagnostic severity: warning\r");
  splitStderr.push(
    '\n    Caused by: failed to import "store" to "node_modules/a.ts": busy (os error 32)\r\n',
  );
  splitCrlf.flush();
  expect(splitCrlf.isBusyFileFailure()).toBe(false);

  // Interleaving stdout progress must not clear stderr's miette warning state.
  const interleavedWarning = createInstallFailureClassifier(true);
  const out1 = interleavedWarning.createStream();
  const err1 = interleavedWarning.createStream();
  err1.push("Error: EPERM: operation not permitted, open 'a'\n");
  err1.push("Warning: transient import\n    Diagnostic severity: warning\n");
  out1.push("Progress: resolved 10, reused 10\r");
  err1.push('    Caused by: failed to import "store" to "node_modules/a.ts": busy (os error 32)\n');
  interleavedWarning.flush();
  expect(interleavedWarning.isBusyFileFailure()).toBe(false);

  // Inverse direction: a stderr miette warning containing access denied must not suppress a stdout busy error.
  const inverse = createInstallFailureClassifier(true);
  const out2 = inverse.createStream();
  const err2 = inverse.createStream();
  err2.push("Warning: ignored probe\n    Diagnostic severity: warning\n");
  out2.push("Error: EBUSY: resource busy or locked, open 'node_modules/a.ts'\n");
  err2.push(
    '    Caused by: failed to import "store" to "node_modules/b.ts": Access is denied. (os error 5)\n',
  );
  inverse.flush();
  expect(inverse.isBusyFileFailure()).toBe(true);
});

it("preserves arrival order for unterminated diagnostics across streams", () => {
  // Older unterminated stderr EBUSY must not override newer newline-terminated stdout EPERM.
  const c1 = createInstallFailureClassifier(true);
  const out1 = c1.createStream();
  const err1 = c1.createStream();
  err1.push("EBUSY: resource busy or locked, open 'node_modules/a.ts'");
  out1.push("Error: EPERM: operation not permitted, rename 'a' -> 'b'\n");
  c1.flush();
  expect(c1.isBusyFileFailure()).toBe(false);

  // Same when stderr receives only a trailing newline after stdout EPERM.
  const c2 = createInstallFailureClassifier(true);
  const out2 = c2.createStream();
  const err2 = c2.createStream();
  err2.push("EBUSY: resource busy or locked, open 'node_modules/a.ts'");
  out2.push("Error: EPERM: operation not permitted, rename 'a' -> 'b'\n");
  err2.push("\n");
  c2.flush();
  expect(c2.isBusyFileFailure()).toBe(false);

  // Both streams unterminated: arrival order still decides.
  const c3 = createInstallFailureClassifier(true);
  const out3 = c3.createStream();
  const err3 = c3.createStream();
  err3.push("EBUSY: resource busy or locked, open 'node_modules/a.ts'");
  out3.push("Error: EPERM: operation not permitted, rename 'a' -> 'b'");
  c3.flush();
  expect(c3.isBusyFileFailure()).toBe(false);

  const c4 = createInstallFailureClassifier(true);
  const out4 = c4.createStream();
  const err4 = c4.createStream();
  err4.push("Error: EPERM: operation not permitted, rename 'a' -> 'b'");
  out4.push("EBUSY: resource busy or locked, open 'node_modules/a.ts'");
  c4.flush();
  expect(c4.isBusyFileFailure()).toBe(true);
});

it("keeps classification invariant across chunk boundaries, long lines, and split ANSI escapes", () => {
  const longWarning = `WARN ${"a".repeat(8_044)} EBUSY: resource busy or locked, open 'node_modules/a.ts'\n`;
  const longBusy = `${"x".repeat(7_997)} EBUSY: resource busy or locked, open 'node_modules/a.ts'\n`;
  const splitAnsiWarning =
    ". postinstall: \u001b[33mWARN\u001b[39m cleanup failed: EBUSY: resource busy or locked, unlink 'tmp/a'\n";

  for (const chunkSize of [1, 7, 64, 4_000, 8_000, 16_384]) {
    expect(classifyInChunks(longWarning, chunkSize, true)).toBe(false);
    expect(classifyInChunks(longBusy, chunkSize, true)).toBe(true);
    expect(classifyInChunks(splitAnsiWarning, chunkSize, true)).toBe(false);
  }
});

it("classifies very long whitespace and repeated prefix lines without catastrophic backtracking", () => {
  // 128k spaces after `Caused by:` would take >10s under a quadratic regex and exceed the test timeout.
  const adversarial = [
    `    Caused by:${" ".repeat(128_000)}still failing without exit phrase`,
    `${": ".repeat(32_000)}`,
    `${'failed to import "a" to "b": '.repeat(2_000)}`,
  ].join("\n");
  expect(isBusyFileFailure(adversarial, true)).toBe(false);
});

it("resets miette warning state after the block and ignores trailing warnings after a fatal busy error", () => {
  const warningThenFatalBusy = [
    "Warning: transient import",
    "    Diagnostic severity: warning",
    '    Caused by: failed to import "store" to "node_modules/a.ts": busy (os error 32)',
    ". postinstall: Error: EBUSY: resource busy or locked, open 'node_modules/b.ts'",
    ". postinstall: WARN cleanup skipped: EPERM: operation not permitted, unlink 'tmp/x'",
  ].join("\n");
  expect(isBusyFileFailure(warningThenFatalBusy, true)).toBe(true);
  expect(isBusyFileFailure(warningThenFatalBusy, false)).toBe(true);
});

it.each([
  "WARN cleanup failed: EBUSY: resource busy or locked, unlink 'tmp/a'",
  ". postinstall: \u001b[33mWARN\u001b[39m cleanup failed: EBUSY: resource busy or locked, unlink 'tmp/a'",
  "(node:1234) Warning: EBUSY: resource busy or locked, open 'tmp/a'",
  [
    "Warning: transient import",
    "    Diagnostic severity: warning",
    '    Caused by: failed to import "store" to "node_modules/a.ts": busy (os error 32)',
  ].join("\n"),
  [
    ". postinstall: WARN cleanup failed: EBUSY: resource busy or locked, unlink 'tmp/a'",
    ". postinstall: Error: EPERM: operation not permitted, rename 'node_modules/a' -> 'node_modules/b'",
  ].join("\n"),
  [
    ". postinstall: cleanup failed: EBUSY: resource busy or locked, unlink 'tmp/a'",
    ". postinstall: Error: EPERM: operation not permitted, rename 'node_modules/a' -> 'node_modules/b'",
  ].join("\n"),
  [
    ". postinstall: EBUSY: resource busy or locked, open 'node_modules/a.ts'",
    ". postinstall: Error: incompatible Node version",
  ].join("\n"),
  [
    ". postinstall: EBUSY: resource busy or locked, open 'node_modules/a.ts'",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'missing'",
  ].join("\n"),
  [
    ". postinstall: EBUSY: resource busy or locked, open 'node_modules/a.ts'",
    "Error: warning threshold exceeded",
  ].join("\n"),
  [
    '    Caused by: failed to import "store" to "node_modules/a.ts": busy (os error 32)',
    '    Caused by: failed to import "store" to "node_modules/b.ts": Access is denied. (os error 5)',
  ].join("\n"),
  "Broken pipe (os error 32)",
  'failed to import "store" to "node_modules/a.ts": Access is denied. (os error 5)\nBroken pipe (os error 32)',
  "getaddrinfo EBUSY registry.npmjs.org",
  "EPERM: operation not permitted, rename 'EBUSY/a_tmp' -> 'EBUSY/a'",
  "EPERM: operation not permitted, rename 'node_modules/.pnpm/a_tmp' -> 'node_modules/.pnpm/a'",
  'failed to import "store" to "node_modules/a.ts": Access is denied. (os error 5)',
  "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile",
  'failed to import "store" to "node_modules/a.ts": unknown (os error 321)',
])(
  "fails at once on warnings, superseded busy diagnostics, or any other install error (%s)",
  (output) => {
    expect(isBusyFileFailure(output, true)).toBe(false);
    expect(isBusyFileFailure(output, false)).toBe(false);
  },
);
