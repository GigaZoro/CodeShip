import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpClaimScheduledTaskOccurrenceResult,
  type OrchestratorMcpFailure,
  OrchestratorMcpScheduledOccurrence,
  OrchestratorMcpScheduledTask,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import {
  SCHEDULED_TASK_CLAIM_PROTOCOL,
  type ScheduledTaskClaimVote,
  ScheduledTaskNoWorkSkip,
  type ScheduledTaskSharedRevision,
} from "@t3tools/contracts/scheduledTask";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { classifyPeerFailure, isPeerDecodeFailure, peerVersionOrder } from "../peer/PeerFailure.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";

// Only what the check reads, and only for this task, so a change to any other field or task in a
// peer's answer never hides its run.
const decodePeerTaskList = Schema.decodeUnknownOption(
  Schema.Struct({
    tasks: Schema.Array(Schema.Unknown),
    claimProtocol: Schema.optional(Schema.Unknown),
  }),
);
const decodePeerTask = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Struct.pick(OrchestratorMcpScheduledTask.fields, [
      "checkingSince",
      "checkingFor",
      "liveRuns",
      "heldRuns",
      "lastRun",
    ]),
    lastSkipped: Schema.optional(
      Schema.Struct({
        ...Struct.pick(ScheduledTaskNoWorkSkip.fields, ["at", "reason"]),
        occurrence: Schema.optional(Schema.NullOr(OrchestratorMcpScheduledOccurrence)),
      }),
    ),
  }),
);

// The first claim protocol that counts the machine order's witness.
const WITNESS_CLAIM_PROTOCOL = 2;

interface CachedClaimProtocol {
  readonly serverVersion: string;
  /** Decoded numeric `claimProtocol`, or `null` when a decoded response lacked one (or `lastRun`). */
  readonly claimProtocol: number | null;
}

const isRetryableUnreadableFailure = (failure: OrchestratorMcpFailure) =>
  classifyPeerFailure(failure).linkHealthClass === "unreadable";

const isProvenVersionSkew = (serverVersion: string | undefined) => {
  if (serverVersion === undefined) return false;
  const order = peerVersionOrder(serverVersion);
  return order !== undefined && order !== 0;
};

const normalizeServerVersion = (serverVersion: string | undefined) =>
  serverVersion !== undefined && serverVersion.length > 0 ? serverVersion : undefined;

interface LinkStatus {
  readonly enabled: boolean;
  readonly links: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly expiresAt: string;
  }>;
}

export interface PeerCheckResult {
  /** The machine that is running or has finished the occurrence; one that finished comes first. */
  readonly ranOn: EnvironmentId | null;
  /** `ranOn` is still running it, so its run may yet fail. */
  readonly working: boolean;
  /**
   * The first machine known to have started a run of it; null: none, such as while `ranOn` still
   * runs its run condition. Only `ranOn` says which machine to leave the occurrence to.
   */
  readonly startedOn: EnvironmentId | null;
  /** `ranOn` skipped it because its run condition found no work, and why. */
  readonly noWork: { readonly reason: string | null } | null;
  /**
   * Machines where runs of the task, scheduled or started by hand, still work, and how many. One
   * that only waits for its machine does not count: another machine can take the next occurrence.
   */
  readonly liveRunsElsewhere: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly liveRuns: number;
  }>;
  /** Machines that could not be asked, and why. */
  readonly unchecked: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly reason: string;
  }>;
  /**
   * Machines that answered on another claim protocol or with a verified application version
   * mismatch. Each may claim the occurrence independently.
   */
  readonly otherVersion: ReadonlyArray<EnvironmentId>;
}

export interface PeerClaimResult {
  /**
   * The machines that answered, in the order asked, with the holder each one records after the call
   * and, under a claim policy, the vote it gave.
   */
  readonly answered: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly holder: EnvironmentId;
    readonly vote?: ScheduledTaskClaimVote | undefined;
  }>;
  /** Machines that could not be asked, and why. */
  readonly unchecked: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly reason: string;
  }>;
}

interface PeerAnswer {
  readonly environmentId: EnvironmentId;
  /** Why it could not be asked; null when it answered. */
  readonly reason: string | null;
  /** It answered on another claim protocol or with a verified application version mismatch. */
  readonly otherVersion: boolean;
  readonly has: "working" | "completed" | null;
  /** It started a run of it. One that only checks for work, or starts its chat, has it without one. */
  readonly started: boolean;
  readonly noWork: PeerCheckResult["noWork"];
  readonly liveRuns: number;
}

/** Asks linked machines whether they already ran an occurrence of a one-machine task. */
export class SharedTaskPeerCheck extends Context.Service<
  SharedTaskPeerCheck,
  {
    /** Every machine this one has a link to, for tasks whose project has no machine order yet. */
    readonly linkedEnvironmentIds: Effect.Effect<ReadonlyArray<EnvironmentId>>;
    /** Whether links are on here and which are stored, for clients to warn about unchecked machines. */
    readonly linkStatus: Effect.Effect<{
      readonly enabled: boolean;
      readonly links: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly expiresAt: string;
      }>;
    }>;
    readonly check: (input: {
      readonly taskId: ScheduledTaskId;
      readonly peers: ReadonlyArray<EnvironmentId>;
      /** The occurrence, named as claims name it. */
      readonly occurrence: string;
      /** The earliest start that counts as this occurrence's, for a peer that names none. */
      readonly since: string;
    }) => Effect.Effect<PeerCheckResult>;
    /**
     * Records on each peer's copy that `holder` holds an occurrence of a one-machine task, when it
     * is free there or held by `replaces`.
     */
    readonly claim: (input: {
      readonly taskId: ScheduledTaskId;
      /** When the occurrence was due. */
      readonly occurrence: string;
      readonly holder: EnvironmentId;
      readonly replaces: EnvironmentId | null;
      /** The claim policy its votes are counted by, and the grant it hands on. */
      readonly policyRevision?: ScheduledTaskSharedRevision | undefined;
      readonly grant?: number | undefined;
      readonly peers: ReadonlyArray<EnvironmentId>;
    }) => Effect.Effect<PeerClaimResult>;
    /** The peers not confirmed to follow a claim protocol that counts the witness. */
    readonly unconfirmedWitnessSupport: (input: {
      readonly taskId: ScheduledTaskId;
      readonly peers: ReadonlyArray<EnvironmentId>;
    }) => Effect.Effect<ReadonlyArray<EnvironmentId>>;
  }
>()("t3/scheduledTasks/SharedTaskPeerCheck") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const client = yield* PeerMcpClient.PeerMcpClient;
  // Last decoded claim protocol per `(environmentId, serverVersion)`. Overwritten on every decoded
  // response so a same-version peer (or a different-version peer already proven compatible) is not
  // marked `otherVersion` on transient unreadable replies.
  const protocolCache = yield* Ref.make<ReadonlyMap<EnvironmentId, CachedClaimProtocol>>(new Map());

  const cachedClaimProtocol = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    serverVersion: string | undefined,
  ) {
    const version = normalizeServerVersion(serverVersion);
    if (version === undefined) return undefined;
    const entry = (yield* Ref.get(protocolCache)).get(environmentId);
    return entry !== undefined && entry.serverVersion === version ? entry.claimProtocol : undefined;
  });

  const rememberClaimProtocol = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    serverVersion: string | undefined,
    claimProtocol: number | null,
  ) {
    const version = normalizeServerVersion(serverVersion);
    if (version === undefined) return;
    yield* Ref.update(protocolCache, (current) =>
      new Map(current).set(environmentId, { serverVersion: version, claimProtocol }),
    );
  });

  const otherVersionOnUnreadable = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    serverVersion: string | undefined,
    failure: OrchestratorMcpFailure,
    peerVersionMatches?: boolean,
  ) {
    const version = normalizeServerVersion(serverVersion);
    const cached = yield* cachedClaimProtocol(environmentId, version);
    if (cached !== undefined) return cached !== SCHEDULED_TASK_CLAIM_PROTOCOL;
    if (version !== undefined) return isProvenVersionSkew(version);
    if (peerVersionMatches === true) return false;
    return classifyPeerFailure(failure).impliesProtocolSkew;
  });

  const listPeerTasks = (environmentId: EnvironmentId, taskId: ScheduledTaskId) =>
    client.callWithVersion({
      environmentId,
      tool: "list_scheduled_tasks",
      // One task keeps the peer's live-run counts to that task's chats. A version without
      // the filter answers with every task, this one among them.
      arguments: { scheduledTaskId: taskId },
      ignorableArguments: ["scheduledTaskId"],
      limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
      success: Schema.Unknown,
    });

  const withUnreadableRetry = <A>(attempt: Effect.Effect<A>, shouldRetry: (result: A) => boolean) =>
    attempt.pipe(
      Effect.filterOrElse(
        (first) => !shouldRetry(first),
        () => attempt,
      ),
      Effect.timeoutOption(PeerMcpClient.PEER_READ_TIMEOUT),
    );

  // Stored links only: `list` first probes every linked machine.
  const linkStatus: SharedTaskPeerCheck["Service"]["linkStatus"] = links.enabled.pipe(
    Effect.flatMap((enabled): Effect.Effect<LinkStatus, PeerLinkError> =>
      enabled
        ? links.listStored.pipe(
            Effect.map((stored) => ({
              enabled,
              links: stored.map((link) => ({
                environmentId: link.environmentId,
                expiresAt: DateTime.formatIso(link.expiresAt),
              })),
            })),
          )
        : Effect.succeed({ enabled, links: [] }),
    ),
    Effect.orElseSucceed((): LinkStatus => ({ enabled: false, links: [] })),
  );
  const linkedEnvironmentIds = linkStatus.pipe(
    Effect.map(({ links: stored }) => stored.map((link) => link.environmentId)),
  );

  // Why a machine cannot be asked, from the stored link rather than `list`, which first probes
  // every linked machine; null when it can.
  const linkProblem = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    if (!(yield* links.enabled)) return "Linked environments is turned off here.";
    const link = yield* links.get(environmentId).pipe(Effect.orElseSucceed(Option.none));
    if (Option.isNone(link)) return "This machine is not linked.";
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) {
      return "The link has expired.";
    }
    return null;
  });

  const check: SharedTaskPeerCheck["Service"]["check"] = Effect.fn("SharedTaskPeerCheck.check")(
    function* (input) {
      if (input.peers.length === 0) {
        return {
          ranOn: null,
          working: false,
          startedOn: null,
          noWork: null,
          liveRunsElsewhere: [],
          unchecked: [],
          otherVersion: [],
        };
      }
      // A late run of the occurrence before starts inside this one's window, so only the occurrence
      // a peer names tells them apart; a later one settles a stale asker too. Null: run now or by
      // a webhook, which is no occurrence's. Absent: an older peer, judged by when it started.
      const counts = (occurrence: string | null | undefined, startedAt: string) =>
        occurrence === undefined
          ? Date.parse(startedAt) >= Date.parse(input.since)
          : occurrence !== null && Date.parse(occurrence) >= Date.parse(input.occurrence);
      const askOne = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
        const unchecked = (reason: string, otherVersion = false): PeerAnswer => ({
          environmentId,
          reason,
          otherVersion,
          has: null,
          started: false,
          noWork: null,
          liveRuns: 0,
        });
        const problem = yield* linkProblem(environmentId);
        if (problem !== null) return unchecked(problem);
        const attempt = Effect.fnUntraced(function* () {
          const outcome = yield* listPeerTasks(environmentId, input.taskId);
          if (outcome._tag === "Failure") {
            return {
              _tag: "CallFailed" as const,
              failure: outcome.failure,
              serverVersion: outcome.serverVersion,
            };
          }
          const listed = decodePeerTaskList(outcome.value);
          if (Option.isNone(listed)) {
            return { _tag: "InvalidList" as const, serverVersion: outcome.serverVersion };
          }
          const claimProtocol =
            typeof listed.value.claimProtocol === "number" ? listed.value.claimProtocol : null;
          const entry = listed.value.tasks.find(
            (candidate) =>
              Predicate.hasProperty(candidate, "scheduledTaskId") &&
              candidate.scheduledTaskId === input.taskId,
          );
          if (entry === undefined) {
            // An entry without an id this version reads may be this task in another shape.
            const unidentified = listed.value.tasks.some(
              (candidate) =>
                !Predicate.hasProperty(candidate, "scheduledTaskId") ||
                typeof candidate.scheduledTaskId !== "string",
            );
            return unidentified
              ? {
                  _tag: "UnidentifiedEntry" as const,
                  claimProtocol,
                  serverVersion: outcome.serverVersion,
                }
              : {
                  _tag: "TaskAbsent" as const,
                  claimProtocol,
                  serverVersion: outcome.serverVersion,
                };
          }
          const decoded = decodePeerTask(entry);
          if (Option.isNone(decoded)) {
            return {
              _tag: "InvalidEntry" as const,
              claimProtocol,
              serverVersion: outcome.serverVersion,
            };
          }
          // A version before `lastRun` reports no run it started outside the claims.
          const { lastRun } = decoded.value;
          if (lastRun === undefined) {
            return { _tag: "MissingLastRun" as const, serverVersion: outcome.serverVersion };
          }
          return {
            _tag: "DecodedTask" as const,
            task: { ...decoded.value, lastRun },
            claimProtocol,
            serverVersion: outcome.serverVersion,
          };
        });
        const read = yield* withUnreadableRetry(
          attempt(),
          (result) =>
            result._tag === "InvalidList" ||
            (result._tag === "CallFailed" && isRetryableUnreadableFailure(result.failure)) ||
            ((result._tag === "UnidentifiedEntry" || result._tag === "InvalidEntry") &&
              result.claimProtocol === SCHEDULED_TASK_CLAIM_PROTOCOL),
        );
        if (Option.isNone(read)) return unchecked("It did not answer in time.");
        const result = read.value;
        const recordSchemaDefect = Effect.fnUntraced(function* (
          schemaPath: string,
          observedVersion: string | undefined,
        ) {
          const recorded = yield* client.recordResultSchemaFailure(
            environmentId,
            "list_scheduled_tasks",
            schemaPath,
          );
          return {
            recorded,
            version:
              normalizeServerVersion(observedVersion) ??
              normalizeServerVersion(recorded.serverVersion),
          };
        });
        if (result._tag === "CallFailed") {
          const otherVersion = isPeerDecodeFailure(result.failure)
            ? yield* otherVersionOnUnreadable(environmentId, result.serverVersion, result.failure)
            : false;
          return unchecked(result.failure.message, otherVersion);
        }
        if (result._tag === "TaskAbsent") {
          yield* rememberClaimProtocol(environmentId, result.serverVersion, result.claimProtocol);
          // Without the task it cannot run it, whichever protocol it follows.
          return unchecked("It does not have this task yet.");
        }
        if (result._tag === "InvalidList") {
          const { recorded, version } = yield* recordSchemaDefect("$.tasks", result.serverVersion);
          const otherVersion = yield* otherVersionOnUnreadable(
            environmentId,
            version,
            recorded.failure,
            recorded.peerVersionMatches,
          );
          return unchecked(recorded.failure.message, otherVersion);
        }
        if (result._tag === "MissingLastRun") {
          const { recorded, version } = yield* recordSchemaDefect(
            "$.tasks[*].lastRun",
            result.serverVersion,
          );
          yield* rememberClaimProtocol(environmentId, version, null);
          return unchecked(recorded.failure.message, true);
        }
        if (result._tag === "UnidentifiedEntry" || result._tag === "InvalidEntry") {
          const schemaPath =
            result._tag === "UnidentifiedEntry" ? "$.tasks[*].scheduledTaskId" : "$.tasks[*]";
          const { recorded, version } = yield* recordSchemaDefect(schemaPath, result.serverVersion);
          if (result.claimProtocol !== SCHEDULED_TASK_CLAIM_PROTOCOL) {
            yield* rememberClaimProtocol(environmentId, version, result.claimProtocol);
            return unchecked(recorded.failure.message, true);
          }
          const otherVersion = yield* otherVersionOnUnreadable(
            environmentId,
            version,
            recorded.failure,
            recorded.peerVersionMatches,
          );
          return unchecked(recorded.failure.message, otherVersion);
        }
        yield* rememberClaimProtocol(environmentId, result.serverVersion, result.claimProtocol);
        const otherVersion = result.claimProtocol !== SCHEDULED_TASK_CLAIM_PROTOCOL;
        const { task } = result;
        // A peer without live-run counts reports only whether its last run's chat works.
        const liveRuns =
          (task.liveRuns ??
            (task.lastRun !== null &&
            task.lastRun.outcome === "working" &&
            !counts(task.lastRun.occurrence, task.lastRun.at)
              ? 1
              : 0)) - (task.heldRuns ?? 0);
        const answered = (
          has: PeerAnswer["has"],
          started: boolean,
          noWork: PeerAnswer["noWork"] = null,
        ): PeerAnswer => ({
          environmentId,
          reason: null,
          otherVersion,
          has,
          started,
          noWork,
          liveRuns,
        });
        // What became of the occurrence comes first: a check beside it may be the next one's.
        if (
          task.lastSkipped !== undefined &&
          counts(task.lastSkipped.occurrence, task.lastSkipped.at)
        ) {
          return answered("completed", false, { reason: task.lastSkipped.reason });
        }
        // A run someone stopped on purpose is settled, so it counts as finished.
        if (
          task.lastRun !== null &&
          counts(task.lastRun.occurrence, task.lastRun.at) &&
          (task.lastRun.outcome !== "failed" || task.lastRun.stopped === true)
        ) {
          return answered(
            task.lastRun.outcome === "working" ? "working" : "completed",
            task.lastRun.starting !== true,
          );
        }
        const checking =
          task.checkingSince !== undefined && counts(task.checkingFor, task.checkingSince);
        return answered(checking ? "working" : null, false);
      });
      const answers = yield* Effect.forEach(input.peers, askOne, { concurrency: "unbounded" });
      const holder =
        answers.find((answer) => answer.has === "completed") ??
        answers.find((answer) => answer.has === "working");
      return {
        ranOn: holder?.environmentId ?? null,
        working: holder?.has === "working",
        startedOn: answers.find((answer) => answer.started)?.environmentId ?? null,
        noWork: holder?.noWork ?? null,
        liveRunsElsewhere: answers.flatMap(({ environmentId, liveRuns }) =>
          liveRuns > 0 ? [{ environmentId, liveRuns }] : [],
        ),
        unchecked: answers.flatMap((answer) =>
          answer.reason === null
            ? []
            : [{ environmentId: answer.environmentId, reason: answer.reason }],
        ),
        otherVersion: answers.flatMap((answer) =>
          answer.otherVersion ? [answer.environmentId] : [],
        ),
      };
    },
  );

  const claim: SharedTaskPeerCheck["Service"]["claim"] = Effect.fn("SharedTaskPeerCheck.claim")(
    function* (input) {
      const askOne = Effect.fnUntraced(function* (
        environmentId: EnvironmentId,
      ): Effect.fn.Return<
        PeerClaimResult["answered"][number] | PeerClaimResult["unchecked"][number]
      > {
        const problem = yield* linkProblem(environmentId);
        if (problem !== null) return { environmentId, reason: problem };
        return yield* client
          .callIfAvailable({
            environmentId,
            tool: "t3_claim_scheduled_task_occurrence",
            arguments: {
              scheduledTaskId: input.taskId,
              occurrence: input.occurrence,
              holder: input.holder,
              replaces: input.replaces,
              // Never ignorable: a version that does not know policies must refuse such a claim.
              ...(input.policyRevision && { policyRevision: input.policyRevision }),
              ...(input.grant !== undefined && { grant: input.grant }),
            },
            limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
            success: OrchestratorMcpClaimScheduledTaskOccurrenceResult,
          })
          .pipe(
            Effect.timeoutOption(PeerMcpClient.PEER_READ_TIMEOUT),
            Effect.map((answer) =>
              Option.isNone(answer)
                ? { environmentId, reason: "It did not answer in time." }
                : Option.isNone(answer.value)
                  ? { environmentId, reason: "It does not offer the scheduled-task claim tool." }
                  : { environmentId, ...answer.value.value },
            ),
            Effect.catch((error) => Effect.succeed({ environmentId, reason: error.message })),
          );
      });
      const answers = yield* Effect.forEach(input.peers, askOne, { concurrency: "unbounded" });
      return {
        answered: answers.flatMap((answer) => ("holder" in answer ? [answer] : [])),
        unchecked: answers.flatMap((answer) => ("reason" in answer ? [answer] : [])),
      };
    },
  );

  // A machine before witnesses counts its own quorum, so with a witness both sides of a split
  // could each hold an occurrence.
  const unconfirmedWitnessSupport: SharedTaskPeerCheck["Service"]["unconfirmedWitnessSupport"] =
    Effect.fn("SharedTaskPeerCheck.unconfirmedWitnessSupport")(function* (input) {
      const confirms = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
        if ((yield* linkProblem(environmentId)) !== null) return false;
        const attempt = Effect.fnUntraced(function* () {
          const outcome = yield* listPeerTasks(environmentId, input.taskId);
          if (outcome._tag === "Failure") {
            return {
              _tag: "CallFailed" as const,
              failure: outcome.failure,
              serverVersion: outcome.serverVersion,
            };
          }
          const listed = decodePeerTaskList(outcome.value);
          if (Option.isNone(listed)) {
            return { _tag: "InvalidList" as const, serverVersion: outcome.serverVersion };
          }
          const claimProtocol =
            typeof listed.value.claimProtocol === "number" ? listed.value.claimProtocol : null;
          return {
            _tag: "Decoded" as const,
            claimProtocol,
            serverVersion: outcome.serverVersion,
          };
        });
        const read = yield* withUnreadableRetry(
          attempt(),
          (result) =>
            result._tag === "InvalidList" ||
            (result._tag === "CallFailed" && isRetryableUnreadableFailure(result.failure)),
        );
        if (Option.isNone(read)) return false;
        const result = read.value;
        if (result._tag === "Decoded") {
          yield* rememberClaimProtocol(environmentId, result.serverVersion, result.claimProtocol);
          return result.claimProtocol !== null && result.claimProtocol >= WITNESS_CLAIM_PROTOCOL;
        }
        if (result._tag === "CallFailed" && !isPeerDecodeFailure(result.failure)) return false;
        const version = normalizeServerVersion(result.serverVersion);
        const cached = yield* cachedClaimProtocol(environmentId, version);
        if (cached !== undefined) return cached !== null && cached >= WITNESS_CLAIM_PROTOCOL;
        return (
          version !== undefined &&
          peerVersionOrder(version) === 0 &&
          SCHEDULED_TASK_CLAIM_PROTOCOL >= WITNESS_CLAIM_PROTOCOL
        );
      });
      const confirmed = yield* Effect.forEach(input.peers, confirms, {
        concurrency: "unbounded",
      });
      return input.peers.filter((_, index) => !confirmed[index]);
    });

  return SharedTaskPeerCheck.of({
    linkedEnvironmentIds,
    linkStatus,
    check,
    claim,
    unconfirmedWitnessSupport,
  });
});

export const layer = Layer.effect(SharedTaskPeerCheck, make);
