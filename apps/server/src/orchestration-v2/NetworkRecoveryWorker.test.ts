import { MAX_NETWORK_FAILURE_AGE_MS, networkRecoveryPlan } from "./NetworkRecoveryPlan.ts";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as NetworkRecoveryWorker from "./NetworkRecoveryWorker.ts";
import { DriverNetworkProbe, NetworkProbe, probeTargets } from "./NetworkProbe.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const nowMs = Date.parse("2026-11-06T16:40:00.000Z");
const threadId = ThreadId.make("thread:offline");

const failedRun = (input: {
  readonly id: string;
  readonly userMessageId: string;
  readonly ranMs: number;
  readonly failedAgoMs: number;
}): OrchestrationV2Run => {
  const completedAt = nowMs - input.failedAgoMs;
  return {
    id: RunId.make(input.id),
    threadId,
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" },
    providerThreadId: null,
    userMessageId: MessageId.make(input.userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "failed",
    requestedAt: DateTime.makeUnsafe(completedAt - input.ranMs),
    startedAt: DateTime.makeUnsafe(completedAt - input.ranMs),
    completedAt: DateTime.makeUnsafe(completedAt),
    checkpointId: null,
    contextHandoffId: null,
  };
};

const stopped = (
  run: OrchestrationV2Run,
  stop: Partial<ProjectionStore.ProjectionNetworkRecoveryCandidate> = {},
): ProjectionStore.ProjectionNetworkRecoveryCandidate => ({
  threadId,
  run,
  undelivered: false,
  overloaded: false,
  lastWorkAt: null,
  ...stop,
});

const plan = (
  run: OrchestrationV2Run,
  stop?: Partial<ProjectionStore.ProjectionNetworkRecoveryCandidate>,
) => networkRecoveryPlan(stopped(run, stop), nowMs);

describe("networkRecoveryPlan", () => {
  it("resumes a first network failure as soon as the network is back", () => {
    const run = failedRun({
      id: "run:a",
      userMessageId: "m:user",
      ranMs: 30 * 60_000,
      failedAgoMs: 1_000,
    });
    const resume = plan(run);
    assert.equal(resume?.dueAtMs, nowMs - 1_000);
    const command = resume?.command;
    if (command?.type !== "message.dispatch") return assert.fail("expected a resume");
    assert.equal(command.commandId, "network-resume:1:run:a");
    assert.equal(command.manualContinuationOfRunId, run.id);
    assert.equal(command.creationSource, "server");
  });

  it.each([
    {
      name: "a quick repeat backs off a minute",
      from: 1,
      ranMs: 10_000,
      attempt: 2,
      delay: 60_000,
    },
    {
      name: "a second quick repeat backs off five",
      from: 2,
      ranMs: 10_000,
      attempt: 3,
      delay: 300_000,
    },
    {
      name: "a long repeat whose agent did nothing backs off too",
      from: 1,
      ranMs: 600_000,
      attempt: 2,
      delay: 60_000,
    },
    {
      name: "a long repeat whose agent only worked at its start backs off too",
      from: 1,
      ranMs: 600_000,
      workedMs: 119_999,
      attempt: 2,
      delay: 60_000,
    },
    {
      name: "a resume that worked a while counts afresh",
      from: 3,
      ranMs: 600_000,
      workedMs: 120_000,
      attempt: 1,
      delay: 0,
    },
  ])("$name", ({ from, ranMs, workedMs, attempt, delay }) => {
    const resume = plan(
      failedRun({
        id: "run:b",
        userMessageId: `network-resume:${from}:run:a`,
        ranMs,
        failedAgoMs: 0,
      }),
      {
        lastWorkAt: workedMs === undefined ? null : DateTime.makeUnsafe(nowMs - ranMs + workedMs),
      },
    );
    assert.equal(resume?.command.commandId, `network-resume:${attempt}:run:b`);
    assert.equal(resume?.dueAtMs, nowMs + delay);
  });

  it("leaves a thread failed after three quick repeats or a day", () => {
    assert.isNull(
      plan(
        failedRun({
          id: "run:c",
          userMessageId: "network-resume:3:run:b",
          ranMs: 10_000,
          failedAgoMs: 0,
        }),
      ),
    );
    assert.isNull(
      plan(
        failedRun({
          id: "run:d",
          userMessageId: "m:user",
          ranMs: 10_000,
          failedAgoMs: MAX_NETWORK_FAILURE_AGE_MS + 1,
        }),
      ),
    );
  });
});

describe("networkRecoveryPlan for an overloaded provider", () => {
  // Each failed resume lasts as long as the Claude CLI retries a 529 before it gives up.
  const overloadedRun = (id: string, userMessageId: string) =>
    failedRun({ id, userMessageId, ranMs: 260_000, failedAgoMs: 0 });

  it("waits longer after each stop, for over four hours, and then leaves the thread failed", () => {
    let run = overloadedRun("run:0", "m:user");
    const waits: Array<number> = [];
    for (;;) {
      const resume = plan(run, { overloaded: true });
      if (resume === null) break;
      assert.equal(resume.command.commandId, `overload-resume:${waits.length + 1}:${run.id}`);
      waits.push((resume.dueAtMs - nowMs) / 60_000);
      run = overloadedRun(`run:${waits.length}`, resume.command.commandId);
    }
    const shortest = [2, 5, 10, 20, 40, 60, 60, 60];
    assert.lengthOf(waits, shortest.length);
    for (const [index, minutes] of shortest.entries()) {
      assert.isAtLeast(waits[index]!, minutes);
      assert.isBelow(waits[index]!, minutes * 1.5);
    }
  });

  it("spreads out the threads one outage stopped", () => {
    const dueAt = Array.from(
      { length: 20 },
      (_, index) => plan(overloadedRun(`run:${index}`, "m:user"), { overloaded: true })?.dueAtMs,
    );
    assert.isAbove(new Set(dueAt).size, 15);
  });

  it.each([
    {
      name: "a lost connection keeps an overload's delays",
      from: "overload-resume:3:run:a",
      overloaded: false,
      expected: "overload-resume:4:run:b",
    },
    {
      name: "an overload takes over a lost connection's count",
      from: "network-resume:3:run:a",
      overloaded: true,
      expected: "overload-resume:4:run:b",
    },
  ])("$name", ({ from, overloaded, expected }) => {
    assert.equal(plan(overloadedRun("run:b", from), { overloaded })?.command.commandId, expected);
  });

  it("counts afresh once a resumed agent worked a while", () => {
    const resume = plan(overloadedRun("run:b", "overload-resume:8:run:a"), {
      overloaded: true,
      lastWorkAt: DateTime.makeUnsafe(nowMs - 1_000),
    });
    assert.equal(resume?.command.commandId, "overload-resume:1:run:b");
  });
});

describe("networkRecoveryPlan for a run whose agent never received the message", () => {
  const setupRun = failedRun({ id: "run:s", userMessageId: "m:user", ranMs: 0, failedAgoMs: 0 });

  it.each([
    { retries: 0, delay: 0 },
    { retries: 1, delay: 60_000 },
    { retries: 2, delay: 300_000 },
  ])("retries the run after $retries earlier retries in $delay ms", ({ retries, delay }) => {
    const retry = networkRecoveryPlan(stopped(setupRun, { undelivered: true }), nowMs, retries);
    assert.deepEqual(retry, {
      dueAtMs: nowMs + delay,
      command: {
        type: "prepared-run.retry",
        automatic: true,
        commandId: CommandId.make(`network-retry-run:${retries + 1}:run:s`),
        threadId,
        runId: setupRun.id,
      },
    });
  });

  it("leaves the run failed after three retries", () => {
    assert.isNull(networkRecoveryPlan(stopped(setupRun, { undelivered: true }), nowMs, 3));
  });

  it("uses overload cadence and jitter for undelivered catalog-unavailable runs", () => {
    const waits: Array<number> = [];
    for (let retries = 0; ; retries++) {
      const retry = networkRecoveryPlan(
        stopped(setupRun, { undelivered: true, overloaded: true }),
        nowMs,
        retries,
      );
      if (retry === null) break;
      assert.equal(retry.command.type, "prepared-run.retry");
      assert.equal(retry.command.commandId, `overload-retry-run:${retries + 1}:run:s`);
      waits.push((retry.dueAtMs - nowMs) / 60_000);
    }
    const shortest = [2, 5, 10, 20, 40, 60, 60, 60];
    assert.lengthOf(waits, shortest.length);
    for (const [index, minutes] of shortest.entries()) {
      assert.isAtLeast(waits[index]!, minutes);
      assert.isBelow(waits[index]!, minutes * 1.5);
    }
  });
});

describe("probeTargets", () => {
  it("probes the HTTPS proxy when one is set, and the providers otherwise", () => {
    assert.deepEqual(probeTargets({ HTTPS_PROXY: "http://proxy.corp:3128" }), [
      { host: "proxy.corp", port: 3128 },
    ]);
    assert.deepEqual(
      probeTargets({ HTTPS_PROXY: "http://proxy.corp:3128" }, [
        "daily-cloudcode-pa.googleapis.com",
      ]),
      [{ host: "proxy.corp", port: 3128 }],
    );
    assert.deepEqual(probeTargets({ HTTPS_PROXY: "not a url" }), [
      { host: "api.anthropic.com", port: 443 },
      { host: "chatgpt.com", port: 443 },
    ]);
    assert.deepEqual(probeTargets({}, ["daily-cloudcode-pa.googleapis.com"]), [
      { host: "daily-cloudcode-pa.googleapis.com", port: 443 },
    ]);
  });
});

it.effect("waits offline, then resumes once the network answers", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const online = yield* Ref.make(false);
    const probes = yield* Queue.unbounded<boolean>();
    const dispatched = yield* Queue.unbounded<OrchestrationV2Command>();
    const run = failedRun({
      id: "run:a",
      userMessageId: "m:user",
      ranMs: 60_000,
      failedAgoMs: 1_000,
    });
    const layer = NetworkRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.succeed(
            NetworkProbe,
            Ref.get(online).pipe(Effect.tap((answer) => Queue.offer(probes, answer))),
          ),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getNetworkRecoveryCandidates: () =>
              Queue.size(dispatched).pipe(
                Effect.map((count) => (count === 0 ? [stopped(run)] : [])),
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command: OrchestrationV2Command) =>
              Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
          } as never),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({ retryThreadsAfterNetworkErrors: true } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.isFalse(yield* Queue.take(probes));
      assert.equal(yield* Queue.size(dispatched), 0);
      yield* Ref.set(online, true);
      // Offline, the next check is 30 seconds out.
      yield* TestClock.adjust("30 seconds");
      assert.isTrue(yield* Queue.take(probes));
      assert.equal((yield* Queue.take(dispatched)).commandId, "network-resume:1:run:a");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("retries an undelivered run again a minute after it fails again", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const retried = yield* Queue.unbounded<string>();
    // The start keeps failing: every read finds the run failed when the test began.
    const candidate = stopped(
      failedRun({ id: "run:s", userMessageId: "m:user", ranMs: 0, failedAgoMs: 0 }),
      { undelivered: true },
    );
    const layer = NetworkRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.succeed(NetworkProbe, Effect.succeed(true)),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getNetworkRecoveryCandidates: () => Effect.succeed([candidate]),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            retryPreparation: (input) =>
              Queue.offer(retried, input.commandId).pipe(Effect.as({} as never)),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({ retryThreadsAfterNetworkErrors: true } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(retried), "network-retry-run:1:run:s");
      yield* TestClock.adjust("59 seconds");
      assert.equal(yield* Queue.size(retried), 0);
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.take(retried), "network-retry-run:2:run:s");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "waits on each account's own reachability probe before retrying its catalog-unavailable run",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      // Both accounts use the same host, each through its own proxy.
      const account = (name: string, answers: boolean[]) => ({
        instanceId: ProviderInstanceId.make(`antigravity_${name}`),
        probe: {
          hosts: ["daily-cloudcode-pa.googleapis.com"],
          environment: { HTTPS_PROXY: `http://${name}.example.com:3128` },
        },
        answers,
      });
      const personal = account("personal", [false, true]);
      const work = account("work", [true]);
      const accounts = [personal, work];
      const probes = yield* Queue.unbounded<{
        readonly hosts: ReadonlyArray<string>;
        readonly environment: NodeJS.ProcessEnv;
      }>();
      const retried = yield* Queue.unbounded<string>();
      const candidates = accounts.map(({ instanceId }) =>
        stopped(
          {
            ...failedRun({
              id: `run:${instanceId}`,
              userMessageId: "m:user",
              ranMs: 0,
              failedAgoMs: 5 * 60_000,
            }),
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gemini-4-neon" },
          },
          { undelivered: true, overloaded: true },
        ),
      );
      const delivered = new Set<RunId>();
      const layer = NetworkRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            // Global internet (Anthropic/OpenAI) is up, while Antigravity's control plane is down.
            Layer.succeed(NetworkProbe, Effect.succeed(true)),
            Layer.succeed(DriverNetworkProbe, (hosts, environment) =>
              Queue.offer(probes, { hosts, environment }).pipe(
                Effect.as(
                  accounts.find(({ probe }) => probe.environment === environment)!.answers.shift()!,
                ),
              ),
            ),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: (id) =>
                Effect.succeed({
                  reachabilityProbe: accounts.find(({ instanceId }) => instanceId === id)!.probe,
                } as never),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getNetworkRecoveryCandidates: () =>
                Effect.sync(() => candidates.filter(({ run }) => !delivered.has(run.id))),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              retryPreparation: (input) => {
                delivered.add(input.runId);
                return Queue.offer(retried, input.commandId).pipe(Effect.as({} as never));
              },
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({ retryThreadsAfterNetworkErrors: true } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        assert.deepEqual(yield* Queue.take(probes), personal.probe);
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(yield* Queue.take(probes), work.probe);
        assert.equal(yield* Queue.take(retried), "overload-retry-run:1:run:antigravity_work");
        assert.deepEqual(yield* Queue.take(probes), personal.probe);
        assert.equal(yield* Queue.take(retried), "overload-retry-run:1:run:antigravity_personal");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("backs off instead of retrying every 5s when recovery is deferred", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const probes = yield* Queue.unbounded<number>();
    const dispatches = yield* Queue.unbounded<CommandId>();
    const run = failedRun({
      id: "run:deferred",
      userMessageId: "m:user",
      ranMs: 60_000,
      failedAgoMs: 1_000,
    });
    const layer = NetworkRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.succeed(NetworkProbe, Queue.offer(probes, 1).pipe(Effect.as(true))),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getNetworkRecoveryCandidates: () => Effect.succeed([stopped(run)]),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command: OrchestrationV2Command) =>
              Queue.offer(dispatches, command.commandId).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Orchestrator.OrchestratorRecoveryDeferredError({
                      commandId: command.commandId,
                      threadId,
                      reason: "low_remaining_headroom",
                    }),
                  ),
                ),
              ),
          } as never),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({ retryThreadsAfterNetworkErrors: true } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(dispatches), "network-resume:1:run:deferred");
      assert.equal(yield* Queue.take(probes), 1);
      // Must stay idle across five 5-second ticks (25s) until OFFLINE_RECHECK_MS (30s) elapses.
      yield* TestClock.adjust("25 seconds");
      assert.equal(yield* Queue.size(dispatches), 0);
      assert.equal(yield* Queue.size(probes), 0);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(dispatches), "network-resume:1:run:deferred");
    }).pipe(Effect.provide(layer));
  }),
);
