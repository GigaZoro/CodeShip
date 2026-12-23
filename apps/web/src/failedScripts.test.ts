// @effect-diagnostics nodeBuiltinImport:off -- runs a nested Vitest on fixture files outside any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { afterAll, beforeAll, expect, it } from "vite-plus/test";

const webDir = NodePath.join(import.meta.dirname, "..");
const WEB_URL = JSON.stringify(NodeURL.pathToFileURL(`${webDir}${NodePath.sep}`).href);

// Takes the setup files and commands of the real browser project, without its large dependency list.
const CONFIG = `
import { fileURLToPath } from "node:url";
import webConfig from ${JSON.stringify(NodePath.join(webDir, "vite.config.ts").replaceAll("\\", "/"))};

const { projects } = webConfig({ command: "serve", mode: "test" }).test;
const { browser, sequence, setupFiles } = projects.find(({ test }) => test.name === "browser").test;

const answers = {
  "/refused.mjs": (request, response) => {
    response.statusCode = 500;
    response.setHeader("content-type", "text/plain");
    response.end("The server could not transform this module.");
  },
  "/dropped.mjs": (request) => request.socket.destroy(),
  "/page.mjs": (request, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><title>Not a script</title>");
  },
};

export default {
  cacheDir: "./cache",
  // Only vite-plus finds vitest from here. Without this the page loads two copies of it.
  optimizeDeps: { include: ["vite-plus > vitest", "vite-plus > vitest/internal/browser"] },
  // The setup files are outside this folder.
  server: { fs: { strict: false } },
  plugins: [{
    name: "failing-answers",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const answer = answers[request.url.split("?")[0]];
        if (answer) answer(request, response);
        else next();
      });
    },
  }],
  test: {
    browser,
    globals: true,
    sequence,
    setupFiles: setupFiles.map((file) => fileURLToPath(new URL(file, ${WEB_URL}))),
  },
};
`;

let root: string;
let status: number | null;
let terminal: string;

beforeAll(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-scripts-")));
  const write = (name: string, content: string) =>
    NodeFS.writeFileSync(NodePath.join(root, name), content);
  write("package.json", '{"name":"failed-scripts","type":"module"}');
  write("vite.config.mjs", CONFIG);
  for (const name of ["loaded", "refused", "dropped", "page"]) {
    write(`${name}.mjs`, "export {};");
    write(`${name}.test.mjs`, `import "./${name}.mjs";\nit("runs", () => {});\n`);
  }
  NodeFS.symlinkSync(
    NodePath.join(webDir, "node_modules"),
    NodePath.join(root, "node_modules"),
    "junction",
  );
  const run = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(webDir, "node_modules/vite-plus/bin/vp"), "test", "run"],
    { cwd: root, encoding: "utf8", timeout: 50_000, windowsHide: true },
  );
  status = run.status;
  terminal = NodeUtil.stripVTControlCharacters(`${run.stdout}\n${run.stderr}`);
});

afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

/** What the run printed about one module, without the server's address. */
const printed = (name: string) =>
  terminal.split("\n").flatMap((line) => {
    const [, path, text] = /^\[script-failed\] http:\/\/localhost:\d+(\S+): (.*)$/.exec(line) ?? [];
    return path === `/${name}.mjs` ? [text] : [];
  });

it("names the script a test file could not load, the reason and the start of the answer", () => {
  expect(printed("refused"), terminal).toEqual([
    "HTTP 500, text/plain",
    'asked again: HTTP 500, text/plain, starting "The server could not transform this module."',
  ]);
  expect(printed("page")).toEqual([
    "HTTP 200, text/html",
    'asked again: HTTP 200, text/html, starting "<!doctype html><title>Not a script</title>"',
  ]);
  expect(printed("dropped")).toEqual([
    // Chromium names a connection the server closed differently on each system.
    expect.stringMatching(/^net::ERR_(EMPTY_RESPONSE|CONNECTION_(RESET|CLOSED))$/),
    expect.stringMatching(/^asked again: TypeError: fetch failed \(.+\)$/),
  ]);
});

it("still fails the files that did not load, and prints nothing for the one that did", () => {
  expect(status).toBe(1);
  expect(terminal).toMatch(/Test Files {2}3 failed \| 1 passed \(4\)/);
  expect(terminal.match(/\[script-failed\]/g)).toHaveLength(6);
});
