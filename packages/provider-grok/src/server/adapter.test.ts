import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { readFinishedLines } from "@t3tools/shared/testing/finishedLines";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { GrokSettings } from "../settings.ts";
import { makeGrokAcpAdapterFlavor, makeGrokAdapterV2 } from "./adapter.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  SecureRandom.layerWebCrypto,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const DEFAULT_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({});
const instanceId = ProviderInstanceId.make("grok");
const select = (model: string, reasoningEffort?: string): ModelSelection => ({
  instanceId,
  model,
  ...(reasoningEffort === undefined
    ? {}
    : { options: [{ id: "reasoningEffort", value: reasoningEffort }] }),
});

const ModelRequest = Schema.Struct({
  method: Schema.String,
  params: Schema.Struct({
    modelId: Schema.optional(Schema.String),
    configId: Schema.optional(Schema.String),
    value: Schema.optional(Schema.String),
    _meta: Schema.optional(Schema.Struct({ reasoningEffort: Schema.optional(Schema.String) })),
  }),
});
const decodeModelRequest = Schema.decodeUnknownSync(Schema.fromJsonString(ModelRequest));

/** The model and effort writes Grok received, in wire order. */
function modelWrites(requestLogPath: string): ReadonlyArray<string> {
  return readFinishedLines(requestLogPath)
    .filter(
      (line) =>
        line.includes('"session/set_model"') || line.includes('"session/set_config_option"'),
    )
    .map((line) => {
      const { method, params } = decodeModelRequest(line);
      return method === "session/set_model"
        ? `set_model ${params.modelId}${params._meta?.reasoningEffort ? ` effort=${params._meta.reasoningEffort}` : ""}`
        : `set_config_option ${params.configId}=${params.value}`;
    });
}

/**
 * Opens a Grok session on the first selection, then runs one turn per later
 * selection on the same live session. Returns the model and effort writes each
 * step sent.
 */
const writesPerSelection = (
  selections: ReadonlyArray<ModelSelection>,
  agentEnvironment: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-grok-effort-" });
    const requestLogPath = path.join(directory, "requests.ndjson");
    yield* fileSystem.writeFileString(requestLogPath, "");
    const agentPath = yield* path.fromFileUrl(
      new URL("./testFixtures/grok-model-selection-agent.mjs", import.meta.url),
    );
    const adapter = yield* makeGrokAdapterV2({
      instanceId,
      settings: DEFAULT_GROK_SETTINGS,
      environment: {},
      hostPlatform: yield* HostProcess.Platform,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: (runtimeInput) =>
        Effect.gen(function* () {
          const context = yield* Layer.build(
            AcpSessionRuntime.layer({
              ...runtimeInput,
              spawn: {
                command: process.execPath,
                args: [agentPath],
                cwd: runtimeInput.cwd,
                env: { ...agentEnvironment, T3_ACP_REQUEST_LOG_PATH: requestLogPath },
              },
              authMethodId: "cached_token",
            }),
          );
          return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
            Effect.provide(context),
          );
        }),
    });
    const threadId = ThreadId.make("grok-effort-thread");
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: directory,
    });
    const [first, ...rest] = selections;
    if (first === undefined) return [];
    const writes: Array<ReadonlyArray<string>> = [];
    const step = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const before = modelWrites(requestLogPath).length;
        const result = yield* effect;
        writes.push(modelWrites(requestLogPath).slice(before));
        return result;
      });
    const runtime = yield* step(
      adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-effort-session"),
        modelSelection: first,
        runtimePolicy,
      }),
    );
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: first,
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    for (const [index, modelSelection] of rest.entries()) {
      const ordinal = index + 1;
      const suffix = `${threadId}:${ordinal}`;
      yield* step(
        runtime.startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("grok-effort-project"),
            title: "Grok effort",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make(`run:${suffix}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt:${suffix}`),
          rootNodeId: NodeId.make(`node:${suffix}`),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`message:${suffix}`),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        }),
      );
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
    }
    return writes;
  }).pipe(Effect.scoped, Effect.provide(layerTest));

describe("Grok reasoning effort", () => {
  // Grok's session starts at xhigh on grok-4.6. grok-4.6-fast offers only
  // high and low, and resets to high when a switch carries no effort.
  const selections = [
    select("grok-4.6", "low"),
    select("grok-4.6", "high"),
    select("grok-4.6"),
    select("grok-4.6", "high"),
    select("grok-4.6-fast", "xhigh"),
    select("grok-4.6", "low"),
  ];

  it.live("protocol 1 carries the selected effort on session/set_model", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* writesPerSelection(selections, { T3_GROK_MOCK_PROTOCOL: "1" }), [
        ["set_model grok-4.6 effort=low"],
        ["set_model grok-4.6 effort=high"],
        [],
        ["set_model grok-4.6 effort=high"],
        ["set_model grok-4.6-fast"],
        ["set_model grok-4.6 effort=low"],
      ]);
    }),
  );

  it.live("newer protocols write the session's own reasoning_effort option", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* writesPerSelection(selections, { T3_GROK_MOCK_PROTOCOL: "2" }), [
        ["set_config_option reasoning_effort=low"],
        ["set_config_option reasoning_effort=high"],
        [],
        [],
        ["set_config_option model=grok-4.6-fast"],
        ["set_config_option model=grok-4.6", "set_config_option reasoning_effort=low"],
      ]);
    }),
  );

  it.live("an effort Grok refuses keeps the model switch and opens the session", () =>
    Effect.gen(function* () {
      const refused = [select("grok-4.6-fast", "low")];
      assert.deepEqual(
        yield* writesPerSelection(refused, {
          T3_GROK_MOCK_PROTOCOL: "1",
          T3_GROK_MOCK_REJECT_EFFORT: "low",
        }),
        [["set_model grok-4.6-fast effort=low", "set_model grok-4.6-fast"]],
      );
      assert.deepEqual(
        yield* writesPerSelection(refused, {
          T3_GROK_MOCK_PROTOCOL: "2",
          T3_GROK_MOCK_REJECT_EFFORT: "low",
        }),
        [["set_config_option model=grok-4.6-fast", "set_config_option reasoning_effort=low"]],
      );
    }),
  );
});

it.effect("a steer reaches Grok as an interjection that carries its images", () =>
  Effect.gen(function* () {
    const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
    let reply: unknown = { result: { status: "queued" } };
    const runtime = {
      request: (method: string, params: unknown) => {
        requests.push({ method, params });
        return Effect.succeed(reply);
      },
    } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
    const steering = makeGrokAcpAdapterFlavor(
      { makeRuntime: () => Effect.never } as unknown as Parameters<
        typeof makeGrokAcpAdapterFlavor
      >[0],
      "/home/ada",
    ).steering!;
    const image = { type: "image", data: "aGk=", mimeType: "image/png" } as const;

    assert.isUndefined(yield* steering.send(runtime, "session-1", "Look at this", [image]));
    yield* steering.send(runtime, "session-1", "Text only", []);
    assert.deepEqual(requests, [
      {
        method: "_x.ai/interject",
        params: { sessionId: "session-1", text: "Look at this", content: [image] },
      },
      { method: "_x.ai/interject", params: { sessionId: "session-1", text: "Text only" } },
    ]);

    reply = { result: { status: "rejected" } };
    const refused = yield* steering.send(runtime, "session-1", "Late", []).pipe(Effect.flip);
    assert.strictEqual(refused._tag, "AcpRequestError");
  }),
);

it.effect(
  "forwards thread processEnvironment (including GIT_TRACE2_EVENT) into Grok runtime spawn",
  () =>
    Effect.gen(function* () {
      const capturedEnvs: Array<Record<string, string | undefined> | undefined> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          const env = command.options.env;
          capturedEnvs.push(
            env === undefined
              ? undefined
              : Object.fromEntries(
                  Object.entries(env).map(([key, value]) => [
                    key,
                    typeof value === "string" ? value : undefined,
                  ]),
                ),
          );
        }
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            pathOrDescriptor: "grok",
          }),
        );
      });
      const flavor = makeGrokAcpAdapterFlavor(
        {
          instanceId,
          settings: { ...DEFAULT_GROK_SETTINGS, binaryPath: process.execPath },
          environment: { GROK_BASE: "1", GIT_TRACE2_EVENT: "/stale/grok-trace" },
          hostPlatform: yield* HostProcess.Platform,
          selfInvocation: yield* resolveSelfInvocation(),
        },
        "/home/ada",
      );
      const reportedSpawnEnvs: Array<Readonly<NodeJS.ProcessEnv>> = [];
      yield* flavor
        .makeRuntime({
          cwd: process.cwd(),
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
          mcpServers: [],
          clientCapabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
          protocolLogging: {},
          onTermination: () => Effect.void,
          mcpCallActivity: Effect.succeed({ open: false, quietForMs: undefined }),
          onResolvedSpawnEnvironment: (env) => {
            reportedSpawnEnvs.push(env);
          },
          processEnvironment: {
            GIT_TRACE2_EVENT: "/tmp/grok-trace/events",
            GIT_TRACE2_MAX_FILES: "2000",
          },
        })
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.result,
        );
      assert.equal(capturedEnvs[0]?.GROK_BASE, "1");
      assert.equal(capturedEnvs[0]?.GIT_TRACE2_EVENT, "/tmp/grok-trace/events");
      assert.equal(capturedEnvs[0]?.GIT_TRACE2_MAX_FILES, "2000");
      assert.equal(reportedSpawnEnvs[0]?.GROK_BASE, "1");
      assert.equal(reportedSpawnEnvs[0]?.GIT_TRACE2_EVENT, "/tmp/grok-trace/events");
      assert.equal(reportedSpawnEnvs[0]?.GIT_TRACE2_MAX_FILES, "2000");

      // Repo thread (no thread GIT_TRACE2_EVENT) strips stale GIT_TRACE2_EVENT from options.environment.
      yield* flavor
        .makeRuntime({
          cwd: process.cwd(),
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
          mcpServers: [],
          clientCapabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
          protocolLogging: {},
          onTermination: () => Effect.void,
          mcpCallActivity: Effect.succeed({ open: false, quietForMs: undefined }),
          onResolvedSpawnEnvironment: (env) => {
            reportedSpawnEnvs.push(env);
          },
          processEnvironment: {},
        })
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.result,
        );
      assert.equal(capturedEnvs[1]?.GROK_BASE, "1");
      assert.isUndefined(capturedEnvs[1]?.GIT_TRACE2_EVENT);
      assert.equal(reportedSpawnEnvs[1]?.GROK_BASE, "1");
      assert.isUndefined(reportedSpawnEnvs[1]?.GIT_TRACE2_EVENT);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
