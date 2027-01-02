// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import {
  codexUsageBlock,
  resolveEvalProvider,
  selectEvalProvider,
  publicResponsesRequest,
} from "./providers.ts";
import {
  type FakeLogin,
  writeExitingAppServer,
  writeFakeAppServer,
  writeRefusingAppServer,
} from "../shared/fakeCodexAppServer.ts";
import { openAiConnection } from "../shared/openAiConnection.ts";

it("uses the sole available provider and requires a choice when both are available", () => {
  assert.equal(selectEvalProvider({ available: ["openai"] }), "openai");
  assert.equal(selectEvalProvider({ available: ["anthropic"] }), "anthropic");
  assert.throws(() => selectEvalProvider({ available: [] }), /No eval provider/);
  assert.throws(() => selectEvalProvider({ available: ["openai", "anthropic"] }), /--provider/);
  assert.equal(
    selectEvalProvider({ available: ["openai", "anthropic"], preferred: "openai" }),
    "openai",
  );
  assert.equal(
    selectEvalProvider({
      available: ["openai", "anthropic"],
      preferred: "anthropic",
      requested: "openai",
    }),
    "openai",
  );
  assert.throws(
    () => selectEvalProvider({ available: ["openai"], preferred: "anthropic" }),
    /not available/,
  );
  assert.throws(
    () => selectEvalProvider({ available: ["openai"], requested: "anthropic" }),
    /not available/,
  );
});

it("moves captured tools to the public Responses schema and keeps the mocked transcript", () => {
  const request = publicResponsesRequest({
    input: [
      {
        type: "additional_tools",
        tools: [
          {
            type: "namespace",
            name: "functions",
            tools: [
              {
                type: "custom",
                name: "exec",
                description: "execute mocked tools",
                format: { type: "text" },
              },
            ],
          },
        ],
      },
      { type: "message", role: "user", content: [{ type: "input_text", text: "test" }] },
    ],
  });
  assert.deepEqual(request.tools, [
    { type: "custom", name: "exec", description: "execute mocked tools", format: { type: "text" } },
  ]);
  assert.equal(request.input.length, 1);
});

it("keeps API keys on the public endpoint and routes CLI logins to their account", () => {
  const api = openAiConnection({ authMethod: "apikey", authToken: "test-api-key" });
  assert.equal(api?.url, "https://api.openai.com/v1");
  assert.equal(api?.publicApi, true);
  const claim = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } }),
  ).toString("base64url");
  const token = `header.${claim}.signature`;
  const login = openAiConnection({ authMethod: "chatgpt", authToken: token });
  assert.equal(login?.url, "https://chatgpt.com/backend-api/codex");
  assert.equal(login?.headers["ChatGPT-Account-ID"], "test-account");
  assert.equal(login?.headers.Authorization, `Bearer ${token}`);
  assert.isUndefined(openAiConnection({ authMethod: null, authToken: null }));
  assert.isUndefined(openAiConnection({ authMethod: "unsupported", authToken: "test" }));
});

it("stops a Codex login whose usage is exhausted or not allowed, naming the reset", () => {
  const week = { windowDurationMins: 10080, resetsAt: 1794899379 };
  assert.equal(
    codexUsageBlock({ rateLimits: { secondary: { ...week, usedPercent: 100 } } }),
    "out of usage until 2026-11-17T07:09:39.000Z",
  );
  assert.equal(
    codexUsageBlock({
      ordinaryUsageAllowed: false,
      rateLimits: { secondary: { ...week, usedPercent: 40 } },
    }),
    "out of usage until an unknown time",
  );
  assert.equal(
    codexUsageBlock({ rateLimits: { secondary: { windowDurationMins: 10080, usedPercent: 100 } } }),
    "out of usage until an unknown time",
  );
  assert.isUndefined(
    codexUsageBlock({
      ordinaryUsageAllowed: true,
      rateLimits: {
        primary: { ...week, usedPercent: 12 },
        individualLimit: { remainingPercent: 0, resetsAt: 1794899379 },
      },
    }),
  );
  assert.isUndefined(
    codexUsageBlock({
      ordinaryUsageAllowed: null,
      rateLimits: { primary: { windowDurationMins: 300, usedPercent: 99, resetsAt: 1794899379 } },
    }),
  );
});

describe("a Codex login that cannot be used", () => {
  // The messages hold stack paths, so a plain word such as "secret" can also come from the checkout's folder.
  const PRIVATE_TEXT = "codex-private-5f1c9e07";
  const HOME = NodePath.resolve("/homes/eval-login");
  const directories: Array<string> = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      NodeFS.rmSync(directory, { recursive: true, force: true });
  });
  const temporaryDirectory = () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "eval-login-"));
    directories.push(directory);
    return directory;
  };
  const withEnvironment = (env: Record<string, string>) =>
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));
  /** What the run prints when it stops, with OpenAI asked for and with no provider left. */
  const stops = (codexBin = "codex", home = HOME) =>
    Effect.forEach([{ requested: "openai" as const }, {}], (choice) =>
      resolveEvalProvider({ ...choice, anthropic: false }).pipe(
        withEnvironment({ CODEX_HOME: home, CODEX_BIN: codexBin }),
        Effect.exit,
        Effect.map((exit) => {
          assert.isTrue(Exit.isFailure(exit));
          return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
        }),
      ),
    );
  /** Starts the app-server that `write` makes in place of codex. */
  const running = (write: (directory: string) => string) =>
    Effect.provideServiceEffect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
        ChildProcessSpawner.make(() =>
          spawner.spawn(ChildProcess.make(process.execPath, [write(temporaryDirectory())])),
        ),
      ),
    );
  const signedInAs = (login: FakeLogin) =>
    running((directory) => writeFakeAppServer(directory, login));
  const expectReason = (messages: ReadonlyArray<string>, reason: string, home = HOME) => {
    const [asked, none] = messages;
    assert.include(asked, "The selected openai provider is not available.");
    assert.include(none, "No eval provider is available.");
    for (const message of messages) {
      assert.include(message, `The Codex login in ${home} cannot be used: ${reason}`);
    }
  };

  it.live("names a signed-out home and the command that signs it in", () =>
    Effect.gen(function* () {
      const messages = yield* stops();
      expectReason(messages, `it is signed out. Run codex login with CODEX_HOME set to ${HOME}`);
    }).pipe(signedInAs({ authMethod: null, authToken: null }), Effect.provide(NodeServices.layer)),
  );

  it.live("does not call a home signed out when its model provider hides the login", () =>
    Effect.gen(function* () {
      const messages = yield* stops();
      expectReason(
        messages,
        "the model_provider in its config.toml takes no OpenAI sign-in. Set CODEX_HOME to a home without it",
      );
    }).pipe(
      signedInAs({ authMethod: null, authToken: null, requiresOpenaiAuth: false }),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("names a sign-in method the evals do not support", () =>
    Effect.gen(function* () {
      const messages = yield* stops();
      expectReason(messages, "the evals do not support its sign-in method, personalAccessToken");
      for (const message of messages) assert.notInclude(message, PRIVATE_TEXT);
    }).pipe(
      signedInAs({ authMethod: "personalAccessToken", authToken: `${PRIVATE_TEXT}-token` }),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("says that the home does not exist, and how to make it one", () =>
    Effect.gen(function* () {
      const messages = yield* stops();
      expectReason(
        messages,
        "that folder does not exist. Create it, then run codex login with CODEX_HOME set to it",
      );
    }).pipe(
      running((directory) => writeExitingAppServer(directory, PRIVATE_TEXT)),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live.each([
    ["~/.codex", "codex does not expand the ~ in CODEX_HOME. Set it to the full path of the home"],
    ["homes/eval-login", "that folder does not exist."],
  ] as const)(
    "names the folder that codex reads for CODEX_HOME=%s, which no shell expanded",
    ([home, reason]) =>
      Effect.gen(function* () {
        const messages = yield* stops("codex", home);
        expectReason(messages, reason, NodePath.resolve(home));
      }).pipe(
        running((directory) => writeExitingAppServer(directory, PRIVATE_TEXT)),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.live.each([
    ["exits", writeExitingAppServer, "CodexAppServerProcessExitedError"],
    ["answers with an error", writeRefusingAppServer, "CodexAppServerRequestError"],
  ] as const)("keeps what codex printed out of the message when it %s", ([, write, tag]) =>
    Effect.gen(function* () {
      const home = temporaryDirectory();
      const messages = yield* stops("codex", home);
      expectReason(messages, `codex could not read its account (${tag})`, home);
      for (const message of messages) assert.notInclude(message, PRIVATE_TEXT);
    }).pipe(
      running((directory) => write(directory, PRIVATE_TEXT)),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("points at CODEX_BIN when codex cannot be started", () =>
    Effect.gen(function* () {
      expectReason(
        yield* stops(),
        "codex could not be started (PermissionDenied). Check CODEX_BIN, or the codex on your PATH",
      );
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "test",
              method: "spawn",
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("points at CODEX_BIN when Node throws the start error", () =>
    Effect.gen(function* () {
      const messages = yield* stops();
      expectReason(
        messages,
        "codex could not be started (ENOTDIR). Check CODEX_BIN, or the codex on your PATH",
      );
      for (const message of messages) assert.notInclude(message, PRIVATE_TEXT);
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.callback(() => {
            throw Object.assign(new Error(`spawn ${PRIVATE_TEXT} ENOTDIR`), { code: "ENOTDIR" });
          }),
        ),
      ),
    ),
  );

  it.live("says that codex was not found", () =>
    Effect.gen(function* () {
      const messages = yield* stops(NodePath.join(temporaryDirectory(), "codex"));
      expectReason(messages, "codex was not found. Put it on your PATH, or set CODEX_BIN to it");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts the batch file that npm installs codex as on Windows", () => {
    const started: Array<string> = [];
    return stops().pipe(
      Effect.map(() => assert.deepEqual(started, ["C:\\Windows\\cmd.exe", "C:\\Windows\\cmd.exe"])),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { ComSpec: "C:\\Windows\\cmd.exe" }),
      Effect.provideService(SpawnExecutableResolution, (command) => `C:\\npm\\${command}.cmd`),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") started.push(command.command);
          return Effect.fail(
            PlatformError.systemError({ _tag: "Unknown", module: "test", method: "spawn" }),
          );
        }),
      ),
    );
  });

  it.effect("says that codex did not answer in time", () =>
    Effect.gen(function* () {
      const run = yield* Effect.forkChild(stops());
      yield* TestClock.adjust("20 seconds");
      yield* TestClock.adjust("20 seconds");
      expectReason(yield* Fiber.join(run), "codex did not answer within 20 seconds");
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.never),
      ),
    ),
  );

  it.live("keeps a token that cannot be read out of the message", () =>
    Effect.gen(function* () {
      const messages = yield* stops();
      expectReason(messages, "its token names no ChatGPT account");
      for (const message of messages) assert.notInclude(message, PRIVATE_TEXT);
    }).pipe(
      signedInAs({
        authMethod: "chatgpt",
        authToken: `header.${Buffer.from(`${PRIVATE_TEXT}-claims`).toString("base64url")}.${PRIVATE_TEXT}-signature`,
      }),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("does not stop a run that can use Anthropic", () =>
    Effect.gen(function* () {
      const { provider, connection } = yield* resolveEvalProvider({ anthropic: true });
      assert.equal(provider, "anthropic");
      assert.isUndefined(connection);
    }).pipe(
      withEnvironment({ CODEX_HOME: HOME }),
      signedInAs({ authMethod: null, authToken: null }),
      Effect.provide(NodeServices.layer),
    ),
  );
});
