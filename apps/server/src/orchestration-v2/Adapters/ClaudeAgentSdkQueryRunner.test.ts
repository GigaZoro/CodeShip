// @effect-diagnostics nodeBuiltinImport:off -- the fake CLI and its leftover child are real processes.
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { AGENT_NICE_INCREMENT, AgentScope } from "@t3tools/shared/AgentScope";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { hostHoldsProcessGroups } from "@t3tools/shared/testing/freedProcessGroups";
import { leaderLeavingChild } from "@t3tools/shared/testing/leftoverChild";
import { probeProcess } from "@t3tools/shared/processProbe";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { holdProcessGroup, ownProcessGroup } from "@t3tools/shared/processGroup";
import * as PortScanner from "../../preview/PortScanner.ts";
import { sleepingTestClock } from "../testkit/DeterministicRuntime.ts";
import {
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerError,
  type ClaudeAgentSdkQueryOpenInput,
  ClaudePromptQueueClosedError,
  layerQueryRunner,
  makeClaudeDescendantPoll,
  spawnClaudeProcessGroup,
} from "./ClaudeAdapterV2.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const FORK_SESSION_ID = "11111111-1111-4111-8111-111111111111";

const sessionEntry = (uuid: string, parentUuid: string | null, message: unknown) => ({
  type: parentUuid === null ? "user" : "assistant",
  uuid,
  parentUuid,
  sessionId: FORK_SESSION_ID,
  cwd: "/repo",
  isSidechain: false,
  timestamp: "2026-10-01T00:00:00.000Z",
  message,
});

const writeClaudeSession = Effect.fnUntraced(function* (
  configDir: string,
  entries: ReadonlyArray<unknown> = [
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000001", {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    }),
  ],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectDir = path.join(configDir, "projects", "-repo");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(projectDir, `${FORK_SESSION_ID}.jsonl`),
    entries.map((line) => JSON.stringify(line)).join("\n"),
  );
  return projectDir;
});

const forkRunnerLayer = layerQueryRunner.pipe(
  Layer.provide(PortScanner.layerTest),
  Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
);

it.effect("forks a session stored under the instance's own CLAUDE_CONFIG_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-fork-config-",
      });
      const projectDir = yield* writeClaudeSession(configDir);
      const hostConfigDir = (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;
      const inProcessFork = vi.spyOn(ClaudeSdk, "forkSession");
      yield* Effect.addFinalizer(() => Effect.sync(() => inProcessFork.mockRestore()));

      const runner = yield* ClaudeAgentSdkQueryRunner;
      const forked = yield* runner.forkSession({
        sessionId: FORK_SESSION_ID,
        options: { dir: "/repo" },
        environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        threadId: ThreadId.make("thread-fork-config-dir"),
        providerSessionId: ProviderSessionId.make("session-fork-config-dir"),
      });

      assert.notEqual(forked.sessionId, FORK_SESSION_ID);
      const transcript = yield* fileSystem.readFileString(
        path.join(projectDir, `${forked.sessionId}.jsonl`),
      );
      assert.include(transcript, '"content":"hello"');
      assert.include(transcript, '"text":"hi"');
      const inheritedHead = transcript
        .trim()
        .split("\n")
        .findLast((line) => line.includes('"type":"assistant"'))
        ?.match(/"uuid"\s*:\s*"([^"]+)"/)?.[1];
      assert.isString(inheritedHead);
      assert.equal(forked.headMessageId, inheritedHead);
      assert.equal((yield* HostProcess.Environment).CLAUDE_CONFIG_DIR, hostConfigDir);
      assert.equal(inProcessFork.mock.calls.length, 0);
    }).pipe(Effect.provide(forkRunnerLayer)),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
it.effect("forked Claude sessions keep their compaction chain", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-fork-compact-",
      });
      const uuid = (n: number) => `bbbbbbbb-0000-4000-8000-00000000000${n}`;
      const turn = (id: number, parent: string | null, role: "user" | "assistant") => ({
        ...sessionEntry(uuid(id), parent, {
          role,
          content: role === "user" ? `question ${id}` : [{ type: "text", text: `answer ${id}` }],
        }),
        type: role,
      });
      const projectDir = yield* writeClaudeSession(configDir, [
        turn(1, null, "user"),
        turn(2, uuid(1), "assistant"),
        turn(3, uuid(2), "user"),
        turn(4, uuid(3), "assistant"),
        {
          ...sessionEntry(uuid(5), null, undefined),
          type: "system",
          subtype: "compact_boundary",
          content: "Conversation compacted",
          logicalParentUuid: uuid(4),
          compactMetadata: {
            trigger: "manual",
            preTokens: 19979,
            preservedSegment: { headUuid: uuid(3), anchorUuid: uuid(6), tailUuid: uuid(4) },
            preservedMessages: {
              anchorUuid: uuid(6),
              uuids: [uuid(3), uuid(4)],
              allUuids: [uuid(3), uuid(4)],
            },
            postTokens: 3589,
          },
        },
        {
          ...turn(6, uuid(5), "user"),
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
        },
        turn(7, uuid(4), "user"),
        turn(8, uuid(7), "assistant"),
      ]);

      const runner = yield* ClaudeAgentSdkQueryRunner;
      const forked = yield* runner.forkSession({
        sessionId: FORK_SESSION_ID,
        options: { dir: "/repo" },
        environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        threadId: ThreadId.make("thread-fork-compaction"),
        providerSessionId: ProviderSessionId.make("session-fork-compaction"),
      });

      const entries: ReadonlyArray<{
        readonly uuid?: string;
        readonly subtype?: string;
        readonly compactMetadata?: {
          readonly preservedSegment: Record<"headUuid" | "anchorUuid" | "tailUuid", string>;
          readonly preservedMessages: {
            readonly anchorUuid: string;
            readonly uuids: string[];
            readonly allUuids: string[];
          };
        };
      }> = (yield* fileSystem.readFileString(path.join(projectDir, `${forked.sessionId}.jsonl`)))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const forkedUuids = new Set(entries.map((entry) => entry.uuid));
      const boundary = entries.find((entry) => entry.subtype === "compact_boundary");
      assert.isDefined(boundary?.compactMetadata);
      const { preservedSegment, preservedMessages } = boundary!.compactMetadata!;
      const danglingRefs = [
        ...Object.values(preservedSegment),
        preservedMessages.anchorUuid,
        ...preservedMessages.uuids,
        ...preservedMessages.allUuids,
      ].filter((ref) => !forkedUuids.has(ref));
      assert.deepEqual(danglingRefs, [], "compaction refs missing from the forked transcript");
    }).pipe(Effect.provide(forkRunnerLayer)),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const realQueryRunner = layerQueryRunner.pipe(
  Layer.provide(PortScanner.layerTest),
  Layer.provide(
    Layer.succeed(ProviderEventLoggers, {
      native: undefined,
      canonical: undefined,
    }),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const resumedMcpQueryInput = {
  threadId: ThreadId.make("thread-restart-registration"),
  providerSessionId: ProviderSessionId.make("session-restart-registration"),
  options: {
    resume: FORK_SESSION_ID,
    model: "claude-sonnet-4-6",
    tools: [],
    permissionMode: "default",
    mcpServers: {
      "t3-code": {
        type: "http",
        url: "http://localhost:3773/mcp",
        headers: { Authorization: "Bearer test-mcp-credential" },
      },
    },
  },
} satisfies ClaudeAgentSdkQueryOpenInput;

it.effect("resumes a session whose history exceeds the status-probe output limit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-claude-large-history-",
    });
    yield* writeClaudeSession(configDir, [
      sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, {
        role: "user",
        content: "x".repeat(9 * 1024 * 1024),
      }),
    ]);
    const querySpy = vi
      .spyOn(ClaudeSdk, "query")
      .mockImplementation(() => ({ close: vi.fn() }) as unknown as ClaudeSdk.Query);
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({
      ...resumedMcpQueryInput,
      resume: true,
      options: { ...options, cwd: "/repo", env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } },
    });
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
    assert.equal(querySpy.mock.calls.length, 1);
    assert.equal(querySpy.mock.calls[0]?.[0].options?.resume, FORK_SESSION_ID);
  }).pipe(Effect.provide(Layer.merge(realQueryRunner, NodeServices.layer))),
);

const connectedT3McpStatus = [
  { name: "t3-code", status: "connected" },
] satisfies ClaudeSdk.McpServerStatus[];

const firstPromptRegistrationCases: ReadonlyArray<{
  scenario: string;
  configureT3: boolean;
  errors: ClaudeSdk.McpSetServersResult["errors"];
  statuses: ClaudeSdk.McpServerStatus[] | undefined;
  opens: boolean;
}> = [
  {
    scenario: "explicit T3 registration error",
    configureT3: true,
    errors: { "t3-code": "Could not connect" },
    statuses: [],
    opens: false,
  },
  {
    scenario: "T3 needs authentication despite an empty registration error map",
    configureT3: true,
    errors: {},
    statuses: [
      { name: "t3-code", status: "needs-auth" },
      { name: "optional", status: "connected" },
    ],
    opens: false,
  },
  {
    scenario: "the CLI omits the MCP status list",
    configureT3: true,
    errors: {},
    statuses: undefined,
    opens: false,
  },
  {
    scenario: "T3 connects and an optional server fails",
    configureT3: true,
    errors: { optional: "Could not connect" },
    statuses: connectedT3McpStatus,
    opens: true,
  },
  {
    scenario: "the only configured server is optional and fails",
    configureT3: false,
    errors: { optional: "Could not connect" },
    statuses: [],
    opens: true,
  },
];

it.effect.each(firstPromptRegistrationCases)(
  "gates the first prompt on T3 MCP availability: $scenario",
  (row) =>
    Effect.gen(function* () {
      const registration = Promise.withResolvers<ClaudeSdk.McpSetServersResult>();
      const registering = Promise.withResolvers<void>();
      const disposed = vi.fn(async () => {});
      const mcpServerStatus = vi.fn(async () => row.statuses);
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => ({}),
            setMcpServers: () => {
              registering.resolve();
              return registration.promise;
            },
            mcpServerStatus,
            close: vi.fn(),
            [Symbol.asyncDispose]: disposed,
          }) as unknown as ClaudeSdk.Query,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const { resume, ...options } = resumedMcpQueryInput.options;
      const mcpServers = {
        ...(row.configureT3 ? options.mcpServers : {}),
        optional: { type: "http" as const, url: "http://localhost:3773/optional" },
      };
      const opening = yield* runner
        .open({
          ...resumedMcpQueryInput,
          options: { ...options, sessionId: resume, mcpServers },
        })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => registering.promise);
      assert.isUndefined(opening.pollUnsafe());

      registration.resolve({
        added: Object.keys(mcpServers).filter((name) => !Object.hasOwn(row.errors, name)),
        removed: [],
        errors: row.errors,
      });
      const result = yield* Fiber.join(opening);
      if (Exit.isSuccess(result)) {
        yield* Effect.addFinalizer(() => result.value.close.pipe(Effect.orDie));
      }
      assert.equal(Exit.isSuccess(result), row.opens);
      const prompt = querySpy.mock.calls[0]![0].prompt;
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      if (Exit.isSuccess(result)) {
        const message = {
          type: "user",
          message: { role: "user", content: "Start the scheduled task." },
          parent_tool_use_id: null,
          session_id: FORK_SESSION_ID,
        } satisfies ClaudeSdk.SDKUserMessage;
        yield* result.value.offer(message);
        const delivered = yield* Effect.promise(() => prompt[Symbol.asyncIterator]().next());
        assert.isFalse(delivered.done);
        assert.deepEqual(delivered.value, message);
      } else {
        assert.instanceOf(Cause.squash(result.cause), ClaudeAgentSdkQueryRunnerError);
        assert.equal(disposed.mock.calls.length, 1);
        assert.isTrue((yield* Effect.promise(() => prompt[Symbol.asyncIterator]().next())).done);
      }
      assert.equal(
        mcpServerStatus.mock.calls.length,
        row.configureT3 && !("t3-code" in row.errors) ? 1 : 0,
      );
    }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("reopens a stalled MCP registration before delivering the resumed prompt", () =>
  Effect.gen(function* () {
    const registrationStarted = Promise.withResolvers<void>();
    const disposalStarted = Promise.withResolvers<void>();
    const finishDisposal = Promise.withResolvers<void>();
    const prompts: AsyncIterable<ClaudeSdk.SDKUserMessage>[] = [];
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    const firstRegistration = vi.fn(() => {
      registrationStarted.resolve();
      return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
    });
    const secondRegistration = vi.fn(async () => ({
      added: ["t3-code"],
      removed: [],
      errors: {},
    }));
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ prompt }) => {
      assert.notTypeOf(prompt, "string");
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      prompts.push(prompt);
      return {
        initializationResult: async () => ({}),
        setMcpServers: prompts.length === 1 ? firstRegistration : secondRegistration,
        mcpServerStatus: async () => connectedT3McpStatus,
        close: prompts.length === 1 ? firstClose : secondClose,
        [Symbol.asyncDispose]: async () => {
          firstClose();
          disposalStarted.resolve();
          await finishDisposal.promise;
        },
      } as unknown as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const opening = yield* runner.open(resumedMcpQueryInput).pipe(Effect.forkChild);
    yield* Effect.promise(() => registrationStarted.promise);
    yield* TestClock.adjust("90 seconds");
    yield* Effect.promise(() => disposalStarted.promise);
    assert.equal(querySpy.mock.calls.length, 1);
    finishDisposal.resolve();
    const session = yield* Fiber.join(opening);
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

    assert.equal(firstClose.mock.calls.length, 1);
    assert.equal(secondClose.mock.calls.length, 0);
    assert.equal(querySpy.mock.calls.length, 2);
    for (const [call] of querySpy.mock.calls) {
      assert.equal(call.options?.resume, FORK_SESSION_ID);
      assert.isUndefined(call.options?.mcpServers);
    }
    assert.deepEqual(secondRegistration.mock.calls, [[resumedMcpQueryInput.options.mcpServers]]);
    const message = {
      type: "user",
      message: { role: "user", content: "Continue where you left off." },
      parent_tool_use_id: null,
      session_id: FORK_SESSION_ID,
    } satisfies ClaudeSdk.SDKUserMessage;
    yield* session.offer(message);
    assert.isTrue((yield* Effect.promise(() => prompts[0]![Symbol.asyncIterator]().next())).done);
    const delivered = yield* Effect.promise(() => prompts[1]![Symbol.asyncIterator]().next());
    assert.deepEqual(delivered.value, message);
    assert.isFalse(delivered.done);
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect.each([
  { case: "a readable rule list", errors: undefined, readable: true },
  { case: "a settings file Claude skipped", errors: [{ file: "settings.json" }], readable: false },
  { case: "a reply without a rule list", response: {}, readable: false },
])("reads Claude's permission rules only when no settings file was skipped: $case", (testCase) =>
  Effect.gen(function* () {
    const rules = [{ behavior: "deny" as const, rule: "mcp__probe__redeploy" }];
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          close: vi.fn(),
          request: async () => ({
            response:
              "response" in testCase
                ? testCase.response
                : { state: { rules, errors: testCase.errors } },
          }),
        }) as unknown as ClaudeSdk.Query,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({ ...resumedMcpQueryInput, options });
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
    const exit = yield* Effect.exit(session.listPermissionRules);
    if (testCase.readable) assert.deepEqual(exit, Exit.succeed(rules));
    else assert.isTrue(Exit.isFailure(exit));
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("refuses a prompt once the session has closed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => ({}),
            setMcpServers: async () => ({ added: ["t3-code"], removed: [], errors: {} }),
            mcpServerStatus: async () => connectedT3McpStatus,
            close: vi.fn(),
            [Symbol.asyncDispose]: async () => {},
          }) as unknown as ClaudeSdk.Query,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const session = yield* runner.open(resumedMcpQueryInput);
      yield* session.close;
      let queued = false;
      const refused = yield* session
        .offer(
          {
            type: "user",
            message: { role: "user", content: "Continue where you left off." },
            parent_tool_use_id: null,
            session_id: FORK_SESSION_ID,
          },
          () => {
            queued = true;
          },
        )
        .pipe(Effect.flip);

      assert.instanceOf(refused, ClaudePromptQueueClosedError);
      assert.isFalse(queued);
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

it.effect.each([true, false])("only retries after confirmed process exit: %s", (exits) =>
  Effect.gen(function* () {
    const registrationStarted = Promise.withResolvers<void>();
    const cleanupProgress = Promise.withResolvers<"kill" | "retry">();
    const events = new NodeEvents.EventEmitter();
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const child = {
      stdin,
      stdout,
      killed: false,
      exitCode: null,
      kill: vi.fn(() => {
        cleanupProgress.resolve("kill");
        return true;
      }),
      on: events.on.bind(events),
      once: events.once.bind(events),
      off: events.off.bind(events),
    } satisfies ClaudeSdk.SpawnedProcess;
    const signal = yield* Effect.abortSignal;
    const disposed = vi.fn(async () => {});
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      const first = querySpy.mock.calls.length === 1;
      if (first) {
        options?.spawnClaudeCodeProcess?.({ command: "claude", args: [], env: {}, signal });
      } else {
        cleanupProgress.resolve("retry");
      }
      return {
        initializationResult: async () => ({}),
        setMcpServers: () => {
          registrationStarted.resolve();
          return first
            ? new Promise<ClaudeSdk.McpSetServersResult>(() => {})
            : Promise.resolve({ added: ["t3-code"], removed: [], errors: {} });
        },
        mcpServerStatus: async () => connectedT3McpStatus,
        close: vi.fn(),
        [Symbol.asyncDispose]: disposed,
      } as unknown as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        querySpy.mockRestore();
        stdin.destroy();
        stdout.destroy();
      }),
    );
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const opening = yield* runner
      .open({
        ...resumedMcpQueryInput,
        options: { ...resumedMcpQueryInput.options, spawnClaudeCodeProcess: () => child },
      })
      .pipe(Effect.exit, Effect.forkChild);
    yield* Effect.promise(() => registrationStarted.promise);
    yield* TestClock.adjust("90 seconds");

    assert.equal(yield* Effect.promise(() => cleanupProgress.promise), "kill");
    assert.equal(querySpy.mock.calls.length, 1);
    assert.deepEqual(child.kill.mock.calls, [["SIGKILL"]]);
    if (exits) events.emit("exit", null, "SIGKILL");
    else yield* TestClock.adjust("10 seconds");
    const result = yield* Fiber.join(opening);
    assert.equal(Exit.isSuccess(result), exits);
    if (Exit.isSuccess(result)) yield* result.value.close;
    assert.equal(querySpy.mock.calls.length, exits ? 2 : 1);
    assert.equal(disposed.mock.calls.length, 1);
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("stops retrying MCP registration after two timeouts and reports the cause", () =>
  Effect.gen(function* () {
    const firstRegistration = Promise.withResolvers<void>();
    const secondRegistration = Promise.withResolvers<void>();
    const disposed = vi.fn(async () => {});
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
      const started = querySpy.mock.calls.length === 1 ? firstRegistration : secondRegistration;
      return {
        initializationResult: async () => ({}),
        setMcpServers: () => {
          started.resolve();
          return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
        },
        [Symbol.asyncDispose]: disposed,
      } as unknown as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const opening = yield* runner.open(resumedMcpQueryInput).pipe(Effect.result, Effect.forkChild);
    yield* Effect.promise(() => firstRegistration.promise);
    yield* TestClock.adjust("90 seconds");
    yield* Effect.promise(() => secondRegistration.promise);
    yield* TestClock.adjust("90 seconds");
    const result = yield* Fiber.join(opening);

    assert.equal(result._tag, "Failure");
    if (result._tag !== "Failure") return;
    assert.equal(querySpy.mock.calls.length, 2);
    assert.equal(disposed.mock.calls.length, 2);
    assert.equal(
      makeProviderFailure({
        cause: { _tag: "ProviderAdapterTurnStartError", cause: result.failure },
      }).message,
      "Claude timed out while registering its MCP tools. Retry the turn; if it keeps failing, check Claude and the server logs.",
    );
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("cancels a stalled registration without retrying or retaining its prompt queue", () =>
  Effect.gen(function* () {
    const registrationStarted = Promise.withResolvers<void>();
    const disposed = vi.fn(async () => {});
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: async () => ({}),
          setMcpServers: () => {
            registrationStarted.resolve();
            return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
          },
          [Symbol.asyncDispose]: disposed,
        }) as unknown as ClaudeSdk.Query,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const opening = yield* runner.open(resumedMcpQueryInput).pipe(Effect.forkChild);
    yield* Effect.promise(() => registrationStarted.promise);
    yield* Fiber.interrupt(opening);

    assert.equal(querySpy.mock.calls.length, 1);
    assert.equal(disposed.mock.calls.length, 1);
    const prompt = querySpy.mock.calls[0]![0].prompt;
    if (typeof prompt === "string") throw new Error("Expected streaming input");
    assert.isTrue((yield* Effect.promise(() => prompt[Symbol.asyncIterator]().next())).done);
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("reports MCP startup after the CLI boots, while it registers the servers", () =>
  Effect.gen(function* () {
    const steps: Array<string> = [];
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: async () => {
            steps.push("booted");
            return {};
          },
          setMcpServers: async () => {
            steps.push("registered");
            return { added: ["t3-code"], removed: [], errors: {} };
          },
          mcpServerStatus: async () => connectedT3McpStatus,
          close: vi.fn(),
          [Symbol.asyncDispose]: async () => {},
        }) as unknown as ClaudeSdk.Query,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { resume, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({
      ...resumedMcpQueryInput,
      options: { ...options, sessionId: resume },
      onStartupPhase: (phase) => Effect.sync(() => steps.push(phase ?? "ended")),
    });
    yield* session.close;

    assert.deepEqual(steps, ["booted", "mcp", "registered", "ended"]);
  }).pipe(Effect.provide(realQueryRunner)),
);
it.effect("retries a fresh session once after MCP registration times out", () =>
  Effect.gen(function* () {
    const registrationStarted = Promise.withResolvers<void>();
    const disposed = vi.fn(async () => {});
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
      const first = querySpy.mock.calls.length === 1;
      return {
        initializationResult: async () => ({}),
        setMcpServers: () => {
          registrationStarted.resolve();
          return first
            ? new Promise<ClaudeSdk.McpSetServersResult>(() => {})
            : Promise.resolve({ added: ["t3-code"], removed: [], errors: {} });
        },
        mcpServerStatus: async () => connectedT3McpStatus,
        close: vi.fn(),
        [Symbol.asyncDispose]: disposed,
      } as unknown as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { resume, ...options } = resumedMcpQueryInput.options;
    const phases: Array<string> = [];
    const opening = yield* runner
      .open({
        ...resumedMcpQueryInput,
        options: { ...options, sessionId: resume },
        onStartupPhase: (phase) => Effect.sync(() => phases.push(phase ?? "ended")),
      })
      .pipe(Effect.result, Effect.forkChild);
    yield* Effect.promise(() => registrationStarted.promise);
    yield* TestClock.adjust("90 seconds");
    const result = yield* Fiber.join(opening);
    // The replacement CLI boots without the timed-out attempt's phase.
    assert.deepEqual(phases, ["mcp", "ended", "mcp", "ended"]);

    assert.equal(result._tag, "Success");
    if (result._tag === "Success") yield* result.success.close;
    assert.equal(querySpy.mock.calls.length, 2);
    assert.equal(disposed.mock.calls.length, 1);
    // A fresh ID may already have a transcript, so the retry must not open it as fresh again.
    const retry = querySpy.mock.calls[1]![0].options;
    assert.isFalse(retry?.sessionId === resume && retry?.resume === undefined);
  }).pipe(Effect.provide(realQueryRunner)),
);
it.effect.each([
  ["opens after a slow CLI boot", "120 seconds", true],
  ["times out a CLI that never boots", "5 minutes", false],
] as const)("%s", ([, bootWait, boots]) =>
  Effect.gen(function* () {
    const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const booted = Promise.withResolvers<void>();
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
      const waiting = attempts[querySpy.mock.calls.length - 1]!;
      return {
        initializationResult: () => {
          waiting.resolve();
          return booted.promise;
        },
        // The CLI answers control requests only after it has booted.
        setMcpServers: async () => {
          waiting.resolve();
          await booted.promise;
          return { added: ["t3-code"], removed: [], errors: {} };
        },
        mcpServerStatus: async () => connectedT3McpStatus,
        close: vi.fn(),
        [Symbol.asyncDispose]: async () => {},
      } as unknown as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { resume, ...options } = resumedMcpQueryInput.options;
    const opening = yield* runner
      .open({ ...resumedMcpQueryInput, options: { ...options, sessionId: resume } })
      .pipe(Effect.result, Effect.forkChild);
    yield* Effect.promise(() => attempts[0]!.promise);
    yield* TestClock.adjust(bootWait);
    if (boots) booted.resolve();
    else {
      yield* Effect.promise(() => attempts[1]!.promise);
      yield* TestClock.adjust(bootWait);
    }
    const result = yield* Fiber.join(opening);

    assert.equal(result._tag, boots ? "Success" : "Failure");
    assert.equal(querySpy.mock.calls.length, boots ? 1 : 2);
    if (result._tag === "Success") yield* result.success.close;
    else
      assert.equal(
        makeProviderFailure({
          cause: { _tag: "ProviderAdapterTurnStartError", cause: result.failure },
        }).message,
        "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs.",
      );
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect.each([
  {
    pause: "sleep",
    message:
      "Claude timed out while registering its MCP tools after the computer slept. Retry the turn if it does not start again by itself.",
  },
  {
    pause: "stall",
    message:
      "Claude timed out while registering its MCP tools because the server stalled. Its stalls are logged to event-loop-stalls.ndjson in the server's logs folder, ~/.t3/userdata/logs by default. Retry the turn if it does not start again by itself.",
  },
] as const)("does not count a $pause against MCP registration, and names it", (row) =>
  Effect.scoped(
    Effect.gen(function* () {
      const registrations = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
        const started = registrations[querySpy.mock.calls.length - 1]!;
        return {
          initializationResult: async () => ({}),
          setMcpServers: () => {
            started.resolve();
            return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
          },
          [Symbol.asyncDispose]: async () => {},
        } as unknown as ClaudeSdk.Query;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const mac = yield* sleepingTestClock;
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const opening = yield* runner
        .open(resumedMcpQueryInput)
        .pipe(Effect.result, mac.provide, Effect.forkChild);
      yield* Effect.promise(() => registrations[0]!.promise);
      yield* TestClock.adjust("90 seconds");
      // The retry is the last attempt, so its pause is the one the error names.
      yield* Effect.promise(() => registrations[1]!.promise);
      yield* TestClock.adjust("10 seconds");
      mac[row.pause]("15 minutes");
      yield* TestClock.adjust("80 seconds");
      // 89 awake seconds: the second the pause interrupted does not count.
      assert.isUndefined(opening.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(opening);

      assert.equal(result._tag, "Failure");
      if (result._tag !== "Failure") return;
      assert.equal(makeProviderFailure({ cause: result.failure }).message, row.message);
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

/** Bash's own defaults: exported, they make `holdProcessGroup` start a command unheld. */
const UNHOLDABLE_SHELLOPTS = "braceexpand:hashall:interactive-comments";
// Not this process's environment, whose shell settings could leave a held row unheld.
const HELD_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
const UNHELD_ENV = { ...HELD_ENV, SHELLOPTS: UNHOLDABLE_SHELLOPTS };

/** That `cli` started with `env` runs held exactly where `held` says the host can hold it. */
const assertHoldMode = (cli: string, env: NodeJS.ProcessEnv, held: boolean) =>
  assert.strictEqual(
    holdProcessGroup({ command: cli, args: [], env }, { fd: 3 }) !== undefined,
    held && hostHoldsProcessGroups(env),
  );

function fakeClaudeCli(script: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-cli-"));
  const cli = NodePath.join(dir, "claude");
  NodeFS.writeFileSync(cli, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return cli;
}

const openFakeCli = (cli: string, env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const runner = yield* ClaudeAgentSdkQueryRunner;
    return yield* runner.open({
      threadId: ThreadId.make("thread-fake-cli"),
      providerSessionId: ProviderSessionId.make("session-fake-cli"),
      options: {
        sessionId: "native-session-fake-cli",
        model: "claude-sonnet-4-6",
        tools: [],
        permissionMode: "default",
        pathToClaudeCodeExecutable: cli,
        ...(env === undefined ? {} : { env }),
      },
    });
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude CLI process", () => {
  // The leftover child holds a FIFO open; its death produces EOF without polling.
  it.effect.each([
    ["held where it can be", HELD_ENV, true],
    ["unheld", UNHELD_ENV, false],
  ] as const)("stops what the CLI left running when the session closes, %s", ([, env, held]) =>
    Effect.gen(function* () {
      // The leftover runs until something ends it or `stop` ends.
      const cli = fakeClaudeCli(
        ['dir=$(dirname "$0")', 'cat "$dir/stop" > "$dir/alive" &', "cat > /dev/null"].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      const stop = NodePath.join(dir, "stop");
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive"), stop]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          // A leftover the session left running reads EOF; one it ended left no reader.
          try {
            const { O_NONBLOCK, O_WRONLY } = NodeFS.constants;
            NodeFS.closeSync(NodeFS.openSync(stop, O_WRONLY | O_NONBLOCK));
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== "ENXIO") throw cause;
          }
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      assertHoldMode(cli, env, held);
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const stopped = yield* Deferred.make<string>();
      const session = yield* openFakeCli(cli, env).pipe(
        Effect.provide(
          realQueryRunner.pipe(
            Layer.provide(
              Layer.succeed(AgentScope, {
                ...AgentScope.defaultValue(),
                wrap: ({ command, args }) =>
                  Effect.succeed({ command, args, unit: "t3code-claude-test.scope" }),
                stop: (unit) => Deferred.succeed(stopped, unit).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
      );
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
      assert.strictEqual(yield* Deferred.await(stopped), "t3code-claude-test.scope");
    }),
  );

  const startupDeathStderr = "error: An internal error occurred (EPERM) at /Users/private-16297";

  const failStartup = (stderr = startupDeathStderr) =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(`printf '%s\\n' '${stderr}' >&2\nexit 1`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
      if (!Exit.isFailure(exit)) throw new Error("Expected the CLI's exit to fail the stream");
      return exit.cause;
    });

  it.effect("names Claude Code's exit code when it exits before answering", () =>
    Effect.gen(function* () {
      const cause = yield* failStartup();
      const { message } = makeProviderFailure({
        cause: Cause.squash(cause),
        class: "transport_error",
      });
      assert.include(message, "exited");
      assert.include(message, "code 1");
      assert.notInclude(message, "private-16297");
    }),
  );

  it.effect(
    "asks for Anthropic's updated terms when Claude refuses to start until they are reviewed",
    () =>
      Effect.gen(function* () {
        const cause = yield* failStartup(
          "[ACTION REQUIRED] An update to our Consumer Terms and Privacy Policy has taken effect on October 8, 2025. You must run `claude` to review the updated terms.",
        );
        const { message } = makeProviderFailure({
          cause: Cause.squash(cause),
          class: "transport_error",
        });
        assert.include(message, "Consumer Terms");
        assert.include(message, "Sign in");
      }),
  );

  it.effect("keeps the CLI's startup stderr for the server log", () =>
    Effect.gen(function* () {
      assert.include(Cause.pretty(yield* failStartup()), startupDeathStderr);
    }),
  );

  // The default AgentScope is what macOS gets: no systemd scope to catch a job outside the CLI's group.
  it.effect("stops a job the CLI started in its own process group when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  // Live clock: the job is found by polling while the CLI runs, and the CLI exits on its own.
  it.live("stops a job the CLI started in its own process group when the CLI exits", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          "sleep 3",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  const processRow = (pid: number, ppid: number, startedSecond: number) => ({
    pid,
    ppid,
    pgid: pid,
    startTimeSeconds: startedSecond,
  });
  const byNumber = (left: number, right: number) => left - right;

  it.effect(
    "keeps only the descendants the CLI still has running, however many jobs it ran",
    () => {
      let table: ReadonlyArray<ReturnType<typeof processRow>> = [];
      const tracker = makeClaudeDescendantPoll(Effect.sync(() => table)).track(1000);
      const jobs = (poll: number) => [0, 1, 2, 3].map((job) => 1100 + poll * 4 + job);
      return Effect.gen(function* () {
        for (let poll = 0; poll < 50; poll++) {
          table = [
            processRow(1000, 10, 0),
            processRow(1001, 1000, 0),
            // A job that outlives the shell that started it is re-parented.
            ...(poll === 0 ? [processRow(1003, 1000, 0)] : []),
            processRow(1002, poll === 0 ? 1003 : 1, 0),
            ...jobs(poll).map((pid) => processRow(pid, 1001, 1)),
          ];
          yield* tracker.refresh;
          // A failed `ps` reads as no rows.
          table = [];
          yield* tracker.refresh;
        }
        assert.strictEqual(tracker.tracked.size, 6);
        assert.deepStrictEqual(
          [...tracker.tracked.values()].map((row) => row.pid).toSorted(byNumber),
          [1001, 1002, ...jobs(49)],
        );
      });
    },
  );

  it.effect(
    "stops at exit only what the CLI left running, never a process that took a job's pid",
    () => {
      const orphan = processRow(1300, 1, 1);
      // Unrelated processes take both finished jobs' pids, one in the second its job started.
      const unrelated = [processRow(1100, 1, 2), processRow(1200, 1, 1)];
      const tables = [
        [
          processRow(1000, 10, 0),
          processRow(1001, 1000, 0),
          processRow(1100, 1001, 1),
          processRow(1200, 1001, 1),
          processRow(1300, 1001, 1),
        ],
        [processRow(1000, 10, 0), orphan],
        [processRow(1000, 10, 0), ...unrelated, orphan],
        [...unrelated, orphan],
      ];
      const tracker = makeClaudeDescendantPoll(Effect.sync(() => tables.shift() ?? [])).track(1000);
      return Effect.gen(function* () {
        yield* tracker.refresh;
        yield* tracker.refresh;
        yield* tracker.refresh;
        assert.deepStrictEqual(
          (yield* tracker.leftovers).map((row) => row.pid),
          [1300],
        );
      });
    },
  );

  it.effect("rejects a same-second pid reuse after an intervening lower precision snapshot", () => {
    const cli = processRow(1000, 10, 0);
    const child = processRow(1100, 1000, 1);
    const orphan = { ...child, ppid: 1 };
    const tables = [
      [cli, { ...child, startTimeMicros: 1000001 }],
      [cli, orphan],
      [{ ...orphan, startTimeMicros: 1000002 }, processRow(1101, orphan.pid, 2)],
    ];
    const tracker = makeClaudeDescendantPoll(Effect.sync(() => tables.shift() ?? [])).track(
      cli.pid,
    );
    return Effect.gen(function* () {
      yield* tracker.refresh;
      yield* tracker.refresh;
      assert.deepStrictEqual(yield* tracker.leftovers, []);
    });
  });

  // The poll and a session close read the table independently. The older table still lists a
  // re-parented job and the child it just started; the newer one lists a job started since.
  it.effect(
    "stops at exit what the poll and a session close found, reading at the same time",
    () => {
      type Table = ReadonlyArray<ReturnType<typeof processRow>>;
      const cli = processRow(1000, 10, 0);
      const olderReadStarted = Deferred.makeUnsafe<void>();
      const olderRead = Deferred.makeUnsafe<Table>();
      let read: Effect.Effect<Table> = Effect.succeed([
        cli,
        processRow(1001, 1000, 0),
        processRow(1100, 1001, 1),
      ]);
      const tracker = makeClaudeDescendantPoll(Effect.suspend(() => read)).track(1000);
      return Effect.gen(function* () {
        yield* tracker.refresh;
        read = Deferred.succeed(olderReadStarted, undefined).pipe(
          Effect.andThen(Deferred.await(olderRead)),
        );
        const older = yield* tracker.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(olderReadStarted);
        read = Effect.succeed([cli, processRow(1200, 1, 1), processRow(1300, 1000, 2)]);
        const newer = yield* tracker.refresh.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(olderRead, [
          cli,
          processRow(1100, 1, 1),
          processRow(1200, 1100, 1),
        ]);
        yield* Fiber.join(older);
        yield* Fiber.join(newer);
        read = Effect.succeed([processRow(1200, 1, 1), processRow(1300, 1, 2)]);
        assert.deepStrictEqual(
          (yield* tracker.leftovers).map((row) => row.pid).toSorted(byNumber),
          [1200, 1300],
        );
      });
    },
  );

  it.effect("reads the process table once per poll for every working CLI", () => {
    let reads = 0;
    const descendantPoll = makeClaudeDescendantPoll(
      Effect.sync(() => {
        reads++;
        return [
          processRow(1000, 10, 0),
          processRow(1100, 1000, 1),
          processRow(2000, 10, 0),
          processRow(2100, 2000, 1),
        ];
      }),
    );
    const first = descendantPoll.track(1000);
    const second = descendantPoll.track(2000);
    return Effect.gen(function* () {
      first.work();
      second.work();
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 1);
      assert.deepStrictEqual(
        [...first.tracked.values()].map((row) => row.pid),
        [1100],
      );
      assert.deepStrictEqual(
        [...second.tracked.values()].map((row) => row.pid),
        [2100],
      );
      yield* first.leftovers;
      assert.isTrue(descendantPoll.hasLive());
      // A settled turn reads the table once more, then idles out of polls.
      yield* second.settle;
      assert.strictEqual(reads, 3);
      assert.isFalse(descendantPoll.hasLive());
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 3);
    });
  });

  it.effect(
    "does not record a poll's table into a CLI that started working after the read began",
    () => {
      const readStarted = Deferred.makeUnsafe<void>();
      const table = Deferred.makeUnsafe<ReadonlyArray<ReturnType<typeof processRow>>>();
      const descendantPoll = makeClaudeDescendantPoll(
        Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Deferred.await(table))),
      );
      return Effect.gen(function* () {
        const first = descendantPoll.track(1000);
        first.work();
        const polling = yield* descendantPoll.poll.pipe(Effect.forkChild);
        yield* Deferred.await(readStarted);
        // The earlier process at pid 2000 exited and the pid went to a newly tracked CLI.
        const late = descendantPoll.track(2000);
        late.work();
        yield* Deferred.succeed(table, [
          processRow(1000, 10, 0),
          processRow(1100, 1000, 1),
          processRow(2000, 10, 0),
          processRow(2100, 2000, 1),
        ]);
        yield* Fiber.join(polling);
        assert.deepStrictEqual(
          [...first.tracked.values()].map((row) => row.pid),
          [1100],
        );
        assert.strictEqual(late.tracked.size, 0);
      });
    },
  );

  it.effect("reads the CLI's process tree once when its turn ends and not while it is idle", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `while read -r line; do case "$line" in *'"type":"user"'*) break;; esac; done`,
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          `echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"native-session-fake-cli"}'`,
          'read -r _ < "$dir/exit"',
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "exit")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();
      let listings = 0;
      const countingSpawner = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand" && command.command === "ps") listings += 1;
            return spawner.spawn(command);
          });
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          layerQueryRunner.pipe(
            Layer.provide(countingSpawner),
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      const turnEnded = yield* Deferred.make<void>();
      yield* session.messages.pipe(
        Stream.tap((message) =>
          message.type === "result" ? Deferred.succeed(turnEnded, undefined) : Effect.void,
        ),
        Stream.runDrain,
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* session.offer({
        type: "user",
        message: { role: "user", content: "Start a job." },
        parent_tool_use_id: null,
        session_id: "native-session-fake-cli",
      });
      yield* Deferred.await(turnEnded);
      const listingsAtTurnEnd = listings;
      yield* TestClock.adjust("1 minute");
      // The CLI exits on its own, so only the turn-end read can have recorded the job.
      yield* Effect.promise(() => NodeFS.promises.writeFile(NodePath.join(dir, "exit"), "\n"));
      yield* Effect.promise(() => leftoverStopped);
      assert.equal(listings, listingsAtTurnEnd + 1);
    }),
  );

  const rootRefusal =
    "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";

  const startupFailureMessage = (stderr: string) =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(`printf '%s\\n' '${stderr}' >&2\nexit 1`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli);
      const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      return Exit.isFailure(exit)
        ? makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message
        : "";
    });

  // Startup stderr can carry paths, tokens, or settings, so only the known
  // refusal reaches the failure the client shows.
  it.effect("keeps other startup stderr out of the turn failure", () =>
    Effect.gen(function* () {
      const surrounded = yield* startupFailureMessage(
        `token=sk-private-123\n${rootRefusal}\nat /home/private/settings.json`,
      );
      assert.include(surrounded, rootRefusal);
      assert.notInclude(surrounded, "sk-private-123");
      assert.notInclude(surrounded, "/home/private");

      const unknown = yield* startupFailureMessage("token=sk-private-123");
      assert.notInclude(unknown, "sk-private-123");
      // The exit status carries no private text and tells the user the CLI itself died.
      assert.include(unknown, "Claude Code process exited with code 1");

      const missingConversation = yield* startupFailureMessage(
        "No conversation found with session ID: sk-private-123",
      );
      assert.include(missingConversation, "could not find this conversation");
      assert.notInclude(missingConversation, "sk-private-123");
    }).pipe(Effect.provide(realQueryRunner)),
  );

  // What Claude Code writes when the session store behind --resume is gone.
  it.effect("names a resumed conversation Claude Code cannot find", () =>
    Effect.gen(function* () {
      const missing = "No conversation found with session ID: native-session-fake-cli";
      const result = JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 0,
        duration_ms: 0,
        duration_api_ms: 0,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        permission_denials: [],
        errors: [missing],
        session_id: "native-session-fake-cli",
        uuid: "00000000-0000-4000-8000-000000000000",
      });
      const cli = fakeClaudeCli(
        `printf '%s\\n' '${result}'\nprintf '%s\\n' '${missing}' >&2\nexit 1`,
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli);
      const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.include(
          makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message,
          "could not find this conversation",
        );
      }
    }).pipe(Effect.provide(realQueryRunner)),
  );

  // The CLI keeps running its turn after its pipes close, so a server that
  // crashed would leave it working next to the session it resumes.
  it.effect.each([
    ["held where it can be", HELD_ENV, true],
    // Bash cannot pass an exported SHELLOPTS on as given, so nothing holds the group.
    ["unheld", UNHELD_ENV, false],
    // Where `sh` is bash, its watcher would take these options too.
    ["unheld, with errexit", { ...HELD_ENV, SHELLOPTS: `${UNHOLDABLE_SHELLOPTS}:errexit` }, false],
    [
      "unheld, with job control",
      { ...HELD_ENV, SHELLOPTS: `${UNHOLDABLE_SHELLOPTS}:monitor` },
      false,
    ],
  ] as const)("stops the CLI when the server that started it goes away, %s", ([, env, held]) =>
    Effect.gen(function* () {
      // As one process, as the CLI's own job control would start a child in another group.
      const cli = fakeClaudeCli(
        ['dir=$(dirname "$0")', 'exec sleep 600 > "$dir/alive"'].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      assertHoldMode(cli, env, held);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      const child = spawnClaudeProcessGroup({
        command: cli,
        args: [],
        cwd: dir,
        env,
        // @effect-diagnostics-next-line abortControllerInEffect:off - This crash fixture closes pipes itself; aborting on test teardown raises an unrelated process error.
        signal: new AbortController().signal,
      }) as NodeChildProcess.ChildProcess;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ownProcessGroup(child, undefined).signal("SIGKILL");
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const turnStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const turnStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      const cliExited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      alive.resume();
      yield* Effect.promise(() => turnStarted);

      // A dying server's descriptors close; the kernel would do this for it.
      for (const pipe of child.stdio) pipe?.destroy();
      yield* Effect.promise(() => turnStopped);
      yield* Effect.promise(() => cliExited);
    }),
  );

  // A native cwd makes libuv wait for chdir, which a hung mount stalls with the whole server.
  it.effect("enters the cwd in the child, so a missing one fails the CLI and not the spawn", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli('pwd -P > "$(dirname "$0")/cwd"');
      const dir = NodePath.dirname(cli);
      const workspace = NodePath.join(dir, "work space");
      NodeFS.mkdirSync(workspace);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const exitCode = (cwd: string) =>
        Effect.promise(
          () =>
            new Promise<number | null>((resolve) =>
              spawnClaudeProcessGroup({
                command: cli,
                args: [],
                cwd,
                env: process.env,
                signal: new AbortController().signal,
              }).once("exit", resolve),
            ),
        );
      assert.equal(yield* exitCode(workspace), 0);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(dir, "cwd"), "utf8"),
        `${NodeFS.realpathSync(workspace)}\n`,
      );
      assert.equal(yield* exitCode(NodePath.join(dir, "missing")), 125);
    }),
  );

  // A restarted server reaps recorded CLIs, so a CLI must never run before its record exists.
  it.effect("records the CLI before it runs and forgets it once it exits", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        ['dir=$(dirname "$0")', 'printf \'%s %s\' "$$" "$(cat "$dir/record")" > "$dir/seen"'].join(
          "\n",
        ),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "seen")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const forgotten = yield* Deferred.make<void>();
      let registered = 0;
      spawnClaudeProcessGroup(
        {
          command: cli,
          args: [],
          cwd: dir,
          env: process.env,
          // @effect-diagnostics-next-line abortControllerInEffect:off - The CLI exits on its own.
          signal: new AbortController().signal,
        },
        undefined,
        undefined,
        undefined,
        (pid) => {
          registered = pid;
          NodeFS.writeFileSync(NodePath.join(dir, "record"), String(pid));
          return () => Deferred.doneUnsafe(forgotten, Effect.void);
        },
      );
      const seen = yield* Effect.promise(() =>
        NodeFS.promises.readFile(NodePath.join(dir, "seen"), "utf8"),
      );
      assert.equal(seen, `${registered} ${registered}`);
      yield* Deferred.await(forgotten);
    }),
  );

  it.effect.each([
    ["held where it can be", HELD_ENV, true],
    // The group's other member is then the CLI's child.
    ["unheld", UNHELD_ENV, false],
  ] as const)(
    "leaves the CLI's group to what keeps its number at the CLI's exit, %s",
    ([, env, held]) =>
      Effect.gen(function* () {
        // Exits once SIGUSR1 ended the rest of its group and it reaped them, freeing the number.
        const cli = fakeClaudeCli(
          [
            "exec python3 -c '",
            "import os, signal",
            "signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGUSR1})",
            'print("started", flush=True)',
            "signal.sigwait({signal.SIGUSR1})",
            "try: os.waitpid(-1, 0)",
            "except ChildProcessError: pass",
            "'",
          ].join("\n"),
        );
        const dir = NodePath.dirname(cli);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        assertHoldMode(cli, env, held);
        const exitHandled = Promise.withResolvers<void>();
        const child = spawnClaudeProcessGroup(
          {
            command: cli,
            args: [],
            cwd: dir,
            env,
            // @effect-diagnostics-next-line abortControllerInEffect:off - The CLI exits by itself, not by an abort.
            signal: new AbortController().signal,
          },
          () => exitHandled.resolve(),
        ) as NodeChildProcess.ChildProcess;
        const started = new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
        yield* Effect.promise(() => started);

        const group = -child.pid!;
        const signalsToGroup = (pid: number, signal: string | number | undefined) =>
          pid === group && signal !== 0 && signal !== "SIGUSR1";
        // Recorded and not sent, as the number may be free once the CLI exits.
        const send = process.kill.bind(process);
        const kill = yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(process, "kill")
              .mockImplementation((pid, signal) =>
                signalsToGroup(pid, signal) ? true : send(pid, signal),
              ),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        ownProcessGroup(child, undefined).signal("SIGUSR1");
        yield* Effect.promise(() => exitHandled.promise);

        assert.deepEqual(
          kill.mock.calls.filter(([pid, signal]) => signalsToGroup(pid, signal)),
          [],
        );
      }),
  );

  it.effect("marks the CLI's jobs with its thread and counts it as an agent until it exits", () => {
    let runningAgents = 0;
    let releaseAgent!: () => void;
    const agentReleased = new Promise<void>((resolve) => (releaseAgent = resolve));
    const runner = layerQueryRunner.pipe(
      Layer.provide(
        Layer.mock(PortScanner.PortDiscovery)({
          trackAgent: () => {
            runningAgents += 1;
            return () => {
              runningAgents -= 1;
              releaseAgent();
            };
          },
        }),
      ),
      Layer.provide(
        Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `printf '%s' "$${PortScanner.AGENT_THREAD_ENV}" > "$dir/thread"`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "thread")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const threadRead = new Promise<string>((resolve) => {
        let thread = "";
        NodeFS.createReadStream(NodePath.join(dir, "thread"), "utf8")
          .on("data", (chunk) => (thread += chunk))
          .once("end", () => resolve(thread));
      });

      const session = yield* openFakeCli(cli);
      assert.equal(yield* Effect.promise(() => threadRead), "thread-fake-cli");
      assert.equal(runningAgents, 1);
      yield* session.close;
      yield* Effect.promise(() => agentReleased);
      assert.equal(runningAgents, 0);
    }).pipe(Effect.provide(runner));
  });

  it.effect("runs Claude's commands through the shell stand-in its scope provides", () => {
    let requested: ReadonlyArray<string> | undefined;
    const scope = Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      wrap: ({ command, commandShells }) =>
        Effect.sync(() => {
          requested = commandShells;
          return {
            command,
            args: [],
            unit: "t3code-claude-test.scope",
            commandShell: {
              path: "/state/agent-shells/zsh",
              env: { T3CODE_SHELL_SCOPE_SHELL: "/bin/zsh", T3CODE_SHELL_SCOPE_SLICE: "s.slice" },
            },
          };
        }),
    });
    return Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `printf '%s|%s|%s|%s' "$CLAUDE_CODE_SHELL" "$T3CODE_SHELL_SCOPE_SHELL" "$T3CODE_SHELL_SCOPE_SLICE" "$KEPT" > "$dir/shell"`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "shell")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const shellRead = new Promise<string>((resolve) => {
        let shell = "";
        NodeFS.createReadStream(NodePath.join(dir, "shell"), "utf8")
          .on("data", (chunk) => (shell += chunk))
          .once("end", () => resolve(shell));
      });

      const session = yield* openFakeCli(cli, {
        ...HELD_ENV,
        SHELL: "/bin/zsh",
        KEPT: "yes",
      }).pipe(Effect.provide(realQueryRunner.pipe(Layer.provide(scope))));

      assert.equal(
        yield* Effect.promise(() => shellRead),
        "/state/agent-shells/zsh|/bin/zsh|s.slice|yes",
      );
      assert.deepEqual(requested, ["/bin/zsh", "zsh", "bash"]);
      yield* session.close;
    });
  });

  it.effect("runs a script-entry CLI below the server's CPU priority", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-cli-"));
      const cli = NodePath.join(dir, "cli.mjs");
      NodeFS.writeFileSync(
        cli,
        [
          'import * as NodeFS from "node:fs";',
          'import * as NodeOS from "node:os";',
          'NodeFS.writeFileSync(new URL("./priority", import.meta.url), String(NodeOS.getPriority()));',
          "process.stdin.resume();",
        ].join("\n"),
      );
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "priority")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const priorityRead = new Promise<string>((resolve) => {
        let priority = "";
        NodeFS.createReadStream(NodePath.join(dir, "priority"), "utf8")
          .on("data", (chunk) => (priority += chunk))
          .once("end", () => resolve(priority));
      });

      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      const priority = Number(yield* Effect.promise(() => priorityRead));
      yield* session.close;

      // `nice` takes a macOS process to 20 but a Linux one only to 19.
      const maxNice = isDarwinHost ? 20 : 19;
      assert.equal(priority, Math.min(maxNice, NodeOS.getPriority() + AGENT_NICE_INCREMENT));
    }),
  );
});

// Node ends only the CLI on Windows, so what it started, such as its MCP servers, outlives it there.
describe.runIf(isWindowsHost)("the Claude CLI on Windows", () => {
  it.live("has ended what the CLI left running once its session has closed", () =>
    Effect.gen(function* () {
      const leftover = yield* leaderLeavingChild({ untilInputEnds: true });
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-cli-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const cli = NodePath.join(dir, "cli.js");
      NodeFS.writeFileSync(cli, leftover.source);

      yield* Effect.gen(function* () {
        const session = yield* openFakeCli(cli);
        const pid = yield* leftover.started;
        yield* session.close;
        assert.strictEqual(probeProcess(pid).state, "gone");
      }).pipe(Effect.provide(realQueryRunner));

      yield* leftover.ended;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
