// @effect-diagnostics nodeBuiltinImport:off - scans the repository's Vite configs on disk.
import { loadConfigFromFile } from "vite-plus";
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

  // Browser projects run outside Node, where the setup file cannot work. A project named by its folder
  // is that package's own config.
  it("every package whose test script runs vitest explains its timeouts", async () => {
    const timeoutReport = NodePath.join(root, "packages/shared/src/testing/timeoutReport.ts");
    const manifests = NodeFS.globSync(
      "{evals,oxlint-plugin-t3code,scripts,apps/*,infra/*,packages/*}/package.json",
      { cwd: root },
    );
    const tested = manifests.flatMap((file) => {
      const { scripts } = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
      const script: string = scripts?.test ?? "";
      if (!/\bvp test run\b/.test(script)) return [];
      const [, config = "vite.config.ts"] = / --config (\S+)/.exec(script) ?? [];
      return [{ folder: NodePath.dirname(file), config }];
    });
    const unexplained = await Promise.all(
      tested.map(async ({ folder, config }) => {
        const loaded = await loadConfigFromFile(
          { command: "serve", mode: "test" },
          NodePath.join(root, folder, config),
        );
        const { projects, setupFiles = [], ...test } = loaded?.config.test ?? {};
        const all = await Promise.all(projects ?? [{ test: { ...test, setupFiles } }]);
        return all.flatMap((project) => {
          if (typeof project !== "object" || project.test?.browser?.enabled) return [];
          const inherited = "extends" in project && project.extends === true ? setupFiles : [];
          const files = [inherited, project.test?.setupFiles ?? []]
            .flat()
            .map((file) => NodePath.resolve(root, folder, file));
          return files.includes(timeoutReport) ? [] : [`${folder} ${project.test?.name ?? ""}`];
        });
      }),
    );
    expect(tested.length).toBeGreaterThan(30);
    expect(unexplained.flat()).toEqual([]);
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
