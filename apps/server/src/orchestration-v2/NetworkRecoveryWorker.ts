import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { canOpenTcp } from "../cloud/ConnectReachability.ts";
import * as UpdateDrain from "../cloud/updateDrain.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CONTINUE_PROMPT } from "./RestartContinuation.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { hashUnit } from "./UsageLimitRecoveryWorker.ts";

// Power cuts and provider outages can last most of a day; an older stop is left to the user.
export const MAX_NETWORK_FAILURE_AGE_MS = 24 * 60 * 60_000;
// Wait before each resume, counted from the failure. The first only waits for the network.
// A resumed run that fails again while the probe says online points at a flaky link or a
// provider-side outage, so later resumes back off, and after the last one the thread stays failed.
const RESUME_DELAYS_MS = [0, 60_000, 5 * 60_000];
// The same for an overloaded provider API. Nothing tells when it has room again, so the waits grow
// until together they outlast an outage of several hours.
const OVERLOAD_RESUME_DELAYS_MS = [2, 5, 10, 20, 40, 60, 60, 60].map((minutes) => minutes * 60_000);
// Adds up to this share of the wait, so the threads one outage stopped do not return together.
const OVERLOAD_JITTER = 0.5;
// A resumed run whose agent still worked this long after it started made progress, so its failure
// starts a fresh count. How long the run lasted says nothing: a CLI can retry its API for minutes.
const PROGRESS_MS = 2 * 60_000;
const OFFLINE_RECHECK_MS = 30_000;
const RESUME_ID = /^(network|overload)-resume:(\d+):/;

// Any of these answering means the internet is back. The providers' own hosts, so a captive
// portal or a LAN-only link does not count.
const PROBE_HOSTS = ["api.anthropic.com", "chatgpt.com"];

/** Where a probe connects: the HTTPS proxy when one is set, since providers go through it. */
export function probeTargets(
  env: Readonly<Record<string, string | undefined>>,
  hosts: ReadonlyArray<string> = PROBE_HOSTS,
): ReadonlyArray<{ readonly host: string; readonly port: number }> {
  const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy;
  if (proxy !== undefined && URL.canParse(proxy)) {
    const url = new URL(proxy);
    if (url.hostname !== "") {
      return [
        { host: url.hostname, port: Number(url.port) || (url.protocol === "https:" ? 443 : 80) },
      ];
    }
  }
  return (hosts.length > 0 ? hosts : PROBE_HOSTS).map((host) => ({ host, port: 443 }));
}

const canReachTargets = (hosts?: ReadonlyArray<string>) =>
  Effect.forEach(probeTargets(process.env, hosts), ({ host, port }) => canOpenTcp(host, port), {
    concurrency: "unbounded",
  }).pipe(Effect.map((reached) => reached.some(Boolean)));

/** Whether the internet answers now. Tests replace it. */
export class NetworkProbe extends Context.Reference<Effect.Effect<boolean>>(
  "t3/orchestration-v2/NetworkProbe",
  { defaultValue: () => canReachTargets() },
) {}

/** Whether a driver's declared control-plane hosts answer now. Tests replace it. */
export class DriverNetworkProbe extends Context.Reference<
  (hosts: ReadonlyArray<string>) => Effect.Effect<boolean>
>("t3/orchestration-v2/DriverNetworkProbe", {
  defaultValue: () => (hosts) => canReachTargets(hosts),
}) {}

// Counted in probes, not wall time: a wait that spans a sleep still gets this many probes awake.
const MAX_OFFLINE_RECHECKS = 10;

/**
 * Runs `effect`, and runs it again while it fails for a lost connection: on the delays a stopped
 * thread resumes on, each once the network answers. A wait for the network gives up after
 * MAX_OFFLINE_RECHECKS probes. `giveUp` adds `why` it stopped to the last such failure.
 */
export const retryAfterLostConnection = Effect.fn("NetworkRecoveryWorker.retryAfterLostConnection")(
  function* <A, E, R, Lost extends E>(
    effect: Effect.Effect<A, E, R>,
    options: {
      readonly isLostConnection: (error: E) => error is Lost;
      readonly giveUp: (error: Lost, why: string) => E;
    },
  ): Effect.fn.Return<A, E, R> {
    const isOnline = yield* NetworkProbe;
    let result = yield* Effect.result(effect);
    for (const delayMs of RESUME_DELAYS_MS) {
      if (Result.isSuccess(result) || !options.isLostConnection(result.failure)) {
        return yield* Effect.fromResult(result);
      }
      const lost = result.failure;
      yield* Effect.sleep(delayMs);
      let online = yield* isOnline;
      for (let recheck = 0; !online && recheck < MAX_OFFLINE_RECHECKS; recheck++) {
        yield* Effect.sleep(OFFLINE_RECHECK_MS);
        online = yield* isOnline;
      }
      if (!online) {
        const waitedMinutes = (MAX_OFFLINE_RECHECKS * OFFLINE_RECHECK_MS) / 60_000;
        return yield* Effect.fail(
          options.giveUp(lost, `The network was not back after ${waitedMinutes} minutes.`),
        );
      }
      result = yield* Effect.result(effect);
    }
    if (Result.isFailure(result) && options.isLostConnection(result.failure)) {
      return yield* Effect.fail(
        options.giveUp(
          result.failure,
          `It failed this way ${RESUME_DELAYS_MS.length + 1} times, though the network was back.`,
        ),
      );
    }
    return yield* Effect.fromResult(result);
  },
);

/** Which resume of an unbroken chain this one is, 1-based, and which delays the chain is on. */
function nextResume({
  run,
  overloaded,
  lastWorkAt,
}: ProjectionStore.ProjectionNetworkRecoveryCandidate): {
  readonly kind: "network" | "overload";
  readonly attempt: number;
} {
  const previous = RESUME_ID.exec(run.userMessageId);
  const progressed =
    run.startedAt !== null &&
    lastWorkAt !== null &&
    DateTime.toEpochMillis(lastWorkAt) - DateTime.toEpochMillis(run.startedAt) >= PROGRESS_MS;
  if (previous === null || progressed) {
    return { kind: overloaded ? "overload" : "network", attempt: 1 };
  }
  return {
    // A connection lost during an outage must not end its chain on the shorter network delays.
    kind: overloaded || previous[1] === "overload" ? "overload" : "network",
    attempt: Number(previous[2]) + 1,
  };
}

export interface NetworkRecoveryPlan {
  readonly dueAtMs: number;
  readonly command: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" | "prepared-run.retry" }
  >;
}

/**
 * The resume for a thread a lost connection or an overloaded provider API stopped, and when it is
 * due; null to leave it.
 * `runRetries` counts the retries of the run this server already made.
 */
export function networkRecoveryPlan(
  candidate: ProjectionStore.ProjectionNetworkRecoveryCandidate,
  nowMs: number,
  runRetries = 0,
): NetworkRecoveryPlan | null {
  const { run } = candidate;
  if (run.status !== "failed" || run.completedAt === null) return null;
  const failedAtMs = DateTime.toEpochMillis(run.completedAt);
  if (nowMs - failedAtMs > MAX_NETWORK_FAILURE_AGE_MS) return null;
  if (candidate.undelivered) {
    // The agent never saw the message, so run the same run again. A retry
    // reuses the run, so the run cannot carry the count the way a resume's message does.
    const delays = candidate.overloaded ? OVERLOAD_RESUME_DELAYS_MS : RESUME_DELAYS_MS;
    const delayMs = delays[runRetries];
    if (delayMs === undefined) return null;
    const jitterMs = candidate.overloaded
      ? Math.floor(delayMs * OVERLOAD_JITTER * hashUnit(run.id))
      : 0;
    const prefix = candidate.overloaded ? "overload-retry-run" : "network-retry-run";
    return {
      dueAtMs: failedAtMs + delayMs + jitterMs,
      command: {
        type: "prepared-run.retry",
        automatic: true,
        commandId: CommandId.make(`${prefix}:${runRetries + 1}:${run.id}`),
        threadId: candidate.threadId,
        runId: run.id,
      },
    };
  }
  const { kind, attempt } = nextResume(candidate);
  const delayMs = (kind === "overload" ? OVERLOAD_RESUME_DELAYS_MS : RESUME_DELAYS_MS)[attempt - 1];
  if (delayMs === undefined) return null;
  const jitterMs =
    kind === "overload" ? Math.floor(delayMs * OVERLOAD_JITTER * hashUnit(run.id)) : 0;
  // One id per failed run: a repeated tick or a second server cannot resume it twice.
  const id = `${kind}-resume:${attempt}:${run.id}`;
  return {
    dueAtMs: failedAtMs + delayMs + jitterMs,
    command: candidate.heldQueue
      ? {
          type: "prepared-run.retry",
          automatic: true,
          commandId: CommandId.make(id),
          threadId: candidate.threadId,
          runId: run.id,
        }
      : {
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          threadId: candidate.threadId,
          // The manual resume guard: the failed run must still be the thread's latest.
          manualContinuationOfRunId: run.id,
          automaticContinuationOfRunId: run.id,
          text: CONTINUE_PROMPT,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        },
  };
}

// Events that can make a thread a candidate or take it out; streaming items cannot.
const affectsNetworkRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  const isOnline = yield* NetworkProbe;
  const probeDriver = yield* DriverNetworkProbe;
  const due = DueHint.make();
  // Resumes the orchestrator refused: the thread moved on, so it stays refused.
  const refused = new Set<string>();
  // Retries per run since this server started; a restart allows a fresh few.
  const runRetries = new Map<OrchestrationV2Run["id"], number>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsNetworkRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(
    UpdateDrain.watchDraining.pipe(
      Stream.zipWithPrevious,
      Stream.filter(([previous, current]) => Option.isSome(previous) && previous.value && !current),
      Stream.runForEach(() => due.invalidate),
    ),
  );
  return Effect.fn("NetworkRecoveryWorker.sweep")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    if (!(yield* settings.getSettings).retryThreadsAfterNetworkErrors) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    if (yield* UpdateDrain.isDraining()) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    const plans = (yield* projections
      .getNetworkRecoveryCandidates({
        now,
        since: DateTime.makeUnsafe(nowMs - MAX_NETWORK_FAILURE_AGE_MS),
      })
      .pipe(NodeSqliteClient.inBackground))
      .flatMap((candidate) => {
        const plan = networkRecoveryPlan(candidate, nowMs, runRetries.get(candidate.run.id) ?? 0);
        return plan === null
          ? []
          : [{ ...plan, providerInstanceId: candidate.run.providerInstanceId }];
      })
      .filter((plan) => !refused.has(plan.command.commandId));
    const ready = plans.filter((plan) => plan.dueAtMs <= nowMs);
    let wakeAtMs = Math.min(
      Infinity,
      ...plans.filter((plan) => plan.dueAtMs > nowMs).map((plan) => plan.dueAtMs),
    );
    if (ready.length > 0) {
      let defaultOnline: boolean | undefined;
      const driverOnline = new Map<string, boolean>();
      const checkReady = Effect.fnUntraced(function* (
        providerInstanceId: OrchestrationV2Run["providerInstanceId"],
      ) {
        const instance = Option.isSome(instances)
          ? yield* instances.value.getInstance(providerInstanceId)
          : undefined;
        const hosts = instance?.reachabilityProbeHosts;
        if (hosts !== undefined && hosts.length > 0) {
          const key = hosts.join("\0");
          const cached = driverOnline.get(key);
          if (cached !== undefined) return cached;
          const reached = yield* probeDriver(hosts);
          driverOnline.set(key, reached);
          return reached;
        }
        if (defaultOnline === undefined) {
          defaultOnline = yield* isOnline;
        }
        return defaultOnline;
      });
      let dispatchedAny = false;
      let anyOffline = false;
      for (const plan of ready) {
        if (!(yield* checkReady(plan.providerInstanceId))) {
          anyOffline = true;
          continue;
        }
        dispatchedAny = true;
        const { command } = plan;
        const dispatch =
          command.type === "prepared-run.retry"
            ? Effect.scoped(
                Effect.gen(function* () {
                  if (!(yield* UpdateDrain.tryAdmitStart)) return;
                  yield* launches.retryPreparation(command);
                  runRetries.set(command.runId, (runRetries.get(command.runId) ?? 0) + 1);
                }),
              )
            : threads.dispatch(command);
        yield* dispatch.pipe(
          // The thread moved on since this tick read it: a person resumed it, or another run started.
          Effect.catchTags({
            OrchestratorCommandPreviouslyRejectedError: () =>
              Effect.sync(() => refused.add(plan.command.commandId)),
            OrchestratorDispatchError: () => Effect.sync(() => refused.add(plan.command.commandId)),
            // Not refused for good: the thread is a candidate again once its snooze ends.
            OrchestratorContinuationSnoozedError: () => Effect.void,
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.network-recovery.dispatch-failed", {
              threadId: plan.command.threadId,
              cause,
            }),
          ),
        );
      }
      if (anyOffline) {
        wakeAtMs = Math.min(wakeAtMs, nowMs + OFFLINE_RECHECK_MS);
      }
      if (dispatchedAny && !anyOffline) {
        // The resumed threads stop being candidates; the next tick reads what is left.
        return;
      }
    }
    yield* due.record(readVersion, wakeAtMs, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("network-recovery", sweep());
  }),
);
