// @test-input ../../package.json
// @test-input ./*.cjs
// @test-input ../../packages/shared/src/{machineCheckPolicy,windowsProcessTreeScript}.ts
// @test-input ../../scripts/**/*.ts
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");
const TEST_INPUT_RE = /^\s*\/\/\s*@test-input\s+(\.{1,2}\/\S+)\s*$/gm;
const RELATIVE_SPECIFIER_RE = /(?:require(?:\.resolve)?\(\s*|\bfrom\s+)["'`](\.\.?\/[^"'`]+)["'`]/g;
const TS_MODULE_RE = /\.[cm]?tsx?$/;

const LANDER_ENTRY_SCRIPTS = [
  ".github/scripts/landing-turn.cjs",
  ".github/scripts/bounded-git.cjs",
  ".github/scripts/release-notes.cjs",
  ".github/scripts/check-changed-receipt.cjs",
];

// Standalone scripts without a require.main guard execute immediately when required; their
// reachable .ts targets are still loaded directly below.
const UNGUARDED_MAIN_SCRIPTS = new Set([
  ".github/scripts/check-node.cjs",
  ".github/scripts/mirror-play-apk.cjs",
  ".github/scripts/windows-stall-report.cjs",
]);

function declaredInputGlobs() {
  const selfSource = fs.readFileSync(__filename, "utf8");
  return [...selfSource.matchAll(TEST_INPUT_RE)].map(([, pattern]) =>
    path.posix.join(".github/scripts", pattern),
  );
}

function productionCjsScripts() {
  return fs
    .globSync(".github/scripts/*.cjs", { cwd: repoRoot })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !/\.(?:test|testkit)\.cjs$/.test(file))
    .sort();
}

function discoverTypeScriptGraph(entryScripts) {
  const pending = [...entryScripts];
  const visited = new Set();
  const cjsLoadingTs = new Set();
  const tsModules = new Set();

  while (pending.length > 0) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const fullPath = path.join(repoRoot, file);
    const source = fs.readFileSync(fullPath, "utf8");
    for (const [, specifier] of source.matchAll(RELATIVE_SPECIFIER_RE)) {
      const resolved = require.resolve(specifier, { paths: [path.dirname(fullPath)] });
      const relative = path.relative(repoRoot, resolved).replaceAll("\\", "/");
      if (TS_MODULE_RE.test(relative)) {
        tsModules.add(relative);
        if (file.endsWith(".cjs")) cjsLoadingTs.add(file);
      }
      pending.push(relative);
    }
  }

  return {
    cjsLoadingTs: [...cjsLoadingTs].sort(),
    tsModules: [...tsModules].sort(),
  };
}

function cleanNodeEnv(homeDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (upper === "NODE_OPTIONS" || upper === "NODE_PATH") continue;
    env[key] = value;
  }
  env.NODE_OPTIONS = "";
  env.T3CODE_HOME = homeDir;
  return env;
}

function probeRequireLoad(targets, { cwd = repoRoot, homeDir } = {}) {
  return spawnSync(
    process.execPath,
    [
      "-e",
      'const path = require("node:path"); for (const target of process.argv.slice(1)) require(path.resolve(target));',
      ...targets,
    ],
    {
      cwd,
      encoding: "utf8",
      env: cleanNodeEnv(homeDir),
    },
  );
}

test("landing-turn.cjs and every TypeScript module required by .github/scripts load cleanly on the pinned Node version", (t) => {
  const pinned = require("../../package.json").engines.node;
  assert.equal(process.versions.node, pinned);

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-landing-load-home-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const entryScripts = productionCjsScripts();
  const { cjsLoadingTs, tsModules } = discoverTypeScriptGraph(entryScripts);
  for (const expected of [
    "packages/shared/src/machineCheckPolicy.ts",
    "packages/shared/src/windowsProcessTreeScript.ts",
    "scripts/check-changed-command.ts",
    "scripts/lib/cached-tests.ts",
    "scripts/lib/server-test-durations.ts",
    "scripts/lib/windows-stall.ts",
  ]) {
    assert.ok(tsModules.includes(expected), `expected ${expected} in ${tsModules.join(", ")}`);
  }

  const globs = declaredInputGlobs();
  const uncovered = [...entryScripts, ...tsModules].filter(
    (file) => !globs.some((glob) => path.posix.matchesGlob(file, glob)),
  );
  assert.deepEqual(
    uncovered,
    [],
    `Declare // @test-input in .github/scripts/landing-turn.load.test.cjs for: ${uncovered.join(", ")}`,
  );

  const targets = [
    ...new Set([
      ...LANDER_ENTRY_SCRIPTS,
      ...cjsLoadingTs.filter((file) => !UNGUARDED_MAIN_SCRIPTS.has(file)),
      ...tsModules,
    ]),
  ];
  const loaded = probeRequireLoad(targets, { homeDir });
  assert.equal(loaded.status, 0, loaded.stderr || loaded.stdout);
  assert.equal(loaded.stderr, "");
});

test("the CommonJS TypeScript require probe rejects non-erasable TypeScript syntax and top-level await", (t) => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-landing-load-fixture-"));
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
  const homeDir = path.join(fixtureDir, "t3-home");
  const entry = path.join(fixtureDir, "entry.cjs");
  const target = path.join(fixtureDir, "target.ts");
  fs.writeFileSync(entry, 'module.exports = require("./target.ts");\n');

  const checkSource = (tsSource) => {
    fs.writeFileSync(target, tsSource);
    return probeRequireLoad([entry], { cwd: fixtureDir, homeDir });
  };

  const erasable = checkSource(
    "export interface Policy { readonly slots: number }\nexport const readSlots = (policy: Policy): number => policy.slots;\n",
  );
  assert.equal(erasable.status, 0, erasable.stderr);
  assert.equal(erasable.stderr, "");

  const withEnum = checkSource('export enum CheckKind { Turn = "turn" }\n');
  assert.notEqual(withEnum.status, 0);
  assert.match(withEnum.stderr, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);

  const withParameterProperty = checkSource(
    "export class SlotHolder {\n  constructor(public readonly slot: number) {}\n}\n",
  );
  assert.notEqual(withParameterProperty.status, 0);
  assert.match(withParameterProperty.stderr, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);

  const withTopLevelAwait = checkSource("export const ready = await Promise.resolve(true);\n");
  assert.notEqual(withTopLevelAwait.status, 0);
  assert.match(withTopLevelAwait.stderr, /ERR_REQUIRE_ASYNC_MODULE/);
});
