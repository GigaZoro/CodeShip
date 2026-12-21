import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  IncidentFixEntryPoint,
  IncidentFixOutcome,
  IncidentFixPlatform,
  IncidentFixRequest,
  IncidentOccurrence,
  MonitoringFindingCode,
} from "@t3tools/contracts/monitoring";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { strictAncestorStatus } from "../git/supersededHead.ts";
import { makeKeyedGate } from "../keyedGate.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Project from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const RECENT_MS = 24 * 60 * 60 * 1000;
const MAX_FAILURES_PER_HEAD = 2;
const REVERT_WAIT_MS = 45 * 60 * 1000;
const MAX_REVERTS_PER_DAY = 2;
const DEFAULT_REMOTE = "origin";

const DEFINITIVE_OUTCOME_REFUSALS = new Set<IncidentFixError["reason"]>([
  "main-unchanged",
  "worker-stopped",
]);

const RETRYABLE_VERIFICATION_ERRORS = new Set<IncidentFixError["reason"]>([
  "fetch-failed",
  "no-default-branch",
  "unavailable",
]);

const outcomeWorkerRetrySchedule = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

export class IncidentFixError extends Schema.TaggedError<IncidentFixError>()("IncidentFixError", {
  reason: Schema.Literals([
    "ineligible",
    "wrong-environment",
    "wrong-platform",
    "wrong-project",
    "blocked",
    "ambiguous",
    "unavailable",
    "no-default-branch",
    "resolved",
    "retire-failed",
    "fetch-failed",
    "outcome-access",
    "stale-callback",
    "main-unchanged",
    "outcome-recorded",
    "unknown-project",
    "worker-stopped",
    "revert-not-allowed",
    "revert-cap-reached",
  ]),
  owner: Schema.optionalKey(Schema.String),
  requiredPlatform: Schema.optionalKey(Schema.String),
  hostPlatform: Schema.optionalKey(Schema.String),
  matchingPeer: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  recordedOutcome: Schema.optionalKey(Schema.Literals(["fixed", "failed", "abandoned"])),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "ineligible":
        return "An incident fix needs a code disposition and a recent occurrence or a reproducing drill.";
      case "wrong-environment":
        return this.owner === undefined
          ? "Start this fix in the incident's owning environment."
          : `Start this fix in the incident's owning environment (${this.owner}).`;
      case "wrong-platform":
        if (this.detail !== undefined) return this.detail;
        if (this.matchingPeer !== undefined) {
          return `This incident requires a ${this.requiredPlatform ?? "matching"} worker; route it to ${this.matchingPeer} instead of ${this.hostPlatform ?? "this host"}.`;
        }
        return `This incident requires a ${this.requiredPlatform ?? "matching"} worker and cannot run on ${this.hostPlatform ?? "this host"} without a confirmed matching peer.`;
      case "wrong-project":
        return "This incident already has a claim in a different project.";
      case "blocked":
        return "Blocked-Needs-Human: two incident fix attempts failed on this main commit.";
      case "ambiguous":
        return "These chats cover more than one incident. Open a chat for the incident you want to fix.";
      case "no-default-branch":
        return "Set the project’s origin remote and its default branch before starting an incident fix.";
      case "resolved":
        return "The worker reported this incident fixed. A later occurrence can start a new attempt.";
      case "retire-failed":
        return "The previous incident worker could not be retired. Finish its active or queued work before retrying.";
      case "fetch-failed":
        return "Could not fetch the default branch from origin. Check access to origin and try again.";
      case "outcome-access":
        return "Only the incident worker or the chat that launched it can report this outcome.";
      case "stale-callback":
        return (
          this.detail ??
          "This callback is stale: its thread or fencing revision no longer owns the active incident attempt."
        );
      case "main-unchanged":
        return "The fetched default branch on origin must advance to a descendant of the attempt’s starting commit. Report again after the fix lands.";
      case "outcome-recorded":
        return `This attempt already ended as ${this.recordedOutcome}.`;
      case "unknown-project":
        return "Choose a registered project for this incident.";
      case "worker-stopped":
        return "Report a worker stopped by a limit or interruption as abandoned.";
      case "revert-not-allowed":
        return (
          this.detail ??
          "Whole-commit revert requires a culprit proven on the same platform, 45 minutes of continued landing refusal after the verdict, and no fix queued."
        );
      case "revert-cap-reached":
        return "Daily whole-commit revert cap (2 per day) has been reached. Queue a normal fix instead.";
      case "unavailable":
        return "Could not resolve the incident fix claim.";
    }
  }
}

export interface IncidentFixAuthorizedRevert {
  readonly culpritSha: string;
  readonly platform: IncidentFixPlatform;
}

export interface IncidentFixClaim {
  readonly incidentId: number;
  readonly ordinal: number;
  readonly fencingRevision: number;
  readonly entryPoint: IncidentFixEntryPoint;
  readonly mainSha: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly firstMessageId: MessageId;
  readonly revertAuthorized?: IncidentFixAuthorizedRevert | undefined;
  readonly thread: OrchestrationV2ThreadShell | null;
  /** The open worker's current run, when one already exists. */
  readonly run: OrchestrationV2Run | null;
}

export interface IncidentClaimHistoryEntry {
  readonly id: number;
  readonly incidentId: number;
  readonly attemptOrdinal: number | null;
  readonly claimRevision: number;
  readonly eventType: string;
  readonly entryPoint: string | null;
  readonly ownerEnvironmentId: string | null;
  readonly launchThreadId: string | null;
  readonly detail: string | null;
  readonly recordedAt: string;
}

export interface IncidentStateSnapshot {
  readonly incidentId: number;
  readonly projectId: ProjectId;
  readonly ownerEnvironmentId: EnvironmentId;
  readonly ownerLabel: string | null;
  readonly disposition: "code" | "tracking";
  readonly reproduced: boolean;
  readonly claimRevision: number;
  readonly requiredPlatform: IncidentFixPlatform | null;
  readonly pendingOwner: {
    readonly reason: string;
    readonly updatedAt: string;
  } | null;
  readonly lastSeenAt: string;
  readonly latestAttempt: {
    readonly ordinal: number;
    readonly claimRevision: number;
    readonly entryPoint: IncidentFixEntryPoint;
    readonly launchCommandId: CommandId;
    readonly launchThreadId: ThreadId;
    readonly launchMessageId: MessageId;
    readonly mainSha: string;
    readonly requiredPlatform: IncidentFixPlatform | null;
    readonly outcome: "open" | "fixed" | "failed" | "abandoned";
    readonly revertCulpritSha: string | null;
    readonly startedAt: string;
    readonly finishedAt: string | null;
  } | null;
  readonly history: ReadonlyArray<IncidentClaimHistoryEntry>;
}

const incidentOutcomeInstructions =
  "Before you finish this incident fix, call t3_incident_fix_outcome with this incidentId, your own threadId, your fencingRevision, and the outcome (fixed after landing on origin’s default branch, failed if the fix did not work, or abandoned if you stopped early). The server checks the outcome after your run ends.";

export const incidentWorkerInstructions = (claim: IncidentFixClaim): string => {
  const lines = [
    `Incident claim: incidentId=${claim.incidentId}, attempt=${claim.ordinal}, fencingRevision=${claim.fencingRevision}, threadId=${claim.threadId}.`,
    incidentOutcomeInstructions,
  ];
  if (claim.revertAuthorized !== undefined) {
    lines.push(
      `Authorized whole-commit revert: culprit ${claim.revertAuthorized.culpritSha} was proven on ${claim.revertAuthorized.platform}, landing remained refused for at least 45 minutes after the verdict, and no fix is queued. You may revert ${claim.revertAuthorized.culpritSha} as a whole commit through land-main's approval path (never bypass or disable gates).`,
    );
  }
  return lines.join("\n");
};

export interface IncidentEvidenceMatch {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly incidentFix: IncidentFixRequest;
}

export class IncidentFixes extends Context.Service<
  IncidentFixes,
  {
    /** Records one incident occurrence from an observed receipt without starting any worker. */
    readonly recordOccurrence: (input: IncidentOccurrence) => Effect.Effect<void, IncidentFixError>;
    /** Recorded incidents linked to these evidence chats for one weak point (at most two per chat). */
    readonly fromEvidence: (
      threadIds: ReadonlyArray<ThreadId>,
      code: MonitoringFindingCode,
    ) => Effect.Effect<ReadonlyArray<IncidentEvidenceMatch>, IncidentFixError>;
    /** Reports the outcome of an open worker; waits until its run ends, then verifies and retires it. */
    readonly reportOutcome: (
      input: IncidentFixOutcome,
      callerId: ThreadId | undefined,
    ) => Effect.Effect<
      { readonly pending: boolean; readonly previousRefusal?: string },
      IncidentFixError
    >;
    /** Finishes pending worker outcomes after startup and as worker runs end. */
    readonly runOutcomeWorker: Effect.Effect<void, never, EventSink.EventSinkV2>;
    /**
     * Serializes incident claims and hands `use` either the existing open worker's persisted launch
     * identity or a newly minted fencing revision and launch identity.
     */
    readonly withClaim: <A, E, R>(
      input: IncidentFixRequest,
      projectId: ProjectId,
      use: (claim: IncidentFixClaim) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | IncidentFixError, R>;
    /** Reads durable incident metadata, visible pending owner, latest attempt, and claim history. */
    readonly getIncidentState: (
      incidentId: number,
    ) => Effect.Effect<IncidentStateSnapshot | null, IncidentFixError>;
  }
>()("t3/monitoring/IncidentFixes") {}

interface IncidentRow {
  readonly incident_id: number;
  readonly project_id: string;
  readonly owner_environment_id: string;
  readonly owner_label: string | null;
  readonly disposition: "code" | "tracking";
  readonly reproduced: number;
  readonly claim_revision: number;
  readonly required_platform: IncidentFixPlatform | null;
  readonly pending_owner_reason: string | null;
  readonly pending_owner_updated_at: string | null;
  readonly last_seen_at: string;
}

interface Attempt {
  readonly incident_id: number;
  readonly ordinal: number;
  readonly claim_revision: number;
  readonly project_id: string;
  readonly owner_environment_id: string;
  readonly entry_point: IncidentFixEntryPoint;
  readonly launch_command_id: string;
  readonly launch_thread_id: string;
  readonly launch_message_id: string;
  readonly main_sha: string;
  readonly required_platform: IncidentFixPlatform | null;
  readonly outcome: "open" | "fixed" | "failed" | "abandoned";
  readonly retire_outcome: IncidentFixOutcome["outcome"] | null;
  readonly retire_command_id: string | null;
  readonly pending_outcome: IncidentFixOutcome["outcome"] | null;
  readonly outcome_refusal: IncidentFixError["reason"] | null;
  readonly revert_culprit_sha: string | null;
  readonly started_at: string;
  readonly worker_completed_at: string | null;
  readonly finished_at: string | null;
}

interface ClaimHistoryRow {
  readonly id: number;
  readonly incident_id: number;
  readonly attempt_ordinal: number | null;
  readonly claim_revision: number;
  readonly event_type: string;
  readonly entry_point: string | null;
  readonly owner_environment_id: string | null;
  readonly launch_thread_id: string | null;
  readonly detail: string | null;
  readonly recorded_at: string;
}

const attemptIds = (incidentId: number, ordinal: number) => {
  const id = `incident-fix:${incidentId}:${ordinal}`;
  return {
    commandId: CommandId.make(id),
    threadId: ThreadId.make(id),
    firstMessageId: MessageId.make(`incident-fix-message:${incidentId}:${ordinal}`),
  };
};

const isAwaitingPendingVerification = (
  attempt: Pick<Attempt, "pending_outcome" | "outcome_refusal">,
): boolean => attempt.pending_outcome !== null && attempt.outcome_refusal === null;

const effectiveWorkerCompletedAt = (runs: ReadonlyArray<OrchestrationV2Run>): string | null => {
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (run.completedAt == null) continue;
    const ms = DateTime.toEpochMillis(run.completedAt);
    if (ms > latestMs) latestMs = ms;
  }
  return Number.isFinite(latestMs) ? DateTime.formatIso(DateTime.makeUnsafe(latestMs)) : null;
};

const recurrenceBoundaryMs = (attempt: {
  readonly worker_completed_at: string | null;
  readonly finished_at: string | null;
}): number => Date.parse(attempt.worker_completed_at ?? attempt.finished_at ?? "");

const persistedAttemptIds = (attempt: Attempt) => ({
  commandId: CommandId.make(attempt.launch_command_id),
  threadId: ThreadId.make(attempt.launch_thread_id),
  firstMessageId: MessageId.make(attempt.launch_message_id),
});

const unavailable = (cause?: unknown) => new IncidentFixError({ reason: "unavailable", cause });

const claimEvidence = (input: IncidentFixRequest, stored: IncidentRow | undefined, now: number) => {
  // A direct launch can report a newer occurrence than the one that created the claim.
  const reported = Date.parse(input.lastSeenAt ?? "");
  const recorded = Date.parse(stored?.last_seen_at ?? "");
  const seen = reported <= now && !(recorded >= reported) ? reported : recorded;
  const reproduced = stored === undefined ? input.reproduced === true : stored.reproduced === 1;
  const eligible =
    input.disposition === "code" &&
    stored?.disposition !== "tracking" &&
    (reproduced || (seen <= now && now - seen <= RECENT_MS));
  return { eligible, seen, reproduced };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* Project.ProjectService;
  const git = yield* Git.GitVcsDriver;
  const vcs = yield* VcsProcess.VcsProcess;
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const gate = makeKeyedGate();
  // Serializes daily whole-commit revert cap enforcement across different incidents.
  const revertGate = yield* Semaphore.make(1);

  const nowIso = Effect.gen(function* () {
    return DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  });

  const localHostPlatform = Effect.gen(function* () {
    const descriptor = yield* environment.getDescriptor.pipe(Effect.orElseSucceed(() => undefined));
    if (descriptor !== undefined) return descriptor.platform.os;
    switch (yield* HostProcess.Platform) {
      case "darwin":
        return "darwin" as const;
      case "linux":
        return "linux" as const;
      case "win32":
        return "windows" as const;
      default:
        return "unknown" as const;
    }
  });

  const appendHistory = Effect.fn("IncidentFixes.appendHistory")(function* (entry: {
    readonly incidentId: number;
    readonly attemptOrdinal: number | null;
    readonly claimRevision: number;
    readonly eventType: string;
    readonly entryPoint?: string | null;
    readonly ownerEnvironmentId?: string | null;
    readonly launchThreadId?: string | null;
    readonly detail?: string | null;
    readonly recordedAt?: string;
  }) {
    const recordedAt = entry.recordedAt ?? (yield* nowIso);
    yield* sql`
      INSERT INTO incident_claim_history (
        incident_id,
        attempt_ordinal,
        claim_revision,
        event_type,
        entry_point,
        owner_environment_id,
        launch_thread_id,
        detail,
        recorded_at
      )
      VALUES (
        ${entry.incidentId},
        ${entry.attemptOrdinal},
        ${entry.claimRevision},
        ${entry.eventType},
        ${entry.entryPoint ?? null},
        ${entry.ownerEnvironmentId ?? null},
        ${entry.launchThreadId ?? null},
        ${entry.detail ?? null},
        ${recordedAt}
      )
    `.pipe(Effect.mapError(unavailable));
  });

  const recordPendingOwner = Effect.fn("IncidentFixes.recordPendingOwner")(function* (entry: {
    readonly incidentId: number;
    readonly attemptOrdinal: number | null;
    readonly claimRevision: number;
    readonly eventType: string;
    readonly entryPoint?: string | null;
    readonly ownerEnvironmentId: string;
    readonly launchThreadId?: string | null;
    readonly reason: string;
  }) {
    const recordedAt = yield* nowIso;
    yield* sql`
      UPDATE monitoring_incidents
      SET pending_owner_reason = ${entry.reason},
          pending_owner_updated_at = ${recordedAt}
      WHERE incident_id = ${entry.incidentId} AND claim_revision = ${entry.claimRevision}
    `.pipe(Effect.mapError(unavailable));
    yield* appendHistory({
      incidentId: entry.incidentId,
      attemptOrdinal: entry.attemptOrdinal,
      claimRevision: entry.claimRevision,
      eventType: entry.eventType,
      entryPoint: entry.entryPoint ?? null,
      ownerEnvironmentId: entry.ownerEnvironmentId,
      launchThreadId: entry.launchThreadId ?? null,
      detail: entry.reason,
      recordedAt,
    });
  });

  const wrongEnvironment = Effect.fn("IncidentFixes.wrongEnvironment")(function* (
    incidentId: number,
    ownerId: EnvironmentId,
  ) {
    const [stored] = yield* sql<{ readonly owner_label: string | null }>`
      SELECT owner_label FROM monitoring_incidents WHERE incident_id = ${incidentId}
    `.pipe(Effect.orElseSucceed(() => []));
    const linked = Option.isNone(peerLinks)
      ? undefined
      : (yield* peerLinks.value.list.pipe(Effect.orElseSucceed(() => []))).find(
          (link) => link.environmentId === ownerId,
        )?.label;
    return new IncidentFixError({
      reason: "wrong-environment",
      owner: linked ?? stored?.owner_label ?? ownerId,
    });
  });

  const findMatchingPlatformPeer = Effect.fn("IncidentFixes.findMatchingPlatformPeer")(function* (
    requiredPlatform: IncidentFixPlatform,
  ) {
    if (Option.isNone(peerLinks)) return undefined;
    const links = yield* peerLinks.value.list.pipe(Effect.orElseSucceed(() => []));
    const matching = links.find(
      (link) => link.status === "reachable" && link.platform?.os === requiredPlatform,
    );
    return matching === undefined ? undefined : `${matching.label} (${matching.environmentId})`;
  });

  // A stale tracking ref would let work already on the remote count as a fix.
  const defaultHead = Effect.fn("IncidentFixes.defaultHead")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return yield* new IncidentFixError({ reason: "unknown-project" });
    const cwd = project.value.workspaceRoot;
    const branch = yield* git
      .resolveDefaultBranchName(cwd, DEFAULT_REMOTE)
      .pipe(Effect.mapError(unavailable));
    if (branch === null) return yield* new IncidentFixError({ reason: "no-default-branch" });
    yield* git
      .fetchRemoteTrackingBranch({ cwd, remoteName: DEFAULT_REMOTE, remoteBranch: branch })
      .pipe(Effect.mapError((cause) => new IncidentFixError({ reason: "fetch-failed", cause })));
    const { commitSha } = yield* git
      .resolveCommit({ cwd, revision: `refs/remotes/${DEFAULT_REMOTE}/${branch}` })
      .pipe(Effect.mapError(unavailable));
    return { cwd, commitSha };
  });

  const recordOccurrence = Effect.fn("IncidentFixes.recordOccurrence")(function* (
    input: IncidentOccurrence,
  ) {
    const { incidentFix, projectId, receiptId, threadId, code } = input;
    const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return yield* new IncidentFixError({ reason: "unknown-project" });
    const observed = Date.parse(input.observedAt);
    if (!Number.isFinite(observed) || observed > (yield* Clock.currentTimeMillis)) {
      return yield* new IncidentFixError({ reason: "ineligible" });
    }
    const observedAt = DateTime.formatIso(DateTime.makeUnsafe(observed));
    const { incidentId, disposition } = incidentFix;
    const reproduced = Number(incidentFix.reproduced === true);
    const requiredPlatform = incidentFix.platform ?? null;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO monitoring_incidents (
              incident_id,
              project_id,
              owner_environment_id,
              owner_label,
              disposition,
              reproduced,
              claim_revision,
              required_platform,
              last_seen_at
            )
            VALUES (
              ${incidentId},
              ${projectId},
              ${incidentFix.environmentId},
              ${input.ownerLabel ?? null},
              ${disposition},
              ${reproduced},
              0,
              ${requiredPlatform},
              ${observedAt}
            )
            ON CONFLICT (incident_id) DO NOTHING
          `;
          const [stored] = yield* sql<IncidentRow>`
            SELECT * FROM monitoring_incidents WHERE incident_id = ${incidentId}
          `;
          if (stored?.owner_environment_id !== incidentFix.environmentId) {
            const owner = EnvironmentId.make(
              stored?.owner_environment_id ?? incidentFix.environmentId,
            );
            return yield* yield* wrongEnvironment(incidentId, owner);
          }
          if (stored.project_id !== projectId) {
            const [open] = yield* sql`
              SELECT 1 FROM incident_fix_attempts WHERE incident_id = ${incidentId} AND outcome = 'open' LIMIT 1
            `;
            if (open !== undefined) return yield* new IncidentFixError({ reason: "wrong-project" });
            yield* sql`UPDATE monitoring_incidents SET project_id = ${projectId} WHERE incident_id = ${incidentId}`;
          }
          if (
            requiredPlatform !== null &&
            stored.required_platform !== null &&
            stored.required_platform !== requiredPlatform
          ) {
            const [open] = yield* sql`
              SELECT 1 FROM incident_fix_attempts WHERE incident_id = ${incidentId} AND outcome = 'open' LIMIT 1
            `;
            if (open !== undefined) {
              return yield* new IncidentFixError({
                reason: "wrong-platform",
                requiredPlatform: stored.required_platform,
                hostPlatform: requiredPlatform,
              });
            }
          }
          const inserted = yield* sql`
            INSERT INTO monitoring_incident_occurrences (incident_id, receipt_id, thread_id, finding_code)
            VALUES (${incidentId}, ${receiptId}, ${threadId}, ${code})
            ON CONFLICT (incident_id, receipt_id) DO NOTHING
            RETURNING receipt_id
          `;
          if (inserted.length === 0) return;
          yield* sql`
            UPDATE monitoring_incidents
            SET disposition = ${disposition},
                reproduced = ${reproduced},
                last_seen_at = ${observedAt},
                owner_label = COALESCE(${input.ownerLabel ?? null}, owner_label),
                required_platform = COALESCE(${requiredPlatform}, required_platform)
            WHERE incident_id = ${incidentId} AND last_seen_at <= ${observedAt}
          `;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "IncidentFixError" ? error : unavailable(error),
        ),
      );
  });

  const fromEvidence: IncidentFixes["Service"]["fromEvidence"] = Effect.fn(
    "IncidentFixes.fromEvidence",
  )(function* (threadIds, code) {
    if (threadIds.length === 0) return [];
    const rows = yield* sql<IncidentRow & { readonly thread_id: string }>`
      WITH matches AS (
        SELECT DISTINCT thread_id, incident_id
        FROM monitoring_incident_occurrences
        WHERE thread_id IN ${sql.in(threadIds)} AND finding_code = ${code}
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY incident_id) AS rank
        FROM matches
      )
      SELECT ranked.thread_id, incident.*
      FROM ranked JOIN monitoring_incidents AS incident USING (incident_id)
      WHERE ranked.rank <= 2
    `.pipe(Effect.mapError(unavailable));
    return rows.map((incident) => ({
      threadId: ThreadId.make(incident.thread_id),
      projectId: ProjectId.make(incident.project_id),
      incidentFix: {
        incidentId: incident.incident_id,
        environmentId: EnvironmentId.make(incident.owner_environment_id),
        disposition: incident.disposition,
        lastSeenAt: incident.last_seen_at,
        reproduced: incident.reproduced === 1,
        ...(incident.required_platform === null ? {} : { platform: incident.required_platform }),
      },
    }));
  });

  const acceptedArchiveTime = Effect.fn("IncidentFixes.acceptedArchiveTime")(function* (
    commandId: string,
  ) {
    const [receipt] = yield* sql<{ readonly accepted_at: string }>`
      SELECT accepted_at FROM orchestration_command_receipts
      WHERE command_id = ${commandId} AND status = 'accepted'
    `.pipe(Effect.mapError(unavailable));
    return receipt?.accepted_at;
  });

  const finishAttempt = Effect.fn("IncidentFixes.finishAttempt")(function* (
    incidentId: number,
    attempt: Attempt,
    outcome: IncidentFixOutcome["outcome"],
    finishedAt: string,
    workerCompletedAt?: string | null,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const updated = yield* sql<{ readonly ordinal: number }>`
            UPDATE incident_fix_attempts
            SET outcome = ${outcome},
                finished_at = ${finishedAt},
                worker_completed_at = COALESCE(${workerCompletedAt ?? null}, worker_completed_at),
                retire_outcome = NULL,
                retire_command_id = NULL,
                pending_outcome = NULL,
                outcome_refusal = NULL
            WHERE incident_id = ${incidentId}
              AND ordinal = ${attempt.ordinal}
              AND claim_revision = ${attempt.claim_revision}
              AND outcome = 'open'
            RETURNING ordinal
          `;
          if (updated.length === 0) return false;
          yield* appendHistory({
            incidentId,
            attemptOrdinal: attempt.ordinal,
            claimRevision: attempt.claim_revision,
            eventType: "retire_completed",
            entryPoint: attempt.entry_point,
            ownerEnvironmentId: attempt.owner_environment_id,
            launchThreadId: attempt.launch_thread_id,
            detail: `Attempt ended as ${outcome}.`,
            recordedAt: finishedAt,
          });
          if (outcome === "failed") {
            const failures = yield* sql`
              SELECT 1 FROM incident_fix_attempts
              WHERE incident_id = ${incidentId} AND main_sha = ${attempt.main_sha} AND outcome = 'failed'
              LIMIT ${MAX_FAILURES_PER_HEAD}
            `;
            if (failures.length >= MAX_FAILURES_PER_HEAD) {
              yield* recordPendingOwner({
                incidentId,
                attemptOrdinal: attempt.ordinal,
                claimRevision: attempt.claim_revision,
                eventType: "blocked",
                entryPoint: attempt.entry_point,
                ownerEnvironmentId: attempt.owner_environment_id,
                launchThreadId: attempt.launch_thread_id,
                reason: new IncidentFixError({ reason: "blocked" }).message,
              });
            }
          }
          return true;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "IncidentFixError" ? error : unavailable(error),
        ),
      );
  });

  const finish = Effect.fn("IncidentFixes.finish")(function* (
    incidentId: number,
    attempt: Attempt,
    thread: OrchestrationV2ThreadShell | null,
    outcome: IncidentFixOutcome["outcome"],
    workerCompletedAt?: string | null,
  ) {
    const currentEnvironmentId = yield* environment.getEnvironmentId;
    if (attempt.owner_environment_id !== currentEnvironmentId) {
      return yield* yield* wrongEnvironment(
        incidentId,
        EnvironmentId.make(attempt.owner_environment_id),
      );
    }
    const ids = persistedAttemptIds(attempt);
    let acceptedAt;
    if (thread !== null && thread.deletedAt === null) {
      const commandId = CommandId.make(`${ids.commandId}:retire:${yield* Random.nextInt}`);
      const marked = yield* sql<{ readonly ordinal: number }>`
        UPDATE incident_fix_attempts
        SET retire_outcome = ${outcome},
            retire_command_id = ${commandId},
            worker_completed_at = COALESCE(${workerCompletedAt ?? null}, worker_completed_at)
        WHERE incident_id = ${incidentId}
          AND ordinal = ${attempt.ordinal}
          AND claim_revision = ${attempt.claim_revision}
          AND outcome = 'open'
        RETURNING ordinal
      `.pipe(Effect.mapError(unavailable));
      if (marked.length === 0) {
        return yield* new IncidentFixError({ reason: "stale-callback" });
      }
      yield* appendHistory({
        incidentId,
        attemptOrdinal: attempt.ordinal,
        claimRevision: attempt.claim_revision,
        eventType: "retire_started",
        entryPoint: attempt.entry_point,
        ownerEnvironmentId: attempt.owner_environment_id,
        launchThreadId: attempt.launch_thread_id,
        detail: `Retiring worker as ${outcome}.`,
      });
      // The archive receipt distinguishes an interrupted successful retirement from a refused one.
      yield* threads
        .dispatch({
          type: "thread.archive",
          threadId: ids.threadId,
          commandId,
          onlyIfNoQueuedMessage: true,
          expectedLatestRunId: thread.latestRunId ?? thread.activeRunId,
          retireIncidentFix: true,
        })
        .pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              yield* sql`
                UPDATE incident_fix_attempts SET retire_outcome = NULL, retire_command_id = NULL
                WHERE incident_id = ${incidentId}
                  AND ordinal = ${attempt.ordinal}
                  AND claim_revision = ${attempt.claim_revision}
                  AND retire_command_id = ${commandId}
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_command_receipts
                    WHERE command_id = ${commandId} AND status = 'accepted'
                  )
              `;
              yield* appendHistory({
                incidentId,
                attemptOrdinal: attempt.ordinal,
                claimRevision: attempt.claim_revision,
                eventType: "retire_failed",
                entryPoint: attempt.entry_point,
                ownerEnvironmentId: attempt.owner_environment_id,
                launchThreadId: attempt.launch_thread_id,
                detail: `Retirement refused for outcome ${outcome}.`,
              });
            }).pipe(Effect.ignore),
          ),
          Effect.mapError((cause) => new IncidentFixError({ reason: "retire-failed", cause })),
        );
      acceptedAt = yield* acceptedArchiveTime(commandId);
    }
    yield* finishAttempt(
      incidentId,
      attempt,
      outcome,
      acceptedAt ?? (yield* nowIso),
      workerCompletedAt,
    );
  });

  const latestAttempt = Effect.fn("IncidentFixes.latestAttempt")(function* (incidentId: number) {
    const [latest] = yield* sql<Attempt>`
      SELECT * FROM incident_fix_attempts
      WHERE incident_id = ${incidentId} ORDER BY ordinal DESC LIMIT 1
    `.pipe(Effect.mapError(unavailable));
    return latest;
  });

  const recoverRetirement = Effect.fn("IncidentFixes.recoverRetirement")(function* (
    incidentId: number,
    attempt: Attempt,
  ) {
    if (attempt.retire_command_id === null || attempt.retire_outcome === null) return undefined;
    const finishedAt = yield* acceptedArchiveTime(attempt.retire_command_id);
    if (finishedAt === undefined) return undefined;
    const outcome = attempt.retire_outcome;
    yield* finishAttempt(incidentId, attempt, outcome, finishedAt, attempt.worker_completed_at);
    return { outcome, finishedAt, workerCompletedAt: attempt.worker_completed_at };
  });

  const verifyOutcome = Effect.fn("IncidentFixes.verifyOutcome")(function* (
    attempt: Attempt,
    outcome: IncidentFixOutcome["outcome"],
    thread: OrchestrationV2ThreadShell,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    if (outcome === "fixed") {
      const { commitSha, cwd } = yield* defaultHead(ProjectId.make(attempt.project_id));
      const ancestry = yield* strictAncestorStatus(
        (args) =>
          vcs
            .run({
              operation: "IncidentFixes.verifyDefaultBranch",
              command: "git",
              cwd,
              args,
              allowNonZeroExit: true,
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Could not verify incident fix branch progress", { cause }),
              ),
              Effect.orElseSucceed(() => null),
            ),
        attempt.main_sha,
        commitSha,
      );
      if (ancestry === "error") return yield* new IncidentFixError({ reason: "unavailable" });
      if (ancestry === "not-ancestor")
        return yield* new IncidentFixError({ reason: "main-unchanged" });
    }
    if (outcome === "failed") {
      const runId = thread.activeRunId ?? thread.latestRunId;
      const run = runs.find((candidate) => candidate.id === runId);
      if (
        thread.lastErrorClass === "usage_limit" ||
        run?.status === "interrupted" ||
        run?.status === "cancelled"
      ) {
        return yield* new IncidentFixError({ reason: "worker-stopped" });
      }
    }
  });

  const requireWorkerProject = Effect.fn("IncidentFixes.requireWorkerProject")(function* (
    attempt: Attempt,
    thread: OrchestrationV2ThreadShell,
  ) {
    if (thread.projectId !== attempt.project_id) {
      return yield* new IncidentFixError({ reason: "wrong-project" });
    }
    const project = yield* projects
      .getById(ProjectId.make(attempt.project_id))
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) {
      yield* recordPendingOwner({
        incidentId: attempt.incident_id,
        attemptOrdinal: attempt.ordinal,
        claimRevision: attempt.claim_revision,
        eventType: "pending_owner",
        entryPoint: attempt.entry_point,
        ownerEnvironmentId: attempt.owner_environment_id,
        launchThreadId: attempt.launch_thread_id,
        reason: new IncidentFixError({ reason: "unknown-project" }).message,
      });
      return yield* new IncidentFixError({ reason: "unknown-project" });
    }
  });

  const applyPendingOutcome = Effect.fn("IncidentFixes.applyPendingOutcome")(function* (
    incidentId: number,
    attempt: Attempt,
    thread: OrchestrationV2ThreadShell,
    outcome: IncidentFixOutcome["outcome"],
  ) {
    const { runs } = yield* threads
      .getThreadRecords(thread.id, ["runs"], { turnItemTypes: [] })
      .pipe(Effect.mapError(unavailable));
    if (runs.some((run) => !isOrchestrationV2TerminalRunStatus(run.status))) {
      return { kind: "running" as const };
    }
    const verified = yield* verifyOutcome(attempt, outcome, thread, runs).pipe(
      Effect.matchEffect({
        onFailure: Effect.fn("IncidentFixes.handleVerificationFailure")(function* (error) {
          if (DEFINITIVE_OUTCOME_REFUSALS.has(error.reason)) {
            yield* sql`
              UPDATE incident_fix_attempts SET outcome_refusal = ${error.reason}
              WHERE incident_id = ${incidentId}
                AND ordinal = ${attempt.ordinal}
                AND claim_revision = ${attempt.claim_revision}
            `.pipe(Effect.mapError(unavailable));
            yield* appendHistory({
              incidentId,
              attemptOrdinal: attempt.ordinal,
              claimRevision: attempt.claim_revision,
              eventType: "outcome_refused",
              entryPoint: attempt.entry_point,
              ownerEnvironmentId: attempt.owner_environment_id,
              launchThreadId: attempt.launch_thread_id,
              detail: error.message,
            });
            return { kind: "definitive-refusal" as const, error };
          }
          if (RETRYABLE_VERIFICATION_ERRORS.has(error.reason)) {
            yield* appendHistory({
              incidentId,
              attemptOrdinal: attempt.ordinal,
              claimRevision: attempt.claim_revision,
              eventType: "outcome_retry_pending",
              entryPoint: attempt.entry_point,
              ownerEnvironmentId: attempt.owner_environment_id,
              launchThreadId: attempt.launch_thread_id,
              detail: error.message,
            }).pipe(Effect.ignore);
            return { kind: "retryable-error" as const, error };
          }
          return yield* error;
        }),
        onSuccess: () => Effect.succeed({ kind: "verified" as const }),
      }),
    );
    if (verified.kind !== "verified") return verified;
    // Retirement and durable persistence failures propagate instead of falling back to adoption.
    yield* finish(incidentId, attempt, thread, outcome, effectiveWorkerCompletedAt(runs));
    return { kind: "applied" as const };
  });

  const applyOutcome = Effect.fn("IncidentFixes.applyOutcome")(function* (
    incidentId: number,
    attempt: Attempt,
    thread: OrchestrationV2ThreadShell,
    outcome: IncidentFixOutcome["outcome"],
  ) {
    const result = yield* applyPendingOutcome(incidentId, attempt, thread, outcome);
    if (result.kind === "running") return false;
    if (result.kind === "applied") return true;
    return yield* result.error;
  });

  const reportOutcome: IncidentFixes["Service"]["reportOutcome"] = Effect.fn(
    "IncidentFixes.reportOutcome",
  )(function* ({ incidentId, threadId, outcome, fencingRevision }, callerId) {
    return yield* gate(
      String(incidentId),
      Effect.gen(function* () {
        const currentEnvironmentId = yield* environment.getEnvironmentId;
        const latest = yield* latestAttempt(incidentId);
        if (latest === undefined) {
          return yield* new IncidentFixError({ reason: "unavailable" });
        }
        if (latest.owner_environment_id !== currentEnvironmentId) {
          yield* appendHistory({
            incidentId,
            attemptOrdinal: latest.ordinal,
            claimRevision: latest.claim_revision,
            eventType: "stale_rejected",
            ownerEnvironmentId: latest.owner_environment_id,
            launchThreadId: threadId,
            detail: `Rejected outcome from non-owning environment ${currentEnvironmentId}.`,
          });
          return yield* yield* wrongEnvironment(
            incidentId,
            EnvironmentId.make(latest.owner_environment_id),
          );
        }
        if (
          latest.launch_thread_id !== threadId ||
          (fencingRevision !== undefined && latest.claim_revision !== fencingRevision)
        ) {
          yield* appendHistory({
            incidentId,
            attemptOrdinal: latest.ordinal,
            claimRevision: latest.claim_revision,
            eventType: "stale_rejected",
            entryPoint: latest.entry_point,
            ownerEnvironmentId: latest.owner_environment_id,
            launchThreadId: threadId,
            detail: `Rejected stale outcome callback (thread=${threadId}, revision=${fencingRevision ?? "unspecified"}, activeThread=${latest.launch_thread_id}, activeRevision=${latest.claim_revision}).`,
          });
          return yield* new IncidentFixError({ reason: "stale-callback" });
        }
        const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        if (thread === null) return yield* new IncidentFixError({ reason: "unavailable" });
        if (
          callerId === undefined ||
          (callerId !== threadId && callerId !== thread.launchedFrom?.threadId)
        ) {
          return yield* new IncidentFixError({ reason: "outcome-access" });
        }
        yield* requireWorkerProject(latest, thread);
        const retired =
          latest.outcome === "open" ? yield* recoverRetirement(incidentId, latest) : undefined;
        const recorded = retired?.outcome ?? latest.outcome;
        if (recorded === outcome) return { pending: false };
        if (recorded !== "open")
          return yield* new IncidentFixError({
            reason: "outcome-recorded",
            recordedOutcome: recorded,
          });

        const updated = yield* sql<{ readonly ordinal: number }>`
          UPDATE incident_fix_attempts SET pending_outcome = ${outcome}, outcome_refusal = NULL
          WHERE incident_id = ${incidentId}
            AND ordinal = ${latest.ordinal}
            AND claim_revision = ${latest.claim_revision}
            AND outcome = 'open'
          RETURNING ordinal
        `.pipe(Effect.mapError(unavailable));
        if (updated.length === 0) {
          return yield* new IncidentFixError({ reason: "stale-callback" });
        }
        yield* appendHistory({
          incidentId,
          attemptOrdinal: latest.ordinal,
          claimRevision: latest.claim_revision,
          eventType: "outcome_pending",
          entryPoint: latest.entry_point,
          ownerEnvironmentId: latest.owner_environment_id,
          launchThreadId: latest.launch_thread_id,
          detail: `Recorded pending outcome ${outcome}.`,
        });
        const applied = yield* applyOutcome(incidentId, latest, thread, outcome);
        return {
          pending: !applied,
          ...(latest.outcome_refusal === null
            ? {}
            : {
                previousRefusal: new IncidentFixError({ reason: latest.outcome_refusal }).message,
              }),
        };
      }),
    );
  });

  const applyPending = Effect.fn("IncidentFixes.applyPending")(function* (
    incidentId: number,
    expectedThreadId?: ThreadId,
  ) {
    yield* gate(
      String(incidentId),
      Effect.gen(function* () {
        const attempt = yield* latestAttempt(incidentId);
        if (attempt?.outcome !== "open") return;
        const currentEnvironmentId = yield* environment.getEnvironmentId;
        if (attempt.owner_environment_id !== currentEnvironmentId) return;
        const { threadId } = persistedAttemptIds(attempt);
        if (expectedThreadId !== undefined && expectedThreadId !== threadId) return;
        if ((yield* recoverRetirement(incidentId, attempt)) !== undefined) return;
        if (!isAwaitingPendingVerification(attempt)) return;
        const pendingOutcome = attempt.pending_outcome;
        if (pendingOutcome === null) return;
        const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        if (thread === null) return;
        yield* requireWorkerProject(attempt, thread);
        yield* applyOutcome(incidentId, attempt, thread, pendingOutcome);
      }),
    ).pipe(
      Effect.catchTags({
        IncidentFixError: (error) =>
          Effect.logWarning("Could not apply the reported incident outcome", {
            incidentId,
            reason: error.reason,
            cause: error.cause,
          }),
      }),
    );
  });

  const runOutcomeWorker = Effect.gen(function* () {
    const events = yield* EventSink.EventSinkV2;
    // Capture the cursor before recovery so a run ending during the sweep is still observed.
    const cursor = yield* events.latestSequence();
    const outstanding = yield* sql<{ readonly incident_id: number }>`
      SELECT incident_id FROM incident_fix_attempts
      WHERE outcome = 'open' AND (retire_command_id IS NOT NULL OR
        (pending_outcome IS NOT NULL AND outcome_refusal IS NULL))
    `;
    yield* Effect.forEach(outstanding, ({ incident_id }) => applyPending(incident_id), {
      discard: true,
    });
    yield* events.stream({ afterSequence: cursor, eventType: "run.updated" }).pipe(
      Stream.runForEach(({ event }) => {
        if (
          event.type !== "run.updated" ||
          !isOrchestrationV2TerminalRunStatus(event.payload.status)
        )
          return Effect.void;
        const worker = /^incident-fix:(\d+):\d+$/.exec(event.threadId);
        return worker === null ? Effect.void : applyPending(Number(worker[1]), event.threadId);
      }),
    );
  }).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Incident outcome worker failed; retrying", { cause }),
    ),
    Effect.retry(outcomeWorkerRetrySchedule),
    Effect.ignore,
  );

  const getIncidentState: IncidentFixes["Service"]["getIncidentState"] = Effect.fn(
    "IncidentFixes.getIncidentState",
  )(function* (incidentId) {
    const [incident] = yield* sql<IncidentRow>`
      SELECT * FROM monitoring_incidents WHERE incident_id = ${incidentId}
    `.pipe(Effect.mapError(unavailable));
    if (incident === undefined) return null;
    const latest = yield* latestAttempt(incidentId);
    const historyRows = yield* sql<ClaimHistoryRow>`
      SELECT * FROM incident_claim_history
      WHERE incident_id = ${incidentId}
      ORDER BY id ASC
    `.pipe(Effect.mapError(unavailable));
    return {
      incidentId: incident.incident_id,
      projectId: ProjectId.make(incident.project_id),
      ownerEnvironmentId: EnvironmentId.make(incident.owner_environment_id),
      ownerLabel: incident.owner_label,
      disposition: incident.disposition,
      reproduced: incident.reproduced === 1,
      claimRevision: incident.claim_revision,
      requiredPlatform: incident.required_platform,
      pendingOwner:
        incident.pending_owner_reason === null || incident.pending_owner_updated_at === null
          ? null
          : {
              reason: incident.pending_owner_reason,
              updatedAt: incident.pending_owner_updated_at,
            },
      lastSeenAt: incident.last_seen_at,
      latestAttempt:
        latest === undefined
          ? null
          : {
              ordinal: latest.ordinal,
              claimRevision: latest.claim_revision,
              entryPoint: latest.entry_point,
              launchCommandId: CommandId.make(latest.launch_command_id),
              launchThreadId: ThreadId.make(latest.launch_thread_id),
              launchMessageId: MessageId.make(latest.launch_message_id),
              mainSha: latest.main_sha,
              requiredPlatform: latest.required_platform,
              outcome: latest.outcome,
              revertCulpritSha: latest.revert_culprit_sha,
              startedAt: latest.started_at,
              finishedAt: latest.finished_at,
            },
      history: historyRows.map((row) => ({
        id: row.id,
        incidentId: row.incident_id,
        attemptOrdinal: row.attempt_ordinal,
        claimRevision: row.claim_revision,
        eventType: row.event_type,
        entryPoint: row.entry_point,
        ownerEnvironmentId: row.owner_environment_id,
        launchThreadId: row.launch_thread_id,
        detail: row.detail,
        recordedAt: row.recorded_at,
      })),
    };
  });

  const withClaim: IncidentFixes["Service"]["withClaim"] = Effect.fn("IncidentFixes.withClaim")(
    function* (input, projectId, use) {
      const currentEnvironmentId = yield* environment.getEnvironmentId;
      const entryPoint: IncidentFixEntryPoint = input.entryPoint ?? "starter";
      const { incidentId } = input;
      return yield* gate(
        String(incidentId),
        Effect.gen(function* () {
          const [canonical] = yield* sql<IncidentRow>`
            SELECT * FROM monitoring_incidents WHERE incident_id = ${incidentId}
          `.pipe(Effect.mapError(unavailable));
          const authoritativeOwner = EnvironmentId.make(
            canonical?.owner_environment_id ?? input.environmentId,
          );
          if (
            input.environmentId !== currentEnvironmentId ||
            authoritativeOwner !== currentEnvironmentId
          ) {
            const error = yield* wrongEnvironment(incidentId, authoritativeOwner);
            yield* recordPendingOwner({
              incidentId,
              attemptOrdinal: null,
              claimRevision: canonical?.claim_revision ?? 0,
              eventType: "pending_owner",
              entryPoint,
              ownerEnvironmentId: authoritativeOwner,
              reason: error.message,
            });
            return yield* error;
          }
          if (canonical !== undefined && canonical.project_id !== projectId) {
            const error = new IncidentFixError({ reason: "wrong-project" });
            yield* recordPendingOwner({
              incidentId,
              attemptOrdinal: null,
              claimRevision: canonical.claim_revision,
              eventType: "pending_owner",
              entryPoint,
              ownerEnvironmentId: currentEnvironmentId,
              reason: error.message,
            });
            return yield* error;
          }
          const liveProject = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
          if (Option.isNone(liveProject)) {
            const error = new IncidentFixError({ reason: "unknown-project" });
            yield* recordPendingOwner({
              incidentId,
              attemptOrdinal: null,
              claimRevision: canonical?.claim_revision ?? 0,
              eventType: "pending_owner",
              entryPoint,
              ownerEnvironmentId: currentEnvironmentId,
              reason: error.message,
            });
            return yield* error;
          }
          const hostPlatform = yield* localHostPlatform;
          const requiredPlatform = input.platform ?? canonical?.required_platform ?? null;
          if (
            canonical?.required_platform != null &&
            input.platform !== undefined &&
            canonical.required_platform !== input.platform
          ) {
            const error = new IncidentFixError({
              reason: "wrong-platform",
              requiredPlatform: canonical.required_platform,
              hostPlatform: input.platform,
              detail: `Incident AB#${incidentId} is bound to ${canonical.required_platform} and cannot switch to ${input.platform}.`,
            });
            yield* recordPendingOwner({
              incidentId,
              attemptOrdinal: null,
              claimRevision: canonical.claim_revision,
              eventType: "platform_mismatch",
              entryPoint,
              ownerEnvironmentId: currentEnvironmentId,
              reason: error.message,
            });
            return yield* error;
          }
          if (requiredPlatform !== null && hostPlatform !== requiredPlatform) {
            const matchingPeer = yield* findMatchingPlatformPeer(requiredPlatform);
            const error = new IncidentFixError({
              reason: "wrong-platform",
              requiredPlatform,
              hostPlatform,
              ...(matchingPeer === undefined ? {} : { matchingPeer }),
            });
            yield* recordPendingOwner({
              incidentId,
              attemptOrdinal: null,
              claimRevision: canonical?.claim_revision ?? 0,
              eventType: "platform_mismatch",
              entryPoint,
              ownerEnvironmentId: currentEnvironmentId,
              reason: error.message,
            });
            return yield* error;
          }
          const now = yield* Clock.currentTimeMillis;
          const { eligible, seen, reproduced } = claimEvidence(input, canonical, now);
          if (!eligible) {
            const error = new IncidentFixError({ reason: "ineligible" });
            yield* recordPendingOwner({
              incidentId,
              attemptOrdinal: null,
              claimRevision: canonical?.claim_revision ?? 0,
              eventType: "pending_owner",
              entryPoint,
              ownerEnvironmentId: currentEnvironmentId,
              reason: error.message,
            });
            return yield* error;
          }
          const latest = yield* latestAttempt(incidentId);
          if (latest?.outcome === "fixed" && !(seen > recurrenceBoundaryMs(latest))) {
            return yield* new IncidentFixError({ reason: "resolved" });
          }
          if (latest?.outcome === "open") {
            if (latest.claim_revision !== canonical?.claim_revision) {
              return yield* new IncidentFixError({ reason: "stale-callback" });
            }
            if (latest.project_id !== projectId) {
              return yield* new IncidentFixError({ reason: "wrong-project" });
            }
            if (latest.owner_environment_id !== currentEnvironmentId) {
              return yield* yield* wrongEnvironment(
                incidentId,
                EnvironmentId.make(latest.owner_environment_id),
              );
            }
            if (latest.required_platform !== null && latest.required_platform !== hostPlatform) {
              const matchingPeer = yield* findMatchingPlatformPeer(latest.required_platform);
              const error = new IncidentFixError({
                reason: "wrong-platform",
                requiredPlatform: latest.required_platform,
                hostPlatform,
                ...(matchingPeer === undefined ? {} : { matchingPeer }),
              });
              yield* recordPendingOwner({
                incidentId,
                attemptOrdinal: latest.ordinal,
                claimRevision: latest.claim_revision,
                eventType: "platform_mismatch",
                entryPoint,
                ownerEnvironmentId: currentEnvironmentId,
                launchThreadId: latest.launch_thread_id,
                reason: error.message,
              });
              return yield* error;
            }
            const ids = persistedAttemptIds(latest);
            const revertAuthorized: IncidentFixAuthorizedRevert | undefined =
              latest.revert_culprit_sha === null || latest.required_platform === null
                ? undefined
                : {
                    culpritSha: latest.revert_culprit_sha,
                    platform: latest.required_platform,
                  };
            const claimBase = {
              incidentId,
              ordinal: latest.ordinal,
              fencingRevision: latest.claim_revision,
              entryPoint: latest.entry_point,
              mainSha: latest.main_sha,
              ...ids,
              ...(revertAuthorized === undefined ? {} : { revertAuthorized }),
            };
            const thread = yield* threads
              .getThreadShell(ids.threadId)
              .pipe(Effect.mapError(unavailable));
            if (thread !== null && thread.projectId !== projectId) {
              return yield* new IncidentFixError({ reason: "wrong-project" });
            }
            const retired = yield* recoverRetirement(incidentId, latest);
            if (
              retired?.outcome === "fixed" &&
              !(
                seen >
                recurrenceBoundaryMs({
                  worker_completed_at: retired.workerCompletedAt,
                  finished_at: retired.finishedAt,
                })
              )
            ) {
              return yield* new IncidentFixError({ reason: "resolved" });
            }
            if (retired === undefined && thread === null) {
              const [deleted] = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${ids.threadId} AND deleted_at IS NOT NULL
              `.pipe(Effect.mapError(unavailable));
              if (deleted === undefined) {
                yield* appendHistory({
                  incidentId,
                  attemptOrdinal: latest.ordinal,
                  claimRevision: latest.claim_revision,
                  eventType: "reattached",
                  entryPoint,
                  ownerEnvironmentId: currentEnvironmentId,
                  launchThreadId: ids.threadId,
                  detail: "Reattached persisted launch identity before worker thread was recorded.",
                });
                return yield* use({ ...claimBase, thread: null, run: null });
              }
              yield* finish(incidentId, latest, null, "abandoned");
            } else if (retired === undefined && thread !== null) {
              const closed = thread.deletedAt != null || thread.archivedAt != null;
              let pendingApplied = false;
              let awaitingVerification = isAwaitingPendingVerification(latest);
              if (awaitingVerification && latest.pending_outcome !== null) {
                const pendingOutcome = latest.pending_outcome;
                const outcomeResult = yield* applyPendingOutcome(
                  incidentId,
                  latest,
                  thread,
                  pendingOutcome,
                );
                if (outcomeResult.kind === "applied") {
                  pendingApplied = true;
                  awaitingVerification = false;
                  if (pendingOutcome === "fixed") {
                    const finished = yield* latestAttempt(incidentId);
                    if (finished !== undefined && !(seen > recurrenceBoundaryMs(finished))) {
                      return yield* new IncidentFixError({ reason: "resolved" });
                    }
                  }
                } else if (outcomeResult.kind === "definitive-refusal") {
                  awaitingVerification = false;
                } else if (outcomeResult.kind === "retryable-error" && closed) {
                  return yield* outcomeResult.error;
                }
              }
              if (!pendingApplied) {
                const runId = thread.activeRunId ?? thread.latestRunId ?? null;
                if (runId === null && !closed) {
                  yield* appendHistory({
                    incidentId,
                    attemptOrdinal: latest.ordinal,
                    claimRevision: latest.claim_revision,
                    eventType: "reattached",
                    entryPoint,
                    ownerEnvironmentId: currentEnvironmentId,
                    launchThreadId: ids.threadId,
                    detail: "Reattached open incident worker without an active run.",
                  });
                  return yield* use({ ...claimBase, thread, run: null });
                }
                const run =
                  runId === null
                    ? undefined
                    : (yield* threads
                        .getThreadRecords(ids.threadId, ["runs"], { runIds: [runId] })
                        .pipe(Effect.mapError(unavailable))).runs[0];
                const recurred =
                  run?.status === "completed" &&
                  run.completedAt != null &&
                  seen > DateTime.toEpochMillis(run.completedAt);
                const ended = run !== undefined && isOrchestrationV2TerminalRunStatus(run.status);
                const settledFailure =
                  thread.settledAt != null && ended && run.status !== "completed";
                if (awaitingVerification || (!closed && !recurred && !settledFailure)) {
                  if (run === undefined) return yield* unavailable();
                  yield* appendHistory({
                    incidentId,
                    attemptOrdinal: latest.ordinal,
                    claimRevision: latest.claim_revision,
                    eventType: "reattached",
                    entryPoint,
                    ownerEnvironmentId: currentEnvironmentId,
                    launchThreadId: ids.threadId,
                    detail: "Adopted active incident worker.",
                  });
                  return yield* use({ ...claimBase, thread, run });
                }
                const failed =
                  recurred || (run?.status === "failed" && thread.lastErrorClass !== "usage_limit");
                yield* finish(
                  incidentId,
                  latest,
                  thread,
                  failed ? "failed" : "abandoned",
                  run?.completedAt != null ? DateTime.formatIso(run.completedAt) : null,
                );
              }
            }
          }

          const { commitSha } = yield* defaultHead(projectId).pipe(
            Effect.tapError((error) =>
              recordPendingOwner({
                incidentId,
                attemptOrdinal: null,
                claimRevision: canonical?.claim_revision ?? 0,
                eventType: "pending_owner",
                entryPoint,
                ownerEnvironmentId: currentEnvironmentId,
                reason: error.message,
              }).pipe(Effect.ignore),
            ),
          );
          const failures = yield* sql`
            SELECT 1 FROM incident_fix_attempts
            WHERE incident_id = ${incidentId} AND main_sha = ${commitSha} AND outcome = 'failed'
            LIMIT ${MAX_FAILURES_PER_HEAD}
          `.pipe(Effect.mapError(unavailable));
          if (failures.length >= MAX_FAILURES_PER_HEAD) {
            const error = new IncidentFixError({ reason: "blocked" });
            yield* recordPendingOwner({
              incidentId,
              attemptOrdinal: null,
              claimRevision: canonical?.claim_revision ?? 0,
              eventType: "blocked",
              entryPoint,
              ownerEnvironmentId: currentEnvironmentId,
              reason: error.message,
            });
            return yield* error;
          }

          // Validate capped whole-commit revert eligibility before minting a claim.
          const revertRequest = input.revert;
          if (revertRequest !== undefined) {
            let refusalDetail: string | undefined;
            const verdictMs = Date.parse(revertRequest.verdictAt);
            if (
              revertRequest.culpritPlatform !== hostPlatform ||
              (requiredPlatform !== null && revertRequest.culpritPlatform !== requiredPlatform)
            ) {
              refusalDetail = `Whole-commit revert requires a culprit proven on ${hostPlatform}, not ${revertRequest.culpritPlatform}.`;
            } else if (!revertRequest.landingRefused) {
              refusalDetail =
                "Whole-commit revert is allowed only while a landing is still refused.";
            } else if (revertRequest.fixQueued) {
              refusalDetail = "Whole-commit revert is not allowed while a fix is queued.";
            } else if (!Number.isFinite(verdictMs) || now - verdictMs < REVERT_WAIT_MS) {
              refusalDetail =
                "Whole-commit revert is allowed only when landing is still refused 45 minutes after the verdict.";
            }
            if (refusalDetail !== undefined) {
              const error = new IncidentFixError({
                reason: "revert-not-allowed",
                detail: refusalDetail,
              });
              yield* recordPendingOwner({
                incidentId,
                attemptOrdinal: null,
                claimRevision: canonical?.claim_revision ?? 0,
                eventType: "revert_refused",
                entryPoint,
                ownerEnvironmentId: currentEnvironmentId,
                reason: error.message,
              });
              return yield* error;
            }
          }

          const ordinal = (latest?.ordinal ?? 0) + 1;
          const ids = attemptIds(incidentId, ordinal);
          const startedAt = yield* nowIso;
          const claimPlatform: IncidentFixPlatform | null =
            requiredPlatform ?? revertRequest?.culpritPlatform ?? null;

          const mintClaim = sql
            .withTransaction(
              Effect.gen(function* () {
                if (revertRequest !== undefined) {
                  const revertDay = startedAt.slice(0, 10);
                  const [today] = yield* sql<{ readonly count: number }>`
                    SELECT COUNT(*) AS count FROM incident_fix_reverts WHERE revert_day = ${revertDay}
                  `;
                  if ((today?.count ?? 0) >= MAX_REVERTS_PER_DAY) {
                    return yield* new IncidentFixError({ reason: "revert-cap-reached" });
                  }
                }
                const lastSeenIso = Number.isFinite(seen)
                  ? DateTime.formatIso(DateTime.makeUnsafe(seen))
                  : startedAt;
                yield* sql`
                  INSERT INTO monitoring_incidents (
                    incident_id,
                    project_id,
                    owner_environment_id,
                    owner_label,
                    disposition,
                    reproduced,
                    claim_revision,
                    required_platform,
                    last_seen_at
                  )
                  VALUES (
                    ${incidentId},
                    ${projectId},
                    ${currentEnvironmentId},
                    NULL,
                    ${input.disposition},
                    ${Number(reproduced)},
                    0,
                    ${claimPlatform},
                    ${lastSeenIso}
                  )
                  ON CONFLICT (incident_id) DO NOTHING
                `;
                const [stored] = yield* sql<IncidentRow>`
                  SELECT * FROM monitoring_incidents WHERE incident_id = ${incidentId}
                `;
                if (stored === undefined || stored.project_id !== projectId) {
                  return yield* new IncidentFixError({ reason: "wrong-project" });
                }
                if (stored.owner_environment_id !== currentEnvironmentId) {
                  return yield* yield* wrongEnvironment(
                    incidentId,
                    EnvironmentId.make(stored.owner_environment_id),
                  );
                }
                // Receipt writes continue during the branch lookup. Authorize from the row
                // locked by this transaction, including any intervening tracking decision.
                if (!claimEvidence(input, stored, yield* Clock.currentTimeMillis).eligible) {
                  return yield* new IncidentFixError({ reason: "ineligible" });
                }
                if (
                  stored.required_platform !== null &&
                  stored.required_platform !== hostPlatform
                ) {
                  return yield* new IncidentFixError({
                    reason: "wrong-platform",
                    requiredPlatform: stored.required_platform,
                    hostPlatform,
                  });
                }
                const [bumped] = yield* sql<{ readonly claim_revision: number }>`
                  UPDATE monitoring_incidents
                  SET claim_revision = claim_revision + 1,
                      pending_owner_reason = NULL,
                      pending_owner_updated_at = NULL,
                      last_seen_at = MAX(last_seen_at, ${lastSeenIso}),
                      required_platform = COALESCE(${claimPlatform}, required_platform)
                  WHERE incident_id = ${incidentId} AND claim_revision = ${canonical?.claim_revision ?? 0}
                  RETURNING claim_revision
                `;
                if (bumped === undefined) {
                  return yield* new IncidentFixError({ reason: "stale-callback" });
                }
                const fencingRevision = bumped.claim_revision;
                yield* sql`
                  INSERT INTO incident_fix_attempts (
                    incident_id,
                    ordinal,
                    claim_revision,
                    project_id,
                    owner_environment_id,
                    entry_point,
                    launch_command_id,
                    launch_thread_id,
                    launch_message_id,
                    main_sha,
                    required_platform,
                    revert_culprit_sha,
                    started_at
                  )
                  VALUES (
                    ${incidentId},
                    ${ordinal},
                    ${fencingRevision},
                    ${projectId},
                    ${currentEnvironmentId},
                    ${entryPoint},
                    ${ids.commandId},
                    ${ids.threadId},
                    ${ids.firstMessageId},
                    ${commitSha},
                    ${claimPlatform ?? stored.required_platform},
                    ${revertRequest?.culpritSha ?? null},
                    ${startedAt}
                  )
                `;
                if (revertRequest !== undefined) {
                  const revertDay = startedAt.slice(0, 10);
                  yield* sql`
                    INSERT INTO incident_fix_reverts (
                      incident_id,
                      attempt_ordinal,
                      claim_revision,
                      culprit_sha,
                      platform,
                      verdict_at,
                      authorized_at,
                      revert_day
                    )
                    VALUES (
                      ${incidentId},
                      ${ordinal},
                      ${fencingRevision},
                      ${revertRequest.culpritSha},
                      ${revertRequest.culpritPlatform},
                      ${revertRequest.verdictAt},
                      ${startedAt},
                      ${revertDay}
                    )
                  `;
                  yield* appendHistory({
                    incidentId,
                    attemptOrdinal: ordinal,
                    claimRevision: fencingRevision,
                    eventType: "revert_authorized",
                    entryPoint,
                    ownerEnvironmentId: currentEnvironmentId,
                    launchThreadId: ids.threadId,
                    detail: `Authorized whole-commit revert of ${revertRequest.culpritSha} on ${revertRequest.culpritPlatform}.`,
                    recordedAt: startedAt,
                  });
                }
                yield* appendHistory({
                  incidentId,
                  attemptOrdinal: ordinal,
                  claimRevision: fencingRevision,
                  eventType: "claimed",
                  entryPoint,
                  ownerEnvironmentId: currentEnvironmentId,
                  launchThreadId: ids.threadId,
                  detail: `Claimed attempt #${ordinal} (revision ${fencingRevision}) on ${commitSha}.`,
                  recordedAt: startedAt,
                });
                return fencingRevision;
              }),
            )
            .pipe(
              Effect.mapError((error) =>
                error._tag === "IncidentFixError" ? error : unavailable(error),
              ),
              // A refusal recorded inside the claim transaction would be rolled back with it.
              Effect.tapError((error) =>
                recordPendingOwner({
                  incidentId,
                  attemptOrdinal: null,
                  claimRevision: canonical?.claim_revision ?? 0,
                  eventType:
                    error.reason === "revert-cap-reached" ? "revert_refused" : "pending_owner",
                  entryPoint,
                  ownerEnvironmentId: currentEnvironmentId,
                  reason: error.message,
                }),
              ),
            );

          const fencingRevision =
            revertRequest === undefined
              ? yield* mintClaim
              : yield* revertGate.withPermits(1)(mintClaim);

          return yield* use({
            incidentId,
            ordinal,
            fencingRevision,
            entryPoint,
            mainSha: commitSha,
            ...ids,
            ...(revertRequest === undefined
              ? {}
              : {
                  revertAuthorized: {
                    culpritSha: revertRequest.culpritSha,
                    platform: revertRequest.culpritPlatform,
                  },
                }),
            thread: null,
            run: null,
          });
        }),
      );
    },
  );

  return IncidentFixes.of({
    recordOccurrence,
    fromEvidence,
    reportOutcome,
    runOutcomeWorker,
    withClaim,
    getIncidentState,
  });
});

export const layer = Layer.effect(IncidentFixes, make);

export const layerStarted = Layer.effect(
  IncidentFixes,
  make.pipe(Effect.tap((service) => forkParked(service.runOutcomeWorker))),
);
