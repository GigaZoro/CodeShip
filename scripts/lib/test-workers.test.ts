// @effect-diagnostics nodeBuiltinImport:off - scans the repository's Vite configs on disk.
import { loadConfigFromFile, mergeConfig, type ViteUserConfig } from "vite-plus";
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

const timeoutReport = NodePath.join(root, "packages/shared/src/testing/timeoutReport.ts");
const waitLimit = NodePath.join(root, "packages/shared/src/testing/waitLimit.ts");

/** The config a test script names, "" for one named in a way this cannot read. */
const configOf = (script: string) => {
  const option = / (?:--config|-c)(?:(?:=| +)(\S+)|(?=[=\s]|$))/.exec(script);
  return option ? (option[1] ?? "") : "vite.config.ts";
};

/** The projects `config` runs: itself when it names none, and one that extends it merged with it. */
const projectsOf = async (config: ViteUserConfig) => {
  const { projects, ...test } = config.test ?? {};
  const own: ViteUserConfig = { ...config, test };
  const all = await Promise.all(projects ?? [own]);
  return all.map((project) => {
    if (typeof project !== "object" || !("extends" in project) || project.extends !== true)
      return project;
    const merged: ViteUserConfig = mergeConfig(own, project);
    return merged;
  });
};

/**
 * The projects of `folder`'s tests that do not list `setupFile`, and those this cannot read. A project
 * named by one of `packages` is checked with that package's own config. Browser projects run outside
 * Node, where the timeout report cannot work.
 */
const projectsWithout = async (
  setupFile: string,
  folder: string,
  config: ViteUserConfig,
  packages: ReadonlyArray<string>,
) =>
  (await projectsOf(config)).flatMap((project) => {
    if (typeof project === "string" && packages.includes(project)) return [];
    if (typeof project !== "object") return [`${folder}: cannot read the project ${project}`];
    if (setupFile === timeoutReport && project.test?.browser?.enabled) return [];
    const files = [project.test?.setupFiles ?? []]
      .flat()
      .map((file) => NodePath.resolve(root, folder, file));
    return files.includes(setupFile) ? [] : [`${folder} ${project.test?.name ?? ""}`.trim()];
  });

/** The browser projects of `folder`'s tests, and whether each one's bundler names that folder. */
const browserProjects = async (folder: string, config: ViteUserConfig) =>
  (await projectsOf(config)).flatMap((project) =>
    typeof project === "object" && project.test?.browser?.enabled
      ? [
          {
            project: `${folder} ${project.test.name ?? ""}`.trim(),
            bundlesFromFolder:
              project.optimizeDeps?.rolldownOptions?.cwd === NodePath.join(root, folder),
          },
        ]
      : [],
  );

/** The Vite config of every package whose test script runs Vitest. */
const loadTestedConfigs = () => {
  const manifests = NodeFS.globSync(
    "{evals,oxlint-plugin-t3code,scripts,apps/*,infra/*,packages/*}/package.json",
    { cwd: root },
  );
  const tested = manifests.flatMap((file) => {
    const { scripts } = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
    const script: string = scripts?.test ?? "";
    if (!/\bvp test run\b/.test(script)) return [];
    // Vitest projects are named with "/", which a glob does not return on Windows.
    const folder = NodePath.dirname(file).split(NodePath.sep).join("/");
    return [{ folder, config: configOf(script) }];
  });
  return Promise.all(
    tested.map(async ({ folder, config }) => {
      const file = NodePath.join(root, folder, config);
      const found = await loadConfigFromFile({ command: "serve", mode: "test" }, file);
      return { folder, config: found?.config ?? {} };
    }),
  );
};

let loadedConfigs: ReturnType<typeof loadTestedConfigs> | undefined;
const testedConfigs = () => (loadedConfigs ??= loadTestedConfigs());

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

  it.each([
    ["vp test run", "vite.config.ts"],
    ["vp test run --config ../vite.config.ts --dir .", "../vite.config.ts"],
    ["vp test run --config=../vite.config.ts", "../vite.config.ts"],
    ["vp test run -c ../vite.config.ts", "../vite.config.ts"],
    ["vp test run --dir . -c", ""],
    ["vp test run --config= --dir .", ""],
  ])("reads the config of %j as %j", (script, config) => {
    expect(configOf(script)).toBe(config);
  });

  it.each([
    ["a path", "test/vite.config.ts"],
    ["a glob", "apps/*"],
    ["a function", () => ({ test: { setupFiles: [timeoutReport] } })],
  ])("reports a project given as %s, which it cannot read", async (_kind, project) => {
    const projects = ["apps/web", project, { test: { setupFiles: [timeoutReport] } }];
    expect(
      await projectsWithout(timeoutReport, "apps/desktop", { test: { projects } }, ["apps/web"]),
    ).toEqual([`apps/desktop: cannot read the project ${project}`]);
  });

  it("every package whose test script runs vitest explains its timeouts and shares one wait limit", async () => {
    const tested = await testedConfigs();
    const packages = tested.map(({ folder }) => folder);
    const missing = async (setupFile: string) => {
      const checks = tested.map(({ folder, config }) =>
        projectsWithout(setupFile, folder, config, packages),
      );
      return (await Promise.all(checks)).flat();
    };
    expect(tested.length).toBeGreaterThan(30);
    expect(await missing(timeoutReport)).toEqual([]);
    // client-runtime's tests end after Vitest's 5 s, which would hide what a longer wait saw last.
    // It leaves this list with AB#20921, which gives those tests more time.
    expect(await missing(waitLimit)).toEqual(["packages/client-runtime"]);
  });

  const browser = { name: "browser", browser: { enabled: true } };
  const fromWeb = { rolldownOptions: { cwd: NodePath.join(root, "apps/web") } };
  it.each<[string, ViteUserConfig]>([
    ["standalone", { test: browser }],
    ["listed", { test: { projects: [{ test: browser }] } }],
    ["promised", { test: { projects: [Promise.resolve({ test: browser })] } }],
    [
      "listed beside a setting it does not extend",
      { optimizeDeps: fromWeb, test: { projects: [{ test: browser }] } },
    ],
  ])(
    "reports a browser project given as %s whose bundler names no folder",
    async (_kind, config) => {
      expect(await browserProjects("apps/web", config)).toEqual([
        { project: "apps/web browser", bundlesFromFolder: false },
      ]);
    },
  );

  it.each<[string, ViteUserConfig]>([
    ["itself", { optimizeDeps: fromWeb, test: browser }],
    [
      "the config it extends",
      { optimizeDeps: fromWeb, test: { projects: [{ extends: true, test: browser }] } },
    ],
  ])("accepts a browser project whose bundler gets its folder from %s", async (_kind, config) => {
    expect(await browserProjects("apps/web", config)).toEqual([
      { project: "apps/web browser", bundlesFromFolder: true },
    ]);
  });

  // Rolldown names files after their content, which holds paths relative to `cwd`: by default the folder the
  // run started in. A root run would then replace the bundle a package run is using with other file names.
  it("every browser project bundles its packages the same from any folder", async () => {
    const checks = (await testedConfigs()).map(({ folder, config }) =>
      browserProjects(folder, config),
    );
    const browsers = (await Promise.all(checks)).flat();
    expect(browsers.length).toBeGreaterThan(1);
    expect(browsers.filter(({ bundlesFromFolder }) => !bundlesFromFolder)).toEqual([]);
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
