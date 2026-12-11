import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type {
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
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  networkRecoveryPlans,
  recordNetworkRecoveryRefusal,
  recordNetworkRecoveryRetry,
  RESUME_DELAYS_MS,
} from "./NetworkRecoveryPlan.ts";

const OFFLINE_RECHECK_MS = 30_000;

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
    if (yield* UpdateDrain.isDraining()) {
      yield* due.record(readVersion, Infinity, nowMs);
      return;
    }
    const plans = yield* networkRecoveryPlans(
      projections,
      now,
      (yield* settings.getSettings).retryThreadsAfterNetworkErrors,
    ).pipe(NodeSqliteClient.inBackground);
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
        const { command } = plan;
        const dispatch =
          command.type === "prepared-run.retry"
            ? Effect.scoped(
                Effect.gen(function* () {
                  if (!(yield* UpdateDrain.tryAdmitStart)) return;
                  yield* launches.retryPreparation(command);
                  if (plan.undelivered) recordNetworkRecoveryRetry(projections, command.runId);
                }),
              )
            : threads.dispatch(command);
        const refuse = () =>
          Effect.sync(() => {
            recordNetworkRecoveryRefusal(projections, command.commandId);
            return "refused" as const;
          });
        const outcome = yield* dispatch.pipe(
          Effect.as("dispatched" as const),
          Effect.catchTags({
            OrchestratorCommandPreviouslyRejectedError: refuse,
            OrchestratorDispatchError: refuse,
            OrchestratorRecoveryLimitReachedError: refuse,
            // Not refused for good: the thread is a candidate again once its snooze or deferral ends.
            OrchestratorContinuationSnoozedError: () =>
              Effect.sync(() => {
                wakeAtMs = Math.min(wakeAtMs, nowMs + OFFLINE_RECHECK_MS);
                return "deferred" as const;
              }),
            OrchestratorRecoveryDeferredError: (error) =>
              Effect.sync(() => {
                const notBeforeMs =
                  error.notBeforeAt === undefined ? NaN : Date.parse(error.notBeforeAt);
                const nextAt =
                  Number.isFinite(notBeforeMs) && notBeforeMs > nowMs
                    ? notBeforeMs
                    : nowMs + OFFLINE_RECHECK_MS;
                wakeAtMs = Math.min(wakeAtMs, nextAt);
                return "deferred" as const;
              }),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.network-recovery.dispatch-failed", {
              threadId: plan.command.threadId,
              cause,
            }).pipe(Effect.as("failed" as const)),
          ),
        );
        if (outcome === "dispatched" || outcome === "failed") dispatchedAny = true;
      }
      if (anyOffline) {
        wakeAtMs = Math.min(wakeAtMs, nowMs + OFFLINE_RECHECK_MS);
      }
      if (dispatchedAny && !anyOffline) return;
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
