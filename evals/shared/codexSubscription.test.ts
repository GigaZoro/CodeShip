// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { codexSubscription } from "./codexSubscription.ts";
import { writeFakeAppServer } from "./fakeCodexAppServer.ts";

const HOME = NodePath.resolve("/homes/eval-login");
let directory: string;
beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "eval-subscription-"));
  vi.stubEnv("CODEX_HOME", HOME);
  vi.stubEnv("CODEX_BIN", process.execPath);
});
afterEach(() => {
  vi.unstubAllEnvs();
  NodeFS.rmSync(directory, { recursive: true, force: true });
});
const connect = () =>
  codexSubscription(directory, { client: { name: "test", title: "Test" }, flags: [] });

it("names a signed-out home", async () => {
  writeFakeAppServer(directory, { authMethod: null, authToken: null });
  await expect(connect()).rejects.toThrow(
    `The Codex login in ${HOME} cannot be used: it is signed out.`,
  );
});

it("names a home that signs in with an API key", async () => {
  writeFakeAppServer(directory, {
    authMethod: "apikey",
    authToken: "secret-key",
    account: { type: "apiKey" },
  });
  await expect(connect()).rejects.toThrow(
    `The Codex login in ${HOME} cannot be used: it is not a ChatGPT subscription login.`,
  );
});

it("names a home whose model provider hides its login", async () => {
  writeFakeAppServer(directory, { authMethod: null, authToken: null, requiresOpenaiAuth: false });
  await expect(connect()).rejects.toThrow(
    `The Codex login in ${HOME} cannot be used: the model_provider in its config.toml takes no OpenAI sign-in.`,
  );
});

it("uses codex's default home when CODEX_HOME is empty", async () => {
  vi.stubEnv("CODEX_HOME", "");
  writeFakeAppServer(directory, { authMethod: null, authToken: null });
  await expect(connect()).rejects.toThrow(
    "The Codex login in ~/.codex cannot be used: it is signed out.",
  );
});

it("gives codex the folder it names, and says why, when no shell expanded the ~ in CODEX_HOME", async () => {
  vi.stubEnv("CODEX_HOME", "~/.codex");
  NodeFS.writeFileSync(
    NodePath.join(directory, "app-server"),
    'require("node:fs").writeFileSync("home", process.env.CODEX_HOME);',
  );
  const home = NodePath.resolve("~/.codex");
  await expect(connect()).rejects.toThrow(
    `The Codex login in ${home} cannot be used: codex does not expand the ~ in CODEX_HOME. Set it to the full path of the home.`,
  );
  expect(NodeFS.readFileSync(NodePath.join(directory, "home"), "utf8")).toBe(home);
});

it.skipIf(isWindowsHost)("points at CODEX_BIN when it names a file as a folder", async () => {
  const file = NodePath.join(directory, "file");
  NodeFS.writeFileSync(file, "");
  vi.stubEnv("CODEX_BIN", NodePath.join(file, "codex"));
  await expect(connect()).rejects.toThrow(
    `The Codex login in ${HOME} cannot be used: codex could not be started (ENOTDIR). Check CODEX_BIN`,
  );
});

it("says that codex was not found", async () => {
  vi.stubEnv("CODEX_BIN", NodePath.join(directory, "codex"));
  await expect(connect()).rejects.toThrow(
    `The Codex login in ${HOME} cannot be used: codex was not found.`,
  );
});
