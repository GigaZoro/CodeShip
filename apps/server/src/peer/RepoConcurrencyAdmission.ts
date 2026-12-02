import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import { repositoryKeysOf } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isActiveRun } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as MachinePlacement from "./MachinePlacement.ts";
import * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";
import { isNonImplementationThread } from "./ThreadIntent.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const DEFAULT_REPO_CONCURRENCY_PEER_PROBE_TIMEOUT = Duration.millis(1500);
// A reachable peer whose probe times out keeps its last answer this long, so one slow answer
// cannot admit launches past the cap; a peer that never answered or refused counts as 0.
const PEER_COUNT_REUSE_WINDOW = Duration.minutes(10);
const TRANSIENT_PEER_FAILURE_CODES: ReadonlySet<OrchestratorMcpFailure["code"]> = new Set([
  "no_answer",
  "unreachable",
]);

type PeerProbeOutcome =
  | {
      readonly _tag: "answered";
      readonly countsByRepo: Readonly<Record<string, number>>;
      readonly freeCheckSlots: number;
      readonly landingWaitForTurnByRepo: Readonly<Record<string, RepoCapTuner.LandingDayWait>>;
      readonly repoCapDecisionByRepo: Readonly<Record<string, RepoCapTuning.RepoCapDecision>>;
    }
  | { readonly _tag: "missed"; readonly transient: boolean };
const TRANSIENT_MISS: PeerProbeOutcome = { _tag: "missed", transient: true };
const DEFINITE_MISS: PeerProbeOutcome = { _tag: "missed", transient: false };

export type NonImplementationDelegatedRole = Exclude<DelegatedTaskRole, "implementation">;
const NON_IMPLEMENTATION_ROLES: ReadonlySet<string> = new Set<NonImplementationDelegatedRole>([
  "review",
  "research",
  "design",
  "test",
  "general",
]);

const decodePeerCapacity = Schema.decodeUnknownOption(
  Schema.Struct({
    capacity: Schema.optional(
      Schema.Struct({
        activeImplementationThreadsByRepo: Schema.optional(
          Schema.Record(Schema.String, Schema.Number),
        ),
        freeCheckSlots: Schema.optional(Schema.Number),
        landingWaitForTurnByRepo: Schema.optional(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              date: Schema.String,
              count: Schema.Number,
              p50Ms: Schema.NullOr(Schema.Number),
            }),
          ),
        ),
        repoCapDecisionByRepo: Schema.optional(
          Schema.Record(
            Schema.String,
            Schema.Struct({ cap: Schema.Number, decidedDate: Schema.String }),
          ),
        ),
      }),
    ),
  }),
);

export interface RepoConcurrencyMachineCount {
  readonly environmentId: EnvironmentId | "local";
  readonly label: string;
  readonly count: number;
}

interface PeerCount {
  readonly entry: RepoConcurrencyMachineCount;
  /** Set only when the peer answered this probe, not from a reused earlier answer. */
  readonly answered:
    | {
        readonly freeCheckSlots: number;
        readonly landingDay: RepoCapTuner.LandingDayWait | undefined;
        readonly capDecision: RepoCapTuning.RepoCapDecision | undefined;
      }
    | undefined;
}

export interface RepoConcurrencyDecision {
  readonly allowed: boolean;
  readonly activeCount: number;
  readonly requestedCount: number;
  readonly limit: number;
  readonly repoKey: string | null;
  readonly breakdown: ReadonlyArray<RepoConcurrencyMachineCount>;
  /** The landing chat whose slot this child shares, so it takes none (`requestedCount` 0). */
  readonly sharesSlotOf?: ThreadId;
}

export type RepoConcurrencyReservationResult<A> =
  | { readonly admitted: true; readonly decision: RepoConcurrencyDecision; readonly value: A }
  | { readonly admitted: false; readonly decision: RepoConcurrencyDecision };

export interface RepoConcurrencyCheckInput {
  readonly projectId: ProjectId;
  /** Number of new implementation threads being admitted in this request (defaults to 1). */
  readonly requestedCount?: number;
  /** An idle local thread this request wakes: it is the requested slot, so it is not also counted. */
  readonly wakeThreadId?: ThreadId;
  /** The thread delegating this one, whose landing unit the new child joins while it has room. */
  readonly delegatingThreadId?: ThreadId;
}

export interface RepoConcurrencyAdmissionOptions {
  readonly limit?: number;
  readonly probeTimeout?: Duration.Input;
}

export function isNonImplementationRole(
  role: DelegatedTaskRole | undefined,
): role is NonImplementationDelegatedRole {
  return role !== undefined && NON_IMPLEMENTATION_ROLES.has(role);
}

/** What a peer published for this repository, by its first matching key. */
function peerValueForKeys<A>(
  byRepo: Readonly<Record<string, A>>,
  targetKeys: ReadonlyArray<string>,
): A | undefined {
  for (const key of targetKeys) {
    const day = byRepo[key];
    if (day !== undefined) return day;
  }
  return undefined;
}

/**
 * Computes a single machine's active implementation thread count for a repository
 * without double-counting alias keys (e.g. canonical remote URL and repo slug)
 * that `readLocalCapacity` increments for each active thread.
 */
export function maxRepoCountForKeys(
  countsByRepo: Readonly<Record<string, number>> | undefined,
  targetKeys: ReadonlyArray<string>,
): number {
  if (countsByRepo === undefined || targetKeys.length === 0) return 0;
  let max = 0;
  for (const key of targetKeys) {
    const value = countsByRepo[key];
    if (typeof value === "number" && Number.isFinite(value) && value > max) {
      max = Math.floor(value);
    }
  }
  return max;
}

export function formatRepoConcurrencyFailure(
  decision: RepoConcurrencyDecision,
  request: "launch" | "wake" = "launch",
): OrchestratorMcpFailure {
  const details = decision.breakdown
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.label}: ${entry.count}`)
    .join(", ");
  const repoLabel = decision.repoKey ?? "this repository";
  const where = details.length > 0 ? ` (${details})` : "";
  const requesting =
    decision.requestedCount > 1 ? ` while requesting ${decision.requestedCount} more` : "";
  const next =
    request === "wake"
      ? "Wait for an active implementation or landing thread to finish before waking this idle implementation thread."
      : 'Wait for an active implementation or landing thread to finish before starting another. Work that will not land takes no slot: pass a passive intent (research, review, plan, design or brainstorm). Pass capExemption: "broken_main" or "incident" only for broken-main fixes or money/production incidents.';
  return new OrchestratorMcpFailure({
    code: "repo_capacity_full",
    message: `Repository concurrency limit reached for ${repoLabel}: ${decision.activeCount}/${decision.limit} active or landing implementation threads${where}${requesting}. ${next}`,
  });
}

const fallbackOnNonInterrupt = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fallback: () => A,
): Effect.Effect<A, never, R> =>
  effect.pipe(
    Effect.orElseSucceed(fallback),
    Effect.catchDefect(() => Effect.sync(fallback)),
  );

/**
 * Enforces the fleet-wide per-repository concurrent implementation thread cap
 * across the local environment and all reachable linked environments.
 */
export class RepoConcurrencyAdmission extends Context.Service<
  RepoConcurrencyAdmission,
  {
    readonly check: (input: RepoConcurrencyCheckInput) => Effect.Effect<RepoConcurrencyDecision>;
    /**
     * Atomically checks capacity and reserves `requestedCount` local in-flight slots for the
     * target repository across `use`, serializing only the check-and-reserve phase per repo key
     * and releasing the reservation once `use` completes, fails, or is interrupted.
     */
    readonly withReservation: <A, E, R>(
      input: RepoConcurrencyCheckInput,
      use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<RepoConcurrencyReservationResult<A>, E, R>;
  }
>()("t3/peer/RepoConcurrencyAdmission") {}

/**
 * Whether an agent's or a linked environment's send starts new work in an idle implementation
 * thread, so it takes a repository slot like a launch. People send from the app, not over MCP.
 */
export function wakesIdleImplementationThread(input: {
  readonly target: Pick<OrchestrationV2ThreadProjection, "thread"> &
    Partial<Pick<OrchestrationV2ThreadProjection, "runs">>;
  readonly senderThreadId: ThreadId | undefined;
  readonly linkedCaller: boolean;
  readonly mode: "auto" | "queue" | "steer" | "restart";
}): boolean {
  const { thread } = input.target;
  return (
    (input.senderThreadId !== undefined || input.linkedCaller) &&
    thread.id !== input.senderThreadId &&
    thread.archivedAt === null &&
    // Steer and restart need a running turn and fail on an idle thread.
    input.mode !== "steer" &&
    input.mode !== "restart" &&
    input.target.runs?.some(isActiveRun) !== true &&
    !isNonImplementationThread(thread)
  );
}

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

export const isRepoCapacityFull = (error: unknown): error is OrchestratorMcpFailure =>
  isOrchestratorMcpFailure(error) && error.code === "repo_capacity_full";

export const withRepoConcurrencySlot = <A, E, R>(input: {
  readonly admission: Option.Option<RepoConcurrencyAdmission["Service"]>;
  readonly projectId: ProjectId;
  readonly requestedCount?: number;
  readonly wakeThreadId?: ThreadId;
  readonly delegatingThreadId?: ThreadId;
  readonly use: (decision: RepoConcurrencyDecision | undefined) => Effect.Effect<A, E, R>;
}): Effect.Effect<A, E | OrchestratorMcpFailure, R> => {
  if (Option.isNone(input.admission)) return input.use(undefined);
  return input.admission.value
    .withReservation(
      {
        projectId: input.projectId,
        ...(input.requestedCount === undefined ? {} : { requestedCount: input.requestedCount }),
        ...(input.wakeThreadId === undefined ? {} : { wakeThreadId: input.wakeThreadId }),
        ...(input.delegatingThreadId === undefined
          ? {}
          : { delegatingThreadId: input.delegatingThreadId }),
      },
      (decision) => input.use(decision),
    )
    .pipe(
      Effect.flatMap((result) =>
        result.admitted
          ? Effect.succeed(result.value)
          : Effect.fail(
              formatRepoConcurrencyFailure(
                result.decision,
                input.wakeThreadId === undefined ? "launch" : "wake",
              ),
            ),
      ),
    );
};

const make = Effect.fn("RepoConcurrencyAdmission.make")(function* (
  options: RepoConcurrencyAdmissionOptions = {},
) {
  const platform = yield* HostProcess.Platform;
  const projects = yield* ProjectService.ProjectService;
  const projectEnrichment = yield* Effect.serviceOption(
    ProjectEnrichmentService.ProjectEnrichmentService,
  );
  const readRepositoryIdentity = Option.getOrUndefined(projectEnrichment)?.readRepositoryIdentity;
  const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
  const hostResources = yield* Effect.serviceOption(HostResources.HostResources);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const tuner = yield* Effect.serviceOption(RepoCapTuner.RepoCapTuner);

  const envCap = Option.getOrUndefined(
    yield* Config.String(RepoCapTuning.REPO_IMPLEMENTATION_CAP_ENV).pipe(
      Config.option,
      Effect.orElseSucceed(() => Option.none<string>()),
    ),
  );
  const fixedLimit =
    options.limit !== undefined && Number.isSafeInteger(options.limit) && options.limit > 0
      ? options.limit
      : Option.isNone(tuner)
        ? (RepoCapTuning.parseRepoCapOverride(envCap) ?? RepoCapTuning.REPO_CAP_INITIAL)
        : undefined;
  const capFor = (targetKeys: ReadonlyArray<string>): Effect.Effect<number> =>
    fixedLimit !== undefined || Option.isNone(tuner)
      ? Effect.succeed(fixedLimit ?? RepoCapTuning.REPO_CAP_INITIAL)
      : tuner.value.capFor(targetKeys);

  const stepCap = Effect.fn("RepoConcurrencyAdmission.stepCap")(function* (
    targetKeys: ReadonlyArray<string>,
    workspaceRoot: string,
    localFreeCheckSlots: number,
    answeredPeers: ReadonlyArray<NonNullable<PeerCount["answered"]>>,
  ) {
    if (fixedLimit !== undefined || Option.isNone(tuner)) return yield* capFor(targetKeys);
    return yield* tuner.value.stepIfDue({
      targetKeys,
      workspaceRoot,
      peerDays: answeredPeers.flatMap((peer) =>
        peer.landingDay === undefined ? [] : [peer.landingDay],
      ),
      peerDecisions: answeredPeers.flatMap((peer) =>
        peer.capDecision === undefined ? [] : [peer.capDecision],
      ),
      fleetFreeCheckSlots: answeredPeers.reduce(
        (sum, peer) => sum + peer.freeCheckSlots,
        localFreeCheckSlots,
      ),
    });
  });
  const probeTimeout = options.probeTimeout ?? DEFAULT_REPO_CONCURRENCY_PEER_PROBE_TIMEOUT;
  const hereEnvironmentId = Option.isSome(serverEnvironment)
    ? Option.some(yield* serverEnvironment.value.getEnvironmentId)
    : Option.none<EnvironmentId>();

  // Per-key check locks and local in-flight slot reservations. Kept strictly local to this
  // admission service (never surfaced in `MachinePlacement.readLocalCapacity`) so a remote peer
  // probing this host during a delegated launch never double-counts the parent's own reservation.
  const repoLocks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();
  const inFlightByRepoKey = new Map<string, number>();
  // A cleared peer keeps its entry, with no counts, so an older answer that arrives late
  // cannot bring the count back.
  const lastPeerObservations = new Map<
    EnvironmentId,
    {
      readonly countsByRepo: Readonly<Record<string, number>> | undefined;
      readonly observedAtNanos: bigint;
    }
  >();
  const peerCountReuseWindowNanos = Duration.toNanosUnsafe(PEER_COUNT_REUSE_WINDOW);

  // Concurrent checks observe the same peer; only the newest observation may replace the stored one.
  const recordPeerObservation = (
    environmentId: EnvironmentId,
    observedAtNanos: bigint,
    countsByRepo: Readonly<Record<string, number>> | undefined,
  ) => {
    const last = lastPeerObservations.get(environmentId);
    if (last === undefined || observedAtNanos >= last.observedAtNanos) {
      lastPeerObservations.set(environmentId, { countsByRepo, observedAtNanos });
    }
  };

  // Children admitted into a landing unit whose threads are not in the projections yet.
  const inFlightChildrenByHead = new Map<
    ThreadId,
    { readonly keys: ReadonlyArray<string>; count: number }
  >();

  const changeInFlightChildren = (
    head: ThreadId,
    keys: ReadonlyArray<string>,
    delta: number,
  ): void => {
    const pending = inFlightChildrenByHead.get(head) ?? { keys, count: 0 };
    pending.count += delta;
    if (pending.count <= 0) inFlightChildrenByHead.delete(head);
    else inFlightChildrenByHead.set(head, pending);
  };

  const unitOverflow = (children: number): number =>
    Math.max(0, children - MachinePlacement.LANDING_UNIT_SHARED_CHILDREN);

  // A child joins its delegating thread's unit only when that thread is a live implementation
  // thread of the same project, which holds or shares a slot there.
  const resolveUnitHead = Effect.fn("RepoConcurrencyAdmission.resolveUnitHead")(function* (
    delegatingThreadId: ThreadId | undefined,
    projectId: ProjectId,
  ): Effect.fn.Return<ThreadId | undefined> {
    if (delegatingThreadId === undefined || Option.isNone(projections)) return undefined;
    const getThread = (threadId: ThreadId) =>
      fallbackOnNonInterrupt(projections.value.getThread(threadId), () => null);
    const thread = yield* getThread(delegatingThreadId);
    if (
      thread === null ||
      thread.projectId !== projectId ||
      !MachinePlacement.isLiveImplementationThread(thread)
    ) {
      return undefined;
    }
    return (yield* MachinePlacement.landingUnitHead(thread, getThread)) ?? delegatingThreadId;
  });

  const maxInFlightForKeys = (targetKeys: ReadonlyArray<string>): number => {
    let max = 0;
    for (const key of targetKeys) {
      const value = inFlightByRepoKey.get(key) ?? 0;
      if (value > max) max = value;
    }
    return max;
  };

  const reserveKeys = (targetKeys: ReadonlyArray<string>, count: number): void => {
    for (const key of targetKeys) {
      inFlightByRepoKey.set(key, (inFlightByRepoKey.get(key) ?? 0) + count);
    }
  };

  const releaseKeys = (targetKeys: ReadonlyArray<string>, count: number): void => {
    for (const key of targetKeys) {
      const next = (inFlightByRepoKey.get(key) ?? 0) - count;
      if (next <= 0) {
        inFlightByRepoKey.delete(key);
      } else {
        inFlightByRepoKey.set(key, next);
      }
    }
  };

  const withRepoCheckLocks = <A, E, R>(
    targetKeys: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    // Canonical ascending key order prevents deadlocks when two repos share an alias key.
    const sortedKeys = [...new Set(targetKeys)].toSorted();
    const acquireAll = (index: number): Effect.Effect<A, E, R> => {
      if (index >= sortedKeys.length) return effect;
      const key = sortedKeys[index]!;
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          const entry = repoLocks.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
          entry.users += 1;
          repoLocks.set(key, entry);
          return entry;
        }),
        (entry) => entry.semaphore.withPermits(1)(acquireAll(index + 1)),
        (entry) =>
          Effect.sync(() => {
            entry.users -= 1;
            if (entry.users <= 0) {
              repoLocks.delete(key);
            }
          }),
      );
    };
    return acquireAll(0);
  };

  const resolveTarget = Effect.fn("RepoConcurrencyAdmission.resolveTarget")(function* (
    projectId: ProjectId,
    wakeThreadId: ThreadId | undefined,
  ) {
    const thread =
      wakeThreadId === undefined || Option.isNone(projections)
        ? null
        : yield* fallbackOnNonInterrupt(projections.value.getThread(wakeThreadId), () => null);
    const { identity, workspaceRoot } = yield* MachinePlacement.resolveSlotRepository(
      { projects, readRepositoryIdentity },
      thread?.projectId ?? projectId,
      thread?.worktreePath,
    );
    return { keys: identity === null ? [] : repositoryKeysOf(identity), workspaceRoot };
  });

  const probePeer = (
    client: PeerMcpClient.PeerMcpClient["Service"],
    environmentId: EnvironmentId,
  ): Effect.Effect<PeerProbeOutcome> =>
    client
      .callIfAvailable({
        environmentId,
        tool: "orchestrator_capabilities",
        arguments: {},
        limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
        success: Schema.Unknown,
      })
      .pipe(
        Effect.map((response): PeerProbeOutcome => {
          const capacity = Option.isNone(response)
            ? undefined
            : Option.getOrUndefined(decodePeerCapacity(response.value))?.capacity;
          const countsByRepo = capacity?.activeImplementationThreadsByRepo;
          return countsByRepo === undefined
            ? DEFINITE_MISS
            : {
                _tag: "answered",
                countsByRepo,
                freeCheckSlots: Math.max(0, Math.floor(capacity?.freeCheckSlots ?? 0)),
                landingWaitForTurnByRepo: capacity?.landingWaitForTurnByRepo ?? {},
                repoCapDecisionByRepo: capacity?.repoCapDecisionByRepo ?? {},
              };
        }),
        Effect.timeoutOption(probeTimeout),
        Effect.map(Option.getOrElse(() => TRANSIENT_MISS)),
        Effect.catch((failure) =>
          Effect.succeed(
            TRANSIENT_PEER_FAILURE_CODES.has(failure.code) ? TRANSIENT_MISS : DEFINITE_MISS,
          ),
        ),
        Effect.catchDefect(() => Effect.succeed(DEFINITE_MISS)),
      );

  const countPeer = Effect.fn("RepoConcurrencyAdmission.countPeer")(function* (
    client: PeerMcpClient.PeerMcpClient["Service"],
    link: { readonly environmentId: EnvironmentId; readonly label: string },
    targetKeys: ReadonlyArray<string>,
  ) {
    const probeStartedAtNanos = yield* Clock.monotonicTimeNanos;
    const outcome = yield* probePeer(client, link.environmentId);
    if (outcome._tag === "answered") {
      recordPeerObservation(link.environmentId, probeStartedAtNanos, outcome.countsByRepo);
      return {
        entry: {
          environmentId: link.environmentId,
          label: link.label,
          count: maxRepoCountForKeys(outcome.countsByRepo, targetKeys),
        } satisfies RepoConcurrencyMachineCount,
        answered: {
          freeCheckSlots: outcome.freeCheckSlots,
          landingDay: peerValueForKeys(outcome.landingWaitForTurnByRepo, targetKeys),
          capDecision: peerValueForKeys(outcome.repoCapDecisionByRepo, targetKeys),
        },
      };
    }
    if (!outcome.transient)
      recordPeerObservation(link.environmentId, probeStartedAtNanos, undefined);
    const lastCounts = outcome.transient ? lastPeerObservations.get(link.environmentId) : undefined;
    const nowNanos = yield* Clock.monotonicTimeNanos;
    const reusable =
      lastCounts?.countsByRepo !== undefined &&
      nowNanos - lastCounts.observedAtNanos <= peerCountReuseWindowNanos;
    return {
      entry: {
        environmentId: link.environmentId,
        label: reusable ? `${link.label} (last answer)` : link.label,
        count: reusable ? maxRepoCountForKeys(lastCounts.countsByRepo, targetKeys) : 0,
      } satisfies RepoConcurrencyMachineCount,
      answered: undefined,
    };
  });

  const evaluateForKeys = Effect.fn("RepoConcurrencyAdmission.evaluateForKeys")(function* (
    targetKeys: ReadonlyArray<string>,
    workspaceRoot: string,
    requestedCount: number,
    wakeThreadId: ThreadId | undefined,
    unitHead?: ThreadId,
  ) {
    const inFlight = maxInFlightForKeys(targetKeys);
    // Read before the projections: a child that commits and releases mid-read is then seen by one.
    const pendingChildrenByHead = new Map<ThreadId, number>();
    for (const [head, pending] of inFlightChildrenByHead) {
      if (pending.keys.some((key) => targetKeys.includes(key))) {
        pendingChildrenByHead.set(head, pending.count);
      }
    }
    const readLocal = MachinePlacement.readLocalCapacityWithUnits({
      hostResources,
      memoryAdmission,
      projections,
      projects,
      readRepositoryIdentity,
      wakeThreadId,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.map(({ capacity, unitChildrenByHead, wakeSlots }) => {
        // In-flight children can push a unit past its shared children before they are counted.
        let inFlightUnitOverflow = 0;
        for (const [head, pending] of pendingChildrenByHead) {
          const counted = unitChildrenByHead.get(head);
          // A unit no longer counted (its landing chat was archived) holds no slot to share.
          inFlightUnitOverflow +=
            counted === undefined
              ? pending
              : unitOverflow(counted + pending) - unitOverflow(counted);
        }
        // Only a unit already counted here holds a slot its children can share.
        const countedChildren =
          unitHead === undefined ? undefined : unitChildrenByHead.get(unitHead);
        const unitHasRoom =
          unitHead !== undefined &&
          countedChildren !== undefined &&
          countedChildren + (pendingChildrenByHead.get(unitHead) ?? 0) <
            MachinePlacement.LANDING_UNIT_SHARED_CHILDREN;
        return {
          entry: {
            environmentId: "local",
            label: "local",
            count:
              maxRepoCountForKeys(capacity.activeImplementationThreadsByRepo, targetKeys) +
              inFlight +
              inFlightUnitOverflow,
          } satisfies RepoConcurrencyMachineCount,
          unitHasRoom,
          wakeSlots,
          freeCheckSlots: capacity.freeCheckSlots,
        };
      }),
      // Unread units could be full, so a child then takes a slot of its own.
      Effect.catchDefect(() =>
        Effect.succeed({
          entry: {
            environmentId: "local",
            label: "local",
            count: inFlight,
          } satisfies RepoConcurrencyMachineCount,
          unitHasRoom: false,
          wakeSlots: requestedCount,
          freeCheckSlots: 0,
        }),
      ),
    );

    const readPeerCounts = Effect.gen(function* () {
      if (Option.isNone(peerLinks) || Option.isNone(peerMcpClient)) {
        return [] as ReadonlyArray<PeerCount>;
      }
      const enabled = yield* fallbackOnNonInterrupt(peerLinks.value.enabled, () => false);
      if (!enabled) {
        return [] as ReadonlyArray<PeerCount>;
      }
      const listStartedAtNanos = yield* Clock.monotonicTimeNanos;
      const listed = yield* fallbackOnNonInterrupt(peerLinks.value.list, () => []);
      const reachablePeers = listed.filter(
        (link) =>
          link.status === "reachable" &&
          (Option.isNone(hereEnvironmentId) || link.environmentId !== hereEnvironmentId.value),
      );
      // A peer that dropped off may come back restarted, so its old answer must not outlive that.
      for (const link of listed) {
        if (link.status !== "reachable") {
          recordPeerObservation(link.environmentId, listStartedAtNanos, undefined);
        }
      }
      if (reachablePeers.length === 0) {
        return [] as ReadonlyArray<PeerCount>;
      }
      return yield* Effect.forEach(
        reachablePeers,
        (link) => countPeer(peerMcpClient.value, link, targetKeys),
        { concurrency: "unbounded" },
      );
    });

    const unitLocal = unitHead === undefined ? undefined : yield* readLocal;
    // The unit's slot is already counted where its landing chat runs, so peers need no probe.
    if (unitHead !== undefined && unitLocal?.unitHasRoom === true) {
      return {
        allowed: true,
        activeCount: unitLocal.entry.count,
        requestedCount: 0,
        limit: yield* capFor(targetKeys),
        repoKey: targetKeys[0] ?? null,
        breakdown: [unitLocal.entry],
        sharesSlotOf: unitHead,
      } satisfies RepoConcurrencyDecision;
    }
    const [local, peerCounts] = yield* Effect.all(
      [unitLocal === undefined ? readLocal : Effect.succeed(unitLocal), readPeerCounts],
      { concurrency: "unbounded" },
    );
    const breakdown = [local.entry, ...peerCounts.map((peer) => peer.entry)];
    const activeCount = breakdown.reduce((sum, entry) => sum + entry.count, 0);
    // A woken thread that joins a landing unit already counted here takes no new slot.
    const slotsNeeded = wakeThreadId === undefined ? requestedCount : local.wakeSlots;
    const answered = peerCounts.flatMap((peer) =>
      peer.answered === undefined ? [] : [peer.answered],
    );
    const limit = yield* stepCap(targetKeys, workspaceRoot, local.freeCheckSlots, answered);
    return {
      allowed: activeCount + slotsNeeded <= limit,
      activeCount,
      requestedCount: slotsNeeded,
      limit,
      repoKey: targetKeys[0] ?? null,
      breakdown,
    } satisfies RepoConcurrencyDecision;
  });

  const check: RepoConcurrencyAdmission["Service"]["check"] = Effect.fn(
    "RepoConcurrencyAdmission.check",
  )(function* (input) {
    const requestedCount = Math.max(1, Math.floor(input.requestedCount ?? 1));
    const target = yield* resolveTarget(input.projectId, input.wakeThreadId);
    if (target.keys.length === 0) {
      return {
        allowed: true,
        activeCount: 0,
        requestedCount,
        limit: yield* capFor(target.keys),
        repoKey: null,
        breakdown: [],
      } satisfies RepoConcurrencyDecision;
    }
    const unitHead =
      requestedCount === 1
        ? yield* resolveUnitHead(input.delegatingThreadId, input.projectId)
        : undefined;
    return yield* evaluateForKeys(
      target.keys,
      target.workspaceRoot,
      requestedCount,
      input.wakeThreadId,
      unitHead,
    );
  });

  const withReservation: RepoConcurrencyAdmission["Service"]["withReservation"] = Effect.fn(
    "RepoConcurrencyAdmission.withReservation",
  )(function* <A, E, R>(
    input: RepoConcurrencyCheckInput,
    use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
  ) {
    const requestedCount = Math.max(1, Math.floor(input.requestedCount ?? 1));
    const { keys: targetKeys, workspaceRoot } = yield* resolveTarget(
      input.projectId,
      input.wakeThreadId,
    );
    const unitHead =
      requestedCount === 1 && targetKeys.length > 0
        ? yield* resolveUnitHead(input.delegatingThreadId, input.projectId)
        : undefined;
    if (targetKeys.length === 0) {
      const decision: RepoConcurrencyDecision = {
        allowed: true,
        activeCount: 0,
        requestedCount,
        limit: yield* capFor(targetKeys),
        repoKey: null,
        breakdown: [],
      };
      const value = yield* use(decision);
      return { admitted: true, decision, value } satisfies RepoConcurrencyReservationResult<A>;
    }

    return yield* Effect.uninterruptibleMask((restore) => {
      let reserved: { readonly sharedWith: ThreadId | undefined } | undefined;
      return Effect.gen(function* () {
        const decision = yield* restore(
          withRepoCheckLocks(
            targetKeys,
            Effect.uninterruptibleMask((restoreInLock) =>
              Effect.gen(function* () {
                const evaluated = yield* restoreInLock(
                  evaluateForKeys(
                    targetKeys,
                    workspaceRoot,
                    requestedCount,
                    input.wakeThreadId,
                    unitHead,
                  ),
                );
                if (evaluated.allowed && evaluated.sharesSlotOf !== undefined) {
                  changeInFlightChildren(evaluated.sharesSlotOf, targetKeys, 1);
                  reserved = { sharedWith: evaluated.sharesSlotOf };
                } else if (evaluated.allowed) {
                  reserveKeys(targetKeys, requestedCount);
                  reserved = { sharedWith: undefined };
                }
                return evaluated;
              }),
            ),
          ),
        );
        if (!decision.allowed) {
          return { admitted: false, decision } satisfies RepoConcurrencyReservationResult<A>;
        }
        const value = yield* restore(use(decision));
        return { admitted: true, decision, value } satisfies RepoConcurrencyReservationResult<A>;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (reserved?.sharedWith !== undefined) {
              changeInFlightChildren(reserved.sharedWith, targetKeys, -1);
            } else if (reserved !== undefined) releaseKeys(targetKeys, requestedCount);
            reserved = undefined;
          }),
        ),
      );
    });
  });

  return RepoConcurrencyAdmission.of({ check, withReservation });
});

export const layerLive = (options?: RepoConcurrencyAdmissionOptions) =>
  Layer.effect(RepoConcurrencyAdmission, make(options));

export const layer = layerLive();

export const layerTest = (
  impl?:
    | Partial<RepoConcurrencyAdmission["Service"]>
    | ((input: RepoConcurrencyCheckInput) => Effect.Effect<RepoConcurrencyDecision>),
): Layer.Layer<RepoConcurrencyAdmission> => {
  const defaultWithReservation = (
    checkFn: RepoConcurrencyAdmission["Service"]["check"],
  ): RepoConcurrencyAdmission["Service"]["withReservation"] =>
    Effect.fn("RepoConcurrencyAdmission.withReservation")(function* <A, E, R>(
      input: RepoConcurrencyCheckInput,
      use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
    ) {
      const decision = yield* checkFn(input);
      if (!decision.allowed) {
        return { admitted: false, decision } satisfies RepoConcurrencyReservationResult<A>;
      }
      const value = yield* use(decision);
      return { admitted: true, decision, value } satisfies RepoConcurrencyReservationResult<A>;
    });

  if (typeof impl === "function") {
    return Layer.succeed(RepoConcurrencyAdmission, {
      check: impl,
      withReservation: defaultWithReservation(impl),
    });
  }
  const check =
    impl?.check ??
    ((input) =>
      Effect.succeed({
        allowed: true,
        activeCount: 0,
        requestedCount: Math.max(1, Math.floor(input.requestedCount ?? 1)),
        limit: RepoCapTuning.REPO_CAP_INITIAL,
        repoKey: null,
        breakdown: [],
      }));
  return Layer.succeed(RepoConcurrencyAdmission, {
    check,
    withReservation: impl?.withReservation ?? defaultWithReservation(check),
  });
};
