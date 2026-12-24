// @effect-diagnostics nodeBuiltinImport:off -- builds paths for a nested Vitest's config.
// @test-input ../vite.config.ts
// @test-input ../test/watchFailedScripts*.ts
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { nestedVitest } from "@t3tools/shared/testing/nestedVitest";
import { afterAll, expect, it } from "vite-plus/test";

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
  "/moved.mjs": (request, response) => {
    response.statusCode = 302;
    response.setHeader("location", "/loaded.mjs");
    response.end();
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
  // Without these the page loads two copies of vitest.
  optimizeDeps: {
    include: [
      // Only vite-plus finds vitest from here.
      "vite-plus > vitest",
      "vite-plus > vitest/internal/browser",
      // What the setup files import. Vite's scan finds no file on another Windows drive.
      "vite-plus/test",
      "vite-plus/test/browser",
    ],
  },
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

const nested = nestedVitest({
  packageDir: webDir,
  files: {
    "package.json": '{"name":"failed-scripts","type":"module"}',
    "vite.config.mjs": CONFIG,
    ...Object.fromEntries(
      ["loaded", "refused", "dropped", "page", "moved"].flatMap((name) => [
        [`${name}.mjs`, "export {};"],
        [`${name}.test.mjs`, `import "./${name}.mjs";\nit("runs", () => {});\n`],
      ]),
    ),
    "shown.test.mjs": SHOWN,
    // Two: the run closes the page after its last file, which may be one of them.
    "unfinished.test.mjs": UNFINISHED,
    "unfinished-too.test.mjs": UNFINISHED,
  },
});

afterAll(nested.end);

/** What the run printed about one module, without the server's address. */
const printed = (terminal: string, name: string) =>
  terminal.split("\n").flatMap((line) => {
    const [, path, text] = /^\[script-failed\] http:\/\/localhost:\d+(\S+): (.*)$/.exec(line) ?? [];
    return path === `/${name}.mjs` ? [text] : [];
  });

it("names the script a test file could not load, the reason and the start of the answer", async ({
  signal,
}) => {
  const { terminal } = await nested.run(signal);
  expect(printed(terminal, "refused"), terminal).toEqual([
    "HTTP 500, text/plain",
    'asked again: HTTP 500, text/plain, starting "The server could not transform this module."',
  ]);
  expect(printed(terminal, "page")).toEqual([
    "HTTP 200, text/html",
    'asked again: HTTP 200, text/html, starting "<!doctype html><title>Not a script</title>"',
  ]);
  expect(printed(terminal, "dropped")).toEqual([
    // Chromium names a connection the server closed differently on each system.
    expect.stringMatching(/^net::ERR_(EMPTY_RESPONSE|CONNECTION_(RESET|CLOSED))$/),
    expect.stringMatching(/^asked again: TypeError: fetch failed \(.+\)$/),
  ]);
});

it("still fails the files that did not load, and prints nothing for the ones that passed", async ({
  signal,
}) => {
  const { status, terminal } = await nested.run(signal);
  expect(status).toBe(1);
  expect(terminal, terminal).toMatch(/Test Files {2}3 failed \| 5 passed \(8\)/);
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
