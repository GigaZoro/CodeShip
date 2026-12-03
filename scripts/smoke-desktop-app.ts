// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Launches a packaged desktop app against a seeded T3 home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTimersPromises from "node:timers/promises";
import { parseCommandLine } from "./lib/command-line.ts";
import { chromium, type Browser, type Page } from "playwright-core";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const STEP_TIMEOUT_MS = 60_000;

const { values } = parseCommandLine({
  options: {
    executable: { type: "string" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
const executable = values.executable;
if (!executable)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>]",
  );
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-launch-"));
const t3Home = NodePath.join(home, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));

let step = "launching the app";
let browser: Browser | undefined;
// Packaged apps disable the Node inspector. Open only the renderer's CDP endpoint on loopback.
const child = NodeChildProcess.spawn(
  NodePath.resolve(executable),
  [
    // Linux CI runners do not allow the Chromium sandbox's user namespaces.
    "--no-sandbox",
    "--remote-debugging-port=0",
    ...(values.app ? [NodePath.resolve(values.app)] : []),
  ],
  {
    stdio: ["ignore", "ignore", "pipe"],
    // macOS safeStorage needs the runner's login keychain, so keep its real HOME.
    env: {
      ...process.env,
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      XDG_DATA_HOME: NodePath.join(home, ".local/share"),
      T3CODE_HOME: t3Home,
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_DISABLE_AUTO_UPDATE: "true",
    },
  },
);
const exited = new Promise<string>((resolve) => {
  child.once("error", (error) => resolve(error.message));
  child.once("exit", (code, signal) => resolve(`Electron exited with ${signal ?? code}.`));
});
const stderr = NodeReadline.createInterface({ input: child.stderr });
const appStderr: string[] = [];
const endpoint = new Promise<string>((resolve) => {
  stderr.on("line", (line) => {
    appStderr.push(line);
    if (appStderr.length > 40) appStderr.shift();
    const match =
      /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)$/.exec(line);
    if (match?.[1]) resolve(match[1]);
  });
});
// A renderer that fails to boot shows only "failed to start"; its error reaches only the console.
const rendererConsole: string[] = [];
const recordRendererConsole = (page: Page) => {
  page.on("console", (message) => rendererConsole.push(`[${message.type()}] ${message.text()}`));
  page.on("pageerror", (error) => rendererConsole.push(`[pageerror] ${error.stack ?? error}`));
};
try {
  const url = await Promise.race([
    endpoint,
    exited.then((reason) => {
      throw new Error(reason);
    }),
    NodeTimersPromises.setTimeout(STEP_TIMEOUT_MS, undefined, { ref: false }).then(() => {
      throw new Error("Electron did not publish its renderer DevTools endpoint.");
    }),
  ]);
  browser = await chromium.connectOverCDP(url, {
    isLocal: true,
    timeout: STEP_TIMEOUT_MS,
  });
  const [context] = browser.contexts();
  if (!context) throw new Error("The app did not expose a renderer context.");
  context.pages().forEach(recordRendererConsole);
  context.on("page", recordRendererConsole);
  // A backend that never starts leaves no window, or only the "could not start" window, so the
  // thread wait below fails either way and its screenshot shows the startup error.
  step = "waiting for the first window";
  const page =
    context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  try {
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
    // The fixture's threads are older than the auto-settle window, so they can be under Settled.
    const settledShelf = page.getByTestId("sidebar-settled-shelf-toggle");
    await thread.or(settledShelf).first().waitFor({ timeout: STEP_TIMEOUT_MS });
    if (
      !(await thread.isVisible()) &&
      (await settledShelf.getAttribute("aria-expanded")) === "false"
    ) {
      await settledShelf.click();
    }
    await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "opening the thread";
    await thread.click();
    await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
  } catch (error) {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    await page
      .screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 })
      .catch(() => {});
    throw error;
  }
  console.log("Desktop launch check passed: the app opened and showed the seeded thread.");
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  console.error(error instanceof Error ? error.message : error);
  if (appStderr.length > 0) {
    NodeFS.writeFileSync(
      NodePath.join(artifactsDir, "electron-stderr.log"),
      `${appStderr.join("\n")}\n`,
    );
    console.error("\nLast Electron stderr output:");
    console.error(appStderr.join("\n"));
  }
  if (rendererConsole.length > 0) {
    NodeFS.writeFileSync(
      NodePath.join(artifactsDir, "renderer-console.log"),
      `${rendererConsole.join("\n")}\n`,
    );
    console.error("\nLast renderer console output:");
    console.error(rendererConsole.slice(-20).join("\n"));
  }
  const logs = NodePath.join(t3Home, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
    const serverLog = NodePath.join(logs, "server-child.log");
    if (NodeFS.existsSync(serverLog)) {
      console.error("\nLast backend output (server-child.log):");
      console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
    }
  }
  process.exitCode = 1;
} finally {
  child.kill();
  const stopped = await Promise.race([
    exited,
    NodeTimersPromises.setTimeout(10_000, undefined, { ref: false }),
  ]);
  if (stopped === undefined) {
    child.kill("SIGKILL");
    await exited;
  }
  stderr.close();
  await browser?.close().catch(() => {});
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
