// The advice names a section of this page; renaming the section must run this test.
// @test-input ../../docs/operations/development.md
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "../..");
const EXPECTED = "26.13.1";
const WRONG = "24.0.0";

/**
 * Runs the check in a workspace of its own, with a `node` that reports `firstOnPath` first on PATH. Like the Vite+
 * shims, it reports the version in the folder's `shim-pin` file instead where there is one.
 */
function runCheck(t, { firstOnPath, packages = { a: {}, b: {} } }) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "t3-node-runtime-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, content, mode) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { mode });
  };
  for (const script of ["check-node-runtime.cjs", "ci-changes.cjs"]) {
    write(`.github/scripts/${script}`, fs.readFileSync(path.join(__dirname, script), "utf8"));
  }
  write("package.json", JSON.stringify({ engines: { node: EXPECTED } }));
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  for (const [name, manifest] of Object.entries(packages)) {
    write(`packages/${name}/package.json`, JSON.stringify({ name, ...manifest }));
    if (manifest.engines) write(`packages/${name}/shim-pin`, `v${manifest.engines.node}\n`);
  }
  // Windows resolves `node` through PATHEXT and skips the extensionless file.
  write("bin/node.cmd", `@if exist shim-pin (type shim-pin) else (echo v${firstOnPath})\r\n`);
  write("bin/node", `#!/bin/sh\ncat shim-pin 2>/dev/null || echo v${firstOnPath}\n`, 0o755);
  // On Windows the check's shell probe makes Node print a deprecation warning of its own.
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = [path.join(root, "bin"), env[pathKey]].join(path.delimiter);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [path.join(root, ".github/scripts/check-node-runtime.cjs")],
    { cwd: root, env, encoding: "utf8" },
  );
  return { status, stdout, lines: stderr.trimEnd().split(/\r?\n/) };
}

test("a wrong Node first on PATH fails with the PATH fix, named once", (t) => {
  const { status, lines } = runCheck(t, { firstOnPath: WRONG });
  assert.equal(status, 1);
  assert.deepEqual(lines.slice(0, 3), [
    `.: resolved v${WRONG}, expected v${EXPECTED}.`,
    `packages/a: resolved v${WRONG}, expected v${EXPECTED}.`,
    `packages/b: resolved v${WRONG}, expected v${EXPECTED}.`,
  ]);
  assert.equal(lines.length, 4, "the advice is one line for all directories");
  assert.match(lines[3], /^Put the Vite\+ shim folder first on PATH: /);

  const [, section, page] = lines[3].match(/"(.+)" in (docs\/\S+\.md)/) ?? [];
  assert.ok(page, `the advice names a section and its page: ${lines[3]}`);
  const documentation = fs.readFileSync(path.join(repoRoot, page), "utf8").replaceAll("`", "");
  assert.ok(documentation.includes(`- **${section}.**`), `${page} has no "${section}" section`);
});

test("a package that pins another Node gets its manifest fix, not the PATH fix", (t) => {
  const { status, lines } = runCheck(t, {
    firstOnPath: EXPECTED,
    packages: { a: {}, b: { engines: { node: WRONG } } },
  });
  assert.equal(status, 1);
  assert.deepEqual(lines, [
    `packages/b: set devEngines.runtime to node ${EXPECTED}; keep engines.node as the published support range.`,
    `packages/b: resolved v${WRONG}, expected v${EXPECTED}.`,
  ]);
});

test("the pinned Node first on PATH passes", (t) => {
  const { status, stdout, lines } = runCheck(t, { firstOnPath: EXPECTED });
  assert.deepEqual(lines, [""]);
  assert.equal(status, 0);
  assert.equal(stdout.trim(), `Node runtime check: 3 workspace directories use v${EXPECTED}.`);
});
