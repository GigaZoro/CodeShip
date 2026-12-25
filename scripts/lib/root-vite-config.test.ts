// @effect-diagnostics nodeBuiltinImport:off - copies the root Vite config's files into a folder of its own.
import { loadConfigFromFile } from "vite-plus";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dirname, "../..");
const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const loadRootConfig = (folder: string) =>
  loadConfigFromFile(
    { command: "serve", mode: "test" },
    NodePath.join(folder, "vite.config.ts"),
    folder,
    "silent",
  );

/** The root config and the files it loads, in a folder that links only the root manifest's packages. */
const copyWithRootPackages = async () => {
  const temp = NodeFS.realpathSync(NodeOS.tmpdir());
  const folder = NodeFS.mkdtempSync(NodePath.join(temp, "t3-root-config-"));
  folders.push(folder);
  const files = (await loadRootConfig(root))?.dependencies ?? [];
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

// Every `vp` command loads the root config, also after `vp install --filter <package>`, which links no
// workspace package for it. Loading it that way covers every way to name a package.
describe("the root Vite config after a filtered install", () => {
  it("loads, because it and its files import workspace code by path", async () => {
    const loaded = await loadRootConfig(await copyWithRootPackages());
    expect(loaded?.config.test).toBeDefined();
  });

  it.each([
    'export * as policy from "@t3tools/shared/machineCheckPolicy";',
    'import.meta.resolve("@t3tools/shared/machineCheckPolicy");',
    'import * as M from "node:module";\nM.createRequire(import.meta.url)("@t3tools/" + "shared/machineCheckPolicy");',
  ])("does not load when a file it loads has %s", async (line) => {
    const folder = await copyWithRootPackages();
    NodeFS.appendFileSync(NodePath.join(folder, "scripts/lib/test-workers.ts"), `\n${line}\n`);
    await expect(loadRootConfig(folder)).rejects.toThrow("@t3tools/shared");
  });
});
