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

let sawUnfinished;
const unfinishedAsked = new Promise((resolve) => (sawUnfinished = resolve));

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
  "/shown.html": (request, response) => {
    response.setHeader("content-type", "text/html");
    response.end('<script src="/shown.mjs" onerror="parent.postMessage(0, String.fromCharCode(42))"></script>');
  },
  "/shown.mjs": (request) => request.socket.destroy(),
  "/unfinished.mjs": () => sawUnfinished(),
  "/unfinished-asked": async (request, response) => {
    await unfinishedAsked;
    response.end();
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
    // One page for all files, so each file's frame is removed when the next one starts.
    maxWorkers: 1,
    sequence,
    setupFiles: setupFiles.map((file) => fileURLToPath(new URL(file, ${WEB_URL}))),
  },
};
`;

// A page a test shows in a frame, whose script fails.
const SHOWN = `
it("shows a page", async () => {
  const failed = new Promise((resolve) => addEventListener("message", resolve, { once: true }));
  const frame = document.createElement("iframe");
  frame.sandbox = "allow-scripts";
  frame.src = "/shown.html";
  document.body.append(frame);
  await failed;
});
`;

// Its frame is removed while a script is still on its way.
const UNFINISHED = `
it("ends before a script has loaded", async () => {
  // A variable: Vite resolves a literal path before the browser asks for it.
  const url = "/unfinished.mjs";
  import(/* @vite-ignore */ url).catch(() => {});
  await fetch("/unfinished-asked");
});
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
  write("shown.test.mjs", SHOWN);
  // Two: the run closes the page after its last file, which may be one of them.
  write("unfinished.test.mjs", UNFINISHED);
  write("unfinished-too.test.mjs", UNFINISHED);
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

it("still fails the files that did not load, and prints nothing for the ones that passed", () => {
  expect(status).toBe(1);
  expect(terminal, terminal).toMatch(/Test Files {2}3 failed \| 4 passed \(7\)/);
  const named = [...terminal.matchAll(/\[script-failed\] http:\/\/localhost:\d+(\S+): /g)];
  expect(named.map(([, path]) => path).sort()).toEqual([
    "/dropped.mjs",
    "/dropped.mjs",
    "/page.mjs",
    "/page.mjs",
    "/refused.mjs",
    "/refused.mjs",
  ]);
});
