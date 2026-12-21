import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/provider";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import {
  isConfirmedPreSendOptionOrModelRejection,
  makeProviderFailure,
  OPTION_NOT_SUPPORTED_FAILURE_CODE,
  ProviderOptionSelectionError,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { verifyClaudeModelSelection } from "../../claudeModelOptions.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../provider/ClaudeModelCatalog.ts";
import {
  CODEX_KNOWN_REASONING_EFFORTS,
  mapCodexModelCapabilities,
} from "../../provider/CodexProvider.ts";
import { buildCodexTurnStartParams, verifyCodexModelSelection } from "./CodexAdapterV2.ts";

const NEON_DRIVER = ProviderDriverKind.make("antigravity");
const CUSTOM_DRIVER = ProviderDriverKind.make("custom-acp");

type TranscriptEntry =
  | {
      readonly method: "session/set_config_option";
      readonly configId: string;
      readonly value: string | boolean;
    }
  | { readonly method: "session/prompt"; readonly text: string };

function makeFakeAcpRuntime(input: {
  readonly initialOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly onSetConfigOption?: (
    configId: string,
    value: string | boolean,
    currentOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  ) => Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>, EffectAcpErrors.AcpError>;
  readonly transcript: Array<TranscriptEntry>;
  readonly promptCalled?: Deferred.Deferred<void>;
}): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let liveOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = input.initialOptions;
  const noopHandler = () => Effect.void;
  return {
    handleRequestPermission: noopHandler as never,
    handleReadTextFile: noopHandler as never,
    handleWriteTextFile: noopHandler as never,
    handleCreateTerminal: noopHandler as never,
    handleTerminalOutput: noopHandler as never,
    handleTerminalWaitForExit: noopHandler as never,
    handleTerminalKill: noopHandler as never,
    handleTerminalRelease: noopHandler as never,
    handleSessionUpdate: noopHandler as never,
    handleElicitation: noopHandler as never,
    handleElicitationComplete: noopHandler as never,
    handleUnknownExtRequest: noopHandler as never,
    handleUnknownExtNotification: noopHandler as never,
    handleExtRequest: noopHandler as never,
    handleExtNotification: noopHandler as never,
    handleMcpConnect: noopHandler as never,
    handleMcpMessage: noopHandler as never,
    handleMcpDisconnect: noopHandler as never,
    handleMcpNotification: noopHandler as never,
    initialize: () =>
      Effect.succeed({
        protocolVersion: 1,
        agentCapabilities: {},
      }),
    start: () =>
      Effect.succeed({
        sessionId: "acp-session-1",
        initializeResult: { protocolVersion: 1, agentCapabilities: {} },
        sessionSetupResult: {
          sessionId: "acp-session-1",
          configOptions: [...liveOptions],
        },
        reusedExistingSession: false,
        modelConfigId: "model",
      }),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.void as Effect.Effect<undefined>,
    getConfigOptions: Effect.sync(() => liveOptions),
    getExecutionProfile: (sessionId) =>
      Effect.sync(() => {
        const modelValue = liveOptions.find(
          (option) => option.id === "model" && option.type === "select",
        )?.currentValue;
        return {
          modelFundingIncluded: true,
          sessionId,
          model: typeof modelValue === "string" ? modelValue : undefined,
          options: liveOptions.map((option) => ({ id: option.id, value: option.currentValue })),
        };
      }),
    configOptionChanges: Stream.sync(() => liveOptions),
    loadSession: () => Effect.die("unused"),
    resumeSession: () => Effect.die("unused"),
    forkSession: () => Effect.die("unused"),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    prompt: (payload) =>
      Effect.gen(function* () {
        const text = payload.prompt.map((part) => (part.type === "text" ? part.text : "")).join("");
        input.transcript.push({ method: "session/prompt", text });
        if (input.promptCalled !== undefined) {
          yield* Deferred.succeed(input.promptCalled, undefined);
        }
        return { stopReason: "end_turn" as const };
      }),
    cancel: Effect.void,
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: (configId, value) =>
      Effect.gen(function* () {
        input.transcript.push({ method: "session/set_config_option", configId, value });
        if (input.onSetConfigOption !== undefined) {
          liveOptions = yield* input.onSetConfigOption(configId, value, liveOptions);
        } else {
          liveOptions = liveOptions.map((option) =>
            option.id === configId && option.type === "select" && typeof value === "string"
              ? { ...option, currentValue: value }
              : option,
          );
        }
        return { configOptions: [...liveOptions] };
      }),
    setModel: () => Effect.void,
    request: () => Effect.succeed({}),
    notify: () => Effect.void,
  };
}

function makeTestAppThread(
  threadId: ThreadId,
  modelSelection: ModelSelection,
): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");
  return {
    id: threadId,
    projectId: ProjectId.make("project-ab7416"),
    title: "AB#7416 test thread",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const adapterTestLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("AB#7416 pre-send model and effort verification", () => {
  it.effect(
    "Neon ACP transcript verifies exact selected model and xhigh effort before session/prompt",
    () =>
      Effect.gen(function* () {
        const transcript: Array<TranscriptEntry> = [];
        const promptCalled = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity_neon");
        const threadId = ThreadId.make("thread-neon-xhigh-ok");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript,
                  promptCalled,
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-3.8-flash",
                      options: [
                        { value: "gemini-3.8-flash", name: "Flash" },
                        { value: "gemini-4-neon", name: "Neon" },
                      ],
                    },
                    {
                      id: "thought_level",
                      name: "Thinking",
                      category: "thought_level",
                      type: "select",
                      currentValue: "medium",
                      options: [
                        { value: "low", name: "Low" },
                        { value: "medium", name: "Medium" },
                        { value: "high", name: "High" },
                        { value: "xhigh", name: "Extra High" },
                      ],
                    },
                  ],
                }),
              ),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = {
          instanceId,
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "xhigh" }],
        } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-neon-ok"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* session.startTurn({
          appThread: makeTestAppThread(threadId, modelSelection),
          threadId,
          runOrdinal: 1,
          providerThread,
          runId: RunId.make("run-neon-ok"),
          attemptId: RunAttemptId.make("attempt-neon-ok"),
          rootNodeId: NodeId.make("node-neon-ok"),
          providerTurnOrdinal: 1,
          message: {
            messageId: MessageId.make("msg-neon-ok"),
            text: "Solve this deeply.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });

        yield* Deferred.await(promptCalled);
        assert.equal(transcript.length, 3);
        assert.deepEqual(transcript.slice(0, 2), [
          { method: "session/set_config_option", configId: "model", value: "gemini-4-neon" },
          { method: "session/set_config_option", configId: "thought_level", value: "xhigh" },
        ]);
        const promptEntry = transcript[2];
        assert.isDefined(promptEntry);
        assert.equal(promptEntry.method, "session/prompt");
        if (promptEntry.method === "session/prompt") {
          assert.include(promptEntry.text, "Solve this deeply.");
        }
      }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.effect(
    "Neon ACP session that loses xhigh after model switch fails pre-send and receives zero prompts",
    () =>
      Effect.gen(function* () {
        const transcript: Array<TranscriptEntry> = [];
        const instanceId = ProviderInstanceId.make("antigravity_neon_lost");
        const threadId = ThreadId.make("thread-neon-lost-xhigh");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript,
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-3.8-flash",
                      options: [
                        { value: "gemini-3.8-flash", name: "Flash" },
                        { value: "gemini-4-neon", name: "Neon" },
                      ],
                    },
                    {
                      id: "thought_level",
                      name: "Thinking",
                      category: "thought_level",
                      type: "select",
                      currentValue: "xhigh",
                      options: [
                        { value: "low", name: "Low" },
                        { value: "high", name: "High" },
                        { value: "xhigh", name: "Extra High" },
                      ],
                    },
                  ],
                  // Switching to gemini-4-neon drops xhigh from live advertised thought_level options!
                  onSetConfigOption: (configId, value, current) =>
                    Effect.succeed(
                      configId === "model" && value === "gemini-4-neon"
                        ? [
                            {
                              id: "model",
                              name: "Model",
                              category: "model",
                              type: "select",
                              currentValue: "gemini-4-neon",
                              options: [
                                { value: "gemini-3.8-flash", name: "Flash" },
                                { value: "gemini-4-neon", name: "Neon" },
                              ],
                            },
                            {
                              id: "thought_level",
                              name: "Thinking",
                              category: "thought_level",
                              type: "select",
                              currentValue: "high",
                              options: [
                                { value: "low", name: "Low" },
                                { value: "high", name: "High" },
                              ],
                            },
                          ]
                        : current,
                    ),
                }),
              ),
          },
        });
        const exit = yield* Effect.exit(
          adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-neon-lost"),
            modelSelection: {
              instanceId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "xhigh" }],
            },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            }),
          }),
        );

        if (!Exit.isFailure(exit)) {
          throw new Error("expected openSession to fail");
        }
        const failure = makeProviderFailure({ cause: exit.cause });
        assert.equal(failure.code, OPTION_NOT_SUPPORTED_FAILURE_CODE);
        assert.strictEqual(failure.catalogAdvertised, false);
        assert.isTrue(isConfirmedPreSendOptionOrModelRejection(exit.cause));
        assert.equal(
          transcript.filter((entry) => entry.method === "session/prompt").length,
          0,
          "Neon session that lost xhigh must receive zero prompts",
        );
      }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.effect("Neon ACP session that rejects xhigh or fails to apply it receives zero prompts", () =>
    Effect.gen(function* () {
      for (const mode of ["rejected", "not_applied", "non_select"] as const) {
        const transcript: Array<TranscriptEntry> = [];
        const instanceId = ProviderInstanceId.make(`antigravity_${mode}`);
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript,
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-4-neon",
                      options: [{ value: "gemini-4-neon", name: "Neon" }],
                    },
                    mode === "non_select"
                      ? {
                          id: "thought_level",
                          name: "Thinking",
                          category: "thought_level",
                          type: "boolean",
                          currentValue: false,
                        }
                      : {
                          id: "thought_level",
                          name: "Thinking",
                          category: "thought_level",
                          type: "select",
                          currentValue: "high",
                          options: [
                            { value: "high", name: "High" },
                            { value: "xhigh", name: "Extra High" },
                          ],
                        },
                  ],
                  onSetConfigOption: (configId, value, current) => {
                    if (configId === "thought_level" && value === "xhigh") {
                      if (mode !== "not_applied") {
                        return Effect.fail(
                          EffectAcpErrors.AcpRequestError.invalidParams(
                            "xhigh disabled on account",
                          ),
                        );
                      }
                      // Silently keeps currentValue = "high" instead of "xhigh"
                      return Effect.succeed(current);
                    }
                    return Effect.succeed(current);
                  },
                }),
              ),
          },
        });

        const exit = yield* Effect.exit(
          adapter.openSession({
            threadId: ThreadId.make(`thread-${mode}`),
            providerSessionId: ProviderSessionId.make(`ps-${mode}`),
            modelSelection: {
              instanceId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "xhigh" }],
            },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            }),
          }),
        );

        if (!Exit.isFailure(exit)) {
          throw new Error("expected openSession to fail");
        }
        const failure = makeProviderFailure({ cause: exit.cause });
        assert.equal(failure.code, OPTION_NOT_SUPPORTED_FAILURE_CODE);
        assert.strictEqual(failure.catalogAdvertised, mode === "non_select" ? undefined : true);
        assert.isTrue(isConfirmedPreSendOptionOrModelRejection(exit.cause));
        assert.equal(transcript.filter((e) => e.method === "session/prompt").length, 0);
      }
    }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.effect(
    "ACP session refuses an unadvertised effort on a thinking-category option pre-send",
    () =>
      Effect.gen(function* () {
        const transcript: Array<TranscriptEntry> = [];
        const instanceId = ProviderInstanceId.make("acp_thinking_category");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript,
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "devstral",
                      options: [{ value: "devstral", name: "Devstral" }],
                    },
                    {
                      id: "depth",
                      name: "Thinking",
                      category: "thinking",
                      type: "select",
                      currentValue: "high",
                      options: [
                        { value: "low", name: "Low" },
                        { value: "high", name: "High" },
                      ],
                    },
                  ],
                }),
              ),
          },
        });

        const exit = yield* Effect.exit(
          adapter.openSession({
            threadId: ThreadId.make("thread-thinking-category"),
            providerSessionId: ProviderSessionId.make("ps-thinking-category"),
            modelSelection: {
              instanceId,
              model: "devstral",
              options: [{ id: "depth", value: "max" }],
            },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            }),
          }),
        );

        if (!Exit.isFailure(exit)) {
          throw new Error("expected openSession to refuse the unadvertised effort");
        }
        assert.equal(
          makeProviderFailure({ cause: exit.cause }).code,
          OPTION_NOT_SUPPORTED_FAILURE_CODE,
        );
        assert.equal(transcript.filter((e) => e.method === "session/prompt").length, 0);
      }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.effect(
    "Neon ACP session translates legacy thinking_level to live thought_level while preserving unsupported-value pre-send rejection",
    () =>
      Effect.gen(function* () {
        const transcript: Array<TranscriptEntry> = [];
        const promptCalled = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity_legacy_thinking");
        const threadId = ThreadId.make("thread-neon-legacy-thinking");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript,
                  promptCalled,
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-4-neon",
                      options: [{ value: "gemini-4-neon", name: "Neon" }],
                    },
                    {
                      id: "thought_level",
                      name: "Thinking",
                      category: "thought_level",
                      type: "select",
                      currentValue: "low",
                      options: [
                        { value: "low", name: "Low" },
                        { value: "high", name: "High" },
                      ],
                    },
                  ],
                }),
              ),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const legacySelection = {
          instanceId,
          model: "gemini-4-neon",
          options: [{ id: "thinking_level", value: "high" }],
        };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-legacy-thinking-ok"),
          modelSelection: legacySelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: legacySelection,
          runtimePolicy,
        });
        yield* session.startTurn({
          appThread: makeTestAppThread(threadId, legacySelection),
          threadId,
          runOrdinal: 1,
          providerThread,
          runId: RunId.make("run-legacy-thinking-ok"),
          attemptId: RunAttemptId.make("attempt-legacy-thinking-ok"),
          rootNodeId: NodeId.make("node-legacy-thinking-ok"),
          providerTurnOrdinal: 1,
          message: {
            messageId: MessageId.make("msg-legacy-thinking-ok"),
            text: "Verify legacy option translation.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: legacySelection,
          expectedExecutionProfile: {
            instanceId,
            model: "gemini-4-neon",
            options: [{ id: "thinking_level", value: "high" }],
          },
          runtimePolicy,
        });
        yield* Deferred.await(promptCalled);
        assert.deepEqual(transcript.slice(0, 2), [
          { method: "session/set_config_option", configId: "model", value: "gemini-4-neon" },
          { method: "session/set_config_option", configId: "thought_level", value: "high" },
        ]);

        for (const [slug, options] of [
          ["unsupported", [{ id: "thinking_level", value: "xhigh" }]],
          [
            "collision",
            [
              { id: "thinking_level", value: "low" },
              { id: "thought_level", value: "high" },
            ],
          ],
        ] as const) {
          const exit = yield* Effect.exit(
            adapter.openSession({
              threadId: ThreadId.make(`thread-neon-legacy-thinking-${slug}`),
              providerSessionId: ProviderSessionId.make(`ps-legacy-thinking-${slug}`),
              modelSelection: {
                instanceId,
                model: "gemini-4-neon",
                options,
              },
              runtimePolicy,
            }),
          );
          if (!Exit.isFailure(exit)) {
            throw new Error(`expected openSession to fail for ${slug}`);
          }
          assert.equal(
            makeProviderFailure({ cause: exit.cause }).code,
            OPTION_NOT_SUPPORTED_FAILURE_CODE,
          );
          assert.isTrue(isConfirmedPreSendOptionOrModelRejection(exit.cause));
        }

        const noEffortAdapter = yield* makeAcpAdapterV2({
          instanceId: ProviderInstanceId.make("antigravity_no_thinking_option"),
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript: [],
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-4-neon",
                      options: [{ value: "gemini-4-neon", name: "Neon" }],
                    },
                  ],
                }),
              ),
          },
        });
        const missingExit = yield* Effect.exit(
          noEffortAdapter.openSession({
            threadId: ThreadId.make("thread-neon-legacy-thinking-missing"),
            providerSessionId: ProviderSessionId.make("ps-legacy-thinking-missing"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity_no_thinking_option"),
              model: "gemini-4-neon",
              options: [{ id: "thinking_level", value: "high" }],
            },
            runtimePolicy,
          }),
        );
        if (!Exit.isFailure(missingExit)) {
          throw new Error(
            "expected openSession to fail when neither thought_level nor thinking_level exists",
          );
        }
        assert.equal(
          makeProviderFailure({ cause: missingExit.cause }).code,
          OPTION_NOT_SUPPORTED_FAILURE_CODE,
        );
        assert.strictEqual(
          makeProviderFailure({ cause: missingExit.cause }).catalogAdvertised,
          false,
        );
        assert.isTrue(isConfirmedPreSendOptionOrModelRejection(missingExit.cause));
      }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.effect(
    "arbitrary ACP provider without an effort control or xhigh requirement remains eligible",
    () =>
      Effect.gen(function* () {
        const transcript: Array<TranscriptEntry> = [];
        const promptCalled = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("custom_no_effort");
        const threadId = ThreadId.make("thread-custom-no-effort");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: CUSTOM_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript,
                  promptCalled,
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "acme-frontier",
                      options: [{ value: "acme-frontier", name: "Acme Frontier" }],
                    },
                  ],
                }),
              ),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "acme-frontier" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-custom-no-effort"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* session.startTurn({
          appThread: makeTestAppThread(threadId, modelSelection),
          threadId,
          runOrdinal: 1,
          providerThread,
          runId: RunId.make("run-custom-ok"),
          attemptId: RunAttemptId.make("attempt-custom-ok"),
          rootNodeId: NodeId.make("node-custom-ok"),
          providerTurnOrdinal: 1,
          message: {
            messageId: MessageId.make("msg-custom-ok"),
            text: "Proceed normally.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        yield* Deferred.await(promptCalled);
        assert.equal(transcript.filter((e) => e.method === "session/prompt").length, 1);
      }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.effect("Claude Opus verifies exact effort and rejects unsupported named effort pre-send", () =>
    Effect.gen(function* () {
      const claudeId = ProviderInstanceId.make("claude_1");
      const ok = yield* verifyClaudeModelSelection(
        {
          instanceId: claudeId,
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "max" }],
        },
        BUNDLED_CLAUDE_MODEL_CATALOG,
      );
      assert.equal(ok.effort, "max");

      // Effort-free selection remains eligible
      const noEffort = yield* verifyClaudeModelSelection(
        {
          instanceId: claudeId,
          model: "claude-opus-5-5",
        },
        BUNDLED_CLAUDE_MODEL_CATALOG,
      );
      assert.isDefined(noEffort.apiModelId);

      // Unsupported named effort fails pre-send instead of silently downgrading to default
      const unsupportedExit = yield* Effect.exit(
        verifyClaudeModelSelection(
          {
            instanceId: claudeId,
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "unsupported-level" }],
          },
          BUNDLED_CLAUDE_MODEL_CATALOG,
        ),
      );
      if (!Exit.isFailure(unsupportedExit)) {
        throw new Error("expected unsupportedExit failure");
      }
      assert.equal(
        makeProviderFailure({ cause: unsupportedExit.cause }).code,
        OPTION_NOT_SUPPORTED_FAILURE_CODE,
      );
      assert.isTrue(isConfirmedPreSendOptionOrModelRejection(unsupportedExit.cause));
      assert.strictEqual(
        makeProviderFailure({ cause: unsupportedExit.cause }).catalogAdvertised,
        false,
      );
      const unknown = yield* Effect.exit(
        verifyClaudeModelSelection(
          {
            instanceId: claudeId,
            model: "unlisted-test-model",
            options: [{ id: "effort", value: "unsupported-level" }],
          },
          BUNDLED_CLAUDE_MODEL_CATALOG,
        ),
      );
      if (!Exit.isFailure(unknown))
        throw new Error("expected invalid effort on an uncatalogued model to fail");
      const failure = makeProviderFailure({ cause: unknown.cause });
      assert.equal(failure.code, OPTION_NOT_SUPPORTED_FAILURE_CODE);
      assert.isUndefined(failure.catalogAdvertised);
    }),
  );

  it.effect(
    "Codex Astra verifies exact model and xhigh effort in turn/start params and rejects invalid effort pre-send",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex_1");
        for (const [model, effort] of [
          ["gpt-6.2-astra", "xhigh"],
          ["gpt-6.2-sol", "max"],
          ["gpt-6.2-sol", "ultra"],
        ] as const) {
          const selection = {
            instanceId: codexId,
            model,
            options: [{ id: "reasoningEffort", value: effort }],
          } as const;
          assert.equal(yield* verifyCodexModelSelection(selection), effort);

          const turnParams = yield* buildCodexTurnStartParams({
            nativeThreadId: "codex-thread-1",
            codexInput: [{ type: "text", text: `Verify ${effort}.` }],
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            }),
            modelSelection: selection,
          });
          assert.equal(turnParams.model, model);
          assert.equal(turnParams.effort, effort);
        }

        // Unsupported explicit effort fails pre-send with ProviderOptionSelectionError
        const badExit = yield* Effect.exit(
          verifyCodexModelSelection({
            instanceId: codexId,
            model: "gpt-6.2-astra",
            options: [{ id: "reasoningEffort", value: "turbo-bogus" }],
          }),
        );
        if (!Exit.isFailure(badExit)) {
          throw new Error("expected invalid Codex effort to fail");
        }
        assert.isTrue(isConfirmedPreSendOptionOrModelRejection(badExit.cause));
        assert.isUndefined(makeProviderFailure({ cause: badExit.cause }).catalogAdvertised);

        // Effort-free selection remains eligible
        assert.isUndefined(
          yield* verifyCodexModelSelection({
            instanceId: codexId,
            model: "gpt-6.2-astra",
          }),
        );

        // Every known fallback effort in CodexProvider is accepted without a live catalog
        for (const knownEffort of CODEX_KNOWN_REASONING_EFFORTS) {
          assert.equal(
            yield* verifyCodexModelSelection({
              instanceId: codexId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: knownEffort }],
            }),
            knownEffort,
          );
        }

        // Live discovered catalog drives verification: future advertised efforts pass,
        // while efforts omitted by a model fail pre-send instead of drifting against a static set.
        const makeDiscoveredCodexModel = (
          slug: string,
          efforts: ReadonlyArray<string>,
        ): ServerProviderModel => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: mapCodexModelCapabilities({
            additionalSpeedTiers: [],
            defaultReasoningEffort: efforts[0] ?? "low",
            description: slug,
            displayName: slug,
            hidden: false,
            id: slug,
            isDefault: false,
            model: slug,
            supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
              description: reasoningEffort,
              reasoningEffort,
            })),
          }),
        });
        const discoveredModels: ReadonlyArray<ServerProviderModel> = [
          makeDiscoveredCodexModel("gpt-6.2-sol", [
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "ultra",
            "super-high",
          ]),
          makeDiscoveredCodexModel("gpt-6-luna", ["low", "medium", "high", "xhigh", "max"]),
          makeDiscoveredCodexModel("gpt-no-reasoning", []),
        ];

        assert.equal(
          yield* verifyCodexModelSelection(
            {
              instanceId: codexId,
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "super-high" }],
            },
            discoveredModels,
          ),
          "super-high",
        );

        const lunaUltraExit = yield* Effect.exit(
          verifyCodexModelSelection(
            {
              instanceId: codexId,
              model: "gpt-6-luna",
              options: [{ id: "reasoningEffort", value: "ultra" }],
            },
            discoveredModels,
          ),
        );
        if (!Exit.isFailure(lunaUltraExit)) {
          throw new Error("expected unadvertised ultra effort on gpt-6-luna to fail");
        }
        assert.equal(
          makeProviderFailure({ cause: lunaUltraExit.cause }).code,
          OPTION_NOT_SUPPORTED_FAILURE_CODE,
        );
        assert.isTrue(isConfirmedPreSendOptionOrModelRejection(lunaUltraExit.cause));
        assert.strictEqual(
          makeProviderFailure({ cause: lunaUltraExit.cause }).catalogAdvertised,
          false,
        );

        const nonReasoningExit = yield* Effect.exit(
          verifyCodexModelSelection(
            {
              instanceId: codexId,
              model: "gpt-no-reasoning",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            discoveredModels,
          ),
        );
        if (!Exit.isFailure(nonReasoningExit)) {
          throw new Error("expected explicit effort on model without reasoningEffort to fail");
        }
        assert.isTrue(isConfirmedPreSendOptionOrModelRejection(nonReasoningExit.cause));
        assert.isUndefined(
          yield* verifyCodexModelSelection(
            {
              instanceId: codexId,
              model: "gpt-no-reasoning",
            },
            discoveredModels,
          ),
        );
      }),
  );

  it.effect(
    "Codex Astra keeps its catalog-advertised persistent effort while the live catalog is unavailable",
    () =>
      Effect.gen(function* () {
        // A failed Codex probe leaves only settings models without capabilities, so verification
        // falls back to the static effort set. Saved persistent selections must not fail there.
        const selection = {
          instanceId: ProviderInstanceId.make("codex_1"),
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "persistent" }],
        } as const;
        const probeFailureModels: ReadonlyArray<ServerProviderModel> = [
          { slug: "gpt-6.3-astra", name: "gpt-6.3-astra", isCustom: true, capabilities: null },
        ];
        assert.equal(yield* verifyCodexModelSelection(selection), "persistent");
        assert.equal(yield* verifyCodexModelSelection(selection, probeFailureModels), "persistent");
        const bogus = yield* verifyCodexModelSelection(
          { ...selection, options: [{ id: "reasoningEffort", value: "turbo-bogus" }] },
          probeFailureModels,
        ).pipe(Effect.flip);
        assert.instanceOf(bogus, ProviderOptionSelectionError);
        assert.isUndefined(bogus.catalogAdvertised);
      }),
  );

  it("confirms an option rejection pre-send and never an ambiguous timeout", () => {
    assert.isTrue(
      isConfirmedPreSendOptionOrModelRejection(
        new ProviderOptionSelectionError({
          model: "gemini-4-neon",
          optionId: "thought_level",
          value: "xhigh",
          reason: "unsupported_value",
        }),
      ),
    );
    assert.isFalse(
      isConfirmedPreSendOptionOrModelRejection({
        _tag: "ProviderStartStepTimeoutError",
        message: "Timed out waiting for turn start",
      }),
    );
    assert.isFalse(isConfirmedPreSendOptionOrModelRejection(new Error("ECONNRESET mid-stream")));
  });

  it.effect(
    "splits empty-catalog AcpCatalogUnavailableError from non-empty witness AcpModelSelectionError while preserving late model options",
    () =>
      Effect.gen(function* () {
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });

        // 1. Empty model select option -> AcpCatalogUnavailableError (SERVFAIL, transport_error + prompt_not_sent)
        const emptyModelTranscript: Array<TranscriptEntry> = [];
        const emptyModelId = ProviderInstanceId.make("acp_empty_catalog");
        const emptyModelAdapter = yield* makeAcpAdapterV2({
          instanceId: emptyModelId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript: emptyModelTranscript,
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "",
                      options: [],
                    },
                  ],
                }),
              ),
          },
        });
        const emptyModelExit = yield* Effect.exit(
          emptyModelAdapter.openSession({
            threadId: ThreadId.make("thread-empty-catalog"),
            providerSessionId: ProviderSessionId.make("ps-empty-catalog"),
            modelSelection: {
              instanceId: emptyModelId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "xhigh" }],
            },
            runtimePolicy,
          }),
        );
        if (!Exit.isFailure(emptyModelExit)) {
          throw new Error("expected empty catalog openSession to fail");
        }
        const emptyModelFailure = makeProviderFailure({ cause: emptyModelExit.cause });
        assert.equal(emptyModelFailure.class, "transport_error");
        assert.equal(emptyModelFailure.code, "prompt_not_sent");
        assert.equal(emptyModelFailure.detail, "AcpCatalogUnavailableError");
        assert.isFalse(isConfirmedPreSendOptionOrModelRejection(emptyModelExit.cause));

        // 2. Completely empty configOptions with binding effort -> AcpCatalogUnavailableError (not ProviderOptionSelectionError)
        const emptyOptsId = ProviderInstanceId.make("acp_empty_config_options");
        const emptyOptsAdapter = yield* makeAcpAdapterV2({
          instanceId: emptyOptsId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript: [],
                  initialOptions: [],
                }),
              ),
          },
        });
        const emptyOptsExit = yield* Effect.exit(
          emptyOptsAdapter.openSession({
            threadId: ThreadId.make("thread-empty-opts"),
            providerSessionId: ProviderSessionId.make("ps-empty-opts"),
            modelSelection: {
              instanceId: emptyOptsId,
              model: "default",
              options: [{ id: "thought_level", value: "xhigh" }],
            },
            runtimePolicy,
          }),
        );
        if (!Exit.isFailure(emptyOptsExit)) {
          throw new Error("expected empty configOptions with binding effort to fail");
        }
        const emptyOptsFailure = makeProviderFailure({ cause: emptyOptsExit.cause });
        assert.equal(emptyOptsFailure.class, "transport_error");
        assert.equal(emptyOptsFailure.code, "prompt_not_sent");
        assert.equal(emptyOptsFailure.detail, "AcpCatalogUnavailableError");
        assert.isUndefined(emptyOptsFailure.catalogAdvertised);

        const lateEmpty = yield* makeAcpAdapterV2({
          instanceId: emptyOptsId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            modelOptionArrivesLate: true,
            makeRuntime: () =>
              Effect.succeed(makeFakeAcpRuntime({ transcript: [], initialOptions: [] })),
          },
        });
        const missing = yield* Effect.flip(
          lateEmpty.openSession({
            threadId: ThreadId.make("thread-late-empty"),
            providerSessionId: ProviderSessionId.make("ps-late-empty"),
            modelSelection: {
              instanceId: emptyOptsId,
              model: "default",
              options: [{ id: "thought_level", value: "xhigh" }],
            },
            runtimePolicy,
          }),
        );
        const lateFailure = makeProviderFailure({ cause: missing });
        assert.equal(lateFailure.code, OPTION_NOT_SUPPORTED_FAILURE_CODE);
        assert.isUndefined(lateFailure.catalogAdvertised);

        // 3. Non-empty witness catalog excluding requested model -> AcpModelSelectionError with modelScope
        const witnessId = ProviderInstanceId.make("acp_witness_catalog");
        const witnessAdapter = yield* makeAcpAdapterV2({
          instanceId: witnessId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: NEON_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript: [],
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-3.8-flash",
                      options: [{ value: "gemini-3.8-flash", name: "Flash" }],
                    },
                  ],
                }),
              ),
          },
        });
        const witnessExit = yield* Effect.exit(
          witnessAdapter.openSession({
            threadId: ThreadId.make("thread-witness-missing"),
            providerSessionId: ProviderSessionId.make("ps-witness-missing"),
            modelSelection: {
              instanceId: witnessId,
              model: "gemini-4-neon",
            },
            runtimePolicy,
          }),
        );
        if (!Exit.isFailure(witnessExit)) {
          throw new Error("expected witness catalog exclusion to fail");
        }
        const witnessFailure = makeProviderFailure({ cause: witnessExit.cause });
        assert.equal(witnessFailure.class, "provider_error");
        assert.equal(witnessFailure.code, "model_not_supported");
        assert.equal(witnessFailure.modelScope, "gemini_4_neon");
        assert.isTrue(isConfirmedPreSendOptionOrModelRejection(witnessExit.cause));

        // 4. Late model option (Kiro: modelOptionArrivesLate: true) still opens when initial options are empty
        const lateId = ProviderInstanceId.make("kiro_late_options");
        const lateAdapter = yield* makeAcpAdapterV2({
          instanceId: lateId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: CUSTOM_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            modelOptionArrivesLate: true,
            makeRuntime: () =>
              Effect.succeed(
                makeFakeAcpRuntime({
                  transcript: [],
                  initialOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "",
                      options: [],
                    },
                  ],
                }),
              ),
          },
        });
        const lateSession = yield* lateAdapter.openSession({
          threadId: ThreadId.make("thread-kiro-late"),
          providerSessionId: ProviderSessionId.make("ps-kiro-late"),
          modelSelection: { instanceId: lateId, model: "claude-sonnet-4" },
          runtimePolicy,
        });
        assert.equal(lateSession.providerSession.status, "ready");
      }).pipe(Effect.provide(adapterTestLayer)),
  );
});
