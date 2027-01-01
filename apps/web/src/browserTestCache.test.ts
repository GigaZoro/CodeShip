// @effect-diagnostics nodeBuiltinImport:off -- Exercises Vite's real optimizer in a disposable project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { createServer, type ViteDevServer } from "vite-plus";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { browserTestCachePlugin } from "../vite/browserTestCache.ts";

let root: string;
let scratch: string;
const servers: ViteDevServer[] = [];

beforeEach(async () => {
  root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "web-cache-")),
  );
  scratch = NodePath.join(root, "temporary");
  const fixture = NodePath.join(root, "node_modules", "fixture");
  await NodeFSP.mkdir(scratch);
  await NodeFSP.mkdir(fixture, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(fixture, "package.json"),
    '{"name":"fixture","main":"index.js"}',
  );
  await NodeFSP.writeFile(NodePath.join(fixture, "index.js"), 'module.exports = "original";');
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await NodeFSP.rm(root, { recursive: true, force: true });
});

const open = async () => {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "warn",
    plugins: [browserTestCachePlugin(scratch)],
    optimizeDeps: { include: ["fixture"], noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  servers.push(server);
  const optimizer = server.environments.client!.depsOptimizer!;
  await optimizer.init();
  await optimizer.metadata.discovered.fixture?.processing;
  return { output: optimizer.metadata.optimized.fixture!.file };
};

it("gives each server its own bundle outside the checkout", async () => {
  const first = await open();
  const second = await open();
  // check-changed-receipt.cjs sweeps what a killed run leaves by this prefix.
  expect(await NodeFSP.readdir(scratch)).toEqual([
    expect.stringMatching(/^codeship-browser-/),
    expect.stringMatching(/^codeship-browser-/),
  ]);
  // Vite reports paths with forward slashes on Windows too.
  expect(NodePath.normalize(first.output)).toContain(scratch + NodePath.sep);
  // An optimizer output outside node_modules would be compiled again as application code.
  for (const { output } of [first, second]) {
    expect(NodePath.relative(scratch, output).split(NodePath.sep)).toContain("node_modules");
  }
  expect(NodePath.dirname(first.output)).not.toBe(NodePath.dirname(second.output));
  expect(await NodeFSP.readdir(NodePath.join(root, "node_modules"))).toEqual(["fixture"]);
});

it("lets a bundler finish its files after its server closed, then leaves nothing behind", async ({
  signal,
}) => {
  const script = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { createServer } from "vite-plus";
    import { browserTestCachePlugin } from ${JSON.stringify(new URL("../vite/browserTestCache.ts", import.meta.url).href)};
    const [root, scratch] = process.argv.slice(-2);
    const bundling = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const written = Promise.withResolvers();
    const gate = {
      name: "gate",
      async generateBundle({ dir }) {
        bundling.resolve();
        await closed.promise;
        // As Rolldown, part-way through its files. It fails when the folder is gone.
        writeFileSync(join(dir, "late.js"), "");
      },
      writeBundle() { written.resolve(); },
    };
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "warn",
      plugins: [browserTestCachePlugin(scratch)],
      optimizeDeps: { include: ["fixture"], rolldownOptions: { plugins: [gate] } },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    });
    const { client } = server.environments;
    void client.depsOptimizer.init();
    await bundling.promise;
    await client.waitForRequestsIdle();
    // One turn later Vite waits for the bundle itself, so closing the server no longer cancels it.
    await new Promise(setImmediate);
    await server.close();
    closed.resolve();
    await written.promise;
    console.log("written after close");
  `;
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    process.execPath,
    ["--input-type=module", "--eval", script, "--", root, scratch],
    { cwd: NodeURL.fileURLToPath(new URL("..", import.meta.url)), signal },
  );
  expect(stdout).toContain("written after close");
  expect(await NodeFSP.readdir(scratch)).toEqual([]);
});
