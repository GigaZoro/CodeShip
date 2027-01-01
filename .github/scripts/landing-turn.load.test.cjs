// @test-input ../../package.json
// @test-input ./*.{cjs,ts,mjs,mts}
// @test-input ../../packages/shared/src/{machineCheckPolicy,windowsProcessTreeScript}.ts
// @test-input ../../scripts/**/*.ts
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  REPO_ROOT: repoRoot,
  discoverProductionScripts,
  discoverScriptGraph,
  resolveLanderEntryScripts,
} = require("./landing-scripts.testkit.cjs");

const TEST_INPUT_RE = /^\s*\/\/\s*@test-input\s+(\.{1,2}\/\S+)\s*$/gm;

// Standalone scripts without a require.main / import.meta.main guard execute immediately when
// loaded; their reachable .ts targets are still loaded directly below.
const UNGUARDED_MAIN_BASENAMES = new Set(["check-node", "mirror-play-apk", "windows-stall-report"]);

function isUnguardedMainScript(file) {
  return UNGUARDED_MAIN_BASENAMES.has(path.posix.basename(file, path.posix.extname(file)));
}

function declaredInputGlobs() {
  const selfSource = fs.readFileSync(__filename, "utf8");
  return [...selfSource.matchAll(TEST_INPUT_RE)].map(([, pattern]) =>
    path.posix.join(".github/scripts", pattern),
  );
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
  const marker = `__T3_CJS_PROBE_COMPLETE_${crypto.randomUUID()}__`;
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      [
        'const path = require("node:path");',
        "const [marker, ...targets] = process.argv.slice(1);",
        "for (const target of targets) require(path.resolve(target));",
        "process.stdout.write(`\\n${marker}:${targets.length}\\n`);",
      ].join(" "),
      marker,
      ...targets,
    ],
    {
      cwd,
      encoding: "utf8",
      env: cleanNodeEnv(homeDir),
    },
  );
  const expectedMarker = `${marker}:${targets.length}`;
  return {
    ...result,
    completed:
      result.status === 0 && result.stderr === "" && result.stdout.includes(expectedMarker),
  };
}

function probeModuleLoad(targets, { cwd = repoRoot, homeDir } = {}) {
  const marker = `__T3_ESM_PROBE_COMPLETE_${crypto.randomUUID()}__`;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import path from "node:path";',
        'import { pathToFileURL } from "node:url";',
        "const [marker, ...targets] = process.argv.slice(1);",
        "for (const target of targets) await import(pathToFileURL(path.resolve(target)).href);",
        "process.stdout.write(`\\n${marker}:${targets.length}\\n`);",
      ].join(" "),
      marker,
      ...targets,
    ],
    {
      cwd,
      encoding: "utf8",
      env: cleanNodeEnv(homeDir),
    },
  );
  const expectedMarker = `${marker}:${targets.length}`;
  return {
    ...result,
    completed:
      result.status === 0 && result.stderr === "" && result.stdout.includes(expectedMarker),
  };
}

function assertProbeCompleted(result, label) {
  assert.equal(result.status, 0, `${label}: ${result.stderr || result.stdout}`);
  assert.equal(result.stderr, "", `${label}: unexpected stderr`);
  assert.equal(
    result.completed,
    true,
    `${label}: probe exited before emitting its completion marker (stdout=${JSON.stringify(result.stdout)})`,
  );
}

test("landing entries and every TypeScript module loaded by .github/scripts load cleanly on the pinned Node version", (t) => {
  const pinned = require("../../package.json").engines.node;
  assert.equal(process.versions.node, pinned);

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-landing-load-home-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const landerEntries = resolveLanderEntryScripts(repoRoot);
  const entryScripts = discoverProductionScripts(repoRoot);
  const { cjsLoadingTs, cjsRequiredTsModules, tsModules } = discoverScriptGraph(
    entryScripts,
    repoRoot,
  );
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

  const cjsTargets = [
    ...new Set([
      ...landerEntries.filter((file) => file.endsWith(".cjs")),
      ...cjsLoadingTs.filter((file) => !isUnguardedMainScript(file)),
      ...cjsRequiredTsModules,
    ]),
  ];
  if (cjsTargets.length > 0) {
    assertProbeCompleted(probeRequireLoad(cjsTargets, { homeDir }), "cjs probe");
  }

  const esmTargets = [
    ...new Set([
      ...landerEntries.filter((file) => !file.endsWith(".cjs")),
      ...entryScripts.filter((file) => !file.endsWith(".cjs") && !isUnguardedMainScript(file)),
      ...tsModules,
    ]),
  ];
  if (esmTargets.length > 0) {
    assertProbeCompleted(probeModuleLoad(esmTargets, { homeDir }), "esm probe");
  }
});

test("both load probes reject premature process.exit(0) before later targets load", (t) => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-landing-load-early-exit-"));
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
  const homeDir = path.join(fixtureDir, "t3-home");
  fs.writeFileSync(path.join(fixtureDir, "package.json"), JSON.stringify({ type: "module" }));

  const cjsEarlyExit = path.join(fixtureDir, "early.cjs");
  const cjsBoom = path.join(fixtureDir, "boom.cjs");
  fs.writeFileSync(cjsEarlyExit, "process.exit(0);\n");
  fs.writeFileSync(cjsBoom, 'throw new Error("should have loaded");\n');
  const cjsResult = probeRequireLoad([cjsEarlyExit, cjsBoom], { cwd: fixtureDir, homeDir });
  assert.equal(cjsResult.status, 0);
  assert.equal(cjsResult.completed, false);

  const esmEarlyExit = path.join(fixtureDir, "early.ts");
  const esmBoom = path.join(fixtureDir, "boom.ts");
  fs.writeFileSync(esmEarlyExit, "process.exit(0);\n");
  fs.writeFileSync(esmBoom, 'throw new Error("should have loaded");\n');
  const esmResult = probeModuleLoad([esmEarlyExit, esmBoom], { cwd: fixtureDir, homeDir });
  assert.equal(esmResult.status, 0);
  assert.equal(esmResult.completed, false);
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
  assertProbeCompleted(erasable, "erasable ts");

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

test("discovery, repository testkit, and load probes survive converting landing-turn to ESM .ts with mixed edges", (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-landing-esm-migration-"));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const homeDir = path.join(fixtureRoot, "t3-home");
  const scriptsDir = path.join(fixtureRoot, ".github", "scripts");
  const subDir = path.join(scriptsDir, "sub");
  const altDir = path.join(fixtureRoot, "alt-dir");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(altDir, { recursive: true });
  const fixtureNodeModules = path.join(fixtureRoot, "scripts", "node_modules");
  fs.mkdirSync(fixtureNodeModules, { recursive: true });
  const typescriptLegacyDir = fs.realpathSync(
    path.dirname(
      require.resolve("typescript-legacy/package.json", {
        paths: [path.join(repoRoot, "scripts")],
      }),
    ),
  );
  fs.symlinkSync(
    typescriptLegacyDir,
    path.join(fixtureNodeModules, "typescript-legacy"),
    "junction",
  );
  fs.writeFileSync(path.join(fixtureRoot, "package.json"), JSON.stringify({ type: "module" }));

  // Copy the real repository testkit and its helpers into the migrated fixture (with no landing-turn.cjs).
  for (const helper of [
    "landing-scripts.testkit.cjs",
    "landing-turn.repo.testkit.cjs",
    "landing-turn.env.testkit.cjs",
    "worktree-lock.cjs",
  ]) {
    fs.copyFileSync(path.join(__dirname, helper), path.join(scriptsDir, helper));
  }

  fs.writeFileSync(
    path.join(scriptsDir, "helper.ts"),
    "export interface Lease { readonly id: string }\nexport const leaseId = (lease: Lease): string => lease.id;\n",
  );
  fs.writeFileSync(path.join(scriptsDir, "side-effect.ts"), "export const registered = true;\n");
  fs.writeFileSync(path.join(scriptsDir, "sync-transitive.ts"), "export const syncFlag = 1;\n");
  fs.writeFileSync(
    path.join(scriptsDir, "async-type-only.ts"),
    "export interface AsyncShape { readonly ok: boolean }\nexport const loaded = await Promise.resolve(true);\n",
  );
  fs.writeFileSync(
    path.join(scriptsDir, "platform-sync.ts"),
    [
      'import type { AsyncShape } from "./async-type-only.ts";',
      'import { syncFlag } from "./sync-transitive.ts";',
      "export const platform: AsyncShape = { ok: syncFlag === 1 };",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(scriptsDir, "trailing-comma-dep.ts"), "export const tc = 1;\n");
  fs.writeFileSync(path.join(scriptsDir, "direct-create-req-dep.ts"), "export const direct = 1;\n");
  fs.writeFileSync(path.join(scriptsDir, "dollar-alias-dep.ts"), "export const dollar = 1;\n");
  fs.writeFileSync(path.join(scriptsDir, "spread-dep.ts"), "export const spreadVal = 1;\n");
  fs.writeFileSync(
    path.join(scriptsDir, "chained-create-req-dep.ts"),
    "export const chainedVal = 1;\n",
  );
  fs.writeFileSync(
    path.join(scriptsDir, "resolve-then-require-dep.ts"),
    "export const resolvedReq = 1;\n",
  );
  fs.writeFileSync(path.join(subDir, "sub-only.ts"), "export const fromSub = 1;\n");
  fs.writeFileSync(
    path.join(altDir, "alt-only.ts"),
    "export const fromAlt = await Promise.resolve(true);\n",
  );
  fs.writeFileSync(
    path.join(scriptsDir, "resolved-with-options.ts"),
    "export const resolved = await Promise.resolve(true);\n",
  );
  fs.writeFileSync(
    path.join(scriptsDir, "async-only.ts"),
    "export const ready = await Promise.resolve(true);\n",
  );
  fs.writeFileSync(
    path.join(scriptsDir, "landing-turn.ts"),
    [
      'import { createRequire } from "node:module";',
      'import "./side-effect.ts";',
      'import { leaseId } from "./helper.ts";',
      "const req = createRequire(import.meta.url);",
      "const $req = createRequire(import.meta.url);",
      'const subReq = createRequire(new URL("./sub/base.ts", import.meta.url));',
      'export const loadPlatform = () => req("./platform-sync.ts");',
      'export const loadTrailing = () => req("./trailing-comma-dep.ts",);',
      'export const loadDirect = () => createRequire(import.meta.url)("./direct-create-req-dep.ts",);',
      'export const loadDollar = () => $req("./dollar-alias-dep.ts");',
      'export const loadSub = () => subReq("./sub-only.ts");',
      'export const name = leaseId({ id: "main" });',
      "export const testing = { checkoutsFolder: (dir: string) => dir, shellQuote: (s: string) => s };",
      "",
    ].join("\n"),
  );
  // A CommonJS entry testing spread require, chained createRequire, require(require.resolve(...)),
  // dynamic import(), and require.resolve with non-default search directories.
  fs.writeFileSync(
    path.join(scriptsDir, "bounded-git.cjs"),
    [
      'const chainedReq = require("node:module").createRequire(__filename);',
      'const target = require.resolve("./resolved-with-options.ts", { paths: [__dirname] });',
      'const altTarget = require.resolve("./alt-only.ts", { paths: ["./alt-dir"] });',
      'const loadSpread = () => ({ ...require("./spread-dep.ts") });',
      'const loadChained = () => chainedReq("./chained-create-req-dep.ts");',
      'const loadResolved = () => require(require.resolve("./resolve-then-require-dep.ts"));',
      'module.exports = { target, altTarget, loadSpread, loadChained, loadResolved, loadAsync: () => import("./async-only.ts") };',
      "",
    ].join("\n"),
  );
  for (const cjsName of ["release-notes.cjs", "check-changed-receipt.cjs"]) {
    fs.writeFileSync(path.join(scriptsDir, cjsName), "module.exports = {};\n");
  }

  const resolvedEntries = resolveLanderEntryScripts(fixtureRoot);
  assert.ok(resolvedEntries.includes(".github/scripts/landing-turn.ts"));

  const globs = declaredInputGlobs();
  assert.ok(
    globs.some((glob) => path.posix.matchesGlob(".github/scripts/landing-turn.ts", glob)),
    "declared @test-input globs must cover .github/scripts/landing-turn.ts",
  );

  const production = discoverProductionScripts(fixtureRoot);
  const { allFiles, cjsLoadingTs, cjsRequiredTsModules, tsModules } = discoverScriptGraph(
    production,
    fixtureRoot,
  );
  assert.deepEqual(tsModules, [
    ".github/scripts/async-only.ts",
    ".github/scripts/chained-create-req-dep.ts",
    ".github/scripts/direct-create-req-dep.ts",
    ".github/scripts/dollar-alias-dep.ts",
    ".github/scripts/helper.ts",
    ".github/scripts/platform-sync.ts",
    ".github/scripts/resolve-then-require-dep.ts",
    ".github/scripts/resolved-with-options.ts",
    ".github/scripts/side-effect.ts",
    ".github/scripts/spread-dep.ts",
    ".github/scripts/sub/sub-only.ts",
    ".github/scripts/sync-transitive.ts",
    ".github/scripts/trailing-comma-dep.ts",
    "alt-dir/alt-only.ts",
  ]);
  assert.deepEqual(cjsRequiredTsModules, [
    ".github/scripts/chained-create-req-dep.ts",
    ".github/scripts/direct-create-req-dep.ts",
    ".github/scripts/dollar-alias-dep.ts",
    ".github/scripts/platform-sync.ts",
    ".github/scripts/resolve-then-require-dep.ts",
    ".github/scripts/spread-dep.ts",
    ".github/scripts/sub/sub-only.ts",
    ".github/scripts/sync-transitive.ts",
    ".github/scripts/trailing-comma-dep.ts",
  ]);
  assert.deepEqual(cjsLoadingTs, [".github/scripts/bounded-git.cjs"]);
  assert.ok(allFiles.includes(".github/scripts/side-effect.ts"));
  assert.ok(allFiles.includes(".github/scripts/async-only.ts"));
  assert.ok(allFiles.includes(".github/scripts/resolved-with-options.ts"));
  assert.ok(allFiles.includes("alt-dir/alt-only.ts"));
  assert.ok(allFiles.includes(".github/scripts/sub/sub-only.ts"));
  assert.ok(!cjsRequiredTsModules.includes(".github/scripts/async-type-only.ts"));
  assert.ok(!cjsRequiredTsModules.includes(".github/scripts/resolved-with-options.ts"));
  assert.ok(!cjsRequiredTsModules.includes("alt-dir/alt-only.ts"));

  // Load the fixture's real landing-turn.repo.testkit.cjs (no landing-turn.cjs present) and exercise copyLanderScripts.
  const destRepo = path.join(fixtureRoot, "copied-repo");
  fs.mkdirSync(destRepo, { recursive: true });
  const repoKitRun = spawnSync(
    process.execPath,
    [
      "-e",
      [
        'const path = require("node:path");',
        "const kit = require(path.resolve(process.argv[1]));",
        "const copied = kit.copyLanderScripts(path.resolve(process.argv[2]));",
        "process.stdout.write(JSON.stringify(copied));",
      ].join(" "),
      path.join(scriptsDir, "landing-turn.repo.testkit.cjs"),
      destRepo,
    ],
    { cwd: fixtureRoot, encoding: "utf8", env: cleanNodeEnv(homeDir) },
  );
  assert.equal(repoKitRun.status, 0, repoKitRun.stderr || repoKitRun.stdout);
  const copied = JSON.parse(repoKitRun.stdout);
  for (const expected of [
    ".github/scripts/landing-turn.ts",
    ".github/scripts/helper.ts",
    ".github/scripts/side-effect.ts",
    ".github/scripts/platform-sync.ts",
    ".github/scripts/sync-transitive.ts",
    ".github/scripts/trailing-comma-dep.ts",
    ".github/scripts/direct-create-req-dep.ts",
    ".github/scripts/dollar-alias-dep.ts",
    ".github/scripts/spread-dep.ts",
    ".github/scripts/chained-create-req-dep.ts",
    ".github/scripts/resolve-then-require-dep.ts",
    ".github/scripts/sub/sub-only.ts",
    ".github/scripts/resolved-with-options.ts",
    ".github/scripts/async-only.ts",
    "alt-dir/alt-only.ts",
  ]) {
    assert.ok(copied.includes(expected), `expected ${expected} in ${copied.join(", ")}`);
    assert.ok(fs.existsSync(path.join(destRepo, expected)), `missing copied file ${expected}`);
  }

  // Healthy mixed graph (including erased import type of an async module and require.resolve with
  // options on an async module) passes both the sync CJS probe and the async ESM probe.
  assertProbeCompleted(
    probeRequireLoad([".github/scripts/bounded-git.cjs", ...cjsRequiredTsModules], {
      cwd: fixtureRoot,
      homeDir,
    }),
    "migration cjs probe",
  );
  assertProbeCompleted(
    probeModuleLoad([".github/scripts/landing-turn.ts", ...tsModules], {
      cwd: fixtureRoot,
      homeDir,
    }),
    "migration esm probe",
  );

  // Adding top-level await to every sync-required form must fail the sync probe even while ESM passes.
  for (const syncRel of [
    ".github/scripts/platform-sync.ts",
    ".github/scripts/trailing-comma-dep.ts",
    ".github/scripts/direct-create-req-dep.ts",
    ".github/scripts/dollar-alias-dep.ts",
    ".github/scripts/spread-dep.ts",
    ".github/scripts/chained-create-req-dep.ts",
    ".github/scripts/resolve-then-require-dep.ts",
    ".github/scripts/sub/sub-only.ts",
  ]) {
    const targetPath = path.join(fixtureRoot, syncRel);
    const original = fs.readFileSync(targetPath, "utf8");
    fs.writeFileSync(targetPath, "export const asyncNow = await Promise.resolve(1);\n");
    assertProbeCompleted(
      probeModuleLoad([".github/scripts/landing-turn.ts", ...tsModules], {
        cwd: fixtureRoot,
        homeDir,
      }),
      `migration esm probe (${syncRel})`,
    );
    const syncCatchesAsyncDep = probeRequireLoad(cjsRequiredTsModules, {
      cwd: fixtureRoot,
      homeDir,
    });
    assert.notEqual(syncCatchesAsyncDep.status, 0, `expected sync probe failure for ${syncRel}`);
    assert.match(syncCatchesAsyncDep.stderr, /ERR_REQUIRE_ASYNC_MODULE/);
    fs.writeFileSync(targetPath, original);
  }

  // Inline `import { type X } from ...` is NOT erased by Node 26 strip mode, so the graph must
  // classify it as a synchronous runtime edge matching Node's ERR_REQUIRE_ASYNC_MODULE error.
  fs.writeFileSync(
    path.join(scriptsDir, "platform-sync.ts"),
    'import { type AsyncShape } from "./async-type-only.ts";\nexport const platform: AsyncShape = { ok: true };\n',
  );
  const inlineTypeGraph = discoverScriptGraph(production, fixtureRoot);
  assert.ok(inlineTypeGraph.cjsRequiredTsModules.includes(".github/scripts/async-type-only.ts"));
  const syncCatchesInlineType = probeRequireLoad(inlineTypeGraph.cjsRequiredTsModules, {
    cwd: fixtureRoot,
    homeDir,
  });
  assert.notEqual(syncCatchesInlineType.status, 0);
  assert.match(syncCatchesInlineType.stderr, /ERR_REQUIRE_ASYNC_MODULE/);

  // Non-erasable TypeScript syntax still fails the ESM probe.
  fs.writeFileSync(path.join(scriptsDir, "helper.ts"), 'export enum Kind { Main = "main" }\n');
  const bad = probeModuleLoad([".github/scripts/landing-turn.ts"], {
    cwd: fixtureRoot,
    homeDir,
  });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
});

test("differential Node parity: scoped loader bindings, mixed resolver bases, filename/trailing-sep rules, and distinct fixture root", (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-landing-diff-parity-"));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const homeDir = path.join(fixtureRoot, "t3-home");
  const scriptsDir = path.join(fixtureRoot, ".github", "scripts");
  const subDir = path.join(scriptsDir, "sub");
  const contractsSrc = path.join(fixtureRoot, "contracts", "src");
  const sharedSrc = path.join(fixtureRoot, "shared", "src");
  const distinctDir = path.join(fixtureRoot, "distinct-dir");
  for (const dir of [subDir, contractsSrc, sharedSrc, distinctDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const fixtureNodeModules = path.join(fixtureRoot, "scripts", "node_modules");
  fs.mkdirSync(fixtureNodeModules, { recursive: true });
  const typescriptLegacyDir = fs.realpathSync(
    path.dirname(
      require.resolve("typescript-legacy/package.json", {
        paths: [path.join(repoRoot, "scripts")],
      }),
    ),
  );
  fs.symlinkSync(
    typescriptLegacyDir,
    path.join(fixtureNodeModules, "typescript-legacy"),
    "junction",
  );
  fs.writeFileSync(path.join(fixtureRoot, "package.json"), JSON.stringify({ type: "module" }));
  for (const helper of [
    "landing-scripts.testkit.cjs",
    "landing-turn.repo.testkit.cjs",
    "landing-turn.env.testkit.cjs",
    "worktree-lock.cjs",
  ]) {
    fs.copyFileSync(path.join(__dirname, helper), path.join(scriptsDir, helper));
  }

  // Real targets that pinned Node resolves, plus decoys that wrong-base discovery would pick.
  const writeTagged = (rel, tag) => {
    const full = path.join(fixtureRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `export const origin = ${JSON.stringify(tag)};\n`);
  };
  writeTagged("contracts/src/assistantCitations.ts", "contracts/src/assistantCitations.ts");
  writeTagged("shared/src/assistantCitations.ts", "shared/src/assistantCitations.ts");
  writeTagged(".github/scripts/local-citations.ts", ".github/scripts/local-citations.ts");
  writeTagged("shared/src/local-citations.ts", "DECOY:shared/src/local-citations.ts");
  writeTagged(".github/scripts/direct-local.ts", ".github/scripts/direct-local.ts");
  writeTagged("shared/src/direct-local.ts", "DECOY:shared/src/direct-local.ts");
  writeTagged("shared/src/shared-via-resolve.ts", "shared/src/shared-via-resolve.ts");
  writeTagged(".github/parent-dir-dep.ts", ".github/parent-dir-dep.ts");
  writeTagged(".github/scripts/parent-dir-dep.ts", "DECOY:.github/scripts/parent-dir-dep.ts");
  writeTagged(".github/scripts/sub/synth-dep.ts", ".github/scripts/sub/synth-dep.ts");
  writeTagged(
    ".github/scripts/sub/trailing-slash-dep.ts",
    ".github/scripts/sub/trailing-slash-dep.ts",
  );
  writeTagged("distinct-dir/distinct-root-dep.ts", "distinct-dir/distinct-root-dep.ts");
  writeTagged("packages/shared/src/forward-arrow.ts", "packages/shared/src/forward-arrow.ts");
  writeTagged(
    "packages/shared/src/switch-fallthrough.ts",
    "packages/shared/src/switch-fallthrough.ts",
  );
  writeTagged("packages/shared/src/loop-reassigned.ts", "packages/shared/src/loop-reassigned.ts");
  writeTagged(
    "packages/shared/src/destructure-default.ts",
    "packages/shared/src/destructure-default.ts",
  );
  writeTagged("packages/shared/src/param-default.ts", "packages/shared/src/param-default.ts");
  writeTagged("packages/shared/src/computed-key.ts", "packages/shared/src/computed-key.ts");
  writeTagged(
    "packages/shared/src/nested-join-resolve.ts",
    "packages/shared/src/nested-join-resolve.ts",
  );
  writeTagged("packages/shared/src/top-shadowed.ts", "packages/shared/src/top-shadowed.ts");
  writeTagged(".github/scripts/top-shadowed.ts", ".github/scripts/top-shadowed.ts");

  // ESM entry testing lexically scoped `const r = createRequire(...)` in two sibling functions,
  // forward-referenced arrow closures, switch-clause shared scope, loop reassignment, destructuring
  // and parameter defaults, computed property keys, and parameter shadowing.
  fs.writeFileSync(
    path.join(scriptsDir, "landing-turn.ts"),
    [
      'import { createRequire } from "node:module";',
      'import * as path from "node:path";',
      "export function fromContracts() {",
      '  const r = createRequire(new URL("../../contracts/src/index.ts", import.meta.url));',
      '  return r("./assistantCitations.ts").origin;',
      "}",
      "export function fromShared() {",
      '  const r = createRequire(new URL("../../shared/src/index.ts", import.meta.url));',
      '  return r("./assistantCitations.ts").origin;',
      "}",
      "export function forwardArrowClosure() {",
      '  const load = () => r("./forward-arrow.ts").origin;',
      '  const r = createRequire(new URL("../../packages/shared/src/base.ts", import.meta.url));',
      "  return load();",
      "}",
      "export function switchFallthrough(step: number) {",
      "  switch (step) {",
      "    case 1:",
      '      const r = createRequire(new URL("../../packages/shared/src/base.ts", import.meta.url));',
      "    case 2:",
      '      return r("./switch-fallthrough.ts").origin;',
      "    default:",
      '      return "";',
      "  }",
      "}",
      "export function loopReassigned() {",
      "  let r: NodeRequire;",
      '  let found = "";',
      "  for (let i = 0; i < 2; i += 1) {",
      '    r = createRequire(new URL("../../packages/shared/src/base.ts", import.meta.url));',
      '    found = r("./loop-reassigned.ts").origin;',
      "  }",
      "  return found;",
      "}",
      "export function destructuringAndComputedDefaults() {",
      "  const req = createRequire(import.meta.url);",
      '  const { policy = req("../../packages/shared/src/destructure-default.ts") } = {} as { policy?: { origin: string } };',
      '  const keyMod = { [req("../../packages/shared/src/computed-key.ts").origin]: true };',
      '  const withParamDefault = (mod = req("../../packages/shared/src/param-default.ts")) => mod.origin;',
      "  return [policy.origin, Object.keys(keyMod)[0]!, withParamDefault()];",
      "}",
      "export function nestedRelativeJoinResolve() {",
      '  const r = createRequire(path.resolve(import.meta.dirname, path.join("../../packages/shared/src", "base.ts")));',
      '  return r("./nested-join-resolve.ts").origin;',
      "}",
      "export function shadowed(r: (s: string) => string) {",
      '  return r("./nonexistent.ts");',
      "}",
      "export const testing = { checkoutsFolder: (dir: string) => dir, shellQuote: (s: string) => s };",
      "",
    ].join("\n"),
  );

  // CJS entry testing mixed inner/outer resolver bases, createRequire(__dirname), extensionless
  // synthetic filename, trailing separator, and relative path.resolve under a distinct root.
  fs.writeFileSync(
    path.join(scriptsDir, "bounded-git.cjs"),
    [
      'const path = require("node:path");',
      'const { createRequire } = require("node:module");',
      'const sharedReq = createRequire(path.join(__dirname, "../../shared/src/index.ts"));',
      "const parentReq = createRequire(__dirname);",
      'const synthReq = createRequire(path.join(__dirname, "sub", "synthetic-no-ext"));',
      'const trailingReq = createRequire(path.join(__dirname, "sub/"));',
      'const distinctReq = createRequire(path.resolve("distinct-dir", "base.ts"));',
      "module.exports = {",
      '  namedNested: () => sharedReq(require.resolve("./local-citations.ts")).origin,',
      '  directNested: () => createRequire(path.join(__dirname, "../../shared/src/index.ts"))(require.resolve("./direct-local.ts")).origin,',
      '  reverseNested: () => require(sharedReq.resolve("./shared-via-resolve.ts")).origin,',
      '  fromDirname: () => parentReq("./parent-dir-dep.ts").origin,',
      '  fromSynthetic: () => synthReq("./synth-dep.ts").origin,',
      '  fromTrailing: () => trailingReq("./trailing-slash-dep.ts").origin,',
      '  fromDistinctRoot: () => distinctReq("./distinct-root-dep.ts").origin,',
      "};",
      "",
    ].join("\n"),
  );
  // ESM entry testing top-level `const require = createRequire(...)` cleanly shadowing ambient CJS
  // `require` so a decoy sibling next to the entry script is never resolved.
  fs.writeFileSync(
    path.join(scriptsDir, "release-notes.ts"),
    [
      'import { createRequire } from "node:module";',
      'const require = createRequire(new URL("../../packages/shared/src/base.ts", import.meta.url));',
      'export const fromTopShadow = () => require("./top-shadowed.ts").origin;',
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(scriptsDir, "check-changed-receipt.cjs"), "module.exports = {};\n");

  // Ask pinned Node itself what each loader resolves to when running from fixtureRoot.
  const nodeProbe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import { createRequire } from "node:module";',
        'import * as esm from "./.github/scripts/landing-turn.ts";',
        'import * as notes from "./.github/scripts/release-notes.ts";',
        "const req = createRequire(import.meta.url);",
        'const cjs = req("./.github/scripts/bounded-git.cjs");',
        "const resolved = [",
        "  esm.fromContracts(),",
        "  esm.fromShared(),",
        "  esm.forwardArrowClosure(),",
        "  esm.switchFallthrough(1),",
        "  esm.loopReassigned(),",
        "  ...esm.destructuringAndComputedDefaults(),",
        "  esm.nestedRelativeJoinResolve(),",
        "  notes.fromTopShadow(),",
        "  cjs.namedNested(),",
        "  cjs.directNested(),",
        "  cjs.reverseNested(),",
        "  cjs.fromDirname(),",
        "  cjs.fromSynthetic(),",
        "  cjs.fromTrailing(),",
        "  cjs.fromDistinctRoot(),",
        "].sort();",
        "process.stdout.write(JSON.stringify(resolved));",
      ].join("\n"),
    ],
    { cwd: fixtureRoot, encoding: "utf8", env: cleanNodeEnv(homeDir) },
  );
  assert.equal(nodeProbe.status, 0, nodeProbe.stderr || nodeProbe.stdout);
  const nodeResolved = JSON.parse(nodeProbe.stdout);
  assert.deepEqual(nodeResolved, [
    ".github/parent-dir-dep.ts",
    ".github/scripts/direct-local.ts",
    ".github/scripts/local-citations.ts",
    ".github/scripts/sub/synth-dep.ts",
    ".github/scripts/sub/trailing-slash-dep.ts",
    "contracts/src/assistantCitations.ts",
    "distinct-dir/distinct-root-dep.ts",
    "packages/shared/src/computed-key.ts",
    "packages/shared/src/destructure-default.ts",
    "packages/shared/src/forward-arrow.ts",
    "packages/shared/src/loop-reassigned.ts",
    "packages/shared/src/nested-join-resolve.ts",
    "packages/shared/src/param-default.ts",
    "packages/shared/src/switch-fallthrough.ts",
    "packages/shared/src/top-shadowed.ts",
    "shared/src/assistantCitations.ts",
    "shared/src/shared-via-resolve.ts",
  ]);

  // Run discovery from this test's distinct cwd (repoRoot !== fixtureRoot) and compare directly
  // against pinned Node's resolved targets.
  assert.notEqual(path.resolve(process.cwd()), path.resolve(fixtureRoot));
  const production = discoverProductionScripts(fixtureRoot);
  const graph = discoverScriptGraph(production, fixtureRoot);
  const entryGraph = discoverScriptGraph(resolveLanderEntryScripts(fixtureRoot), fixtureRoot);
  assert.deepEqual(graph.cjsRequiredTsModules, nodeResolved);
  assert.deepEqual(entryGraph.cjsRequiredTsModules, nodeResolved);
  const decoys = [
    "shared/src/local-citations.ts",
    "shared/src/direct-local.ts",
    ".github/scripts/parent-dir-dep.ts",
    ".github/scripts/top-shadowed.ts",
  ];
  for (const decoy of decoys) {
    assert.ok(!graph.cjsRequiredTsModules.includes(decoy), `decoy ${decoy} must not be required`);
    assert.ok(!entryGraph.allFiles.includes(decoy), `decoy ${decoy} must not be in entry graph`);
  }

  // Also verify copyLanderScripts copies every Node-resolved dependency (and no decoys).
  const destRepo = path.join(fixtureRoot, "copied-repo");
  fs.mkdirSync(destRepo, { recursive: true });
  const copyRun = spawnSync(
    process.execPath,
    [
      "-e",
      [
        'const path = require("node:path");',
        "const kit = require(path.resolve(process.argv[1]));",
        "process.stdout.write(JSON.stringify(kit.copyLanderScripts(path.resolve(process.argv[2]))));",
      ].join(" "),
      path.join(scriptsDir, "landing-turn.repo.testkit.cjs"),
      destRepo,
    ],
    // Deliberately run with cwd = repoRoot (distinct from fixtureRoot) to verify root anchoring.
    { cwd: repoRoot, encoding: "utf8", env: cleanNodeEnv(homeDir) },
  );
  assert.equal(copyRun.status, 0, copyRun.stderr || copyRun.stdout);
  const copied = JSON.parse(copyRun.stdout);
  for (const target of nodeResolved) {
    assert.ok(copied.includes(target), `expected ${target} in copied list`);
    assert.ok(fs.existsSync(path.join(destRepo, target)), `missing copied file ${target}`);
  }
  for (const decoy of decoys) {
    assert.ok(!copied.includes(decoy), `decoy ${decoy} must not be copied`);
  }
});
