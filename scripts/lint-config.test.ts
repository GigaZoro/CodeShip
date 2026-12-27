// @effect-diagnostics nodeBuiltinImport:off - Exercise the installed lint CLI from both working directories.
// @test-input ../vite.config.ts
// @test-input ../apps/server/vite.config.ts
// @test-input ../apps/server/src/ws.ts
// @test-input ../apps/server/src/orchestration-v2/AccountRouting.ts
// @test-input ../apps/server/src/persistence/Migrations/055_OrchestrationV2.ts
// @test-input ../oxlint-plugin-t3code/**/*.ts
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { localVitePlusCommand } from "./check-changed-command.ts";

const root = NodePath.resolve(import.meta.dirname, "..");

it.each([".", "apps/server"])(
  "applies the workspace plugin and path overrides from %s",
  (directory) => {
    using folder = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "lint-config-"));
    const probes = NodeFS.realpathSync(folder.path);
    const source = NodePath.join(probes, "probe.ts");
    NodeFS.writeFileSync(source, "export const probe = process.platform;\n");
    const accountOrder = NodePath.join(probes, "accountOrder.ts");
    NodeFS.writeFileSync(
      accountOrder,
      'export { accountStanding } from "@t3tools/shared/usageLimits";\n',
    );
    // An order can also be built from the ranking facts alone, without a ranking function.
    const standingOrder = NodePath.join(probes, "standingOrder.ts");
    NodeFS.writeFileSync(
      standingOrder,
      [
        'import type { AccountTier } from "@t3tools/shared/usageLimits";',
        "export const signedInFirst = (accounts: ReadonlyArray<{ standing: AccountTier }>) =>",
        "  accounts.toSorted(",
        "    (a, b) => Number(a.standing.signInNeeded) - Number(b.standing.signInNeeded),",
        "  );",
        "",
      ].join("\n"),
    );
    // Only the probes should fail. The other files need root-relative rule exceptions.
    const [command, args] = localVitePlusCommand([
      "lint",
      "--format=json",
      source,
      accountOrder,
      standingOrder,
      NodePath.join(root, "apps/server/src/ws.ts"),
      NodePath.join(root, "apps/server/src/orchestration-v2/AccountRouting.ts"),
      NodePath.join(root, "apps/server/src/persistence/Migrations/055_OrchestrationV2.ts"),
    ]);
    const result = NodeChildProcess.spawnSync(command, args, {
      cwd: NodePath.join(root, directory),
      encoding: "utf8",
      timeout: 45_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout, result.stderr).toContain("no-global-process-runtime");
    const report: { diagnostics: ReadonlyArray<{ code: string; filename: string }> } = JSON.parse(
      result.stdout,
    );
    // The linter reports files in the order its threads finish them.
    expect(
      report.diagnostics
        .map(({ code, filename }) => `${code} ${NodePath.basename(filename)}`)
        .toSorted(),
    ).toEqual([
      "eslint(no-restricted-imports) accountOrder.ts",
      "eslint(no-restricted-imports) standingOrder.ts",
      "t3code(no-global-process-runtime) probe.ts",
    ]);
  },
);

it("runs the scripts tests in CI when the local lint plugin changes", () => {
  const { outputs } = decide(["oxlint-plugin-t3code/index.ts"], readWorkspace(), false);
  expect(outputs.test_packages.split(" ")).toContain("@t3tools/scripts");
});
