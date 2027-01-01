// @effect-diagnostics nodeBuiltinImport:off - scans the repository's Vite configs on disk.
// @test-input ../../vite.config.ts
// @test-input ../../{apps,packages}/*/vite.config.ts
// @test-input ../../packages/shared/src/testing/*.ts
// @test-input ../../packages/shared/src/{HostProcess,i18n,processDeadline,windowsSystem}.ts
// @test-input ../../apps/server/src/cloud/serviceProtocol.ts
// @test-input ../../apps/server/src/testUtils/*.ts
import { parseSync } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import { describe, expect, it, vi } from "vite-plus/test";
import { resolveConfig } from "vite-plus/test/node";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { readWorkspace } from "../../.github/scripts/ci-changes.cjs";
import { importResolver } from "./import-targets.ts";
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

/** Every project a config runs, as Vitest itself resolves it, so with the settings it inherits. */
const projectsOf = async (...config: Parameters<typeof resolveConfig>) => {
  const { test } = await resolveConfig(...config);
  return (test?.resolvedProjects ?? []).map(({ projectConfig, viteConfig }) => {
    const folder = NodePath.resolve(projectConfig.root);
    const bundler = viteConfig.optimizeDeps.rolldownOptions;
    return {
      name: `${NodePath.relative(root, folder).split(NodePath.sep).join("/")} ${projectConfig.name}`.trim(),
      browser: projectConfig.browser.enabled,
      setupFiles: projectConfig.setupFiles.map((file) => NodePath.resolve(file)),
      bundlesFromFolder: bundler?.cwd !== undefined && NodePath.resolve(bundler.cwd) === folder,
    };
  });
};

/** The projects of every package whose test script runs Vitest. */
const loadTestedProjects = () => {
  const manifests = NodeFS.globSync(
    "{evals,oxlint-plugin-t3code,scripts,apps/*,infra/*,packages/*}/package.json",
    { cwd: root },
  );
  const tested = manifests.flatMap((file) => {
    const { scripts } = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
    const script: string = scripts?.test ?? "";
    if (!/\bvp test run\b/.test(script)) return [];
    return [{ folder: NodePath.join(root, NodePath.dirname(file)), config: configOf(script) }];
  });
  // The root config also lists every package's projects when a run starts at the repository root. A
  // package's tests start in its own folder; any folder but the root reads the same.
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(import.meta.dirname);
  return Promise.all(
    tested.map(({ folder, config }) =>
      projectsOf({ root: folder, config: NodePath.join(folder, config), watch: false }),
    ),
  ).finally(() => cwd.mockRestore());
};

let loadedProjects: ReturnType<typeof loadTestedProjects> | undefined;
const testedProjects = () => (loadedProjects ??= loadTestedProjects());

/** Every repository file these files load when they are imported, themselves included. */
const loadedBy = (entries: ReadonlyArray<string>) => {
  const sources = NodeFS.globSync("{apps,packages}/*/{src,test}/**/*.{ts,tsx}", { cwd: root });
  const packages = readWorkspace();
  const { resolvePath, resolvePackage } = importResolver({
    files: new Set(sources.map((file) => file.replaceAll(NodePath.sep, "/"))),
    packages,
  });
  const loaded = new Set(entries);
  for (const file of loaded) {
    const { module } = parseSync(file, NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
    const specifiers = [
      ...module.staticImports
        .filter(({ entries }) => entries.length === 0 || entries.some(({ isType }) => !isType))
        .map(({ moduleRequest }) => moduleRequest.value),
      ...module.staticExports
        .flatMap(({ entries }) => entries)
        .flatMap(({ isType, moduleRequest }) =>
          isType || !moduleRequest ? [] : moduleRequest.value,
        ),
    ];
    for (const specifier of specifiers) {
      const relative = specifier.startsWith(".");
      const [target] = relative
        ? resolvePath(NodePath.posix.join(NodePath.posix.dirname(file), specifier))
        : resolvePackage(specifier);
      if (target !== undefined) loaded.add(target);
      else if (relative || packages.some(({ name }) => `${specifier}/`.startsWith(`${name}/`))) {
        throw new Error(`${file} imports ${specifier}, which this test cannot find.`);
      }
    }
  }
  return loaded;
};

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

  it("every package whose test script runs vitest explains its timeouts and shares one wait limit", async () => {
    const packages = await testedProjects();
    const projects = packages.flat();
    const missing = (setupFile: string) =>
      projects.filter(({ setupFiles }) => !setupFiles.includes(setupFile));
    expect(packages.length).toBeGreaterThan(30);
    expect(packages.filter((each) => each.length === 0)).toEqual([]);
    // Browser projects run outside Node, where the timeout report cannot work.
    expect(missing(timeoutReport).filter(({ browser }) => !browser)).toEqual([]);
    // client-runtime's tests end after Vitest's 5 s, which would hide what a longer wait saw last.
    // It leaves this list with AB#20921, which gives those tests more time.
    expect(missing(waitLimit).map(({ name }) => name)).toEqual(["packages/client-runtime"]);
  });

  // Vitest cannot replace what a module imports once a setup file has loaded that module, so a test's mock of
  // it silently does nothing. Add a file here only if no test needs to mock what it imports.
  it("the setup files of tests in Node load only files that no test needs to mock", async () => {
    const setupFiles = (await testedProjects())
      .flat()
      .filter(({ browser }) => !browser)
      .flatMap((project) => project.setupFiles);
    const entries = setupFiles.map((file) =>
      NodePath.relative(root, file).replaceAll(NodePath.sep, "/"),
    );
    expect([...loadedBy(entries)].sort()).toEqual([
      "apps/server/src/cloud/serviceProtocol.ts",
      "apps/server/src/testUtils/fileWatches.ts",
      "apps/server/src/testUtils/localNetworkOnly.ts",
      "apps/server/src/testUtils/machineSeats.ts",
      "apps/server/src/testUtils/serverTestEnv.setup.ts",
      "packages/shared/src/HostProcess.ts",
      "packages/shared/src/i18n.ts",
      "packages/shared/src/processDeadline.ts",
      "packages/shared/src/testing/gitEnv.ts",
      "packages/shared/src/testing/gitRepositoryEnv.ts",
      "packages/shared/src/testing/locale.ts",
      "packages/shared/src/testing/longTempDir.ts",
      "packages/shared/src/testing/providerEnv.ts",
      "packages/shared/src/testing/timeoutReport.ts",
      "packages/shared/src/testing/waitLimit.ts",
      "packages/shared/src/testing/waitLimitMs.ts",
      "packages/shared/src/windowsSystem.ts",
    ]);
  });

  it("reads each project with the settings Vitest gives it", async () => {
    const named = (name: string) => ({
      test: {
        name,
        browser: {
          enabled: true,
          provider: playwright(),
          instances: [{ browser: "chromium" as const }],
        },
      },
    });
    const projects = await projectsOf(
      { root, config: false, watch: false },
      {
        optimizeDeps: { rolldownOptions: { cwd: root } },
        test: {
          setupFiles: [waitLimit],
          projects: [
            named("listed"),
            { ...named("extending"), extends: true },
            { ...named("separate"), extends: false },
            Promise.resolve(named("promised")),
            () => named("computed"),
          ],
        },
      },
    );
    const separate = ["separate", "separate (chromium)"];
    const names = (found: typeof projects) => found.map(({ name }) => name);
    expect(projects.filter(({ browser }) => browser)).toHaveLength(10);
    expect(names(projects.filter(({ setupFiles }) => !setupFiles.includes(waitLimit)))).toEqual(
      separate,
    );
    expect(names(projects.filter(({ bundlesFromFolder }) => !bundlesFromFolder))).toEqual(separate);
  });

  // Rolldown names files after their content, which holds paths relative to `cwd`: by default the folder the
  // run started in. A root run would then replace the bundle a package run is using with other file names.
  it("every browser project bundles its packages the same from any folder", async () => {
    const browsers = (await testedProjects()).flat().filter(({ browser }) => browser);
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
