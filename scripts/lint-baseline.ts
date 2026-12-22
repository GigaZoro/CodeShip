#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A synchronous maintainer script over oxlint's output.
// Rewrites a ratchet rule's oxlint-plugin-t3code/rules/<rule>.baseline.json: how many findings of
// the rule each file still has. Run it after fixing findings, or after an upstream sync brings new ones:
//   node scripts/lint-baseline.ts require-toast-source
//   node scripts/lint-baseline.ts no-provider-driver-branching
//   node scripts/lint-baseline.ts no-wall-clock-duration
//   node scripts/lint-baseline.ts no-sync-disk-io-in-server
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Where each ratchet rule runs. Keep these in step with the rule's overrides in vite.config.ts. */
const RATCHETS: Record<string, { paths: string[]; ignorePatterns: string[] }> = {
  "require-toast-source": {
    paths: ["apps/web/src"],
    ignorePatterns: ["**/*.test.ts", "**/*.test.tsx", "**/test/**"],
  },
  "no-provider-driver-branching": {
    // The rule itself skips provider code and tests (PROVIDER_CODE_PATH).
    paths: ["apps", "packages"],
    ignorePatterns: ["**/node_modules/**", "**/dist/**", "apps/marketing/**"],
  },
  "no-wall-clock-duration": {
    // The rule runs on the whole repository and skips tests itself (TEST_PATH); these mirror lint.ignorePatterns.
    paths: ["."],
    ignorePatterns: [
      ".repos/**",
      "infra/task-cache/vendor/**",
      "**/routeTree.gen.ts",
      "**/*.graphql.ts",
      "packages/source-control-github/schema/**",
      "apps/server/schema/**",
      "apps/mobile/android/**",
      "apps/mobile/ios/**",
    ],
  },
  "no-sync-disk-io-in-server": {
    paths: ["apps/server/src", "packages"],
    ignorePatterns: [
      "**/node_modules/**",
      "**/dist/**",
      "packages/*/{scripts,test}/**",
      "packages/provider-testing/**",
      "apps/server/src/cli/**",
      "**/*.{test,spec,testkit}.{ts,tsx}",
      "**/{test,tests,testkit,testing,testUtils,testFixtures,fixtures}/**",
      "**/*TestHarness.ts",
    ],
  },
};

const RULE = process.argv[2] ?? "";
const ratchet = Object.hasOwn(RATCHETS, RULE) ? RATCHETS[RULE] : undefined;
if (ratchet === undefined) {
  console.error(`Usage: node scripts/lint-baseline.ts <${Object.keys(RATCHETS).join(" | ")}>`);
  process.exit(2);
}

const ROOT = NodePath.resolve(import.meta.dirname, "..");
const BASELINE = NodePath.join(ROOT, `oxlint-plugin-t3code/rules/${RULE}.baseline.json`);

const requireFromRoot = NodeModule.createRequire(NodePath.join(ROOT, "package.json"));
const oxlintPackage = NodeModule.createRequire(
  requireFromRoot.resolve("vite-plus/package.json"),
).resolve("oxlint/package.json");
const oxlintBin = NodePath.join(NodePath.dirname(oxlintPackage), "bin", "oxlint");

const configDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lint-baseline-"));
try {
  const configPath = NodePath.join(configDir, "oxlintrc.json");
  NodeFS.writeFileSync(
    configPath,
    JSON.stringify({
      jsPlugins: [
        { name: "t3code", specifier: NodePath.join(ROOT, "oxlint-plugin-t3code/index.ts") },
      ],
      rules: { [`t3code/${RULE}`]: ["error", { grandfathered: {} }] },
    }),
  );
  // A config's ignorePatterns resolve from the config's folder, a temp folder here; the flag's resolve from cwd.
  const ignores = ratchet.ignorePatterns.flatMap((pattern) => ["--ignore-pattern", pattern]);
  const run = NodeChildProcess.spawnSync(
    process.execPath,
    [oxlintBin, "--config", configPath, "-f", "json", ...ignores, ...ratchet.paths],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  // oxlint exits 1 when it reports anything, which is the point here.
  if (run.status !== 0 && run.status !== 1) {
    throw new Error(`oxlint exited with ${run.status}: ${run.stderr}`);
  }
  const parsed = JSON.parse(run.stdout) as {
    diagnostics: ReadonlyArray<{ code?: string; filename: string }>;
  };
  const counts = new Map<string, number>();
  for (const diagnostic of parsed.diagnostics) {
    if (!diagnostic.code?.includes(RULE)) continue;
    const file = diagnostic.filename.replaceAll("\\", "/");
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  const sorted = Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
  NodeFS.writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  console.log(`${RULE}: ${counts.size} files, ${total} findings`);
} finally {
  NodeFS.rmSync(configDir, { recursive: true, force: true });
}
