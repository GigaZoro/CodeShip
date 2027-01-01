const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { decide, hasManifestTestScript, readWorkspace } = require("./ci-changes.cjs");

test("ci-changes selects only workspace packages with non-empty string scripts.test", (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-ci-changes-manifest-"));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

  const writePackage = (dir, manifest) => {
    const fullDir = path.join(fixtureRoot, dir);
    fs.mkdirSync(fullDir, { recursive: true });
    fs.writeFileSync(path.join(fullDir, "package.json"), JSON.stringify(manifest));
  };

  fs.writeFileSync(path.join(fixtureRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");

  const invalidCases = [
    ["packages/whitespace-test", { name: "@test/whitespace", scripts: { test: "   \t\n " } }],
    ["packages/empty-test", { name: "@test/empty", scripts: { test: "" } }],
    ["packages/number-test", { name: "@test/number", scripts: { test: 123 } }],
    ["packages/array-test", { name: "@test/array", scripts: { test: ["vp test run"] } }],
    ["packages/object-test", { name: "@test/object", scripts: { test: { cmd: "vp test" } } }],
    ["packages/bool-test", { name: "@test/bool", scripts: { test: true } }],
    [
      "packages/outside-scripts",
      {
        name: "@test/outside-scripts",
        description: 'Mentions "test": "vp test run" outside scripts',
        test: "vp test run",
        dependencies: { test: "1.0.0" },
        scripts: { build: 'echo "test": ok' },
      },
    ],
  ];
  for (const [dir, manifest] of invalidCases) {
    assert.equal(hasManifestTestScript(manifest), false, dir);
    writePackage(dir, manifest);
  }

  const validManifest = { name: "@test/valid", scripts: { test: "vp test run" } };
  assert.equal(hasManifestTestScript(validManifest), true);
  writePackage("packages/valid-test", validManifest);

  const packages = readWorkspace(fixtureRoot);
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));

  for (const [dir, manifest] of invalidCases) {
    assert.equal(byName.get(manifest.name)?.hasTest, false, manifest.name);
    const decision = decide([`${dir}/src/index.ts`], packages, false);
    assert.equal(decision.outputs.test, false, manifest.name);
    assert.equal(decision.outputs.test_packages, "", manifest.name);
  }

  assert.equal(byName.get("@test/valid")?.hasTest, true);
  const validDecision = decide(["packages/valid-test/src/index.ts"], packages, false);
  assert.equal(validDecision.outputs.test, true);
  assert.equal(validDecision.outputs.test_packages, "@test/valid");
});

test("ci-changes names the packages that own a changed file, with the ones that read them only in tests", () => {
  const pkg = (name, dir, deps = []) => ({ name, dir, deps, hasTest: true, exports: undefined });
  const packages = [
    pkg("@t3tools/contracts", "packages/contracts"),
    pkg("t3", "apps/server", ["@t3tools/contracts"]),
    pkg("@t3tools/web", "apps/web", ["@t3tools/contracts"]),
    pkg("@t3tools/evals", "evals"),
    pkg("@t3tools/scripts", "scripts"),
  ];
  const direct = (...files) => decide(files, packages, false).direct;

  assert.deepEqual(direct("apps/server/src/bin.ts"), ["@t3tools/evals", "@t3tools/scripts", "t3"]);
  // Dependents are affected but own nothing here.
  const contracts = decide(["packages/contracts/src/index.ts"], packages, false);
  assert.deepEqual(contracts.direct, ["@t3tools/contracts"]);
  assert.ok(contracts.affected.includes("t3"));
  // A file that affects everything names no owner of its own.
  assert.deepEqual(direct("pnpm-lock.yaml", "scripts/a.ts"), ["@t3tools/scripts"]);
  assert.deepEqual(decide(null, packages, false).direct, []);
});
