import * as NodePath from "@effect/platform-node/NodePath";
import {
  type EnvironmentId,
  type ProjectId,
  type ScheduledTaskId,
  ForwardCompatibleOptional,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import { repositoryKeysOf } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2LinkedSender,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpImplementationSlotHolder,
  OrchestratorMcpMachineCapacity,
  OrchestratorMcpSlotReservation,
} from "@t3tools/contracts/orchestratorMcp";
import type { RepoCapPriority } from "@t3tools/contracts/repoCap";
import type { PeerLink, PeerLinkError, PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isActiveRun } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  makeDiskMetadataDirectories,
  makeGitDiskDirectoryReader,
  makeWorktreesDirectoryReader,
} from "../worktreesDirectory.ts";
import { implementationGateFailure } from "./ImplementationGates.ts";
import { makeMainBranchHealth } from "./MainBranchHealth.ts";
import * as MachinePlacement from "./MachinePlacement.ts";
import * as RepoCapTuner from "./RepoCapTuner.ts";
import * as RepoCapTuning from "./RepoCapTuning.ts";
import * as RepoSlotReservations from "./RepoSlotReservations.ts";
import * as RepoWorktreeCapacity from "./RepoWorktreeCapacity.ts";
import * as AdmissionJournal from "./AdmissionJournal.ts";
import { isNonImplementationThread } from "./ThreadIntent.ts";
import { classifyPeerFailure } from "./PeerFailure.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const DEFAULT_REPO_CONCURRENCY_PEER_PROBE_TIMEOUT = Duration.millis(1500);
// Measured from the last successful capacity probe. A first miss can already be outside it.
const PEER_COUNT_REUSE_WINDOW = Duration.minutes(10);
type HoldersByRepo = Readonly<
  Record<string, ReadonlyArray<OrchestratorMcpImplementationSlotHolder>>
>;

const capacityFields = OrchestratorMcpMachineCapacity.fields;
const decodePeerCapacity = Schema.decodeUnknownOption(
  Schema.Struct({
    activeImplementationThreadsByRepo: Schema.Record(Schema.String, NonNegativeInt),
    finishedChangesByRepo: capacityFields.finishedChangesByRepo,
    implementationBudget: ForwardCompatibleOptional(Schema.Struct({ limit: NonNegativeInt })),
    occupiedImplementationSeats: ForwardCompatibleOptional(NonNegativeInt),
  }),
);
const PeerTuning = Schema.Struct({
  freeCheckSlots: capacityFields.freeCheckSlots,
  landingWaitForTurnByRepo: capacityFields.landingWaitForTurnByRepo,
  unavailableLandingWaitRepos: capacityFields.unavailableLandingWaitRepos,
  repoCapDecisionByRepo: capacityFields.repoCapDecisionByRepo,
});
const decodePeerTuning = Schema.decodeUnknownOption(PeerTuning);
const decodePeerHolders = Schema.decodeUnknownOption(
  capacityFields.implementationSlotHoldersByRepo,
);
const decodeBootId = Schema.decodeUnknownOption(TrimmedNonEmptyString);
const decodePeerReservations = Schema.decodeUnknownOption(
  Schema.Array(OrchestratorMcpSlotReservation),
);

type PeerAnswer = {
  readonly _tag: "answered";
  readonly bootId: string | undefined;
  readonly finishedByRepo: Readonly<Record<string, number>>;
  readonly machineLimit: number | undefined;
  readonly seatShare: number | undefined;
  readonly countsByRepo: Readonly<Record<string, number>>;
  readonly holdersByRepo: HoldersByRepo | undefined;
  readonly tuning: typeof PeerTuning.Type | undefined;
  readonly slotReservations: ReadonlyArray<OrchestratorMcpSlotReservation>;
};
type PeerProbeOutcome =
  | PeerAnswer
  | { readonly _tag: "missed"; readonly bootId?: string }
  | { readonly _tag: "rejected" };
const MISSED: PeerProbeOutcome = { _tag: "missed" };
const REJECTED: PeerProbeOutcome = { _tag: "rejected" };
type ObservedPeer = Pick<PeerLink, "environmentId" | "label" | "linkedAt" | "expiresAt">;
interface PeerPairing {
  readonly linkedAt: PeerLink["linkedAt"];
  boot: { readonly id: string; readonly revision: number } | undefined;
}

function decodeProbe(response: unknown): PeerProbeOutcome {
  if (!Predicate.isReadonlyObject(response) || !Predicate.isReadonlyObject(response.capacity))
    return MISSED;
  const raw = response.capacity;
  const bootId = Option.getOrUndefined(decodeBootId(raw.bootId));
  const capacity = Option.getOrUndefined(decodePeerCapacity(raw));
  if (!capacity) return bootId === undefined ? MISSED : { _tag: "missed", bootId };
  const machineLimit = capacity.implementationBudget?.limit;
  const occupied = capacity.occupiedImplementationSeats;
  return {
    _tag: "answered",
    bootId,
    countsByRepo: capacity.activeImplementationThreadsByRepo,
    finishedByRepo: capacity.finishedChangesByRepo ?? {},
    machineLimit,
    seatShare:
      machineLimit === undefined || occupied === undefined
        ? undefined
        : MachinePlacement.seatShare(occupied, machineLimit),
    holdersByRepo: Option.getOrUndefined(decodePeerHolders(raw.implementationSlotHoldersByRepo)),
    tuning: Option.getOrUndefined(decodePeerTuning(raw)),
    slotReservations: Option.getOrElse(decodePeerReservations(raw.slotReservations), () => []),
  };
}

export interface RepoConcurrencyMachineCount {
  readonly environmentId: EnvironmentId | "local";
  readonly label: string;
  readonly count: number;
  readonly parkedCount?: number;
  readonly holders?: ReadonlyArray<OrchestratorMcpImplementationSlotHolder>;
  readonly holderEnvironmentId?: EnvironmentId;
  readonly inFlight?: number;
}

interface PeerCount {
  readonly entry: RepoConcurrencyMachineCount;
  readonly answer?: PeerAnswer;
  readonly fresh?: boolean;
}

export interface RepoConcurrencyDecision {
  readonly allowed: boolean;
  readonly activeCount: number;
  readonly requestedCount: number;
  readonly limit: number;
  readonly repoKey: string | null;
  readonly breakdown: ReadonlyArray<RepoConcurrencyMachineCount>;
  readonly gateFailure?: NonNullable<ReturnType<typeof implementationGateFailure>>;
  readonly reservedForDrain?: 1;
  readonly memoryShortage?: MemoryShortage;
  readonly diskShortage?: HostResources.DiskShortage;
  readonly observedAtMs?: number;
  /**
   * The landing chat whose unit this child joins in a seat a waiting member lends, so it takes
   * none (`requestedCount` 0).
   */
  readonly sharesSlotOf?: ThreadId;
  /** The landing chat whose unit this child joins here: it shares its slot and takes a seat. */
  readonly joinsUnitOf?: ThreadId;
  /** The landing chat the woken thread is a child of. */
  readonly wakesChildOf?: ThreadId;
  /** The woken thread is a landing chat that needs no slot beyond the one its children hold. */
  readonly joinsOwnChildren?: true;
  /** A refused wake of a thread that holds no slot: one that holds a slot may still start. */
  readonly takesNewSlot?: true;
  /**
   * Held for older blocker launches waiting in line: seats in enforce mode or on a full machine,
   * else repository slots.
   */
  readonly reservedAhead?: number;
  /** A batch larger than this can never fit alongside this requester, even with no other starts. */
  readonly batchLimit?: number;
  /** This requester cannot hold a place because its own turn uses the only seat or slot. */
  readonly cannotHoldPlace?: true;
  /** The place a refused blocker launch now holds in line for the next free slot or seat. */
  readonly reservation?: {
    readonly scopeKey: string;
    readonly since: string;
    readonly expiresAt: string;
    readonly seatOnly?: true;
  };
}

export type RepoConcurrencyReservationResult<A> =
  | { readonly admitted: true; readonly decision: RepoConcurrencyDecision; readonly value: A }
  | { readonly admitted: false; readonly decision: RepoConcurrencyDecision };

export const CAPACITY_RETRY = Duration.minutes(2);
// Leave a full retry interval for scheduler skew. An abandoned retry must not strand a seat.
const DRAIN_RETRY_WINDOW = 2n * Duration.toNanosUnsafe(CAPACITY_RETRY);

export type RepoConcurrencyPriorityFields =
  | {
      /**
       * A Priority 1 or blocking launch: refused at the cap or on a full machine, it holds the next
       * free slot or seat.
       */
      readonly priority: RepoCapPriority;
      /** Identifies the blocked launch so retries match and multiple waits never collide. */
      readonly scopeKey: string;
    }
  | {
      readonly priority?: undefined;
      readonly scopeKey?: string;
    };

export type RepoConcurrencyCheckInput = {
  readonly projectId: ProjectId;
  /**
   * `drain` is work that lands finished changes: this machine's seats and memory judge it in
   * either mode. A `slot_move` takes an existing slot into another checkout. Shadow mode
   * also checks the destination repository cap for that move.
   */
  readonly scheduledPurpose?: "implementation" | "drain" | "slot_move";
  /** Matches a scheduled drain's precheck to its reservation, even across a slow run condition. */
  readonly drainTaskId?: ScheduledTaskId;
  /** Number of new implementation threads being admitted in this request (defaults to 1). */
  readonly requestedCount?: number;
  /** An idle local thread this request wakes: it is the requested slot, so it is not also counted. */
  readonly wakeThreadId?: ThreadId;
  /**
   * Refuses, before any linked machine is asked, a wake whose chat holds no slot already: `held`
   * accepts one an idle chat keeps, `running` only one that needs no further running slot.
   */
  readonly requiresSlot?: "held" | "running" | undefined;
  /** The woken thread is leaving a passive intent, so it takes the slot an implementation would. */
  readonly wakeLeavesPassiveIntent?: boolean;
  /** The thread delegating this one, whose landing unit the new child joins while it has room. */
  readonly delegatingThreadId?: ThreadId;
  /**
   * The checkout the new work runs in when it is not its project's root, such as its parent's
   * worktree: its repository is the one checked. A wake checks the woken thread's worktree, or
   * this checkout when the thread has none, such as a root chat landing another repository.
   */
  readonly checkoutPath?: string | null;
  /** A fresh checkout also needs space on the configured worktree volume. */
  readonly createsWorktree?: boolean;
  /** Who sent the messages this wake starts; only a drain sender makes it rework. */
  readonly senderThreadIds?: ReadonlyArray<ThreadId>;
  /**
   * A linked environment's thread sent them and that environment judged it a drain sender
   * (`OrchestrationV2LinkedSender.drains`): it has no thread here for `senderThreadIds`.
   */
  readonly linkedSenderDrains?: boolean;
  /**
   * An exempt start (broken main, incident, a person's request): never refused, since the seat
   * holders may be waiting on it, but it holds its seats while it starts so a drain counts them.
   */
  readonly exempt?: boolean;
  /**
   * Seat overflow policy for `exempt` starts: `"unbounded"` for user-requested bypasses, `true`
   * for at most one extra repair seat past a non-zero limit, `false` to stay within seats, or
   * omitted to decide from `memoryAdmission.isRepairBusy` (never overrides zero capacity).
   */
  readonly allowOverMachineSeats?: boolean | "unbounded";
  /** Only a blocker retry from this chat in this project can claim its place. */
  readonly requesterThreadId?: ThreadId;
  /** Assumes this thread is running an active turn when checking whether waking it and launching both fit. */
  readonly assumeActiveThreadId?: ThreadId;
  /** Set false when an exempt fallback will run on refusal, so refusal creates no phantom reservation. */
  readonly reserveOnRefusal?: boolean;
} & RepoConcurrencyPriorityFields;

/** Rejects `capPriority: "blocker"` without a `scopeKey`, returning narrowed admission fields. */
export function requireBlockerLaunchIdentity(input: {
  readonly capPriority?: RepoCapPriority | undefined;
  readonly scopeKey?: string | undefined;
}): Effect.Effect<RepoConcurrencyPriorityFields, OrchestratorMcpFailure> {
  const scopeKey = RepoSlotReservations.normalizeScopeKey(input.scopeKey);
  if (input.capPriority === "blocker") {
    if (scopeKey === "") {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            'capPriority: "blocker" requires scopeKey (for example the work item id, such as "AB#13471") so this launch holds its own place.',
        }),
      );
    }
    return Effect.succeed({ priority: "blocker", scopeKey });
  }
  return Effect.succeed(scopeKey === "" ? {} : { scopeKey });
}

export interface RepoConcurrencyAdmissionOptions {
  readonly limit?: number;
  readonly probeTimeout?: Duration.Input;
  readonly worktreesDirectory?: Effect.Effect<string | null>;
  readonly commonGitDir?: (root: string) => Effect.Effect<string>;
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
  return Math.max(
    MachinePlacement.holderSlots(holdersForKeys(holders, keys)),
    maxRepoCountForKeys(counts, keys),
  );
}

function occupiedRepos(answer: PeerAnswer) {
  const keys = new Set([
    ...Object.keys(answer.countsByRepo),
    ...Object.keys(answer.holdersByRepo ?? {}),
  ]);
  const counts = new Map<string, number>();
  for (const key of keys) {
    const count = peerSlotsForKeys(answer.countsByRepo, answer.holdersByRepo, [key]);
    if (count > 0) counts.set(key, count);
  }
  return counts;
}

/** What a slot holder's wake is judged by: the slots that have something running. */
function runningOnly(entry: RepoConcurrencyMachineCount): RepoConcurrencyMachineCount {
  if (entry.parkedCount) return entry;
  const holders = entry.holders ?? [];
  return {
    ...entry,
    count: Math.max(0, entry.count - MachinePlacement.idleHolderSlots(holders)),
    holders: MachinePlacement.runningHolders(holders),
  };
}

/** The cap reached, with its counts, as the start of a refusal or of a queued send's reason. */
function describeRepoConcurrencyFull(decision: RepoConcurrencyDecision): string {
  if (decision.gateFailure === "machine_full" && decision.reservedAhead !== undefined) {
    const drain = decision.reservedForDrain ? " and one is reserved for a scheduled drain" : "";
    return `This machine uses ${decision.activeCount} of ${decision.limit} implementation seats, ${decision.reservedAhead} more held for older blocker launches${drain}. The request needs ${decision.requestedCount} more.`;
  }
  if (decision.reservedForDrain) {
    return `This machine uses ${decision.activeCount} of ${decision.limit} implementation seats. One more is reserved for a scheduled drain.`;
  }
  if (decision.gateFailure) {
    return {
      machine_full: `This machine holds ${decision.activeCount} of ${decision.limit} implementation seats. The request needs ${decision.requestedCount} more.`,
      main_red: `Checks on main are red for ${decision.repoKey}. Repair main before starting implementation.`,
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
  const reserved =
    decision.reservedAhead === undefined
      ? ""
      : `, ${decision.reservedAhead} held for older blocker launches`;
  return `Repository concurrency limit reached for ${repoLabel}: ${decision.activeCount}/${decision.limit} active or landing implementation threads${where}${reserved}${requesting}.`;
}

const projectRepositoryKey = (projectId: ProjectId) => `project:${projectId}`;

/** The slots one admitted start takes in each repository it was checked in. */
type InFlightReservation = ReadonlyArray<{
  readonly keys: ReadonlyArray<string>;
  readonly count: number;
}>;

/**
 * One start joining a landing unit, as a child or as its landing chat, and the keys of the
 * repositories where it shares the unit's slot: none where it takes a slot of its own.
 */
interface InFlightUnitMember {
  readonly head: ThreadId;
  readonly member: "children" | "heads";
  readonly keys: ReadonlyArray<string>;
  /** The member it runs as once started. */
  readonly seat: MachinePlacement.SeatMember;
}

/** One repository a start is checked in: every key it answers to, and its checkout. */
interface AdmissionTarget {
  readonly keys: ReadonlyArray<string>;
  readonly workspaceRoot: string;
  /** A root its chat only starts from: it needs room there, but adds no work to that main. */
  readonly skipsMainHealth?: boolean;
}

/** The repositories a start is checked in, and the thread it wakes with where that one works. */
interface ResolvedStart {
  readonly targets: ReadonlyArray<AdmissionTarget>;
  readonly wake: MachinePlacement.SlotWake | undefined;
}

/** What a start with no repository is checked against for the machine gate. */
const NO_REPOSITORY_TARGET: AdmissionTarget = { keys: [], workspaceRoot: "" };

export function formatBatchLimitReason(
  decision: Pick<RepoConcurrencyDecision, "limit" | "batchLimit" | "requestedCount">,
): string {
  if (decision.limit === 0) {
    return "This machine has no implementation seats configured.";
  }
  if (decision.batchLimit === 0) {
    return "This chat's own turn uses the only available implementation seat or repository slot, so it cannot hold a place to wake and start another implementation.";
  }
  return `This request needs ${decision.requestedCount} implementation slots. Split it into batches of at most ${decision.batchLimit}.`;
}

/** What a refused launch with a place in line has to know: what it holds and when to retry. */
function describeHeldPlace(
  decision: RepoConcurrencyDecision,
  reservation: NonNullable<RepoConcurrencyDecision["reservation"]>,
): string {
  const repoLabel = decision.repoKey ?? "this repository";
  const next = reservation.seatOnly === true ? "seat" : "slot";
  const holds =
    decision.gateFailure === "main_red" || decision.diskShortage !== undefined
      ? `This launch keeps its place in line since ${reservation.since}, behind only older blocker launches. The server wakes this chat when the launch can start`
      : `This launch holds the next free ${
          reservation.seatOnly === true
            ? "seat on this machine"
            : decision.gateFailure === "machine_full"
              ? `seat on this machine and slot in ${repoLabel}`
              : `slot in ${repoLabel}`
        } since ${reservation.since}, behind only older blocker launches: ordinary work cannot take it. The server wakes this chat when a ${next} is free`;
  return `${holds}; retry the same call then, with capPriority: "blocker" and scopeKey: ${JSON.stringify(reservation.scopeKey)}. Do not poll. The place lapses at ${reservation.expiresAt} unless a refused retry renews it.`;
}

/** What lets a refused launch start. Idle work takes a repository slot, but no machine seat. */
function describeRelease(decision: RepoConcurrencyDecision): string {
  if (decision.gateFailure === "main_red") {
    return "Repairing main lets it start sooner; freeing a slot or a seat does not.";
  }
  if (decision.gateFailure === "machine_full") {
    return "A seat frees when a running turn ends; idle work holds none, so landing or settling it does not help.";
  }
  return decision.reservation === undefined
    ? "Wait for running work to finish, land idle work, or settle or archive an abandoned thread. Retry after a pending worktree check has finished."
    : "Meanwhile, land idle work or settle an abandoned thread to free a slot sooner.";
}

export function formatRepoConcurrencyFailure(
  decision: RepoConcurrencyDecision,
  options?: {
    /** Whether the refused start came from a chat here that can ask for a place in line. */
    readonly canHoldPlace?: boolean;
  },
): OrchestratorMcpFailure {
  const heldPlace = decision.reservation && describeHeldPlace(decision, decision.reservation);
  if (decision.diskShortage) {
    const shortage = HostResources.describeDiskShortage(decision.diskShortage);
    return new OrchestratorMcpFailure({
      code: "disk_full",
      freeBytes: decision.diskShortage.freeBytes,
      message: heldPlace === undefined ? shortage : `${shortage} ${heldPlace}`,
    });
  }
  if (decision.memoryShortage !== undefined) {
    return new OrchestratorMcpFailure({
      code: "memory_short",
      message: `This machine is short of memory: ${MemoryAdmission.describeMemoryShortage(decision.memoryShortage)}. The work was not started; retry once memory frees up.`,
    });
  }
  if (decision.batchLimit !== undefined) {
    return new OrchestratorMcpFailure({
      code: "repo_capacity_full",
      message: `${formatBatchLimitReason(decision)} No place was reserved.`,
    });
  }
  const holders = decision.breakdown.flatMap((entry) => {
    if (entry.count === 0 && !entry.parkedCount) return [];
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
    if (known.length === 0) {
      const count = entry.parkedCount ?? entry.count;
      known.push(
        `- ${entry.label}: ${count} ${count === 1 ? "slot" : "slots"}, slot holder details unavailable`,
      );
    }
    return known;
  });
  const holderDetails = holders.length === 0 ? "" : `\nSlot holders:\n${holders.join("\n")}`;
  const next =
    heldPlace ??
    `${decision.gateFailure ? "" : "Free a slot before starting another implementation. "}Work that will not land takes no slot: pass a passive intent (research, review, plan, design or brainstorm). Pass capExemption: "broken_main" or "incident" only for broken-main fixes or money/production incidents.${
      // No place in line helps while main is red, outside a repository, or when the chat itself takes the only seat/slot.
      options?.canHoldPlace !== true ||
      decision.gateFailure === "main_red" ||
      decision.repoKey === null ||
      decision.cannotHoldPlace === true
        ? ""
        : ` For a Priority 1 or blocking work item, retry with capPriority: "blocker" and a scopeKey to hold the next free ${decision.gateFailure === "machine_full" ? "seat" : "slot"}.`
    }`;
  return new OrchestratorMcpFailure({
    code: "repo_capacity_full",
    message: `${describeRepoConcurrencyFull(decision)} ${next} ${describeRelease(decision)}${holderDetails}`,
    ...(decision.gateFailure && { gateFailure: decision.gateFailure }),
  });
}

const REPO_CAP_QUEUED_ADVICE =
  "The message is queued on the idle thread and starts by itself, in order, when a slot frees; do not resend or resume it.";

/** Why a send to an idle implementation thread was queued instead of started. */
export function formatRepoCapQueuedReason(decision: RepoConcurrencyDecision): string {
  if (decision.diskShortage) {
    return `This message is queued until disk space is available. ${HostResources.describeDiskShortage(decision.diskShortage)}`;
  }
  return `${describeRepoConcurrencyFull(decision)} ${REPO_CAP_QUEUED_ADVICE}`;
}

const REPO_CAP_HELD_START_ADVICE =
  "It waits in the repository queue and starts by itself when a slot frees. Do not resubmit it.";

/**
 * A free slot cannot clear red checks on main or fit an oversized batch.
 * A blocker reservation already wakes its caller to retry.
 */
export const holdsAgentStartAtCap = (decision: RepoConcurrencyDecision): boolean =>
  decision.gateFailure !== "main_red" &&
  decision.batchLimit === undefined &&
  decision.reservation === undefined;

/** Why an agent's new task or thread waits for a repository slot instead of starting. */
export function formatRepoCapHeldStartReason(decision: RepoConcurrencyDecision): string {
  return `${describeRepoConcurrencyFull(decision)} ${REPO_CAP_HELD_START_ADVICE}`;
}

/** The same reason for a reader that has the held run but not the decision that held it. */
export const REPO_CAP_HELD_START_REASON = `Its repository is at its implementation limit. ${REPO_CAP_HELD_START_ADVICE}`;

const fallbackOnNonInterrupt = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fallback: () => A,
): Effect.Effect<A, never, R> =>
  effect.pipe(
    Effect.orElseSucceed(fallback),
    Effect.catchDefect(() => Effect.sync(fallback)),
  );

/**
 * Counts local and linked implementation work against the repository cap. A missed
 * probe reuses a peer's last answer only while it is less than ten minutes old.
 */
export class RepoConcurrencyAdmission extends Context.Service<
  RepoConcurrencyAdmission,
  {
    /** Transfer a retry's priority to this occurrence before checking its other gates. */
    readonly beginDrainRetry?: (taskId: ScheduledTaskId) => Effect.Effect<void>;
    /** Release a precheck that ended without a launch, leaving a capacity retry in place. */
    readonly finishDrainCheck?: (taskId: ScheduledTaskId) => Effect.Effect<void>;
    readonly lastObservedFleetSeats?: Effect.Effect<number | undefined>;
    readonly parkedImplementationSlots?: Effect.Effect<
      NonNullable<OrchestratorMcpMachineCapacity["parkedImplementationSlots"]>
    >;
    /** The newest admission decisions with their gate failure, for "why is this waiting?". */
    readonly recentDecisions?: Effect.Effect<
      ReadonlyArray<AdmissionJournal.RecentAdmissionDecision>
    >;
    readonly check: (input: RepoConcurrencyCheckInput) => Effect.Effect<RepoConcurrencyDecision>;
    /** Passive work needs space for its checkout but holds no implementation seat. */
    readonly checkDisk: (
      input: RepoConcurrencyCheckInput,
    ) => Effect.Effect<RepoConcurrencyDecision | undefined>;
    /**
     * The share of its implementation seats each machine has taken, read fresh and journaled
     * nowhere. A linked machine that did not answer, or publishes no seats, is left out.
     */
    readonly seatShares?: Effect.Effect<{
      readonly here: number;
      readonly peers: ReadonlyMap<EnvironmentId, number>;
    }>;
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
     * Checks and reserves under the machine lock, then holds the slots until `use` exits.
     * `shouldYield` runs under the lock before reserving. Keep it local and never nest reservations.
     */
    readonly withReservation: <A, E, R>(
      input: RepoConcurrencyCheckInput,
      use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
      shouldYield?: (decision: RepoConcurrencyDecision) => Effect.Effect<boolean, E, R>,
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

export const withRepoConcurrencySlot = <A, E, R>(
  input: {
    readonly admission: Option.Option<RepoConcurrencyAdmission["Service"]>;
    readonly projectId: ProjectId;
    readonly requestedCount?: number;
    readonly delegatingThreadId?: ThreadId;
    readonly wakeThreadId?: ThreadId;
    readonly wakeLeavesPassiveIntent?: boolean;
    readonly checkoutPath?: string | null;
    readonly createsWorktree?: boolean;
    readonly exempt?: boolean;
    readonly allowOverMachineSeats?: boolean | "unbounded";
    readonly requesterThreadId?: ThreadId;
    readonly reserveOnRefusal?: boolean;
    readonly use: (decision: RepoConcurrencyDecision | undefined) => Effect.Effect<A, E, R>;
  } & RepoConcurrencyPriorityFields,
): Effect.Effect<A, E | OrchestratorMcpFailure, R> => {
  if (Option.isNone(input.admission)) return input.use(undefined);
  const priorityFields: RepoConcurrencyPriorityFields =
    input.priority === "blocker"
      ? { priority: "blocker", scopeKey: input.scopeKey }
      : input.scopeKey === undefined
        ? {}
        : { scopeKey: input.scopeKey };
  return input.admission.value
    .withReservation(
      {
        projectId: input.projectId,
        ...(input.requestedCount === undefined ? {} : { requestedCount: input.requestedCount }),
        ...(input.delegatingThreadId === undefined
          ? {}
          : { delegatingThreadId: input.delegatingThreadId }),
        ...(input.wakeThreadId === undefined ? {} : { wakeThreadId: input.wakeThreadId }),
        ...(input.wakeLeavesPassiveIntent === true ? { wakeLeavesPassiveIntent: true } : {}),
        ...(input.checkoutPath == null ? {} : { checkoutPath: input.checkoutPath }),
        ...(input.createsWorktree ? { createsWorktree: true } : {}),
        ...(input.exempt === true ? { exempt: true } : {}),
        ...(input.allowOverMachineSeats === undefined
          ? {}
          : { allowOverMachineSeats: input.allowOverMachineSeats }),
        ...(input.requesterThreadId === undefined
          ? {}
          : { requesterThreadId: input.requesterThreadId }),
        ...priorityFields,
        ...(input.reserveOnRefusal === false ? { reserveOnRefusal: false } : {}),
      },
      (decision) => input.use(decision),
    )
    .pipe(
      Effect.flatMap((result) =>
        result.admitted
          ? Effect.succeed(result.value)
          : Effect.fail(
              formatRepoConcurrencyFailure(result.decision, {
                canHoldPlace:
                  input.requesterThreadId !== undefined && input.wakeThreadId === undefined,
              }),
            ),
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
  const checkWorkspaceDisk = yield* HostResources.makeWorkspaceDiskCheck;
  const isFolderMissing = yield* HostResources.makeMissingFolderCheck;
  const diskMetadataDirectories = options.commonGitDir
    ? yield* makeDiskMetadataDirectories(options.commonGitDir)
    : () => Effect.succeed([]);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const worktreeCapacity = Option.getOrUndefined(
    yield* Effect.serviceOption(RepoWorktreeCapacity.RepoWorktreeCapacity),
  );
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const tuner = yield* Effect.serviceOption(RepoCapTuner.RepoCapTuner);
  const reservations = Option.getOrUndefined(
    yield* Effect.serviceOption(RepoSlotReservations.RepoSlotReservations),
  );

  const budget = yield* MachinePlacement.readImplementationBudget;
  const enforce =
    (yield* Config.String("T3CODE_IMPLEMENTATION_ADMISSION").pipe(
      Effect.orElseSucceed(() => "enforce"),
    )).trim() !== "shadow";
  const mainHealthFor = yield* makeMainBranchHealth;
  const journal = yield* AdmissionJournal.AdmissionJournal;
  // A null deadline lasts through a live scheduler check. A timed entry bridges retries.
  // Together they protect just one seat, even if several repositories are waiting.
  const waitingDrains = new Map<ScheduledTaskId | ProjectId, bigint | null>();
  const finishDrainCheck = (taskId: ScheduledTaskId) =>
    Effect.sync(() => {
      if (waitingDrains.get(taskId) === null) waitingDrains.delete(taskId);
    });
  const pruneDrains = (now: bigint) => {
    for (const [id, until] of waitingDrains) {
      if (until !== null && until <= now) waitingDrains.delete(id);
    }
    return waitingDrains.size > 0;
  };
  const beginDrainRetry = Effect.fnUntraced(function* (taskId: ScheduledTaskId) {
    if (!waitingDrains.has(taskId)) return;
    // A late scheduler tick may be the first read after the retry window elapsed.
    pruneDrains(yield* Clock.monotonicTimeNanos);
    if (waitingDrains.has(taskId)) waitingDrains.set(taskId, null);
  });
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
    peers: ReadonlyArray<PeerCount> | undefined,
  ) {
    if (fixedLimit !== undefined || Option.isNone(tuner) || !peers)
      return yield* capFor(targetKeys);
    const peerDays: RepoCapTuner.LandingDayWait[] = [];
    const peerDecisions: RepoCapTuning.RepoCapDecision[] = [];
    let fleetFreeCheckSlots = localFreeCheckSlots;
    for (const peer of peers) {
      // A partial sample can depress the daily minimum or consume yesterday's decision.
      const tuning = peer.fresh && peer.answer?.tuning;
      if (!tuning || tuning.unavailableLandingWaitRepos?.some((key) => targetKeys.includes(key))) {
        return yield* capFor(targetKeys);
      }
      fleetFreeCheckSlots += tuning.freeCheckSlots;
      const day = peerValueForKeys(tuning.landingWaitForTurnByRepo ?? {}, targetKeys);
      const decision = peerValueForKeys(tuning.repoCapDecisionByRepo ?? {}, targetKeys);
      if (day) peerDays.push(day);
      if (decision) peerDecisions.push(decision);
    }
    return yield* tuner.value.stepIfDue({
      targetKeys,
      workspaceRoot,
      peerDays,
      peerDecisions,
      fleetFreeCheckSlots,
    });
  });
  const probeTimeout = options.probeTimeout ?? DEFAULT_REPO_CONCURRENCY_PEER_PROBE_TIMEOUT;
  const hereEnvironmentId = Option.isSome(serverEnvironment)
    ? Option.some(yield* serverEnvironment.value.getEnvironmentId)
    : Option.none<EnvironmentId>();

  // Every repository competes for local seats. The lock ends before the launch itself,
  // whose in-flight reservation stays local so a linked peer cannot count it twice.
  const withMachineLock = (yield* Semaphore.make(1)).withPermits(1);
  // One entry per admitted start: the slots it takes in each repository, with every key of that
  // repository, so aliases neither split nor merge it and it counts once for any keys it overlaps.
  const inFlightReservations = new Set<InFlightReservation>();
  // Link reads can start on the same clock tick. Order their results by request,
  // keeping the monotonic clock exclusively for the age of a capacity answer.
  let nextReadId = 0;
  let latestListing = {
    readId: 0,
    pairings: new Map<EnvironmentId, PeerPairing>(),
  };
  // A cleared peer keeps its entry, with no counts, so an older answer that arrives late
  // cannot bring the count back.
  const lastPeerObservations = new Map<
    EnvironmentId,
    {
      readonly answer: PeerAnswer | undefined;
      readonly link: ObservedPeer | undefined;
      // Only an answer or a definitive clear can supersede another capacity decision.
      readonly decisionReadId: number;
      readonly pendingProbes: Set<number>;
      readonly observedAtNanos: bigint;
      readonly pendingReturns: Set<string> | undefined;
      readonly aliases: Map<string, ReadonlyArray<string>>;
      miss: { readonly readId: number; readonly label: string } | undefined;
    }
  >();
  // Status needs a missed probe to report an outage. Any reuse must respect the age limit.
  const parkedAnswer = (environmentId: EnvironmentId, now: bigint, reusing = false) => {
    const last = lastPeerObservations.get(environmentId);
    if (!last?.answer || !(last.miss || reusing)) return undefined;
    const age = Duration.nanos(now - last.observedAtNanos);
    return Duration.isGreaterThanOrEqualTo(age, PEER_COUNT_REUSE_WINDOW)
      ? { answer: last.answer, age }
      : undefined;
  };

  // An unanswered first probe registers the pairing for revocation without displacing
  // an earlier probe that can still report capacity. Preserve any prior clear as well.
  const recordPeerObservation = (
    environmentId: EnvironmentId,
    readId: number,
    observedAtNanos: bigint,
    answer: PeerAnswer | undefined,
    link?: ObservedPeer,
  ) => {
    const last = lastPeerObservations.get(environmentId);
    if (last && readId < last.decisionReadId) return undefined;
    const starting = link !== undefined && answer === undefined;
    // One probe refreshes every repository, but each checks its own limit on its next admission.
    const parked = answer && parkedAnswer(environmentId, observedAtNanos);
    const previous = parked ? new Set(occupiedRepos(parked.answer).keys()) : last?.pendingReturns;
    const pendingReturns =
      answer && previous?.size ? previous.intersection(occupiedRepos(answer)) : undefined;
    const observation = {
      answer,
      link: link && {
        environmentId,
        label: link.label,
        linkedAt: link.linkedAt,
        expiresAt: link.expiresAt,
      },
      decisionReadId: starting ? (last?.decisionReadId ?? 0) : readId,
      pendingProbes: last?.pendingProbes ?? new Set<number>(),
      observedAtNanos,
      pendingReturns,
      aliases: pendingReturns && last ? last.aliases : new Map<string, ReadonlyArray<string>>(),
      miss: answer && last?.miss && last.miss.readId > readId ? last.miss : undefined,
    };
    lastPeerObservations.set(environmentId, observation);
    return observation;
  };

  // Descriptor and capacity requests finish in either order. A confirmed restart
  // supersedes all answers from the prior process, even from a later request.
  let bootRevision = 0;
  const observeBoot = (
    link: ObservedPeer,
    bootId: string | undefined,
    revisionAtStart: number,
    readId: number,
    now: bigint,
  ) => {
    const id = link.environmentId;
    const pairing = latestListing.pairings.get(id);
    if (!pairing || !DateTime.Equivalence(pairing.linkedAt, link.linkedAt)) return false;
    const known = pairing.boot;
    const last = lastPeerObservations.get(id);
    const superseded = last !== undefined && last.decisionReadId > readId;
    if (superseded && !last.answer) return false;
    if (known?.id === bootId) return !superseded;
    if (known && known.revision > revisionAtStart) return false;
    if (!bootId) return !superseded;
    // The first identified boot after an older server's anonymous report is an upgrade.
    if (known || last?.answer) {
      lastPeerObservations.delete(id);
      recordPeerObservation(id, readId, now, undefined);
    }
    pairing.boot = { id: bootId, revision: ++bootRevision };
    return true;
  };

  // A failed read cannot authorize disclosure, but only an authoritative listing can
  // invalidate an answer. Re-pairing the same environment creates a different link.
  const readLinks = Effect.fn("RepoConcurrencyAdmission.readLinks")(function* <
    L extends PeerLink & { readonly bootId?: string },
  >(read: Effect.Effect<ReadonlyArray<L>, PeerLinkError>) {
    const readId = ++nextReadId;
    const revisionAtStart = bootRevision;
    const enabled = Option.isSome(peerLinks)
      ? yield* fallbackOnNonInterrupt(peerLinks.value.enabled, () => undefined)
      : false;
    const listed = enabled ? yield* fallbackOnNonInterrupt(read, () => undefined) : [];
    const now = yield* DateTime.now;
    if (enabled === undefined || !listed)
      return { links: [], readId, revisionAtStart, failedAt: now };
    const links = listed.filter(
      (link) =>
        (Option.isNone(hereEnvironmentId) || link.environmentId !== hereEnvironmentId.value) &&
        link.rejectedAt === undefined &&
        DateTime.isGreaterThan(link.expiresAt, now) &&
        (!("status" in link) || link.status === "reachable" || link.status === "unreachable"),
    );
    const observedAtNanos = yield* Clock.monotonicTimeNanos;
    if (readId < latestListing.readId) {
      // A newer stored listing verifies the pairing but supplies no descriptor.
      for (const link of links) {
        if (link.bootId) observeBoot(link, link.bootId, revisionAtStart, readId, observedAtNanos);
      }
      return { links, readId, revisionAtStart, failedAt: undefined };
    }
    const previous = latestListing.pairings;
    const pairings = new Map<EnvironmentId, PeerPairing>();
    latestListing = { readId, pairings };
    for (const link of links) {
      const { environmentId, linkedAt, bootId } = link;
      const last = previous.get(environmentId);
      const same = last && DateTime.Equivalence(last.linkedAt, linkedAt);
      pairings.set(environmentId, same ? last : { linkedAt, boot: undefined });
      if (bootId) observeBoot(link, bootId, revisionAtStart, readId, observedAtNanos);
    }
    for (const [id, last] of lastPeerObservations) {
      const pairing = pairings.get(id);
      if (!pairing || (last.link && !DateTime.Equivalence(pairing.linkedAt, last.link.linkedAt))) {
        recordPeerObservation(id, readId, observedAtNanos, undefined);
      }
    }
    return { links, readId, revisionAtStart, failedAt: undefined };
  });

  const parkedImplementationSlots = Effect.gen(function* () {
    if (Option.isNone(peerLinks) || lastPeerObservations.size === 0) return [];
    const { links } = yield* readLinks(peerLinks.value.listStored);
    const now = yield* Clock.monotonicTimeNanos;
    const slots = [];
    for (const { environmentId, label, linkedAt } of links) {
      const parked = parkedAnswer(environmentId, now);
      const pairing = lastPeerObservations.get(environmentId)?.link?.linkedAt;
      if (!parked || !pairing || !DateTime.Equivalence(pairing, linkedAt)) continue;
      const { answer, age } = parked;
      for (const [repoKey, count] of occupiedRepos(answer)) {
        slots.push({
          environmentId,
          label,
          repoKey,
          count,
          threadIds: holdersForKeys(answer.holdersByRepo, [repoKey]).map(
            (holder) => holder.threadId,
          ),
          lastAnswerAgeMs: Math.floor(Duration.toMillis(age)),
        });
      }
    }
    return slots;
  });

  // Threads admitted into a landing unit that the projections do not show yet: children, new or
  // woken, and wakes of the landing chat itself that share its children's slot. One entry per
  // start, so each counts under the repositories it joins the unit in.
  const inFlightUnits = new Set<InFlightUnitMember>();
  // A new child has no thread yet; its own id keeps it apart from its siblings starting too.
  let startingChildren = 0;
  const newChild = (parentId: ThreadId | undefined): MachinePlacement.SeatMember => ({
    threadId: ThreadId.make(`starting-child:${(startingChildren += 1)}`),
    parentId: parentId ?? null,
    running: true,
    lends: false,
  });

  // The seats `joining` members add to a unit after `pending` ones still starting.
  const seatsAdded = (
    unit: ReadonlyArray<MachinePlacement.SeatMember>,
    pending: ReadonlyArray<MachinePlacement.SeatMember>,
    joining: ReadonlyArray<MachinePlacement.SeatMember>,
  ) => {
    const before = MachinePlacement.withMembers(unit, pending);
    return (
      MachinePlacement.unitSeats(MachinePlacement.withMembers(before, joining)) -
      MachinePlacement.unitSeats(before)
    );
  };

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
      let overlapping = 0;
      for (const slot of reservation) {
        if (slot.keys.some((key) => targetKeys.includes(key))) {
          overlapping = Math.max(overlapping, slot.count);
        }
      }
      count += overlapping;
    }
    return count;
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

  /**
   * Where a root chat's next commands will run, so its wake waits for the slots they need instead
   * of starting a turn that is refused at its first command. A folder that is gone is left out:
   * it would be read as the chat's root.
   */
  const resumeCheckoutsOf = Effect.fn("RepoConcurrencyAdmission.resumeCheckoutsOf")(function* (
    store: ProjectionStore.ProjectionStoreV2["Service"],
    threadId: ThreadId,
  ) {
    const checkouts = yield* fallbackOnNonInterrupt(
      store
        .getThreadResumeCheckouts(threadId)
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("repo-capacity.resume-checkouts-read-failed", { threadId, cause }),
          ),
        ),
      () => [],
    );
    return yield* Effect.filter(
      checkouts,
      (checkout) => isFolderMissing(checkout).pipe(Effect.map((missing) => !missing)),
      { concurrency: 2 },
    );
  });

  const resolveTarget = Effect.fn("RepoConcurrencyAdmission.resolveTarget")(function* (
    input: Pick<
      RepoConcurrencyCheckInput,
      "projectId" | "wakeThreadId" | "checkoutPath" | "wakeLeavesPassiveIntent"
    >,
  ): Effect.fn.Return<
    ResolvedStart & { readonly repositories: ReadonlyArray<MachinePlacement.SlotRepository> }
  > {
    const wake =
      input.wakeThreadId === undefined
        ? undefined
        : { threadId: input.wakeThreadId, checkoutPath: input.checkoutPath };
    const woken =
      wake === undefined || Option.isNone(projections)
        ? null
        : yield* fallbackOnNonInterrupt(projections.value.getThread(wake.threadId), () => null);
    // A root chat is admitted where it will be counted: its root and where its commands run.
    if (wake && woken !== null && woken.worktreePath == null && input.checkoutPath == null) {
      const store = Option.getOrThrow(projections);
      const [open, turnCommands, resumeCheckouts] = yield* Effect.all(
        [
          fallbackOnNonInterrupt(store.getThreadOpenCommandTasks(woken.id), () => []),
          fallbackOnNonInterrupt(store.getTurnCommandCheckouts(woken.id), () => []),
          // Changing a chat's intent starts no turn, so it waits for no destination.
          input.wakeLeavesPassiveIntent === true
            ? Effect.succeed([])
            : resumeCheckoutsOf(store, woken.id),
        ],
        { concurrency: "unbounded" },
      );
      const resumed = { ...wake, resumeCheckouts };
      const repositories = yield* MachinePlacement.makeSlotRepositoryResolver(
        slotRepositoryDeps,
        open,
        { turnCommands, wake: resumed },
      ).repositoriesOf(woken);
      const targets = capacityTargets(repositories);
      if (resumeCheckouts.length === 0) return { repositories, targets, wake };
      const elsewhere = new Set(
        capacityTargets(repositories.filter(({ checkoutPath }) => checkoutPath !== null)).flatMap(
          ({ keys }) => keys,
        ),
      );
      return {
        repositories,
        wake: resumed,
        targets: targets.map((target) =>
          target.keys.some((key) => elsewhere.has(key))
            ? target
            : { ...target, skipsMainHealth: true },
        ),
      };
    }
    const checkout = woken?.worktreePath ?? input.checkoutPath;
    const repo = yield* MachinePlacement.resolveSlotRepository(
      slotRepositoryDeps,
      input.projectId,
      checkout,
    );
    const repositories = [{ ...repo, checkoutPath: checkout ?? null }];
    return { repositories, targets: capacityTargets(repositories), wake };
  });

  const capacityTargets = (repositories: ReadonlyArray<MachinePlacement.SlotRepository>) => {
    const targets = new Map<string, AdmissionTarget>();
    for (const { identity, workspaceRoot } of repositories) {
      if (identity === null) continue;
      const keys = repositoryKeysOf(identity);
      const key = keys.join("\n");
      if (key !== "" && !targets.has(key)) targets.set(key, { keys, workspaceRoot });
    }
    return [...targets.values()];
  };

  const checkDisks = Effect.fn("RepoConcurrencyAdmission.checkDisks")(function* (
    input: RepoConcurrencyCheckInput,
    requestedCount: number,
  ) {
    const { repositories, ...start } = yield* resolveTarget(input);
    const startedAtNanos = yield* Clock.monotonicTimeNanos;
    const roots = repositories
      .map(({ workspaceRoot, checkoutPath }) => checkoutPath ?? workspaceRoot)
      .filter(Boolean);
    const metadata = yield* diskMetadataDirectories(roots);
    const destination =
      input.createsWorktree && options.worktreesDirectory
        ? yield* options.worktreesDirectory
        : null;
    // A fresh checkout writes to the common Git directory and destination. Discovery
    // already falls back to the source directory when Git cannot locate its metadata.
    const writes =
      input.createsWorktree && metadata.length > 0 ? metadata : [...roots, ...metadata];
    const installs = input.createsWorktree ? Math.max(1, requestedCount) : "existing";
    const diskShortage = yield* checkWorkspaceDisk(writes, destination ?? undefined, installs);
    if (!diskShortage) return { start };
    const keys = start.targets[0]?.keys ?? [];
    yield* journal.record({
      mode: enforce ? "enforce" : "shadow",
      repoKey: keys[0],
      wakeThreadId: input.wakeThreadId,
      purpose: input.scheduledPurpose,
      gateFailure: "disk_full",
      ...diskShortage,
      requested: requestedCount,
      wouldAdmit: false,
      evaluationMs: Number((yield* Clock.monotonicTimeNanos) - startedAtNanos) / 1e6,
    });
    const refusal: RepoConcurrencyDecision = {
      allowed: false,
      activeCount: 0,
      requestedCount,
      limit: yield* capFor(keys),
      repoKey: keys[0] ?? null,
      breakdown: [],
      diskShortage,
    };
    return { start, refusal };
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
        Effect.map(Option.match({ onNone: () => MISSED, onSome: decodeProbe })),
        Effect.timeoutOption(probeTimeout),
        Effect.map(Option.getOrElse(() => MISSED)),
        Effect.catch((failure) =>
          Effect.succeed(
            classifyPeerFailure(failure).preserveLastCapacityObservation ? MISSED : REJECTED,
          ),
        ),
        Effect.catchDefect(() =>
          Effect.logError("Peer capacity probe failed.", { environmentId }).pipe(Effect.as(MISSED)),
        ),
      );

  const recordPeerMiss = (
    link: ObservedPeer,
    targetKeys: ReadonlyArray<string>,
    readId: number,
    revisionAtStart: number,
  ) => {
    const last = lastPeerObservations.get(link.environmentId);
    if (
      !last?.link ||
      (latestListing.pairings.get(link.environmentId)?.boot?.revision ?? 0) > revisionAtStart ||
      !DateTime.Equivalence(last.link.linkedAt, link.linkedAt) ||
      readId < last.decisionReadId
    )
      return;
    if (!last.miss || readId > last.miss.readId) last.miss = { readId, label: link.label };
    // A return can be seen through separate single-remote clones of this checkout.
    if (
      targetKeys.length > 1 &&
      last.answer &&
      peerSlotsForKeys(last.answer.countsByRepo, last.answer.holdersByRepo, targetKeys) > 0
    ) {
      for (const key of targetKeys) last.aliases.set(key, targetKeys);
    }
  };

  // A superseded probe still needs the winning count for its own decision. It cannot
  // refresh the answer, claim a return warning or publish stale tuning inputs.
  const cachedPeerCount = (
    link: ObservedPeer,
    targetKeys: ReadonlyArray<string>,
    now: bigint,
  ): PeerCount => {
    const last = lastPeerObservations.get(link.environmentId);
    if (!last?.answer || !last.link || !DateTime.Equivalence(last.link.linkedAt, link.linkedAt)) {
      return {
        entry: { environmentId: link.environmentId, label: link.label, count: 0 },
      };
    }
    const { answer } = last;
    const count = peerSlotsForKeys(answer.countsByRepo, answer.holdersByRepo, targetKeys);
    const parked = parkedAnswer(link.environmentId, now, true);
    const label = last.miss?.label ?? last.link.label;
    return {
      entry: {
        environmentId: link.environmentId,
        label: parked
          ? `${label} (parked, last answer ${Math.floor(Duration.toMinutes(parked.age))}m ago)`
          : `${label} (last answer)`,
        count: parked ? 0 : count,
        ...(parked && { parkedCount: count }),
        holders: holdersForKeys(answer.holdersByRepo, targetKeys),
      } satisfies RepoConcurrencyMachineCount,
      ...(!parked && { answer }),
    };
  };

  // A later listing can withdraw access even before the first probe. A listing that
  // retains the pairing and a first probe still in flight say nothing about occupancy.
  const hasNewerPeerDecision = (link: ObservedPeer, readId: number): boolean => {
    if (readId >= latestListing.readId) return false;
    const pairing = latestListing.pairings.get(link.environmentId);
    if (!pairing || !DateTime.Equivalence(pairing.linkedAt, link.linkedAt)) return true;
    return (lastPeerObservations.get(link.environmentId)?.decisionReadId ?? 0) > readId;
  };

  const canProbe = (link: PeerLinkSummary, readId: number) =>
    !hasNewerPeerDecision(link, readId) &&
    (!link.bootId || latestListing.pairings.get(link.environmentId)?.boot?.id === link.bootId);

  const acceptProbe = (
    link: ObservedPeer,
    readId: number,
    started: bigint,
    revisionAtStart: number,
    outcome: PeerProbeOutcome,
  ) => {
    if (outcome._tag === "rejected") {
      if (hasNewerPeerDecision(link, readId)) return false;
      recordPeerObservation(link.environmentId, readId, started, undefined);
      return false;
    }
    return observeBoot(link, outcome.bootId, revisionAtStart, readId, started);
  };

  const countPeer = Effect.fn("RepoConcurrencyAdmission.countPeer")(function* (
    client: PeerMcpClient.PeerMcpClient["Service"],
    link: PeerLinkSummary,
    targetKeys: ReadonlyArray<string>,
    readId: number,
    listingRevision: number,
  ): Effect.fn.Return<PeerCount | undefined> {
    const probeStartedAtNanos = yield* Clock.monotonicTimeNanos;
    if (!canProbe(link, readId)) return undefined;
    if (link.status !== "reachable") {
      recordPeerMiss(link, targetKeys, readId, listingRevision);
      return undefined;
    }
    // A status read can revoke the link while even its first probe is in flight.
    const last = lastPeerObservations.get(link.environmentId);
    const current = last?.link
      ? last
      : recordPeerObservation(link.environmentId, readId, probeStartedAtNanos, undefined, link);
    if (!current) return undefined;
    current.pendingProbes.add(readId);
    const revisionAtStart = bootRevision;
    const outcome = yield* probePeer(client, link.environmentId).pipe(
      Effect.ensuring(Effect.sync(() => current.pendingProbes.delete(readId))),
    );
    if (!acceptProbe(link, readId, probeStartedAtNanos, revisionAtStart, outcome)) return undefined;
    if (outcome._tag === "answered") {
      const observation = recordPeerObservation(
        link.environmentId,
        readId,
        probeStartedAtNanos,
        outcome,
        link,
      );
      if (!observation) return undefined;
      const entry = {
        environmentId: link.environmentId,
        label: link.label,
        count: peerSlotsForKeys(outcome.countsByRepo, outcome.holdersByRepo, targetKeys),
        holders: holdersForKeys(outcome.holdersByRepo, targetKeys),
      } satisfies RepoConcurrencyMachineCount;
      if (targetKeys.length > 1) {
        for (const key of targetKeys) observation.aliases.set(key, targetKeys);
      }
      return { entry, answer: outcome, fresh: true };
    }
    if (outcome._tag === "missed") recordPeerMiss(link, targetKeys, readId, revisionAtStart);
    return undefined;
  });

  // In shadow mode the legacy repository count would refuse the very drain that brings an
  // over-admitted repository back under its cap.
  const enforcesDrainAdmission = (
    purpose: RepoConcurrencyCheckInput["scheduledPurpose"],
  ): boolean => purpose === "drain" || (enforce && purpose === "slot_move");

  // A message moves a change on only when its chat has one under way, ready or sent back, and a
  // reviewer or drain schedule sent it: an open pull request alone does not say that it does.
  const drainsFor = Effect.fnUntraced(function* (
    input: Pick<
      RepoConcurrencyCheckInput,
      "scheduledPurpose" | "senderThreadIds" | "linkedSenderDrains"
    >,
    wake: MachinePlacement.SlotWake | undefined,
  ) {
    if (input.scheduledPurpose === "drain" || input.scheduledPurpose === "slot_move") return true;
    if (wake === undefined || Option.isNone(projections)) return false;
    const linkedSenderDrains = input.linkedSenderDrains === true;
    if (!linkedSenderDrains && !input.senderThreadIds?.length) return false;
    const store = projections.value;
    const inFlight = yield* fallbackOnNonInterrupt(
      store.hasChangeInFlight(wake.threadId),
      () => false,
    );
    if (!inFlight) return false;
    if (linkedSenderDrains) return true;
    return yield* fallbackOnNonInterrupt(store.hasDrainSender(input.senderThreadIds!), () => false);
  });

  /** An ordinary start leaves room even for a blocker waiting in the same chat, including waking an idle requester. */
  const readPlacesAhead = Effect.fnUntraced(function* (
    targetKeys: ReadonlyArray<string>,
    input: Pick<
      RepoConcurrencyCheckInput,
      "priority" | "requesterThreadId" | "projectId" | "scopeKey"
    >,
    unitsByHead: ReadonlyMap<ThreadId, MachinePlacement.CountedUnit>,
    runningUnitsByHead: ReadonlyMap<ThreadId, MachinePlacement.CountedUnit>,
    mainHealthOf: typeof mainHealthFor,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const overlaps = ({ repositoryKeys }: { readonly repositoryKeys: ReadonlyArray<string> }) =>
      repositoryKeys.some((key) => targetKeys.includes(key));
    const waiting = (reservations === undefined ? [] : yield* reservations.list).filter((place) =>
      RepoSlotReservations.isLive(place, nowMs),
    );
    const own =
      input.priority === "blocker"
        ? waiting.find(
            (place) =>
              RepoSlotReservations.matchesLaunch(
                place,
                input.requesterThreadId,
                input.projectId,
                input.scopeKey,
              ) && overlaps(place),
          )
        : undefined;
    const ahead = own === undefined ? waiting : waiting.slice(0, waiting.indexOf(own));
    const ownSinceMs = own?.sinceMs ?? Number.POSITIVE_INFINITY;
    // Without a repository cap a waiting launch lacks only a seat, and it holds one until red main
    // of its repository would refuse it anyway. A child joining its unit there passes red main.
    const readHoldsSeat = (place: RepoSlotReservations.SlotReservation) => {
      if (!enforce) return Effect.succeed(RepoSlotReservations.holdsSeat(place));
      if (place.slots === 0) return Effect.succeed(true);
      return Effect.map(mainHealthOf(place.repositoryKeys[0] ?? ""), (health) => health !== "red");
    };
    const aheadWithWake = yield* Effect.forEach(ahead, (place) =>
      Effect.all({
        place: Effect.succeed(place),
        holdsSeat: readHoldsSeat(place),
        wake: MachinePlacement.readRequesterWakeDelta({
          requesterThreadId: place.requesterThreadId,
          targetKeys: overlaps(place) ? targetKeys : [],
          unitsByHead,
          runningUnitsByHead,
          projections,
          projects,
          readRepositoryIdentity,
        }),
      }),
    );
    const seenSeatRequesters = new Set<ThreadId>();
    const seenSlotRequesters = new Set<ThreadId>();
    let seats = 0;
    let localSlots = 0;
    for (const { place, holdsSeat, wake } of aheadWithWake) {
      if (holdsSeat) {
        seats += place.seats;
        if (wake.seats > 0 && !seenSeatRequesters.has(place.requesterThreadId)) {
          seenSeatRequesters.add(place.requesterThreadId);
          seats += wake.seats;
        }
      }
      if (overlaps(place)) {
        localSlots += place.slots;
        if (wake.slots > 0 && !seenSlotRequesters.has(place.requesterThreadId)) {
          seenSlotRequesters.add(place.requesterThreadId);
          localSlots += wake.slots;
        }
      }
    }
    const peerAhead = (other: OrchestratorMcpSlotReservation) => {
      if (!overlaps(other) || !(Date.parse(other.expiresAt) > nowMs)) return false;
      const peerSinceMs = Date.parse(other.since);
      return (
        peerSinceMs < ownSinceMs ||
        (peerSinceMs === ownSinceMs && own !== undefined && other.threadId < own.requesterThreadId)
      );
    };
    return {
      seats,
      slots: (peers: ReadonlyArray<PeerCount>) =>
        localSlots +
        peers
          .flatMap(({ answer }) => answer?.slotReservations ?? [])
          .filter(peerAhead)
          .reduce((sum, { slots }) => sum + slots, 0),
    };
  });

  const evaluateForKeys = Effect.fn("RepoConcurrencyAdmission.evaluateForKeys")(function* (
    { keys: targetKeys, workspaceRoot, skipsMainHealth }: AdmissionTarget,
    requestedCount: number,
    wake: MachinePlacement.SlotWake | undefined,
    input: Pick<
      RepoConcurrencyCheckInput,
      | "scheduledPurpose"
      | "senderThreadIds"
      | "linkedSenderDrains"
      | "requiresSlot"
      | "wakeLeavesPassiveIntent"
      | "delegatingThreadId"
      | "requesterThreadId"
      | "assumeActiveThreadId"
      | "projectId"
      | "priority"
    >,
    unitHead: ThreadId | undefined,
    isDraining: Effect.Effect<boolean>,
    onlyCheckMainRed = false,
  ) {
    const { scheduledPurpose } = input;
    const startedAtNanos = yield* Clock.monotonicTimeNanos;
    // Read once a decision: were main to turn green between a waiting launch's place and the gate,
    // the start would pass the gate without leaving that launch its seat.
    const mainHealthRead = new Map<string, Effect.Success<ReturnType<typeof mainHealthFor>>>();
    const mainHealthOf: typeof mainHealthFor = Effect.fnUntraced(function* (key) {
      const health = mainHealthRead.get(key) ?? (yield* mainHealthFor(key));
      mainHealthRead.set(key, health);
      return health;
    });
    const targetMainHealth =
      skipsMainHealth === true
        ? Effect.succeed("unknown" as const)
        : mainHealthOf(targetKeys[0] ?? "");
    const inFlight = inFlightForKeys(targetKeys);
    const pendingSeats = machineReservations;
    const inThisRepository = (keys: Iterable<string>) =>
      [...keys].some((key) => targetKeys.includes(key));
    // Read before the projections: a child that commits and releases mid-read is then seen by one.
    const pendingMembers = [...inFlightUnits];
    const pendingUnits = [...new Set(pendingMembers.map((pending) => pending.head))].map((head) => {
      const members = pendingMembers.filter((pending) => pending.head === head);
      const here = members.filter((pending) => inThisRepository(pending.keys));
      return {
        head,
        seats: members.map((pending) => pending.seat),
        here: {
          children: here.filter((pending) => pending.member === "children").length,
          headStarting: here.some((pending) => pending.member === "heads"),
        },
      };
    });
    const pendingSeatsOf = (head: ThreadId): ReadonlyArray<MachinePlacement.SeatMember> =>
      pendingUnits.find((pending) => pending.head === head)?.seats ?? [];
    const requested: MachinePlacement.WakeDelta = { seats: requestedCount, slots: requestedCount };
    const readLocal = MachinePlacement.readLocalCapacityWithUnits({
      hostResources,
      memoryAdmission,
      projections,
      projects,
      readRepositoryIdentity,
      worktreeCapacity,
      repoCap: capFor,
      targetRepoKeys: targetKeys,
      wakeThreadId: wake?.threadId,
      wakeCheckoutPath: wake?.checkoutPath,
      wakeResumeCheckouts: wake?.resumeCheckouts,
      wakeLeavesPassiveIntent: input.wakeLeavesPassiveIntent,
      assumeActiveThreadId: input.assumeActiveThreadId,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.map((read) => {
        const { capacity, unitsByHead, wakeUnitHead, wakeMember, wakeCounted } = read;
        // Only a unit counted under every key here holds a slot here to share: under a key it
        // lacks, such as an alias its members do not answer to, joining it takes a new slot.
        const countedHere = (unit: MachinePlacement.CountedUnit) =>
          targetKeys.length > 0 && targetKeys.every((key) => unit.keys.has(key));
        const unitHere = (
          units: ReadonlyMap<ThreadId, MachinePlacement.CountedUnit>,
          head?: ThreadId,
        ) => {
          const unit = head === undefined ? undefined : units.get(head);
          return unit !== undefined && countedHere(unit) ? unit : undefined;
        };
        // A woken child, or a landing chat woken into its children's unit, joins that unit behind
        // the members still starting there.
        const wakeHead = wakeUnitHead ?? wake?.threadId;
        // The units leave the woken thread out; the seats occupied here do not.
        const seatedMembers = (
          units: ReadonlyMap<ThreadId, MachinePlacement.CountedUnit>,
          head: ThreadId,
        ): ReadonlyArray<MachinePlacement.SeatMember> => {
          const members = units.get(head)?.members ?? [];
          return head === wakeHead && wakeCounted !== undefined
            ? [...members, wakeCounted]
            : members;
        };
        const joinSlots = (
          units: ReadonlyMap<ThreadId, MachinePlacement.CountedUnit>,
          uncounted: MachinePlacement.WakeDelta,
        ): MachinePlacement.WakeDelta => {
          if (wakeHead === undefined || wakeMember === undefined) return uncounted;
          const unit = units.get(wakeHead);
          return {
            seats: seatsAdded(seatedMembers(units, wakeHead), pendingSeatsOf(wakeHead), [
              wakeMember,
            ]),
            slots: unit !== undefined && countedHere(unit) ? 0 : uncounted.slots,
          };
        };
        const newSlots = joinSlots(unitsByHead, read.wake);
        // A thread that holds a slot here already, or wakes into a unit that does, is in every full
        // count. Were idle holders counted against its wake, enough of them would keep each other
        // from ever landing. One taking a new slot here waits behind them like any other start.
        const continues =
          read.wakeRunning !== undefined &&
          (read.wakeHoldsSlot ||
            (newSlots.slots === 0 &&
              (newSlots.seats === 0 || unitHere(unitsByHead, wakeHead) !== undefined)));
        const countedUnits = continues ? read.runningUnitsByHead : unitsByHead;
        // In-flight members take their seats, and slots of units not counted yet, before the
        // projections show them.
        let inFlightUnitOverflow = 0;
        let machineUnitOverflow = 0;
        for (const { head, seats, here } of pendingUnits) {
          machineUnitOverflow += seatsAdded(seatedMembers(countedUnits, head), [], seats);
          // A unit that is not counted here (idle, or its landing chat was archived) has no slot
          // to share, unless its landing chat is starting: that keeps the slot its children gave up.
          if (unitHere(countedUnits, head) === undefined) {
            inFlightUnitOverflow += here.headStarting ? 1 : here.children;
          }
        }
        const unit = unitHere(unitsByHead, unitHead);
        const child = newChild(input.delegatingThreadId);
        // A new child of a unit counted here shares its slot, and takes a seat unless its waiting
        // parent's runs it.
        const joinSeats =
          wake !== undefined || unitHead === undefined || unit === undefined
            ? undefined
            : seatsAdded(unit.members, pendingSeatsOf(unitHead), [child]);
        const joinsUnitOf = joinSeats === undefined ? undefined : unitHead;
        const unitHasRoom = joinSeats === 0;
        const wakeNeeds =
          continues && read.wakeRunning !== undefined
            ? joinSlots(read.runningUnitsByHead, read.wakeRunning)
            : newSlots;
        const needed =
          wake !== undefined
            ? wakeNeeds
            : joinSeats === undefined
              ? requested
              : { seats: joinSeats, slots: 0 };
        // A landing chat woken into its children's unit needs no slot beyond the one they hold.
        const joinsOwnChildren =
          read.wakeRunning !== undefined &&
          wake !== undefined &&
          wakeUnitHead === undefined &&
          newSlots.slots === 0 &&
          unitsByHead.has(wake.threadId);
        const holderEnvironmentId = Option.getOrUndefined(hereEnvironmentId);
        return {
          entry: {
            environmentId: "local",
            label: "local",
            count: read.targetSlots + inFlight + inFlightUnitOverflow,
            holders: holdersForKeys(capacity.implementationSlotHoldersByRepo, targetKeys),
            ...(holderEnvironmentId === undefined ? {} : { holderEnvironmentId }),
            inFlight: inFlight + inFlightUnitOverflow,
          } satisfies RepoConcurrencyMachineCount,
          occupied:
            (capacity.occupiedImplementationSeats ?? 0) + pendingSeats + machineUnitOverflow,
          finished: read.targetFinished,
          submittedReleased: read.submittedReleased,
          unitHasRoom,
          continues,
          needed,
          // Repository gates judge the slot it adds here among every counted unit: none when it
          // joins work here that passed them already.
          gatedSlots: wake === undefined ? needed.slots : newSlots.slots,
          wakeUnitHead,
          joinsUnitOf,
          joinsOwnChildren,
          seat: wake === undefined ? child : wakeMember,
          // Whether the landing unit it joins works in this repository, so it starts as one of its
          // members there: idle or running, the next child must see it joining.
          viaUnit:
            unitHere(
              unitsByHead,
              wakeUnitHead ?? joinsUnitOf ?? (joinsOwnChildren ? wake?.threadId : undefined),
            ) !== undefined,
          freeCheckSlots: capacity.freeCheckSlots,
          availableMemoryBytes: capacity.availableMemoryBytes,
          memoryShort: capacity.memoryShort,
          unitsByHead,
          runningUnitsByHead: read.runningUnitsByHead,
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
          submittedReleased: 0,
          unitHasRoom: false,
          continues: false,
          needed: requested,
          gatedSlots: requestedCount,
          wakeUnitHead: undefined,
          joinsUnitOf: undefined,
          joinsOwnChildren: false,
          seat: undefined,
          viaUnit: false,
          freeCheckSlots: 0,
          availableMemoryBytes: null,
          memoryShort: null,
          unitsByHead: new Map<ThreadId, MachinePlacement.CountedUnit>(),
          runningUnitsByHead: new Map<ThreadId, MachinePlacement.CountedUnit>(),
        }),
      ),
    );

    const readPeerCounts = Effect.gen(function* () {
      if (Option.isNone(peerLinks) || Option.isNone(peerMcpClient)) return undefined;
      const listing = yield* readLinks(peerLinks.value.list);
      const counts = yield* Effect.forEach(
        listing.links,
        (link) =>
          countPeer(peerMcpClient.value, link, targetKeys, listing.readId, listing.revisionAtStart),
        { concurrency: "unbounded" },
      );
      return { ...listing, counts };
    });

    // A fast peer can be revoked or measured again while another peer or the local
    // checkout is still being read. Resolve every answer together before using it.
    const resolvePeerCounts = (batch: Effect.Success<typeof readPeerCounts>, now: bigint) => {
      if (!batch) return { counts: [] as PeerCount[], returnedFromParking: false };
      const { links, readId } = batch;
      const counts: PeerCount[] = [];
      let returnedFromParking = false;
      if (batch.failedAt) {
        for (const last of lastPeerObservations.values()) {
          if (
            !last.link ||
            !last.answer ||
            !DateTime.isGreaterThan(last.link.expiresAt, batch.failedAt)
          )
            continue;
          recordPeerMiss(last.link, targetKeys, readId, batch.revisionAtStart);
          counts.push(cachedPeerCount(last.link, targetKeys, now));
        }
        return { counts, returnedFromParking };
      }
      for (const [index, link] of links.entries()) {
        // Resolve misses here too. A concurrent probe can answer while this batch waits.
        const count = batch.counts[index];
        const observation = lastPeerObservations.get(link.environmentId);
        if (!count || count.answer !== observation?.answer || hasNewerPeerDecision(link, readId)) {
          counts.push(cachedPeerCount(link, targetKeys, now));
          continue;
        }
        // Count the valid answer, but withhold tuning while a later probe is outstanding.
        if (observation?.pendingProbes.values().some((pending) => pending > readId)) {
          counts.push({ ...count, fresh: false });
          continue;
        }
        counts.push(count);
        // Only a fresh answer used by this decision can consume a return warning.
        if (count.entry.count === 0 || !observation?.pendingReturns) continue;
        const pending = observation.pendingReturns;
        if (!targetKeys.some((key) => pending.has(key))) continue;
        returnedFromParking = true;
        for (const key of targetKeys) {
          pending.delete(key);
          for (const alias of observation.aliases.get(key) ?? []) pending.delete(alias);
        }
      }
      // A delayed listing can omit a peer that has since answered another check.
      if (readId < latestListing.readId) {
        const listed = new Set(links.map((link) => link.environmentId));
        for (const [id, last] of lastPeerObservations) {
          if (
            last.link &&
            last.answer &&
            !listed.has(id) &&
            Math.max(last.decisionReadId, last.miss?.readId ?? 0) > readId
          ) {
            counts.push(cachedPeerCount(last.link, targetKeys, now));
          }
        }
      }
      return { counts, returnedFromParking };
    };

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
        submittedReleased: local.submittedReleased,
        ...(local.continues ? { continues: true } : {}),
        evaluationMs: Number((yield* Clock.monotonicTimeNanos) - startedAtNanos) / 1e6,
        ...decision,
      });
    });

    type Local = Effect.Success<typeof readLocal>;
    const unitFields = (local: Local) => ({
      ...(local.wakeUnitHead && { wakesChildOf: local.wakeUnitHead }),
      ...(local.joinsUnitOf && { joinsUnitOf: local.joinsUnitOf }),
      ...(local.joinsOwnChildren && { joinsOwnChildren: true as const }),
    });
    const evaluation = (decision: RepoConcurrencyDecision, local: Local) => ({
      decision,
      seats: decision.allowed ? local.needed.seats : 0,
      slots: decision.allowed ? local.needed.slots : 0,
      needed: local.needed,
      viaUnit: local.viaUnit,
      seat: local.seat,
    });
    const { requiresSlot } = input;
    const local = yield* readLocal;
    if (
      (requiresSlot === "held" && !local.continues) ||
      (requiresSlot === "running" && local.needed.slots > 0)
    ) {
      return evaluation(
        {
          allowed: false,
          activeCount: local.entry.count,
          requestedCount: local.needed.slots,
          limit: yield* capFor(targetKeys),
          repoKey: targetKeys[0] ?? null,
          breakdown: [local.entry],
          ...(local.continues ? {} : { takesNewSlot: true as const }),
        },
        local,
      );
    }
    if (enforcesDrainAdmission(scheduledPurpose)) {
      // The scheduler checks before queued work, so sample again under the admission lock.
      const memoryShortage = yield* memoryAdmission.shortage;
      if (memoryShortage !== null) {
        yield* journalDecision(local, {
          gateFailure: "memory_short",
          memoryShort: true,
          requested: requestedCount,
          wouldAdmit: false,
        });
        return evaluation(
          {
            allowed: false,
            activeCount: local.occupied,
            requestedCount,
            limit: budget.limit,
            repoKey: targetKeys[0] ?? null,
            breakdown: [local.entry],
            memoryShortage,
          },
          local,
        );
      }
    }
    // The unit's slot is already counted where its landing chat runs, so peers need no probe.
    if (unitHead !== undefined && local.unitHasRoom) {
      if (!onlyCheckMainRed) {
        yield* journalDecision(local, {
          requested: 0,
          wouldAdmit: true,
          sharesSlotOf: unitHead,
        });
      }
      const shared: RepoConcurrencyDecision = {
        allowed: true,
        activeCount: local.entry.count,
        requestedCount: 0,
        limit: yield* capFor(targetKeys),
        repoKey: targetKeys[0] ?? null,
        breakdown: [local.entry],
        sharesSlotOf: unitHead,
      };
      return {
        decision: shared,
        seats: 0,
        slots: 0,
        needed: { seats: 0, slots: 0 } satisfies MachinePlacement.WakeDelta,
        viaUnit: true,
        seat: local.seat,
      };
    }
    // Only new work leaves room for the older blocker launches waiting ahead of it.
    const placesAhead =
      local.continues || (scheduledPurpose ?? "implementation") !== "implementation"
        ? undefined
        : yield* readPlacesAhead(
            targetKeys,
            input,
            local.unitsByHead,
            local.runningUnitsByHead,
            mainHealthOf,
          );
    const heldSeats = local.needed.seats > 0 ? (placesAhead?.seats ?? 0) : 0;
    const reserveForDrain =
      scheduledPurpose !== "drain" &&
      scheduledPurpose !== "slot_move" &&
      local.needed.seats > 0 &&
      local.occupied + heldSeats + local.needed.seats === budget.limit &&
      waitingDrains.size > 0 &&
      pruneDrains(yield* Clock.monotonicTimeNanos);
    const occupied = local.occupied + heldSeats + Number(reserveForDrain);
    const gateFailureOf = Effect.fnUntraced(function* (
      mainHealth: "red" | "green" | "unknown",
      drainsBuffer?: boolean,
    ) {
      return implementationGateFailure({
        occupied,
        limit: budget.limit,
        requestedSeats: local.needed.seats,
        requestedSlots: local.gatedSlots,
        drainsBuffer:
          mainHealth === "red" && local.gatedSlots > 0 && (drainsBuffer ?? (yield* isDraining)),
        mainHealth,
      });
    });
    const { seats: seatsNeeded, slots: slotsNeeded } = local.needed;
    const seatFailure = onlyCheckMainRed ? "machine_full" : yield* gateFailureOf("unknown");
    // Freed seats do not clear enforced red checks on main, so a full machine still reports them.
    // Shadow mode only journals them, and red main never refuses a drain or a reviewer waking an
    // in-flight change, so check drains() before probing main under the machine lock.
    const machineMainHealth =
      enforce &&
      seatFailure === "machine_full" &&
      local.gatedSlots > 0 &&
      targetKeys[0] !== undefined &&
      !enforcesDrainAdmission(scheduledPurpose) &&
      !(yield* isDraining)
        ? yield* targetMainHealth
        : undefined;
    const machineGate =
      machineMainHealth === undefined
        ? seatFailure
        : yield* gateFailureOf(machineMainHealth, false);
    // When scanning later targets after an earlier machine_full refusal, only a red main
    // overrides that refusal; non-red targets stay quiet so they neither probe peers nor log
    // duplicate machine_full entries.
    if (onlyCheckMainRed && machineGate !== "main_red") {
      return evaluation(
        {
          allowed: false,
          activeCount: local.occupied,
          requestedCount: seatsNeeded,
          limit: budget.limit,
          repoKey: targetKeys[0] ?? null,
          breakdown: [local.continues ? runningOnly(local.entry) : local.entry],
          gateFailure: "machine_full",
          ...unitFields(local),
        },
        local,
      );
    }
    // Red main refuses with or without the drain's seat, so only a full machine is owed to it.
    const reservedForDrain = !onlyCheckMainRed && reserveForDrain && machineGate === "machine_full";
    const seatsHeldAhead = machineGate === "machine_full" && heldSeats > 0;
    if (machineGate || enforcesDrainAdmission(scheduledPurpose) || targetKeys.length === 0) {
      yield* journalDecision(local, {
        gateFailure: machineGate,
        ...(machineMainHealth !== undefined && { mainHealth: machineMainHealth }),
        ...(reservedForDrain && { reservedForDrain: 1 }),
        ...(seatsHeldAhead && { reservedAhead: heldSeats }),
        requested: seatsNeeded,
        gatedSlots: local.gatedSlots,
        wouldAdmit: machineGate === null,
      });
      return evaluation(
        {
          allowed: machineGate === null,
          activeCount: local.occupied,
          ...(reservedForDrain && { reservedForDrain: 1 as const }),
          ...(seatsHeldAhead && { reservedAhead: heldSeats }),
          requestedCount: seatsNeeded,
          limit: budget.limit,
          repoKey: targetKeys[0] ?? null,
          breakdown: [local.continues ? runningOnly(local.entry) : local.entry],
          ...(machineGate && { gateFailure: machineGate }),
          ...unitFields(local),
        },
        local,
      );
    }
    const batch = yield* readPeerCounts;
    const { counts: peerCounts, returnedFromParking } = resolvePeerCounts(
      batch,
      yield* Clock.monotonicTimeNanos,
    );
    const counted = [local.entry, ...peerCounts.map((peer) => peer.entry)];
    const active = local.continues ? counted.map(runningOnly) : counted;
    const activeCount = active.reduce((sum, entry) => sum + entry.count, 0);
    const breakdown = batch?.failedAt ? active.slice(0, 1) : active;
    let finishedChanges = local.finished;
    let fleetSeats = budget.limit;
    for (const { answer } of peerCounts) {
      finishedChanges += maxRepoCountForKeys(answer?.finishedByRepo, targetKeys);
      fleetSeats += answer?.machineLimit ?? 0;
    }
    lastFleetSeats = fleetSeats;
    const mainHealth = yield* targetMainHealth;
    const gateFailure = yield* gateFailureOf(mainHealth);
    const limit = enforce
      ? budget.limit
      : yield* stepCap(
          targetKeys,
          workspaceRoot,
          local.freeCheckSlots,
          batch?.failedAt ||
            local.memoryShort === null ||
            (batch && batch.readId < latestListing.readId)
            ? undefined
            : peerCounts,
        );
    if (!enforce && activeCount > limit && returnedFromParking) {
      yield* Effect.logWarning("repo-capacity.peer-return-overshoot", {
        activeCount,
        limit,
        overshoot: activeCount - limit,
      });
    }
    const reservedAhead = enforce || slotsNeeded === 0 ? 0 : (placesAhead?.slots(peerCounts) ?? 0);
    // A start that takes no slot, such as a child joining its unit's or a chat waiting for its own
    // command, adds nothing to a repository even over its cap.
    const legacyAllowed = slotsNeeded === 0 || activeCount + slotsNeeded + reservedAhead <= limit;
    yield* journalDecision(local, {
      requested: seatsNeeded,
      gatedSlots: local.gatedSlots,
      finishedChanges,
      mainHealth,
      gateFailure,
      wouldAdmit: gateFailure === null,
      fleetSeats,
      ...(enforce
        ? heldSeats > 0 && { reservedAhead: heldSeats }
        : {
            legacyAllowed,
            legacyLimit: limit,
            legacyCount: activeCount,
            legacyRequested: slotsNeeded,
            ...(reservedAhead > 0 ? { legacyReservedAhead: reservedAhead } : {}),
          }),
    });
    if (enforce)
      return evaluation(
        {
          allowed: gateFailure === null,
          activeCount: local.occupied,
          requestedCount: seatsNeeded,
          limit,
          repoKey: targetKeys[0] ?? null,
          breakdown: breakdown.slice(0, 1),
          ...(gateFailure && { gateFailure }),
          ...(gateFailure === null && heldSeats > 0 && { reservedAhead: heldSeats }),
          ...unitFields(local),
        },
        local,
      );
    return evaluation(
      {
        allowed: legacyAllowed,
        activeCount,
        requestedCount: slotsNeeded,
        limit,
        repoKey: targetKeys[0] ?? null,
        breakdown,
        observedAtMs: yield* Clock.currentTimeMillis,
        ...unitFields(local),
        ...(wake !== undefined && !legacyAllowed && !local.continues
          ? { takesNewSlot: true as const }
          : {}),
        ...(reservedAhead > 0 ? { reservedAhead } : {}),
      },
      local,
    );
  });

  /**
   * Each repository against its own cap. In enforce mode a full-machine refusal is held
   * provisionally while remaining gated targets are checked for red main, since freed seats do
   * not clear failing checks there; any other refusal stops immediately.
   */
  const evaluateTargets = Effect.fn("RepoConcurrencyAdmission.evaluateTargets")(function* (
    { targets, wake }: ResolvedStart,
    input: RepoConcurrencyCheckInput,
    requestedCount: number,
    unitHead: ThreadId | undefined,
  ) {
    const evaluated: Array<
      Effect.Success<ReturnType<typeof evaluateForKeys>> & { readonly target: AdmissionTarget }
    > = [];
    const checkTargets = targets.length === 0 ? [NO_REPOSITORY_TARGET] : targets;
    let draining: boolean | undefined;
    const isDraining = Effect.suspend(() =>
      draining !== undefined
        ? Effect.succeed(draining)
        : drainsFor(input, wake).pipe(
            Effect.tap((value) => Effect.sync(() => void (draining = value))),
          ),
    );
    let machineFullRefusal:
      | { readonly decision: RepoConcurrencyDecision; readonly needed: MachinePlacement.WakeDelta }
      | undefined;
    for (const [index, target] of checkTargets.entries()) {
      const result = yield* evaluateForKeys(
        target,
        requestedCount,
        wake,
        input,
        unitHead,
        isDraining,
        machineFullRefusal !== undefined,
      );
      if (!result.decision.allowed) {
        if (result.decision.gateFailure === "main_red") {
          return { decision: result.decision, evaluated: [], needed: result.needed };
        }
        if (
          machineFullRefusal === undefined &&
          index + 1 < checkTargets.length &&
          enforce &&
          result.decision.gateFailure === "machine_full" &&
          !enforcesDrainAdmission(input.scheduledPurpose) &&
          !(yield* isDraining)
        ) {
          machineFullRefusal = { decision: result.decision, needed: result.needed };
          continue;
        }
        if (machineFullRefusal === undefined) {
          return { decision: result.decision, evaluated: [], needed: result.needed };
        }
        continue;
      }
      if (machineFullRefusal === undefined) evaluated.push({ ...result, target });
    }
    if (machineFullRefusal !== undefined) {
      return {
        decision: machineFullRefusal.decision,
        evaluated: [],
        needed: machineFullRefusal.needed,
      };
    }
    return {
      decision: evaluated[0]!.decision,
      evaluated,
      needed: evaluated[0]!.needed,
    };
  });

  const exemptDecision = (requestedCount: number): RepoConcurrencyDecision => ({
    allowed: true,
    activeCount: 0,
    requestedCount,
    limit: budget.limit,
    repoKey: null,
    breakdown: [],
  });

  const localSeatCommitLock = yield* Semaphore.make(1);
  let localSeatAddSeq = 0;

  const pendingUnitSeats = (
    unitsByHead: ReadonlyMap<ThreadId, MachinePlacement.CountedUnit>,
    pendingMembers: ReadonlyArray<InFlightUnitMember>,
  ): number => {
    let overflow = 0;
    const heads = new Set(pendingMembers.map((pending) => pending.head));
    for (const head of heads) {
      const seats = pendingMembers
        .filter((pending) => pending.head === head)
        .map((pending) => pending.seat);
      overflow += seatsAdded(unitsByHead.get(head)?.members ?? [], [], seats);
    }
    return overflow;
  };

  const readLocalOccupiedSeats = Effect.fnUntraced(function* (options?: {
    readonly wake?: MachinePlacement.SlotWake | undefined;
    readonly wakeLeavesPassiveIntent?: boolean | undefined;
    readonly assumeActiveThreadId?: ThreadId | undefined;
  }) {
    // Snapshot in-flight reservations before projections so a start committing mid-read is seen by one.
    const pendingSeats = machineReservations;
    const pendingMembers = [...inFlightUnits];
    return yield* MachinePlacement.readLocalCapacityWithUnits({
      hostResources,
      memoryAdmission,
      projections,
      projects,
      readRepositoryIdentity,
      worktreeCapacity,
      repoCap: capFor,
      targetRepoKeys: [],
      wakeThreadId: options?.wake?.threadId,
      wakeCheckoutPath: options?.wake?.checkoutPath,
      wakeResumeCheckouts: options?.wake?.resumeCheckouts,
      wakeLeavesPassiveIntent: options?.wakeLeavesPassiveIntent,
      assumeActiveThreadId: options?.assumeActiveThreadId,
      skipHostProbes: true,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.map(
        ({ capacity, unitsByHead }) =>
          (capacity.occupiedImplementationSeats ?? capacity.activeThreads) +
          pendingSeats +
          pendingUnitSeats(unitsByHead, pendingMembers),
      ),
      // Unknown local capacity is never overridden on a local seat check.
      Effect.catchDefect(() => Effect.succeed(budget.limit + 1)),
    );
  });

  const checkLocalExemptSeats = Effect.fnUntraced(function* (
    input: RepoConcurrencyCheckInput,
    requestedCount: number,
  ) {
    if (input.allowOverMachineSeats === "unbounded") return null;
    if (budget.limit === 0) {
      return {
        allowed: false,
        activeCount: 0,
        requestedCount,
        limit: 0,
        repoKey: null,
        breakdown: [],
        gateFailure: "machine_full" as const,
      } satisfies RepoConcurrencyDecision;
    }
    const allowExtraSeat =
      input.allowOverMachineSeats === false
        ? false
        : input.allowOverMachineSeats === true
          ? true
          : !(yield* memoryAdmission.isRepairBusy ?? Effect.succeed(false));
    const occupied = yield* readLocalOccupiedSeats();
    if (occupied + requestedCount <= budget.limit) return null;
    if (allowExtraSeat && requestedCount === 1 && occupied <= budget.limit) return null;
    return {
      allowed: false,
      activeCount: occupied,
      requestedCount,
      limit: budget.limit,
      repoKey: null,
      breakdown: [{ environmentId: "local", label: "local", count: occupied }],
      gateFailure: "machine_full" as const,
    } satisfies RepoConcurrencyDecision;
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
    // Held in both modes so a drain or ordinary commit sees them, never behind the machine lock.
    return Effect.acquireUseRelease(
      localSeatCommitLock.withPermits(1)(
        Effect.sync(() => {
          machineReservations += requestedCount;
          localSeatAddSeq += 1;
        }),
      ),
      () => run,
      () => Effect.sync(() => void (machineReservations -= requestedCount)),
    );
  };

  // Keep the seat through the scheduler's peer claim and run condition. A reservation
  // replaces it with real in-flight work, or renews the retry on another full reading.
  const trackDrain = Effect.fnUntraced(function* (
    input: RepoConcurrencyCheckInput,
    decision: RepoConcurrencyDecision,
    precheck: boolean,
  ) {
    if (input.scheduledPurpose !== "drain") return;
    const key = input.drainTaskId ?? input.projectId;
    if (decision.gateFailure === "machine_full") {
      const now = yield* Clock.monotonicTimeNanos;
      pruneDrains(now);
      waitingDrains.set(key, now + DRAIN_RETRY_WINDOW);
    } else if (precheck && decision.allowed && input.drainTaskId && decision.requestedCount > 0) {
      waitingDrains.set(key, null);
    } else {
      waitingDrains.delete(key);
    }
  });

  // Starts that skip the capacity evaluation still leave a record, so the journal covers every start.
  const journalStart = (input: RepoConcurrencyCheckInput, requestedCount: number) =>
    journal.record({
      mode: enforce ? "enforce" : "shadow",
      projectId: input.projectId,
      wakeThreadId: input.wakeThreadId,
      purpose: input.scheduledPurpose,
      requested: requestedCount,
      wouldAdmit: true,
      admittedWithout: "exempt",
    });

  /** Computes whether this launch (plus its running requester) can fit on an empty machine and repository. */
  const checkFeasibility = Effect.fnUntraced(function* (
    input: Pick<RepoConcurrencyCheckInput, "requesterThreadId">,
    needed: MachinePlacement.WakeDelta,
    targets: ReadonlyArray<AdmissionTarget>,
  ) {
    const own = yield* MachinePlacement.readRequesterOwnCost({
      requesterThreadId: input.requesterThreadId,
      projections,
      projects,
      readRepositoryIdentity,
    });
    const rawSeatLimit = budget.limit;
    const effectiveSeatLimit = Math.max(0, budget.limit - own.seats);
    let rawSlotLimit = Number.POSITIVE_INFINITY;
    let effectiveSlotLimit = Number.POSITIVE_INFINITY;
    if (!enforce && needed.slots > 0) {
      for (const target of targets) {
        const cap = yield* capFor(target.keys);
        rawSlotLimit = Math.min(rawSlotLimit, cap);
        const ownInTarget = own.homeKeys.some((key) => target.keys.includes(key)) ? 1 : 0;
        effectiveSlotLimit = Math.min(effectiveSlotLimit, Math.max(0, cap - ownInTarget));
      }
    }
    const effectiveBatchLimit = Math.min(effectiveSeatLimit, effectiveSlotLimit);
    const exceedsRaw = needed.seats > rawSeatLimit || (!enforce && needed.slots > rawSlotLimit);
    const exceedsForRequester =
      needed.seats > effectiveSeatLimit || (!enforce && needed.slots > effectiveSlotLimit);
    return { effectiveBatchLimit, exceedsRaw, exceedsForRequester };
  });

  // A schedule's own start names its exemption. A later turn of that chat, such as the one that
  // reads a child's result, is the same work: it must not wait behind a cap its first turn skipped.
  const keepingExemption = Effect.fnUntraced(function* (input: RepoConcurrencyCheckInput) {
    if (
      input.wakeThreadId === undefined ||
      input.scheduledPurpose !== undefined ||
      input.exempt === true ||
      Option.isNone(projections)
    ) {
      return input;
    }
    const threadId = input.wakeThreadId;
    const exemption = yield* fallbackOnNonInterrupt(
      projections.value
        .getScheduledCapExemption(threadId)
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("repo-capacity.exemption-read-failed", { threadId, cause }),
          ),
        ),
      () => null,
    );
    if (exemption === null) return input;
    return exemption === "drain"
      ? { ...input, scheduledPurpose: exemption }
      : { ...input, exempt: true };
  });

  const check: RepoConcurrencyAdmission["Service"]["check"] = Effect.fn(
    "RepoConcurrencyAdmission.check",
  )(function* (request) {
    const input = yield* keepingExemption(request);
    const requestedCount = Math.max(1, Math.floor(input.requestedCount ?? 1));
    if (input.exempt === true) {
      const seatRefusal = yield* checkLocalExemptSeats(input, requestedCount);
      if (seatRefusal !== null) return seatRefusal;
      yield* journalStart(input, requestedCount);
      return exemptDecision(requestedCount);
    }
    const { start, refusal } = yield* checkDisks(input, requestedCount);
    if (refusal) return refusal;
    const unitHead = yield* unitHeadOf(input, requestedCount, start.targets);
    const evaluate = evaluateTargets(start, input, requestedCount, unitHead);
    if (input.scheduledPurpose !== "drain") {
      const { decision, needed } = yield* evaluate;
      if (
        !decision.allowed &&
        input.assumeActiveThreadId !== undefined &&
        decision.gateFailure !== "main_red" &&
        decision.memoryShortage === undefined &&
        decision.diskShortage === undefined
      ) {
        const feasibility = yield* checkFeasibility(input, needed, start.targets);
        if (feasibility.exceedsRaw || feasibility.exceedsForRequester) {
          return {
            ...decision,
            batchLimit: feasibility.effectiveBatchLimit,
          };
        }
      }
      return decision;
    }
    return yield* withMachineLock(
      Effect.gen(function* () {
        const { decision } = yield* evaluate;
        yield* trackDrain(input, decision, true);
        return decision;
      }),
    );
  });

  /**
   * The requester's own reservation for this launch in this project, removed because the blocker
   * start it held a place for now runs. Other starts by that chat leave the place.
   */
  const takeOwnReservation = (input: RepoConcurrencyCheckInput) =>
    reservations === undefined ||
    input.requesterThreadId === undefined ||
    input.priority !== "blocker"
      ? Effect.undefined
      : reservations.take(input.requesterThreadId, input.projectId, input.scopeKey);
  const restoreReservation = (taken: RepoSlotReservations.SlotReservation | undefined) =>
    reservations === undefined || taken === undefined ? Effect.void : reservations.restore(taken);

  const heldReservation = (held: RepoSlotReservations.SlotReservation) => {
    const { since, expiresAt } = RepoSlotReservations.toWire(held);
    return {
      scopeKey: held.scopeKey,
      since,
      expiresAt,
      ...(enforce || held.slots === 0 ? { seatOnly: true as const } : {}),
    };
  };

  /**
   * Red main and a full disk do not end when a slot or a seat frees, so a launch they refuse takes
   * no place. The place it already holds stays, to be offered again once the launch can start.
   */
  const renewPlace = Effect.fnUntraced(function* (
    input: RepoConcurrencyCheckInput,
    decision: RepoConcurrencyDecision,
  ) {
    if (
      reservations === undefined ||
      input.requesterThreadId === undefined ||
      input.priority !== "blocker" ||
      input.reserveOnRefusal === false
    ) {
      return decision;
    }
    const held = yield* reservations.renew(
      input.requesterThreadId,
      input.projectId,
      input.scopeKey,
      yield* Clock.currentTimeMillis,
    );
    return held === undefined ? decision : { ...decision, reservation: heldReservation(held) };
  });

  /** A blocker launch refused by the repository cap or a full machine holds its place in line. */
  const holdPlace = Effect.fnUntraced(function* (
    input: RepoConcurrencyCheckInput,
    decision: RepoConcurrencyDecision,
    targets: ReadonlyArray<AdmissionTarget>,
    needed: MachinePlacement.WakeDelta,
  ) {
    const repositoryKeys = targets.flatMap((target) => target.keys);
    if (
      reservations === undefined ||
      input.requesterThreadId === undefined ||
      repositoryKeys.length === 0
    ) {
      return decision;
    }
    if (
      decision.gateFailure === "main_red" ||
      decision.memoryShortage !== undefined ||
      decision.diskShortage !== undefined
    ) {
      return yield* renewPlace(input, decision);
    }
    const feasibility = yield* checkFeasibility(input, needed, targets);
    if (feasibility.exceedsRaw || feasibility.exceedsForRequester) {
      if (input.priority === "blocker" || feasibility.exceedsRaw) {
        return { ...decision, batchLimit: feasibility.effectiveBatchLimit };
      }
      return { ...decision, cannotHoldPlace: true as const };
    }
    if (input.priority !== "blocker" || input.reserveOnRefusal === false) return decision;
    const scopeKey = RepoSlotReservations.normalizeScopeKey(input.scopeKey);
    if (scopeKey === "") return decision;
    const held = yield* reservations.register(
      {
        requesterThreadId: input.requesterThreadId,
        projectId: input.projectId,
        repositoryKeys,
        slots: Math.max(0, needed.slots),
        seats: Math.max(1, needed.seats),
        ...(input.delegatingThreadId === undefined
          ? {}
          : { delegatingThreadId: input.delegatingThreadId }),
        waitsForSeat: decision.gateFailure === "machine_full",
        scopeKey,
        ...(input.checkoutPath == null ? {} : { checkoutPath: input.checkoutPath }),
        createsWorktree: input.createsWorktree === true,
      },
      yield* Clock.currentTimeMillis,
    );
    const reservation = heldReservation(held);
    yield* Effect.logInfo("repo-slot-reservations.held", {
      requesterThreadId: held.requesterThreadId,
      projectId: held.projectId,
      scopeKey: held.scopeKey,
      repoKey: repositoryKeys[0],
      slots: held.slots,
      seats: held.seats,
      waitsForSeat: held.waitsForSeat,
      since: reservation.since,
    });
    return { ...decision, reservation } satisfies RepoConcurrencyDecision;
  });

  const withReservation: RepoConcurrencyAdmission["Service"]["withReservation"] = Effect.fn(
    "RepoConcurrencyAdmission.withReservation",
  )(function* <A, E, R>(
    request: RepoConcurrencyCheckInput,
    use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
    shouldYield?: (decision: RepoConcurrencyDecision) => Effect.Effect<boolean, E, R>,
  ) {
    const input = yield* keepingExemption(request);
    const requestedCount = Math.max(1, Math.floor(input.requestedCount ?? 1));
    if (input.exempt === true) {
      if (input.allowOverMachineSeats === "unbounded") {
        yield* journalStart(input, requestedCount);
        return yield* Effect.uninterruptibleMask((restore) => {
          let taken: RepoSlotReservations.SlotReservation | undefined;
          return Effect.gen(function* () {
            taken = yield* takeOwnReservation(input);
            return yield* restore(withExemptSeats(requestedCount, use));
          }).pipe(Effect.onError(() => restoreReservation(taken)));
        });
      }
      return yield* Effect.uninterruptibleMask((restore) => {
        let reserved = false;
        let taken: RepoSlotReservations.SlotReservation | undefined;
        return Effect.gen(function* () {
          const refusal = yield* restore(
            localSeatCommitLock.withPermits(1)(
              Effect.uninterruptibleMask((restoreInLock) =>
                Effect.gen(function* () {
                  const seatRefusal = yield* restoreInLock(
                    checkLocalExemptSeats(input, requestedCount),
                  );
                  if (seatRefusal !== null) return seatRefusal;
                  machineReservations += requestedCount;
                  localSeatAddSeq += 1;
                  reserved = true;
                  return null;
                }),
              ),
            ),
          );
          if (refusal !== null) {
            return {
              admitted: false,
              decision: refusal,
            } satisfies RepoConcurrencyReservationResult<A>;
          }
          yield* restore(journalStart(input, requestedCount));
          taken = yield* takeOwnReservation(input);
          const decision = exemptDecision(requestedCount);
          const value = yield* restore(use(decision));
          return {
            admitted: true,
            decision,
            value,
          } satisfies RepoConcurrencyReservationResult<A>;
        }).pipe(
          Effect.onError(() => restoreReservation(taken)),
          Effect.ensuring(
            Effect.sync(() => {
              if (reserved) machineReservations -= requestedCount;
            }),
          ),
        );
      });
    }
    const { start, refusal } = yield* checkDisks(input, requestedCount);
    if (refusal) return { admitted: false, decision: yield* renewPlace(input, refusal) };
    const unitHead = yield* unitHeadOf(input, requestedCount, start.targets);
    return yield* Effect.uninterruptibleMask((restore) => {
      let reservedSeats = 0;
      let reservedUnit: InFlightUnitMember | undefined;
      let reserved: ReadonlyArray<InFlightReservation> = [];
      let taken: RepoSlotReservations.SlotReservation | undefined;
      return Effect.gen(function* () {
        const result = yield* restore(
          withMachineLock(
            Effect.uninterruptibleMask((restoreInLock) =>
              Effect.gen(function* () {
                const seatAddSeqBefore = localSeatAddSeq;
                const {
                  decision: evaluatedDecision,
                  evaluated,
                  needed,
                } = yield* restoreInLock(evaluateTargets(start, input, requestedCount, unitHead));
                yield* trackDrain(input, evaluatedDecision, false);
                if (!evaluatedDecision.allowed) {
                  return {
                    admitted: false,
                    decision: yield* holdPlace(input, evaluatedDecision, start.targets, needed),
                  } as const;
                }
                if (shouldYield) {
                  for (const { decision, target } of evaluated) {
                    // Without repository slots, an older start there can only wait for its main.
                    if (enforce && target.skipsMainHealth) continue;
                    if (yield* restoreInLock(shouldYield(decision))) {
                      return { admitted: false, decision } as const;
                    }
                  }
                }
                // Under its landing chat, a start counts once whether or not it takes a seat: in
                // each repository the unit holds, and as a new slot in every other one.
                const childOf = evaluated
                  .map(
                    ({ decision }) =>
                      decision.sharesSlotOf ?? decision.wakesChildOf ?? decision.joinsUnitOf,
                  )
                  .find((head) => head !== undefined);
                const ownUnit = evaluated.some(({ decision }) => decision.joinsOwnChildren)
                  ? input.wakeThreadId
                  : undefined;
                const head = childOf ?? ownUnit;
                const viaUnit = evaluated.filter((entry) => head !== undefined && entry.viaUnit);
                // A child is a member of its unit wherever it works: the next child to join must
                // see it, even when it takes its slots in another repository.
                const nextUnit: InFlightUnitMember | undefined =
                  head !== undefined && (childOf !== undefined || viaUnit.length > 0)
                    ? {
                        head,
                        member: childOf === undefined ? "heads" : "children",
                        keys: [...new Set(viaUnit.flatMap(({ target }) => target.keys))],
                        seat:
                          evaluated.map((entry) => entry.seat).find((seat) => seat !== undefined) ??
                          newChild(input.delegatingThreadId),
                      }
                    : undefined;
                const seatsNeeded = Math.max(0, ...evaluated.map((entry) => entry.seats));
                const nextSeats = nextUnit === undefined ? seatsNeeded : 0;
                // Lock order is withMachineLock -> localSeatCommitLock; peer probes stay outside
                // localSeatCommitLock so exempt starts never wait on peers while commit stays atomic.
                const seatRefusal = yield* restoreInLock(
                  localSeatCommitLock.withPermits(1)(
                    Effect.uninterruptibleMask((restoreInCommit) =>
                      Effect.gen(function* () {
                        if (seatsNeeded > 0 && localSeatAddSeq !== seatAddSeqBefore) {
                          const currentOccupied = yield* restoreInCommit(
                            readLocalOccupiedSeats({
                              wake: start.wake,
                              wakeLeavesPassiveIntent: input.wakeLeavesPassiveIntent,
                              assumeActiveThreadId: input.assumeActiveThreadId,
                            }),
                          );
                          const heldAhead = evaluatedDecision.reservedAhead ?? 0;
                          if (currentOccupied + heldAhead + seatsNeeded > budget.limit) {
                            return {
                              allowed: false,
                              activeCount: currentOccupied,
                              requestedCount: seatsNeeded,
                              limit: budget.limit,
                              repoKey: evaluatedDecision.repoKey,
                              breakdown: [
                                { environmentId: "local", label: "local", count: currentOccupied },
                              ],
                              gateFailure: "machine_full" as const,
                            } satisfies RepoConcurrencyDecision;
                          }
                        }
                        if (nextUnit !== undefined) {
                          reservedUnit = nextUnit;
                          inFlightUnits.add(reservedUnit);
                          localSeatAddSeq += 1;
                        } else if (nextSeats > 0) {
                          reservedSeats = nextSeats;
                          machineReservations += reservedSeats;
                          localSeatAddSeq += 1;
                        }
                        return null;
                      }),
                    ),
                  ),
                );
                if (seatRefusal !== null) {
                  yield* trackDrain(input, seatRefusal, false);
                  return {
                    admitted: false,
                    decision: yield* holdPlace(input, seatRefusal, start.targets, needed),
                  } as const;
                }
                // One reservation per start, so a checkout known under several keys counts once.
                const reservation = evaluated
                  .filter((entry) => !viaUnit.includes(entry) && entry.slots > 0)
                  .map(({ target, slots }) => ({ keys: target.keys, count: slots }));
                if (reservation.length > 0) {
                  inFlightReservations.add(reservation);
                  reserved = [reservation];
                }
                taken = yield* takeOwnReservation(input);
                return { admitted: true, decision: evaluatedDecision } as const;
              }),
            ),
          ),
        );
        if (!result.admitted) return result;
        const value = yield* restore(use(result.decision));
        return { ...result, value } satisfies RepoConcurrencyReservationResult<A>;
      }).pipe(
        Effect.onError(() => restoreReservation(taken)),
        Effect.ensuring(
          Effect.sync(() => {
            if (reservedUnit !== undefined) inFlightUnits.delete(reservedUnit);
            for (const reservation of reserved) inFlightReservations.delete(reservation);
            machineReservations -= reservedSeats;
            reservedUnit = undefined;
            reserved = [];
            reservedSeats = 0;
          }),
        ),
      );
    });
  });

  const repositoryOf = Effect.fn("RepoConcurrencyAdmission.repositoryOf")(function* (
    input: Pick<RepoConcurrencyCheckInput, "projectId" | "wakeThreadId" | "checkoutPath">,
  ) {
    const keys = (yield* resolveTarget(input)).targets.flatMap((target) => target.keys);
    return keys.length === 0 ? projectRepositoryKey(input.projectId) : keys.join("\n");
  });

  const seatShares = Effect.gen(function* () {
    const local = yield* MachinePlacement.readLocalCapacityWithUnits({
      hostResources,
      memoryAdmission,
      projections,
      projects,
      readRepositoryIdentity,
      worktreeCapacity,
      repoCap: capFor,
      targetRepoKeys: [],
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.map(({ capacity }) =>
        MachinePlacement.seatShare(
          (capacity.occupiedImplementationSeats ?? capacity.activeThreads) + machineReservations,
          budget.limit,
        ),
      ),
      // An unread machine may be full, so it waits behind every machine that answered.
      Effect.catchDefect(() => Effect.succeed(Number.POSITIVE_INFINITY)),
    );
    const peers = new Map<EnvironmentId, number>();
    if (Option.isNone(peerLinks) || Option.isNone(peerMcpClient)) return { here: local, peers };
    const { links, readId } = yield* readLinks(peerLinks.value.list);
    const started = yield* Clock.monotonicTimeNanos;
    yield* Effect.forEach(
      links.filter((link) => link.status === "reachable"),
      (link) => {
        if (!canProbe(link, readId)) return Effect.void;
        const revisionAtStart = bootRevision;
        return Effect.map(probePeer(peerMcpClient.value, link.environmentId), (outcome) => {
          if (!acceptProbe(link, readId, started, revisionAtStart, outcome)) return;
          if (outcome._tag === "answered" && outcome.seatShare !== undefined) {
            peers.set(link.environmentId, outcome.seatShare);
          }
        });
      },
      { concurrency: "unbounded", discard: true },
    );
    return { here: local, peers };
  }).pipe(Effect.withSpan("RepoConcurrencyAdmission.seatShares"));

  return RepoConcurrencyAdmission.of({
    check,
    checkDisk: Effect.fn("RepoConcurrencyAdmission.checkDisk")((input) =>
      checkDisks(input, 1).pipe(Effect.map(({ refusal }) => refusal)),
    ),
    beginDrainRetry,
    finishDrainCheck,
    seatShares,
    repositoryOf,
    withReservation: Effect.fn("RepoConcurrencyAdmission.withReservation")(
      (input, use, shouldYield) =>
        HostResources.withNewWorkspaceDiskReservation(withReservation(input, use, shouldYield)),
    ),
    lastObservedFleetSeats: Effect.sync(() => lastFleetSeats),
    parkedImplementationSlots,
    recentDecisions: journal.recent,
  });
});

export const layerLive = (options?: RepoConcurrencyAdmissionOptions) =>
  Layer.effect(RepoConcurrencyAdmission, make(options)).pipe(Layer.provide(NodePath.layer));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const commonGitDir = yield* makeGitDiskDirectoryReader;
    return layerLive({ worktreesDirectory: yield* makeWorktreesDirectoryReader, commonGitDir });
  }),
).pipe(Layer.provide(VcsProcess.layer));

export const layerTest = (
  impl?:
    | Partial<RepoConcurrencyAdmission["Service"]>
    | ((input: RepoConcurrencyCheckInput) => Effect.Effect<RepoConcurrencyDecision>),
): Layer.Layer<RepoConcurrencyAdmission> => {
  // Every fake keeps the service's promise that an exempt start is never refused, except when
  // allowOverMachineSeats is false (a second repair while local machine seats are full).
  const honorExempt =
    (checkFn: RepoConcurrencyAdmission["Service"]["check"]) =>
    (input: RepoConcurrencyCheckInput): Effect.Effect<RepoConcurrencyDecision> => {
      if (input.exempt !== true) return checkFn(input);
      const exemptAllowed: RepoConcurrencyDecision = {
        allowed: true,
        activeCount: 0,
        requestedCount: Math.max(1, Math.floor(input.requestedCount ?? 1)),
        limit: RepoCapTuning.REPO_CAP_INITIAL,
        repoKey: null,
        breakdown: [],
      };
      if (input.allowOverMachineSeats === "unbounded") return Effect.succeed(exemptAllowed);
      if (input.allowOverMachineSeats !== false) {
        return checkFn(input).pipe(
          Effect.map((decision) =>
            !decision.allowed && decision.gateFailure === "machine_full" && decision.limit === 0
              ? decision
              : exemptAllowed,
          ),
        );
      }
      return checkFn(input).pipe(
        Effect.map((decision) =>
          !decision.allowed && decision.gateFailure === "machine_full" ? decision : exemptAllowed,
        ),
      );
    };
  const defaultWithReservation = (
    checkFn: RepoConcurrencyAdmission["Service"]["check"],
  ): RepoConcurrencyAdmission["Service"]["withReservation"] =>
    Effect.fn("RepoConcurrencyAdmission.withReservation")(function* <A, E, R>(
      input: RepoConcurrencyCheckInput,
      use: (decision: RepoConcurrencyDecision) => Effect.Effect<A, E, R>,
      shouldYield?: (decision: RepoConcurrencyDecision) => Effect.Effect<boolean, E, R>,
    ) {
      const decision = yield* checkFn(input);
      if (
        !decision.allowed ||
        (shouldYield && decision.repoKey !== null && (yield* shouldYield(decision)))
      ) {
        return { admitted: false, decision } satisfies RepoConcurrencyReservationResult<A>;
      }
      const value = yield* use(decision);
      return { admitted: true, decision, value } satisfies RepoConcurrencyReservationResult<A>;
    });

  const repositoryOf: RepoConcurrencyAdmission["Service"]["repositoryOf"] = (input) =>
    Effect.succeed(projectRepositoryKey(input.projectId));
  const checkDisk = Effect.fn("RepoConcurrencyAdmission.checkDisk")(() => Effect.undefined);
  if (typeof impl === "function") {
    return Layer.succeed(RepoConcurrencyAdmission, {
      check: honorExempt(impl),
      checkDisk,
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
    checkDisk: impl?.checkDisk ?? checkDisk,
    repositoryOf: impl?.repositoryOf ?? repositoryOf,
    withReservation: impl?.withReservation ?? defaultWithReservation(check),
    ...(impl?.seatShares === undefined ? {} : { seatShares: impl.seatShares }),
  });
};
