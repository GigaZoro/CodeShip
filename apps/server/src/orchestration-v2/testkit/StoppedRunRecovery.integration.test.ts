import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderReplayEntry } from "@t3tools/contracts/orchestrationV2";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../Adapters/ClaudeAdapterV2.testkit.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as NetworkRecoveryWorker from "../NetworkRecoveryWorker.ts";
import { NetworkProbe } from "../NetworkProbe.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ThreadLaunch from "../ThreadLaunchService.ts";
import * as ThreadManagement from "../ThreadManagementService.ts";
import { CLAUDE_MODEL_SELECTION, CLAUDE_RESULT_IS_ERROR_PROMPT } from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const SCENARIO = "stopped_run_recovery";
const threadId = ThreadId.make("thread:stopped-run-recovery");
const SECOND_STOP = "assistant:stop:2";
const MINUTE_MS = 60_000;
// How long the CLI retried an overloaded API before it gave up, in the runs of 2026-12-07.
const CLI_RETRIES_MS = 260_000;

type Frame = Record<string, unknown>;

const outbound = (entry: ProviderReplayEntry | undefined): Frame => {
  if (entry?.type !== "expect_outbound") throw new Error("the recording sends nothing here");
  return entry.frame as Frame;
};

/** The recorded rejected turn with another API error, as the CLI reports one it gave up retrying. */
const stopEntries = (
  recorded: ReadonlyArray<ProviderReplayEntry>,
  ordinal: number,
  stop: { readonly status: number | null; readonly text: string },
): ReadonlyArray<ProviderReplayEntry> => {
  const frame = (label: string) => {
    const entry = recorded.find((item) => item.type === "emit_inbound" && item.label === label);
    if (entry?.type !== "emit_inbound") throw new Error(`the recording has no ${label}`);
    return entry.frame as Frame;
  };
  const { error: _error, ...assistant } = frame("assistant:synthetic_auth_error");
  return [
    {
      type: "emit_inbound",
      label: `assistant:stop:${ordinal}`,
      frame: {
        ...assistant,
        uuid: `aa401aa4-0000-4000-8000-00000000010${ordinal}`,
        message: {
          ...(assistant.message as Frame),
          id: `stop-${ordinal}`,
          content: [{ type: "text", text: stop.text }],
        },
      },
    },
    {
      type: "emit_inbound",
      label: `result:stop:${ordinal}`,
      frame: {
        ...frame("result:1_is_error"),
        uuid: `aa401aa4-0000-4000-8000-00000000020${ordinal}`,
        api_error_status: stop.status,
        terminal_reason: "api_error",
        result: stop.text,
      },
    },
  ];
};

describe("recovery of a run its provider's API stopped", () => {
  it.effect.each([
    {
      name: "an overloaded API",
      status: 529,
      text: "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.",
      resume: "overload-resume",
      firstDelay: { atLeast: 2 * MINUTE_MS, atMost: 3 * MINUTE_MS },
      nextDelay: 7.5 * MINUTE_MS,
    },
    {
      name: "a lost connection",
      status: null,
      text: "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
      resume: "network-resume",
      firstDelay: { atLeast: 0, atMost: 0 },
      nextDelay: MINUTE_MS,
    },
  ])(
    "resumes once after $name, then waits for the user to resume",
    ({ status, text, resume, firstDelay, nextDelay }) =>
      Effect.gen(function* () {
        const recorded = yield* readProviderReplayTranscript(
          new URL("./fixtures/claude_result_is_error/claude_transcript.ndjson", import.meta.url),
        );
        const [open, prompt, init, , , , recovered, result, exit] = recorded.entries;
        const { sessionId, ...options } = outbound(open).options as Frame;
        const message = outbound(prompt).message as Frame;
        // A continued turn resumes the session in a new process, with an empty prompt.
        const continued: ReadonlyArray<ProviderReplayEntry> = [
          {
            type: "expect_outbound",
            frame: { type: "query.open", options: { ...options, resume: sessionId } },
          },
          {
            type: "expect_outbound",
            frame: {
              type: "prompt.offer",
              message: { ...message, message: { role: "user", content: [] } },
            },
          },
        ];
        const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
          ...recorded,
          scenario: SCENARIO,
          entries: [
            open!,
            prompt!,
            init!,
            ...stopEntries(recorded.entries, 1, { status, text }),
            ...continued,
            ...stopEntries(recorded.entries, 2, { status, text }),
            ...continued,
            recovered!,
            result!,
            exit!,
          ],
        });
        const replayGate = {
          ...makeProviderReplayGate([SECOND_STOP]),
          // The replay releases every gate when the stopped process closes, before the next one opens.
          releaseAll: () => {},
        };
        const replay = makeClaudeRestartReplayHarness(transcript, {
          replayGate,
          closeEndsProcess: true,
        });
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: SCENARIO },
          replay.harness.makeProviderAdapterRegistryLayer(transcript),
          { inMemoryCheckpoints: true },
        );
        let sweep: Effect.Effect<void> = Effect.die("the recovery worker did not register");
        const layerRecovery = NetworkRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
                  }),
              }),
              Layer.succeed(NetworkProbe, Effect.succeed(true)),
              Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
              ServerSettings.layerTest({ retryThreadsAfterNetworkErrors: true }),
              ThreadManagement.layer.pipe(
                Layer.provide(ServerSettings.layerTest()),
                Layer.provide(
                  CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
                ),
              ),
            ),
          ),
          Layer.provideMerge(layerOrchestrator),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const runs = orchestrator
            .getThreadProjection(threadId)
            .pipe(Effect.map((projection) => projection.runs));
          const runEnds = (ordinal: number) =>
            orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "failed" || event.payload.status === "completed"),
              ),
              Stream.runHead,
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:stopped-run-recovery"),
            title: "Stopped run recovery",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start"),
            threadId,
            messageId: MessageId.make("message:start"),
            text: CLAUDE_RESULT_IS_ERROR_PROMPT,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* runEnds(1);
          const stopped = (yield* runs)[0]!;
          assert.equal(stopped.status, "failed");
          if (firstDelay.atLeast > 0) {
            yield* sweep;
            yield* TestClock.adjust(firstDelay.atLeast - 1);
            yield* sweep;
            assert.lengthOf(yield* runs, 1, "resumed before its delay");
          }
          yield* TestClock.adjust(firstDelay.atMost - Math.max(firstDelay.atLeast - 1, 0));
          yield* sweep;
          const resumed = yield* runs;
          assert.lengthOf(resumed, 2);
          assert.equal(resumed[1]!.userMessageId, `${resume}:1:${stopped.id}`);

          yield* Effect.promise(() => replayGate.waitForReached(SECOND_STOP));
          yield* TestClock.adjust(CLI_RETRIES_MS);
          replayGate.release(SECOND_STOP);
          yield* runEnds(2);
          yield* sweep;
          yield* TestClock.adjust(nextDelay);
          yield* sweep;
          const capped = yield* runs;
          assert.lengthOf(capped, 2, "a second automatic resume exceeded the demand cap");
          assert.equal(capped[1]!.status, "failed");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("manual-resume"),
            threadId,
            messageId: MessageId.make("message:manual-resume"),
            manualContinuationOfRunId: capped[1]!.id,
            text: "",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          yield* runEnds(3);
          assert.deepEqual(
            (yield* runs).map((run) => run.status),
            ["failed", "failed", "completed"],
          );
          yield* replay.assertComplete;
        }).pipe(Effect.provide(layerRecovery));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
