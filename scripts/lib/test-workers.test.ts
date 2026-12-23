// @effect-diagnostics nodeBuiltinImport:off - scans the repository's Vite configs on disk.
import { describe, expect, it } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { resolveTestMaxWorkers } from "./test-workers.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");

describe("resolveTestMaxWorkers", () => {
  it.each([
    [{}, 18, 2],
    [{}, 1, 1],
    [{ CI: "true" }, 4, 4],
    [{ T3CODE_TEST_MAX_WORKERS: "6" }, 18, 6],
    [{ CI: "true", T3CODE_TEST_MAX_WORKERS: "1" }, 4, 1],
    [{ T3CODE_TEST_MAX_WORKERS: "0" }, 18, 2],
    [{ T3CODE_TEST_MAX_WORKERS: "abc" }, 18, 2],
  ])("env %j on %i cores allows %i workers", (env, cores, expected) => {
    expect(resolveTestMaxWorkers(env, cores)).toBe(expected);
  });
});

describe("vitest configs", () => {
  // A config without `maxWorkers: TEST_MAX_WORKERS` lets vitest start one worker per core, and
  // concurrent worktree runs then multiply that past the machine.
  it("every tracked Vite config that defines tests caps its workers at the shared constant", () => {
    const tracked = NodeFS.globSync("{,apps/*/,packages/*/}vite.config.ts", { cwd: root });
    const uncapped = tracked.filter((file) => {
      const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      // The server config inherits the root config's test block, which carries the cap.
      const inheritsRoot = /import baseConfig from "\.\.\/\.\.\/vite\.config\.ts"/.test(source);
      const capped = inheritsRoot || /maxWorkers:\s*TEST_MAX_WORKERS\b/.test(source);
      return /\btest:\s*\{/.test(source) && !capped;
    });
    expect(tracked.length).toBeGreaterThan(4);
    expect(uncapped).toEqual([]);
  });

  // A project that loads providerEnv.ts but not gitEnv.ts lets its fixtures' git commands reach the
  // checkout whose hook started the run.
  it("every Vite config that clears the provider environment also clears git's", () => {
    const tracked = NodeFS.globSync("{,apps/*/,packages/*/}vite.config.ts", { cwd: root });
    const count = (source: string, pattern: RegExp) => source.match(pattern)?.length ?? 0;
    const unguarded = tracked.filter((file) => {
      const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      return (
        count(source, /testing\/providerEnv\.ts["']/g) !== count(source, /testing\/gitEnv\.ts["']/g)
      );
    });
    expect(tracked.length).toBeGreaterThan(4);
    expect(unguarded).toEqual([]);
  });

  // A config that lists its own setup files, or has no test settings, leaves timeouts unexplained.
  // Browser projects run outside Node, where the setup file cannot work.
  it("every package whose test script runs vitest explains its timeouts", () => {
    const manifests = NodeFS.globSync(
      "{evals,oxlint-plugin-t3code,scripts,apps/*,infra/*,packages/*}/package.json",
      { cwd: root },
    );
    const testScript = (file: string): string =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8")).scripts?.test ?? "";
    const tested = manifests.filter((file) => /\bvp test run\b/.test(testScript(file)));
    const unexplained = tested.filter((file) => {
      if (/ --config (?:\.\.\/)+vite\.config\.ts\b/.test(testScript(file))) return false;
      const config = NodePath.join(root, NodePath.dirname(file), "vite.config.ts");
      const source = NodeFS.readFileSync(config, "utf8");
      const count = (pattern: RegExp) => source.match(pattern)?.length ?? 0;
      return (
        !/\bbaseConfig\.test\b/.test(source) &&
        (count(/testing\/timeoutReport\.ts["']/g) === 0 ||
          count(/testing\/timeoutReport\.ts["']/g) !== count(/testing\/providerEnv\.ts["']/g))
      );
    });
    expect(tested.length).toBeGreaterThan(30);
    expect(unexplained).toEqual([]);
  });

  // Without a config beside it, `vp test run <file>` from the package folder uses Vitest's defaults
  // (5 s timeouts, real timers), so a test passes or fails depending on how it was started.
  it("every package whose test script runs vitest has a Vite config beside it", () => {
    const manifests = NodeFS.globSync("{scripts,packages/*}/package.json", { cwd: root });
    const unconfigured = manifests.filter((file) => {
      const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
      const runsVitest = /\bvp test run\b/.test(manifest.scripts?.test ?? "");
      return (
        runsVitest &&
        !NodeFS.existsSync(NodePath.join(root, NodePath.dirname(file), "vite.config.ts"))
      );
    });
    expect(unconfigured).toEqual([]);
  });
});
