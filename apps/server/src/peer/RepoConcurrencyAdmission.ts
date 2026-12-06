import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import { repositoryKeysOf } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2LinkedSender,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpImplementationSlotHolder,
} from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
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
import { implementationGateFailure } from "./ImplementationGates.ts";
import { makeMainBranchHealth } from "./MainBranchHealth.ts";
import * as MachinePlacement from "./MachinePlacement.ts";
import * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import * as AdmissionJournal from "./AdmissionJournal.ts";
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

type HoldersByRepo = Readonly<
  Record<string, ReadonlyArray<OrchestratorMcpImplementationSlotHolder>>
>;

type PeerProbeOutcome =
  | {
      readonly _tag: "answered";
      readonly finishedByRepo: Readonly<Record<string, number>>;
      readonly machineLimit: number | undefined;
      readonly countsByRepo: Readonly<Record<string, number>>;
      readonly holdersByRepo: HoldersByRepo | undefined;
      readonly freeCheckSlots: number;
      readonly landingWaitForTurnByRepo: Readonly<Record<string, RepoCapTuner.LandingDayWait>>;
      readonly repoCapDecisionByRepo: Readonly<Record<string, RepoCapTuning.RepoCapDecision>>;
    }
  | { readonly _tag: "missed"; readonly transient: boolean };
const TRANSIENT_MISS: PeerProbeOutcome = { _tag: "missed", transient: true };
const DEFINITE_MISS: PeerProbeOutcome = { _tag: "missed", transient: false };

const decodePeerCapacity = Schema.decodeUnknownOption(
  Schema.Struct({
    capacity: Schema.optional(
      Schema.Struct({
        activeImplementationThreadsByRepo: Schema.optional(
          Schema.Record(Schema.String, Schema.Number),
        ),
        finishedChangesByRepo: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
        implementationBudget: Schema.optional(Schema.Struct({ limit: Schema.Number })),
        implementationSlotHoldersByRepo: Schema.optional(Schema.Unknown),
        freeCheckSlots: Schema.optional(Schema.Number),
        landingWaitForTurnByRepo: Schema.optional(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              date: Schema.String,
              count: Schema.Number,
              below2Min: Schema.Number,
              below10Min: Schema.Number,
              atMost30Min: Schema.Number,
              atMost60Min: Schema.Number,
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
const decodePeerHolders = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Array(OrchestratorMcpImplementationSlotHolder)),
);

export interface RepoConcurrencyMachineCount {
  readonly environmentId: EnvironmentId | "local";
  readonly label: string;
  readonly count: number;
  readonly holders?: ReadonlyArray<OrchestratorMcpImplementationSlotHolder>;
  readonly holderEnvironmentId?: EnvironmentId;
  readonly inFlight?: number;
}

interface PeerCount {
  readonly entry: RepoConcurrencyMachineCount;
  /** Set only when the peer answered this probe, not from a reused earlier answer. */
  readonly answered:
    | {
        readonly freeCheckSlots: number;
        readonly finished: number;
        readonly machineLimit: number | undefined;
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
  readonly gateFailure?: NonNullable<ReturnType<typeof implementationGateFailure>>;
  readonly memoryShortage?: MemoryShortage;
  readonly observedAtMs?: number;
  /** The landing chat whose slot this child shares, so it takes none (`requestedCount` 0). */
  readonly sharesSlotOf?: ThreadId;
}

export type RepoConcurrencyReservationResult<A> =
  | { readonly admitted: true; readonly decision: RepoConcurrencyDecision; readonly value: A }
  | { readonly admitted: false; readonly decision: RepoConcurrencyDecision };

export interface RepoConcurrencyCheckInput {
  readonly projectId: ProjectId;
  readonly scheduledPurpose?: "implementation" | "drain";
  /** Number of new implementation threads being admitted in this request (defaults to 1). */
  readonly requestedCount?: number;
  /** An idle local thread this request wakes: it is the requested slot, so it is not also counted. */
  readonly wakeThreadId?: ThreadId;
  /** The thread delegating this one, whose landing unit the new child joins while it has room. */
  readonly delegatingThreadId?: ThreadId;
  /**
   * The checkout the new work runs in when it is not its project's root, such as its parent's
   * worktree: its repository is the one checked. A wake checks the woken thread's worktree, or
   * this checkout when the thread has none, such as a root chat landing another repository.
   */
  readonly checkoutPath?: string | null;
  /** Who sent the messages this wake starts; only a drain sender makes it rework. */
  readonly senderThreadIds?: ReadonlyArray<ThreadId>;
  /**
   * A linked environment's thread sent them and that environment judged it a drain sender
   * (`OrchestrationV2LinkedSender.drains`): it has no thread here for `senderThreadIds`.
   */
  readonly linkedSenderDrains?: boolean;
  /**
   * An exempt start (broken main, incident, a person's request): never refused, since the seat
   * holders may be waiting on it, but under enforcement it holds its seats while it starts.
   */
  readonly exempt?: boolean;
}

export interface RepoConcurrencyAdmissionOptions {
  readonly limit?: number;
  readonly probeTimeout?: Duration.Input;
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

/** The threads holding a slot under any of `keys`, each listed once. */
function holdersForKeys(holders: HoldersByRepo | undefined, keys: ReadonlyArray<string>) {
  const byThread = new Map<ThreadId, OrchestratorMcpImplementationSlotHolder>();
  for (const key of keys) {
    for (const holder of holders?.[key] ?? []) byThread.set(holder.threadId, holder);
  }
  return [...byThread.values()];
}

/**
 * A peer's slots under any of `keys`: each landing unit its holders name counted once, plus each
 * child beyond those that share it. A peer that lists no holders gives its largest key's count.
 */
export function peerSlotsForKeys(
  counts: Readonly<Record<string, number>> | undefined,
  holders: HoldersByRepo | undefined,
  keys: ReadonlyArray<string>,
): number {
  const childrenByUnit = new Map<ThreadId, number>();
  for (const holder of holdersForKeys(holders, keys)) {
    const unit = holder.landingUnitHead ?? holder.threadId;
    childrenByUnit.set(
      unit,
      (childrenByUnit.get(unit) ?? 0) + (holder.landingUnitHead === undefined ? 0 : 1),
    );
  }
  let slots = 0;
  for (const children of childrenByUnit.values()) {
    slots += 1 + Math.max(0, children - MachinePlacement.LANDING_UNIT_SHARED_CHILDREN);
  }
  return Math.max(slots, maxRepoCountForKeys(counts, keys));
}

/** The cap reached, with its counts, as the start of a refusal or of a queued send's reason. */
function describeRepoConcurrencyFull(decision: RepoConcurrencyDecision): string {
  if (decision.gateFailure) {
    return {
      machine_full: `This machine holds ${decision.activeCount} of ${decision.limit} implementation seats. The request needs ${decision.requestedCount} more.`,
      main_red: `Checks on main are red for ${decision.repoKey}. Repair main before starting implementation.`,
      landing_buffer_full: `At least two finished changes are waiting to land in ${decision.repoKey}. Drain the queue before starting implementation.`,
    }[decision.gateFailure];
  }
  const details = decision.breakdown
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.label}: ${entry.count}`)
    .join(", ");
  const repoLabel = decision.repoKey ?? "this repository";
  const where = details.length > 0 ? ` (${details})` : "";
  const requesting =
    decision.requestedCount > 1 ? ` while requesting ${decision.requestedCount} more` : "";
  return `Repository concurrency limit reached for ${repoLabel}: ${decision.activeCount}/${decision.limit} active or landing implementation threads${where}${requesting}.`;
}

const projectRepositoryKey = (projectId: ProjectId) => `project:${projectId}`;

/** One repository a start is checked in: every key it answers to, and its checkout. */
interface AdmissionTarget {
  readonly keys: ReadonlyArray<string>;
  readonly workspaceRoot: string;
}

/** What a start with no repository is checked against when drain admission still applies. */
const NO_REPOSITORY_TARGET: AdmissionTarget = { keys: [], workspaceRoot: "" };

export function formatRepoConcurrencyFailure(
  decision: RepoConcurrencyDecision,
): OrchestratorMcpFailure {
  const holders = decision.breakdown.flatMap((entry) => {
    if (entry.count === 0) return [];
    const known = (entry.holders ?? []).map((holder) => {
      const link = formatThreadLink(
        {
          environmentId:
            entry.environmentId === "local"
              ? (entry.holderEnvironmentId ?? null)
              : entry.environmentId,
          threadId: holder.threadId,
        },
        holder.title,
      );
      const age = Math.max(
        0,
        Math.floor(((decision.observedAtMs ?? Number.NaN) - Date.parse(holder.createdAt)) / 60_000),
      );
      const details = [
        holder.threadId,
        holder.reason,
        holder.worktreePath,
        Number.isFinite(age) ? `opened ${age}m ago` : null,
        holder.landingUnitHead === undefined ? null : `landing unit ${holder.landingUnitHead}`,
      ].filter((detail) => detail !== null);
      return `- ${entry.label}: ${link} (${details.join(", ")})`;
    });
    const inFlight = entry.inFlight ?? 0;
    if (inFlight > 0) known.push(`- ${entry.label}: ${inFlight} admission reservations in flight`);
    if (known.length === 0) known.push(`- ${entry.label}: slot holder details unavailable`);
    return known;
  });
  const holderDetails = holders.length === 0 ? "" : `\nSlot holders:\n${holders.join("\n")}`;
  const next =
    'Free a slot before starting another implementation. Work that will not land takes no slot: pass a passive intent (research, review, plan, design or brainstorm). Pass capExemption: "broken_main" or "incident" only for broken-main fixes or money/production incidents.';
  const release =
    "Wait for running work to finish, land idle work, or settle or archive an abandoned thread. Retry after a pending worktree check has finished.";
  return new OrchestratorMcpFailure({
    code: "repo_capacity_full",
    message: `${describeRepoConcurrencyFull(decision)} ${next} ${release}${holderDetails}`,
  });
}

const REPO_CAP_QUEUED_ADVICE =
  "The message is queued on the idle thread and starts by itself, in order, when a slot frees; do not resend or resume it.";

/** Why a send to an idle implementation thread was queued instead of started. */
export function formatRepoCapQueuedReason(decision: RepoConcurrencyDecision): string {
  return `${describeRepoConcurrencyFull(decision)} ${REPO_CAP_QUEUED_ADVICE}`;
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
    readonly lastObservedFleetSeats?: Effect.Effect<number | undefined>;
    /** The newest admission decisions with their gate failure, for "why is this waiting?". */
    readonly recentDecisions?: Effect.Effect<
      ReadonlyArray<AdmissionJournal.RecentAdmissionDecision>
    >;
    readonly check: (input: RepoConcurrencyCheckInput) => Effect.Effect<RepoConcurrencyDecision>;
    /**
     * The repository a request is checked against, as one key: requests with the same key are
     * checked against the same counts. Checkouts of one repository that answer to different keys
     * (a fork's clone with and without its upstream remote) get different ones. A project without
     * a repository is its own.
     */
    readonly repositoryOf: (
      input: Pick<RepoConcurrencyCheckInput, "projectId" | "wakeThreadId" | "checkoutPath">,
    ) => Effect.Effect<string>;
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
 * Whether an agent's or a linked environment's send can wake an implementation thread (ignoring
 * whether the thread is currently active). People send from the app, not over MCP.
 */
export function mayWakeImplementationThread(input: {
  readonly target: Pick<OrchestrationV2ThreadProjection, "thread">;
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
    !isNonImplementationThread(thread)
  );
}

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
  return mayWakeImplementationThread(input) && input.target.runs?.some(isActiveRun) !== true;
}

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

export const isRepoCapacityFull = (error: unknown): error is OrchestratorMcpFailure =>
  isOrchestratorMcpFailure(error) && error.code === "repo_capacity_full";

export const withRepoConcurrencySlot = <A, E, R>(input: {
  readonly admission: Option.Option<RepoConcurrencyAdmission["Service"]>;
  readonly projectId: ProjectId;
  readonly requestedCount?: number;
  readonly delegatingThreadId?: ThreadId;
  readonly wakeThreadId?: ThreadId;
  readonly checkoutPath?: string | null;
  readonly exempt?: boolean;
  readonly use: (decision: RepoConcurrencyDecision | undefined) => Effect.Effect<A, E, R>;
}): Effect.Effect<A, E | OrchestratorMcpFailure, R> => {
  if (Option.isNone(input.admission)) return input.use(undefined);
  return input.admission.value
    .withReservation(
      {
        projectId: input.projectId,
        ...(input.requestedCount === undefined ? {} : { requestedCount: input.requestedCount }),
        ...(input.delegatingThreadId === undefined
          ? {}
          : { delegatingThreadId: input.delegatingThreadId }),
        ...(input.wakeThreadId === undefined ? {} : { wakeThreadId: input.wakeThreadId }),
        ...(input.checkoutPath == null ? {} : { checkoutPath: input.checkoutPath }),
        ...(input.exempt === true ? { exempt: true } : {}),
      },
      (decision) => input.use(decision),
    )
    .pipe(
      Effect.flatMap((result) =>
        result.admitted
          ? Effect.succeed(result.value)
          : Effect.fail(formatRepoConcurrencyFailure(result.decision)),
      ),
    );
};

/** What a wake of an idle implementation thread did: started in a free slot, or held behind the cap. */
export type RepoWakeOutcome<A> =
  | { readonly queued: false; readonly value: A }
  | { readonly queued: true; readonly value: A; readonly reason: string };

/**
 * Runs `use(false)` in a repository slot for waking `wakeThreadId`. At a full cap it runs
 * `use(true)` instead, which must leave the work held (a run with `holdForRepoCap`) for the
 * repo-cap queue to start when a slot frees. A send that wakes an idle thread is never refused:
 * its sender, often the only thread that hands work to a landing chat, would drop the handoff.
 */
export const withRepoSlotOrHold = <A, E, R>(input: {
  readonly admission: Option.Option<RepoConcurrencyAdmission["Service"]>;
  /** Whether this send wakes an idle implementation thread; any other send just runs. */
  readonly wakesIdleThread: boolean;
  /**
   * When true and `wakesIdleThread` is false, pass `requireActive: true` on the unreserved path
   * and re-enter admission once if the thread became idle before dispatch.
   */
  readonly retryAdmissionIfBecameIdle?: boolean;
  readonly projectId: ProjectId;
  readonly wakeThreadId: ThreadId;
  readonly senderThreadId?: ThreadId | undefined;
  /** The linked environment's thread that sent this, when no thread here did. */
  readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  readonly use: (
    hold: boolean,
    options?: { readonly requireActive?: boolean },
  ) => Effect.Effect<A, E, R>;
  readonly isAdmissionRequiredError?: (error: E) => boolean;
}): Effect.Effect<RepoWakeOutcome<A>, E, R> => {
  if (Option.isNone(input.admission)) {
    return input
      .use(false)
      .pipe(Effect.map((value): RepoWakeOutcome<A> => ({ queued: false, value })));
  }
  const admissionService = input.admission.value;
  const runWithAdmission = (): Effect.Effect<RepoWakeOutcome<A>, E, R> =>
    admissionService
      .withReservation(
        {
          projectId: input.projectId,
          wakeThreadId: input.wakeThreadId,
          ...(input.senderThreadId === undefined
            ? {}
            : { senderThreadIds: [input.senderThreadId] }),
          ...(input.linkedSender?.drains === true ? { linkedSenderDrains: true } : {}),
        },
        () => input.use(false),
      )
      .pipe(
        Effect.flatMap((result) =>
          result.admitted
            ? Effect.succeed<RepoWakeOutcome<A>>({ queued: false, value: result.value })
            : input.use(true).pipe(
                Effect.map((value): RepoWakeOutcome<A> => ({
                  queued: true,
                  value,
                  reason: formatRepoCapQueuedReason(result.decision),
                })),
              ),
        ),
      );
  if (input.wakesIdleThread) return runWithAdmission();
  if (input.retryAdmissionIfBecameIdle === true && input.isAdmissionRequiredError !== undefined) {
    const isAdmissionRequired = input.isAdmissionRequiredError;
    return input.use(false, { requireActive: true }).pipe(
      Effect.map((value): RepoWakeOutcome<A> => ({ queued: false, value })),
      Effect.catchIf(isAdmissionRequired, runWithAdmission),
    );
  }
  return input
    .use(false)
    .pipe(Effect.map((value): RepoWakeOutcome<A> => ({ queued: false, value })));
};

/**
 * The reason a send waits for a repository slot, read from the run itself: a send that found a
 * free slot still joins the line when an older send waits in it, and a retried send finds its
 * first attempt's run.
 */
export const repoCapQueuedReason = (
  run: Pick<OrchestrationV2Run, "queueHeldByRepoCap">,
  sent: RepoWakeOutcome<unknown>,
): string | undefined =>
  run.queueHeldByRepoCap !== true
    ? undefined
    : sent.queued
      ? sent.reason
      : `Older messages wait for a repository slot on this thread. ${REPO_CAP_QUEUED_ADVICE}`;

const make = Effect.fn("RepoConcurrencyAdmission.make")(function* (
  options: RepoConcurrencyAdmissionOptions = {},
) {
  const platform = yield* HostProcess.Platform;
  const projects = yield* ProjectService.ProjectService;
  const readRepositoryIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectEnrichmentService.ProjectEnrichmentService),
  )?.readRepositoryIdentity;
  const slotRepositoryDeps = { projects, readRepositoryIdentity };
  const memoryAdmission = yield* MemoryAdmission.MemoryAdmission;
  const hostResources = yield* Effect.serviceOption(HostResources.HostResources);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const worktreeCapacity = Option.getOrUndefined(
    yield* Effect.serviceOption(RepoWorktreeCapacity.RepoWorktreeCapacity),
  );
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const tuner = yield* Effect.serviceOption(RepoCapTuner.RepoCapTuner);

  const budget = yield* MachinePlacement.readImplementationBudget;
  const enforce =
    (yield* Config.String("T3CODE_IMPLEMENTATION_ADMISSION").pipe(
      Effect.orElseSucceed(() => "shadow"),
    )) === "enforce";
  const mainHealthFor = yield* makeMainBranchHealth;
  const journal = yield* AdmissionJournal.AdmissionJournal;
  let machineReservations = 0;
  let lastFleetSeats: number | undefined;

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
  // Each reservation with every key of its repository, so aliases neither split nor merge it.
  const inFlightReservations = new Set<{
    readonly keys: ReadonlyArray<string>;
    readonly count: number;
  }>();
  // A cleared peer keeps its entry, with no counts, so an older answer that arrives late
  // cannot bring the count back.
  const lastPeerObservations = new Map<
    EnvironmentId,
    {
      readonly answer: Extract<PeerProbeOutcome, { readonly _tag: "answered" }> | undefined;
      readonly observedAtNanos: bigint;
    }
  >();
  const peerCountReuseWindowNanos = Duration.toNanosUnsafe(PEER_COUNT_REUSE_WINDOW);

  // Concurrent checks observe the same peer; only the newest observation may replace the stored one.
  const recordPeerObservation = (
    environmentId: EnvironmentId,
    observedAtNanos: bigint,
    answer: Extract<PeerProbeOutcome, { readonly _tag: "answered" }> | undefined,
  ) => {
    const last = lastPeerObservations.get(environmentId);
    if (last === undefined || observedAtNanos >= last.observedAtNanos) {
      lastPeerObservations.set(environmentId, { answer, observedAtNanos });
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
  // thread of the same project living in a checkout that answers to every key the child works
  // under, which holds or shares a slot there.
  const resolveUnitHead = Effect.fn("RepoConcurrencyAdmission.resolveUnitHead")(function* (
    delegatingThreadId: ThreadId | undefined,
    projectId: ProjectId,
    targetKeys: ReadonlyArray<string>,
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
    // Units follow where threads live, which no open command changes.
    const repositories = MachinePlacement.makeSlotRepositoryResolver(slotRepositoryDeps, []);
    const homeKeys = yield* repositories.homeKeysOf(thread);
    if (!targetKeys.every((key) => homeKeys.includes(key))) return undefined;
    return (yield* repositories.unitHead(thread, getThread)) ?? delegatingThreadId;
  });

  const inFlightForKeys = (targetKeys: ReadonlyArray<string>): number => {
    let count = 0;
    for (const reservation of inFlightReservations) {
      if (reservation.keys.some((key) => targetKeys.includes(key))) count += reservation.count;
    }
    return count;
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

  // Only a single start into one repository can share its landing chat's slot.
  const unitHeadOf = (
    input: RepoConcurrencyCheckInput,
    requestedCount: number,
    targets: ReadonlyArray<AdmissionTarget>,
  ) =>
    requestedCount === 1 && targets.length === 1
      ? resolveUnitHead(input.delegatingThreadId, input.projectId, targets[0]!.keys)
      : Effect.undefined;

  const resolveTarget = Effect.fn("RepoConcurrencyAdmission.resolveTarget")(function* (
    input: Pick<RepoConcurrencyCheckInput, "projectId" | "wakeThreadId" | "checkoutPath">,
  ): Effect.fn.Return<ReadonlyArray<AdmissionTarget>> {
    const woken =
      input.wakeThreadId === undefined || Option.isNone(projections)
        ? null
        : yield* fallbackOnNonInterrupt(
            projections.value.getThread(input.wakeThreadId),
            () => null,
          );
    // A root chat is admitted where it will be counted: its root and where its commands run.
    if (woken !== null && woken.worktreePath == null && input.checkoutPath == null) {
      const store = Option.getOrThrow(projections);
      const [open, turnCommands] = yield* Effect.all(
        [
          fallbackOnNonInterrupt(store.getThreadOpenCommandTasks(woken.id), () => []),
          fallbackOnNonInterrupt(store.getTurnCommandCheckouts(woken.id), () => []),
        ],
        { concurrency: "unbounded" },
      );
      const repositories = MachinePlacement.makeSlotRepositoryResolver(slotRepositoryDeps, open, {
        turnCommands,
        wake: { threadId: woken.id },
      });
      return (yield* repositories.repositoriesOf(woken)).flatMap(({ identity, workspaceRoot }) =>
        identity === null ? [] : [{ keys: repositoryKeysOf(identity), workspaceRoot }],
      );
    }
    const { identity, workspaceRoot } = yield* MachinePlacement.resolveSlotRepository(
      slotRepositoryDeps,
      input.projectId,
      woken?.worktreePath ?? input.checkoutPath,
    );
    return identity === null ? [] : [{ keys: repositoryKeysOf(identity), workspaceRoot }];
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
                finishedByRepo: capacity?.finishedChangesByRepo ?? {},
                machineLimit: capacity?.implementationBudget?.limit,
                holdersByRepo: Option.getOrUndefined(
                  decodePeerHolders(capacity?.implementationSlotHoldersByRepo),
                ),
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
      recordPeerObservation(link.environmentId, probeStartedAtNanos, outcome);
      return {
        entry: {
          environmentId: link.environmentId,
          label: link.label,
          count: peerSlotsForKeys(outcome.countsByRepo, outcome.holdersByRepo, targetKeys),
          holders: holdersForKeys(outcome.holdersByRepo, targetKeys),
        } satisfies RepoConcurrencyMachineCount,
        answered: {
          finished: maxRepoCountForKeys(outcome.finishedByRepo, targetKeys),
          machineLimit: outcome.machineLimit,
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
      lastCounts?.answer !== undefined &&
      nowNanos - lastCounts.observedAtNanos <= peerCountReuseWindowNanos;
    const answer = reusable ? lastCounts.answer : undefined;
    return {
      entry: {
        environmentId: link.environmentId,
        label: reusable ? `${link.label} (last answer)` : link.label,
        count: peerSlotsForKeys(answer?.countsByRepo, answer?.holdersByRepo, targetKeys),
        holders: holdersForKeys(answer?.holdersByRepo, targetKeys),
      } satisfies RepoConcurrencyMachineCount,
      answered: undefined,
    };
  });

  const enforcesDrainAdmission = (
    purpose: RepoConcurrencyCheckInput["scheduledPurpose"],
  ): boolean => enforce && purpose === "drain";

  const evaluateForKeys = Effect.fn("RepoConcurrencyAdmission.evaluateForKeys")(function* (
    targetKeys: ReadonlyArray<string>,
    workspaceRoot: string,
    requestedCount: number,
    wake: MachinePlacement.SlotWake | undefined,
    scheduledPurpose: RepoConcurrencyCheckInput["scheduledPurpose"],
    senderThreadIds: RepoConcurrencyCheckInput["senderThreadIds"],
    linkedSenderDrains: boolean,
    unitHead?: ThreadId,
  ) {
    const startedAtNanos = yield* Clock.monotonicTimeNanos;
    const inFlight = inFlightForKeys(targetKeys);
    const pendingSeats = machineReservations;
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
      worktreeCapacity,
      targetRepoKeys: targetKeys,
      wakeThreadId: wake?.threadId,
      wakeCheckoutPath: wake?.checkoutPath,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.map((counted) => {
        const { capacity, unitsByHead, wakeDrainsBuffer } = counted;
        // In-flight children can push a unit past its shared children before they are counted.
        let inFlightUnitOverflow = 0;
        for (const [head, pending] of pendingChildrenByHead) {
          const children = unitsByHead.get(head)?.children;
          // A unit no longer counted (its landing chat was archived) holds no slot to share.
          inFlightUnitOverflow +=
            children === undefined
              ? pending
              : unitOverflow(children + pending) - unitOverflow(children);
        }
        // Only a unit already counted under every key here holds a slot its children can share.
        const unit = unitHead === undefined ? undefined : unitsByHead.get(unitHead);
        const unitHasRoom =
          unitHead !== undefined &&
          unit !== undefined &&
          targetKeys.every((key) => unit.keys.has(key)) &&
          unit.children + (pendingChildrenByHead.get(unitHead) ?? 0) <
            MachinePlacement.LANDING_UNIT_SHARED_CHILDREN;
        const projectedCount = counted.targetSlots;
        const holderEnvironmentId = Option.getOrUndefined(hereEnvironmentId);
        return {
          entry: {
            environmentId: "local",
            label: "local",
            count: projectedCount + inFlight + inFlightUnitOverflow,
            holders: holdersForKeys(capacity.implementationSlotHoldersByRepo, targetKeys),
            ...(holderEnvironmentId === undefined ? {} : { holderEnvironmentId }),
            inFlight: inFlight + inFlightUnitOverflow,
          } satisfies RepoConcurrencyMachineCount,
          occupied:
            (capacity.occupiedImplementationSeats ?? 0) + pendingSeats + inFlightUnitOverflow,
          finished: counted.targetFinished,
          wakeDrainsBuffer,
          unitHasRoom,
          wakeSlots: counted.wakeSlots,
          wakeTargetSlots: counted.wakeTargetSlots,
          freeCheckSlots: capacity.freeCheckSlots,
          availableMemoryBytes: capacity.availableMemoryBytes,
          memoryShort: capacity.memoryShort,
        };
      }),
      // Unread units could be full, so a child then takes a slot of its own.
      Effect.catchDefect(() =>
        Effect.succeed({
          entry: {
            environmentId: "local",
            label: "local",
            count: inFlight,
            inFlight,
          } satisfies RepoConcurrencyMachineCount,
          occupied: budget.limit,
          finished: 0,
          wakeDrainsBuffer: false,
          unitHasRoom: false,
          wakeSlots: requestedCount,
          wakeTargetSlots: requestedCount,
          freeCheckSlots: 0,
          availableMemoryBytes: null,
          memoryShort: null,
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

    // What each decision saw of this machine, so a week of them can be judged afterwards.
    const journalDecision = Effect.fnUntraced(function* (
      local: Effect.Success<typeof readLocal>,
      decision: object,
    ) {
      yield* journal.record({
        mode: enforce ? "enforce" : "shadow",
        repoKey: targetKeys[0],
        wakeThreadId: wake?.threadId,
        purpose: scheduledPurpose,
        occupied: local.occupied,
        budget,
        availableMemoryBytes: local.availableMemoryBytes,
        memoryShort: local.memoryShort,
        freeCheckSlots: local.freeCheckSlots,
        evaluationMs: Number((yield* Clock.monotonicTimeNanos) - startedAtNanos) / 1e6,
        ...decision,
      });
    });

    // An open pull request alone does not say that a message continues it.
    const drains = Effect.fnUntraced(function* (wakeDrainsBuffer: boolean) {
      if (scheduledPurpose === "drain") return true;
      if (wakeDrainsBuffer && linkedSenderDrains) return true;
      if (!wakeDrainsBuffer || !senderThreadIds?.length || Option.isNone(projections)) {
        return false;
      }
      return yield* fallbackOnNonInterrupt(
        projections.value.hasDrainSender(senderThreadIds),
        () => false,
      );
    });

    const unitLocal = enforce || unitHead !== undefined ? yield* readLocal : undefined;
    if (enforcesDrainAdmission(scheduledPurpose) && unitLocal !== undefined) {
      // The scheduler checks before queued work, so sample again under the admission lock.
      const memoryShortage = yield* memoryAdmission.shortage;
      if (memoryShortage !== null) {
        yield* journalDecision(unitLocal, {
          gateFailure: "memory_short",
          memoryShort: true,
          requested: requestedCount,
          wouldAdmit: false,
        });
        return {
          decision: {
            allowed: false,
            activeCount: unitLocal.occupied,
            requestedCount,
            limit: budget.limit,
            repoKey: targetKeys[0] ?? null,
            breakdown: [unitLocal.entry],
            memoryShortage,
          } satisfies RepoConcurrencyDecision,
          seats: 0,
          slots: 0,
        };
      }
    }
    // The unit's slot is already counted where its landing chat runs, so peers need no probe.
    if (unitHead !== undefined && unitLocal?.unitHasRoom === true) {
      yield* journalDecision(unitLocal, {
        requested: 0,
        wouldAdmit: true,
        sharesSlotOf: unitHead,
      });
      return {
        decision: {
          allowed: true,
          activeCount: unitLocal.entry.count,
          requestedCount: 0,
          limit: yield* capFor(targetKeys),
          repoKey: targetKeys[0] ?? null,
          breakdown: [unitLocal.entry],
          sharesSlotOf: unitHead,
        } satisfies RepoConcurrencyDecision,
        seats: 0,
        slots: 0,
      };
    }
    if (enforce && unitLocal) {
      const requested = wake === undefined ? requestedCount : unitLocal.wakeSlots;
      const gateFailure = implementationGateFailure({
        occupied: unitLocal.occupied,
        limit: budget.limit,
        requested,
        drainsBuffer: yield* drains(unitLocal.wakeDrainsBuffer),
        finishedChanges: 0,
        mainHealth: "unknown",
      });
      if (gateFailure || scheduledPurpose === "drain") {
        yield* journalDecision(unitLocal, {
          gateFailure,
          requested,
          wouldAdmit: gateFailure === null,
        });
        return {
          decision: {
            allowed: gateFailure === null,
            activeCount: unitLocal.occupied,
            requestedCount: requested,
            limit: budget.limit,
            repoKey: targetKeys[0] ?? null,
            breakdown: [unitLocal.entry],
            ...(gateFailure && { gateFailure }),
          } satisfies RepoConcurrencyDecision,
          seats: requested,
          slots: wake === undefined ? requestedCount : unitLocal.wakeTargetSlots,
        };
      }
    }
    const [local, peerCounts] = yield* Effect.all(
      [unitLocal === undefined ? readLocal : Effect.succeed(unitLocal), readPeerCounts],
      { concurrency: "unbounded" },
    );
    const breakdown = [local.entry, ...peerCounts.map((peer) => peer.entry)];
    const activeCount = breakdown.reduce((sum, entry) => sum + entry.count, 0);
    // A woken thread that joins a landing unit already counted here takes no new slot.
    const seatsNeeded = wake === undefined ? requestedCount : local.wakeSlots;
    const slotsNeeded = wake === undefined ? requestedCount : local.wakeTargetSlots;
    const answered = peerCounts.flatMap((peer) =>
      peer.answered === undefined ? [] : [peer.answered],
    );
    const finishedChanges = answered.reduce((sum, peer) => sum + peer.finished, local.finished);
    lastFleetSeats = answered.reduce((sum, peer) => sum + (peer.machineLimit ?? 0), budget.limit);
    const mainHealth = yield* mainHealthFor(targetKeys[0] ?? "");
    const gateFailure = implementationGateFailure({
      occupied: local.occupied,
      limit: budget.limit,
      requested: seatsNeeded,
      drainsBuffer: yield* drains(local.wakeDrainsBuffer),
      finishedChanges,
      mainHealth,
    });
    const limit = enforce
      ? budget.limit
      : yield* stepCap(targetKeys, workspaceRoot, local.freeCheckSlots, answered);
    const legacyAllowed = activeCount + slotsNeeded <= limit;
    yield* journalDecision(local, {
      requested: seatsNeeded,
      finishedChanges,
      mainHealth,
      gateFailure,
      wouldAdmit: gateFailure === null,
      fleetSeats: lastFleetSeats,
      ...(enforce
        ? {}
        : {
            legacyAllowed,
            legacyLimit: limit,
            legacyCount: activeCount,
            legacyRequested: slotsNeeded,
          }),
    });
    if (enforce)
      return {
        decision: {
          allowed: gateFailure === null,
          activeCount: local.occupied,
          requestedCount: seatsNeeded,
          limit,
          repoKey: targetKeys[0] ?? null,
          breakdown: [local.entry],
          ...(gateFailure && { gateFailure }),
        } satisfies RepoConcurrencyDecision,
        seats: seatsNeeded,
        slots: slotsNeeded,
      };
    return {
      decision: {
        allowed: legacyAllowed,
        activeCount,
        requestedCount: slotsNeeded,
        limit,
        repoKey: targetKeys[0] ?? null,
        breakdown,
        observedAtMs: yield* Clock.currentTimeMillis,
      } satisfies RepoConcurrencyDecision,
      seats: seatsNeeded,
      slots: slotsNeeded,
    };
  });

  /**
   * Each repository against its own cap, stopping at the first that refuses. The start takes its
   * machine seats once, and in each repository only the slots it adds there.
   */
  const evaluateTargets = Effect.fn("RepoConcurrencyAdmission.evaluateTargets")(function* (
    targets: ReadonlyArray<AdmissionTarget>,
    input: RepoConcurrencyCheckInput,
    requestedCount: number,
    unitHead: ThreadId | undefined,
  ) {
    const evaluated: Array<{
      readonly target: AdmissionTarget;
      readonly decision: RepoConcurrencyDecision;
      readonly seats: number;
      readonly slots: number;
    }> = [];
    for (const target of targets.length === 0 ? [NO_REPOSITORY_TARGET] : targets) {
      const { decision, seats, slots } = yield* evaluateForKeys(
        target.keys,
        target.workspaceRoot,
        requestedCount,
        wakeOf(input),
        input.scheduledPurpose,
        input.senderThreadIds,
        input.linkedSenderDrains === true,
        unitHead,
      );
      evaluated.push({ target, decision, seats, slots });
      if (!decision.allowed) return { decision, seats: 0, slots: [] };
    }
    return {
      decision: evaluated[0]!.decision,
      seats: Math.max(...evaluated.map((entry) => entry.seats)),
      slots: evaluated.map(({ target, slots }) => ({ keys: target.keys, count: slots })),
    };
  });

  const wakeOf = (input: RepoConcurrencyCheckInput): MachinePlacement.SlotWake | undefined =>
    input.wakeThreadId === undefined
      ? undefined
      : { threadId: input.wakeThreadId, checkoutPath: input.checkoutPath };

  const exemptDecision = (requestedCount: number): RepoConcurrencyDecision => ({
    allowed: true,
    activeCount: 0,
    requestedCount,
    limit: budget.limit,
    repoKey: null,
    breakdown: [],
  });

  // No repository lock, peer probe or main-health read: an urgent start waits for none of them.
  const withExemptSeats = <A, E, R>(
    requestedCount: number,
    use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
  ): Effect.Effect<RepoConcurrencyReservationResult<A>, E, R> => {
    const decision = exemptDecision(requestedCount);
    const run = use(decision).pipe(
      Effect.map((value): RepoConcurrencyReservationResult<A> => ({
        admitted: true,
        decision,
        value,
      })),
    );
    if (!enforce) return run;
    // Taken under the machine lock, so an ordinary admission cannot count before it and reserve after.
    return Effect.acquireUseRelease(
      withRepoCheckLocks(
        ["machine"],
        Effect.sync(() => void (machineReservations += requestedCount)),
      ),
      () => run,
      () => Effect.sync(() => void (machineReservations -= requestedCount)),
    );
  };

  // Starts that skip the capacity evaluation still leave a record, so the journal covers every start.
  const journalStart = (
    input: RepoConcurrencyCheckInput,
    requestedCount: number,
    admittedWithout: "exempt" | "no_repository",
  ) =>
    journal.record({
      mode: enforce ? "enforce" : "shadow",
      projectId: input.projectId,
      wakeThreadId: input.wakeThreadId,
      purpose: input.scheduledPurpose,
      requested: requestedCount,
      wouldAdmit: true,
      admittedWithout,
    });

  const check: RepoConcurrencyAdmission["Service"]["check"] = Effect.fn(
    "RepoConcurrencyAdmission.check",
  )(function* (input) {
    const requestedCount = Math.max(1, Math.floor(input.requestedCount ?? 1));
    if (input.exempt === true) {
      yield* journalStart(input, requestedCount, "exempt");
      return exemptDecision(requestedCount);
    }
    const targets = yield* resolveTarget(input);
    if (targets.length === 0 && !enforcesDrainAdmission(input.scheduledPurpose)) {
      yield* journalStart(input, requestedCount, "no_repository");
      return {
        allowed: true,
        activeCount: 0,
        requestedCount,
        limit: yield* capFor([]),
        repoKey: null,
        breakdown: [],
      } satisfies RepoConcurrencyDecision;
    }
    const unitHead = yield* unitHeadOf(input, requestedCount, targets);
    const { decision } = yield* evaluateTargets(targets, input, requestedCount, unitHead);
    return decision;
  });

  const withReservation: RepoConcurrencyAdmission["Service"]["withReservation"] = Effect.fn(
    "RepoConcurrencyAdmission.withReservation",
  )(function* <A, E, R>(
    input: RepoConcurrencyCheckInput,
    use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
  ) {
    const requestedCount = Math.max(1, Math.floor(input.requestedCount ?? 1));
    if (input.exempt === true) {
      yield* journalStart(input, requestedCount, "exempt");
      return yield* withExemptSeats(requestedCount, use);
    }
    const targets = yield* resolveTarget(input);
    const targetKeys = [...new Set(targets.flatMap((target) => target.keys))];
    const unitHead = yield* unitHeadOf(input, requestedCount, targets);
    if (targets.length === 0 && !enforcesDrainAdmission(input.scheduledPurpose)) {
      yield* journalStart(input, requestedCount, "no_repository");
      const decision: RepoConcurrencyDecision = {
        allowed: true,
        activeCount: 0,
        requestedCount,
        limit: yield* capFor([]),
        repoKey: null,
        breakdown: [],
      };
      const value = yield* use(decision);
      return { admitted: true, decision, value } satisfies RepoConcurrencyReservationResult<A>;
    }

    return yield* Effect.uninterruptibleMask((restore) => {
      let reservedSeats = 0;
      let reserved:
        | { readonly sharedWith: ThreadId }
        | ReadonlyArray<{ readonly keys: ReadonlyArray<string>; readonly count: number }>
        | undefined;
      return Effect.gen(function* () {
        const decision = yield* restore(
          withRepoCheckLocks(
            enforce ? ["machine", ...targetKeys] : targetKeys,
            Effect.uninterruptibleMask((restoreInLock) =>
              Effect.gen(function* () {
                const evaluated = yield* restoreInLock(
                  evaluateTargets(targets, input, requestedCount, unitHead),
                );
                const { decision: evaluatedDecision, seats, slots } = evaluated;
                if (evaluatedDecision.allowed && evaluatedDecision.sharesSlotOf !== undefined) {
                  changeInFlightChildren(evaluatedDecision.sharesSlotOf, targetKeys, 1);
                  reserved = { sharedWith: evaluatedDecision.sharesSlotOf };
                } else if (evaluatedDecision.allowed) {
                  reservedSeats = seats;
                  machineReservations += reservedSeats;
                  const reservations = slots.filter((slot) => slot.count > 0);
                  for (const reservation of reservations) inFlightReservations.add(reservation);
                  reserved = reservations;
                }
                return evaluatedDecision;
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
            if (reserved !== undefined && "sharedWith" in reserved) {
              changeInFlightChildren(reserved.sharedWith, targetKeys, -1);
            } else if (reserved !== undefined) {
              for (const reservation of reserved) inFlightReservations.delete(reservation);
            }
            machineReservations -= reservedSeats;
            reserved = undefined;
          }),
        ),
      );
    });
  });

  const repositoryOf = Effect.fn("RepoConcurrencyAdmission.repositoryOf")(function* (
    input: Pick<RepoConcurrencyCheckInput, "projectId" | "wakeThreadId" | "checkoutPath">,
  ) {
    const keys = (yield* resolveTarget(input)).flatMap((target) => target.keys);
    return keys.length === 0 ? projectRepositoryKey(input.projectId) : keys.join("\n");
  });

  return RepoConcurrencyAdmission.of({
    check,
    repositoryOf,
    withReservation,
    lastObservedFleetSeats: Effect.sync(() => lastFleetSeats),
    recentDecisions: journal.recent,
  });
});

export const layerLive = (options?: RepoConcurrencyAdmissionOptions) =>
  Layer.effect(RepoConcurrencyAdmission, make(options));

export const layer = layerLive();

export const layerTest = (
  impl?:
    | Partial<RepoConcurrencyAdmission["Service"]>
    | ((input: RepoConcurrencyCheckInput) => Effect.Effect<RepoConcurrencyDecision>),
): Layer.Layer<RepoConcurrencyAdmission> => {
  // Every fake keeps the service's promise that an exempt start is never refused.
  const honorExempt =
    (checkFn: RepoConcurrencyAdmission["Service"]["check"]) =>
    (input: RepoConcurrencyCheckInput): Effect.Effect<RepoConcurrencyDecision> =>
      input.exempt === true
        ? Effect.succeed({
            allowed: true,
            activeCount: 0,
            requestedCount: Math.max(1, Math.floor(input.requestedCount ?? 1)),
            limit: RepoCapTuning.REPO_CAP_INITIAL,
            repoKey: null,
            breakdown: [],
          })
        : checkFn(input);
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

  const repositoryOf: RepoConcurrencyAdmission["Service"]["repositoryOf"] = (input) =>
    Effect.succeed(projectRepositoryKey(input.projectId));
  if (typeof impl === "function") {
    return Layer.succeed(RepoConcurrencyAdmission, {
      check: honorExempt(impl),
      repositoryOf,
      withReservation: defaultWithReservation(honorExempt(impl)),
    });
  }
  const check = honorExempt(
    impl?.check ??
      ((input) =>
        Effect.succeed({
          allowed: true,
          activeCount: 0,
          requestedCount: Math.max(1, Math.floor(input.requestedCount ?? 1)),
          limit: RepoCapTuning.REPO_CAP_INITIAL,
          repoKey: null,
          breakdown: [],
        })),
  );
  return Layer.succeed(RepoConcurrencyAdmission, {
    check,
    repositoryOf: impl?.repositoryOf ?? repositoryOf,
    withReservation: impl?.withReservation ?? defaultWithReservation(check),
  });
};
