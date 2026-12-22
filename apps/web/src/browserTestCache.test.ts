// @effect-diagnostics nodeBuiltinImport:off -- Exercises Vite's real optimizer in a disposable project.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { createServer, type ViteDevServer } from "vite-plus";
import { expect, it } from "vite-plus/test";

import { browserTestCachePlugin } from "../vite/browserTestCache.ts";

it("releases only the closing browser server's unchanged optimizer generation", async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "web-cache-")),
  );
  const fixture = NodePath.join(root, "node_modules", "fixture");
  const scratch = NodePath.join(root, "temporary");
  const old = NodePath.join(root, "node_modules", ".vite", "deps_temp_deadbeef");
  const servers: ViteDevServer[] = [];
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
    const output = optimizer.metadata.optimized.fixture!.file;
    expect(await NodeFSP.readFile(output, "utf8")).toContain("original");
    return { output, server, directory: NodePath.dirname(output) };
  };

  try {
    await NodeFSP.mkdir(scratch);
    await NodeFSP.mkdir(fixture, { recursive: true });
    await NodeFSP.mkdir(old, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(old, "notes"), "unrelated cache");
    await NodeFSP.writeFile(NodePath.join(root, ".env"), "DIRTY=yes");
    await NodeFSP.writeFile(NodePath.join(root, "uncommitted.ts"), "work in progress");
    await NodeFSP.writeFile(
      NodePath.join(fixture, "package.json"),
      '{"name":"fixture","main":"index.js"}',
    );
    await NodeFSP.writeFile(NodePath.join(fixture, "index.js"), 'module.exports = "original";');
    const first = await open();
    const reader = await open();
    expect(first.directory).not.toBe(reader.directory);
    expect(NodePath.dirname(NodePath.dirname(first.directory))).toBe(scratch);
    await first.server.close();
    await expect(NodeFSP.stat(first.directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await NodeFSP.readFile(reader.output, "utf8")).toContain("original");

    await NodeFSP.writeFile(reader.output, "local changes");
    const before = await NodeFSP.readdir(reader.directory);
    await reader.server.close();
    expect(await NodeFSP.readdir(reader.directory)).toEqual(before);
    expect(await NodeFSP.readFile(reader.output, "utf8")).toBe("local changes");

    const moved = await open();
    const replacement = NodePath.join(NodePath.dirname(moved.directory), "same-files");
    await NodeFSP.rename(moved.directory, replacement);
    await NodeFSP.cp(replacement, moved.directory, { recursive: true });
    await moved.server.close();
    expect(await NodeFSP.readFile(moved.output, "utf8")).toContain("original");

    const edited = await open();
    const metadata = NodePath.join(edited.directory, "_metadata.json");
    await NodeFSP.writeFile(metadata, "local metadata");
    await edited.server.environments.client!.depsOptimizer!.init();
    await edited.server.close();
    expect(await NodeFSP.readFile(metadata, "utf8")).toBe("local metadata");
    expect(await NodeFSP.readFile(edited.output, "utf8")).toContain("original");

    const late = await open();
    const extra = NodePath.join(late.directory, ".env");
    await NodeFSP.writeFile(extra, "late");
    await late.server.close();
    expect(await NodeFSP.readFile(extra, "utf8")).toBe("late");
    expect(await NodeFSP.readFile(late.output, "utf8")).toContain("original");
    const retained = await NodeFSP.readdir(scratch, { recursive: true });
    await first.server.close();
    await late.server.close();
    expect(await NodeFSP.readdir(scratch, { recursive: true })).toEqual(retained);
    expect(await NodeFSP.readFile(NodePath.join(root, ".env"), "utf8")).toBe("DIRTY=yes");
    expect(await NodeFSP.readFile(NodePath.join(root, "uncommitted.ts"), "utf8")).toBe(
      "work in progress",
    );
    expect(await NodeFSP.readFile(NodePath.join(old, "notes"), "utf8")).toBe("unrelated cache");
  } finally {
    await Promise.all(servers.map((server) => server.close()));
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
