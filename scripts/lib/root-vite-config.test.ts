// @effect-diagnostics nodeBuiltinImport:off - copies the root Vite config's files into a folder of its own.
import { loadConfigFromFile } from "vite-plus";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const root = NodePath.resolve(import.meta.dirname, "../..");
const folders: Array<string> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const LOAD_CONFIG = `
import { loadConfigFromFile } from "vite-plus";
const env = { command: "serve", mode: "test" };
const loaded = await loadConfigFromFile(env, "vite.config.ts", process.cwd(), "silent");
console.log(typeof loaded?.config.test);
`;

/**
 * Prints the type of the config's `test`. pnpm's `vp` shim sets NODE_PATH to a folder with every
 * workspace package, and Node reads that only at its start, so this takes a process without it.
 */
const loadConfigIn = async (folder: string) => {
  const { stdout } = await execFile(
    process.execPath,
    ["--input-type=module", "--eval", LOAD_CONFIG],
    { cwd: folder, env: { ...process.env, NODE_PATH: undefined }, timeout: 60_000 },
  );
  return stdout.trim();
};

const makeConfigFolder = () => {
  const temp = NodeFS.realpathSync(NodeOS.tmpdir());
  const folder = NodeFS.mkdtempSync(NodePath.join(temp, "t3-root-config-"));
  folders.push(folder);
  return folder;
};

/** The root config and the files it loads, in a folder that links only the root manifest's packages. */
const copyWithRootPackages = async () => {
  const folder = makeConfigFolder();
  const loaded = await loadConfigFromFile(
    { command: "serve", mode: "test" },
    NodePath.join(root, "vite.config.ts"),
    root,
    "silent",
  );
  const files = loaded?.dependencies ?? [];
  for (const file of ["package.json", ...files]) {
    const source = NodePath.resolve(root, file);
    NodeFS.cpSync(source, NodePath.join(folder, NodePath.relative(root, source)));
  }
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"));
  for (const name of Object.keys(manifest.devDependencies)) {
    const link = NodePath.join(folder, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
    const installed = NodeFS.realpathSync(NodePath.join(root, "node_modules", name));
    NodeFS.symlinkSync(installed, link, "junction");
  }
  return folder;
};

// @test-input ../../patches/@voidzero-dev__vite-plus-core@*.patch
// @test-input ../../pnpm-workspace.yaml
it("reuses Node's compile cache across Vite+ processes and re-evaluates config on reload", async () => {
  const folder = makeConfigFolder();
  const cache = NodePath.join(folder, "cache");
  const config = NodePath.join(folder, "vite.config.mts");
  NodeFS.mkdirSync(cache);
  NodeFS.mkdirSync(NodePath.join(folder, "node_modules"));
  NodeFS.writeFileSync(
    NodePath.join(folder, "helper.cjs"),
    'module.exports = require("node:path").basename("dir/config");',
  );
  NodeFS.writeFileSync(
    config,
    'import name from "./helper.cjs"; export default { base: name + process.env.CONFIG_SUFFIX };',
  );
  const load = async (...suffixes: string[]) => {
    const script = `
      import { loadConfigFromFile } from "vite-plus";
      for (const suffix of process.argv.slice(2)) {
        process.env.CONFIG_SUFFIX = suffix;
        const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, process.argv[1]);
        console.log(loaded.config.base);
      }
    `;
    const { stdout } = await execFile(
      process.execPath,
      ["--input-type=module", "--eval", script, config, ...suffixes],
      {
        cwd: root,
        env: { ...process.env, NODE_COMPILE_CACHE: cache, NODE_DISABLE_COMPILE_CACHE: undefined },
        timeout: 60_000,
      },
    );
    return stdout.trim().split(/\r?\n/);
  };
  const entries = () =>
    NodeFS.readdirSync(cache, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => NodePath.relative(cache, NodePath.join(entry.parentPath, entry.name)))
      .sort();

  expect(await load("1")).toEqual(["config1"]);
  const first = entries();
  expect(first.length).toBeGreaterThan(0);
  expect(await load("2")).toEqual(["config2"]);
  expect(entries()).toEqual(first);
  expect(await load("3", "4")).toEqual(["config3", "config4"]);
  expect(entries()).toEqual(first);
  NodeFS.writeFileSync(
    NodePath.join(folder, "helper.cjs"),
    'module.exports = require("node:path").basename("dir/edited");',
  );
  expect(await Promise.allSettled([load("5"), load("6")])).toEqual([
    { status: "fulfilled", value: ["edited5"] },
    { status: "fulfilled", value: ["edited6"] },
  ]);
});

// Every `vp` command loads the root config, also after `vp install --filter <package>`, which links no
// workspace package for it. Loading it that way covers every way to name a package.
describe("the root Vite config after a filtered install", () => {
  it("loads, because it and its files import workspace code by path", async () => {
    expect(await loadConfigIn(await copyWithRootPackages())).toBe("object");
  });

  it.each([
    'export * as policy from "@t3tools/shared/machineCheckPolicy";',
    'import.meta.resolve("@t3tools/shared/machineCheckPolicy");',
    'import * as M from "node:module";\nM.createRequire(import.meta.url)("@t3tools/" + "shared/machineCheckPolicy");',
  ])("does not load when a file it loads has %s", async (line) => {
    const folder = await copyWithRootPackages();
    NodeFS.appendFileSync(NodePath.join(folder, "scripts/lib/test-workers.ts"), `\n${line}\n`);
    const shimPackages = NodePath.join(folder, "shim-packages");
    NodeFS.mkdirSync(NodePath.join(shimPackages, "@t3tools"), { recursive: true });
    NodeFS.symlinkSync(
      NodePath.join(root, "packages/shared"),
      NodePath.join(shimPackages, "@t3tools/shared"),
      "junction",
    );
    vi.stubEnv("NODE_PATH", shimPackages);
    await expect(loadConfigIn(folder)).rejects.toThrow(
      /Cannot find (?:module|package) '@t3tools\/shared/,
    );
  });
});
