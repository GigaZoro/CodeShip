import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  IncidentFixOutcome,
  IncidentFixRequest,
  IncidentOccurrence,
  MonitoringFindingCode,
} from "@t3tools/contracts/monitoring";
import {
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { forkParked } from "../serverActivation.ts";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeKeyedGate } from "../keyedGate.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isStrictAncestor } from "../git/supersededHead.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Project from "../project/ProjectService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";

const RECENT_MS = 24 * 60 * 60 * 1000;
const MAX_FAILURES_PER_HEAD = 2;
const DEFAULT_REMOTE = "origin";

export class IncidentFixError extends Schema.TaggedError<IncidentFixError>()("IncidentFixError", {
  reason: Schema.Literals([
    "ineligible",
    "wrong-environment",
    "wrong-project",
    "blocked",
    "ambiguous",
    "unavailable",
    "no-default-branch",
    "resolved",
    "retire-failed",
    "fetch-failed",
    "outcome-access",
    "main-unchanged",
    "outcome-recorded",
    "unknown-project",
    "worker-stopped",
  ]),
  owner: Schema.optionalKey(Schema.String),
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
        return "Could not fetch origin to verify the fix. Check access to origin and report again.";
      case "outcome-access":
        return "Only the incident worker or the chat that launched it can report this outcome.";
      case "main-unchanged":
        return "The fetched default branch on origin must advance to a descendant of the attempt’s starting commit. Report again after the fix lands.";
      case "outcome-recorded":
        return `This attempt already ended as ${this.recordedOutcome}.`;
      case "unknown-project":
        return "Choose a registered project for this incident.";
      case "worker-stopped":
        return "Report a worker stopped by a limit or interruption as abandoned.";
      case "unavailable":
        return "Could not resolve the incident fix claim.";
    }
  }
}

export interface IncidentFixClaim {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly firstMessageId: MessageId;
  readonly thread: OrchestrationV2ThreadShell | null;
  readonly run: OrchestrationV2Run | null;
}

export class IncidentFixes extends Context.Service<
  IncidentFixes,
  {
    readonly recordOccurrence: (input: IncidentOccurrence) => Effect.Effect<void, IncidentFixError>;
    readonly fromEvidence: (
      threadIds: ReadonlyArray<ThreadId>,
      code: MonitoringFindingCode,
    ) => Effect.Effect<ReadonlyArray<IncidentEvidence>, IncidentFixError>;
    readonly reportOutcome: (
      input: IncidentFixOutcome,
      callerId?: ThreadId,
    ) => Effect.Effect<
      { readonly pending: boolean; readonly previousRefusal?: string },
      IncidentFixError
    >;
    readonly runOutcomeWorker: Effect.Effect<void, never, EventSink.EventSinkV2>;
    readonly withClaim: <A, E, R>(
      input: IncidentFixRequest,
      projectId: ProjectId,
      use: (claim: IncidentFixClaim) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | IncidentFixError, R>;
  }
>()("t3/monitoring/IncidentFixes") {}

interface IncidentEvidence {
  readonly threadId: ThreadId;
  readonly incidentFix: IncidentFixRequest;
  readonly projectId: ProjectId;
}

interface Attempt {
  readonly ordinal: number;
  readonly project_id: string;
  readonly outcome: "open" | IncidentFixOutcome["outcome"];
  readonly retire_outcome: IncidentFixOutcome["outcome"] | null;
  readonly retire_command_id: string | null;
  readonly main_sha: string;
  readonly finished_at: string | null;
  readonly pending_outcome: IncidentFixOutcome["outcome"] | null;
  readonly outcome_refusal: IncidentFixError["reason"] | null;
}

interface IncidentRow {
  readonly incident_id: number;
  readonly project_id: string;
  readonly owner_environment_id: string;
  readonly disposition: IncidentFixRequest["disposition"];
  readonly last_seen_at: string;
  readonly reproduced: 0 | 1;
}

export const incidentOutcomeInstructions =
  "Before your run ends, call t3_incident_fix_outcome with your incident and worker IDs. Report fixed only after the fix lands on origin’s default branch. The server checks the outcome after your run ends.";

const attemptIds = (incidentId: number, ordinal: number) => {
  const id = `incident-fix:${incidentId}:${ordinal}`;
  return {
    commandId: CommandId.make(id),
    threadId: ThreadId.make(id),
    firstMessageId: MessageId.make(id),
  };
};

const unavailable = (cause?: unknown) => new IncidentFixError({ reason: "unavailable", cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* Project.ProjectService;
  const git = yield* Git.GitVcsDriver;
  const vcs = yield* VcsProcess.VcsProcess;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const gate = makeKeyedGate();

  const peers = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const wrongEnvironment = Effect.fn("IncidentFixes.wrongEnvironment")(function* (
    incidentId: number,
    owner: EnvironmentId,
  ) {
    const links = Option.isNone(peers)
      ? []
      : yield* peers.value.list.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not read the incident owner’s machine label", { cause }),
          ),
          Effect.orElseSucceed(() => []),
        );
    const linkLabel = links.find((link) => link.environmentId === owner)?.label;
    const label =
      linkLabel ??
      (yield* sql<{ readonly owner_label: string | null }>`
      SELECT owner_label FROM monitoring_incidents
      WHERE incident_id = ${incidentId} AND owner_environment_id = ${owner}
    `.pipe(Effect.mapError(unavailable)))[0]?.owner_label;
    return new IncidentFixError({
      reason: "wrong-environment",
      ...(label == null ? {} : { owner: label }),
    });
  });

  const defaultHead = Effect.fn("IncidentFixes.defaultHead")(function* (
    projectId: ProjectId,
    refresh = false,
  ) {
    const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return yield* new IncidentFixError({ reason: "unknown-project" });
    const cwd = project.value.workspaceRoot;
    const branch = yield* git
      .resolveDefaultBranchName(cwd, DEFAULT_REMOTE)
      .pipe(Effect.mapError(unavailable));
    if (branch === null) return yield* new IncidentFixError({ reason: "no-default-branch" });
    if (refresh) {
      yield* git
        .fetchRemoteTrackingBranch({ cwd, remoteName: DEFAULT_REMOTE, remoteBranch: branch })
        .pipe(Effect.mapError((cause) => new IncidentFixError({ reason: "fetch-failed", cause })));
    }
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
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
        INSERT INTO monitoring_incidents (incident_id, project_id, owner_environment_id, owner_label, disposition, reproduced, last_seen_at)
        VALUES (${incidentId}, ${projectId}, ${incidentFix.environmentId}, ${input.ownerLabel ?? null}, ${disposition}, ${reproduced}, ${observedAt})
        ON CONFLICT (incident_id) DO NOTHING
      `;
          const [stored] = yield* sql<IncidentRow>`
            SELECT project_id, owner_environment_id FROM monitoring_incidents WHERE incident_id = ${incidentId}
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
          const inserted = yield* sql`
        INSERT INTO monitoring_incident_occurrences (incident_id, receipt_id, thread_id, finding_code)
        VALUES (${incidentId}, ${receiptId}, ${threadId}, ${code})
        ON CONFLICT (incident_id, receipt_id) DO NOTHING
        RETURNING receipt_id
      `;
          if (inserted.length === 0) return;
          yield* sql`
        UPDATE monitoring_incidents
        SET disposition = ${disposition}, reproduced = ${reproduced}, last_seen_at = ${observedAt},
            owner_label = COALESCE(${input.ownerLabel ?? null}, owner_label)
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

  const finishAttempt = (
    incidentId: number,
    ordinal: number,
    outcome: IncidentFixOutcome["outcome"],
    finishedAt: string,
  ) =>
    sql`
      UPDATE incident_fix_attempts
      SET outcome = ${outcome}, finished_at = ${finishedAt}, retire_outcome = NULL,
          retire_command_id = NULL, pending_outcome = NULL, outcome_refusal = NULL
      WHERE incident_id = ${incidentId} AND ordinal = ${ordinal} AND outcome = 'open'
    `.pipe(Effect.mapError(unavailable), Effect.asVoid);

  const finish = Effect.fn("IncidentFixes.finish")(function* (
    incidentId: number,
    attempt: Attempt,
    thread: OrchestrationV2ThreadShell | null,
    outcome: IncidentFixOutcome["outcome"],
  ) {
    const ids = attemptIds(incidentId, attempt.ordinal);
    let acceptedAt;
    if (thread !== null && thread.deletedAt === null) {
      const commandId = CommandId.make(`${ids.commandId}:retire:${yield* Random.nextInt}`);
      yield* sql`
        UPDATE incident_fix_attempts SET retire_outcome = ${outcome}, retire_command_id = ${commandId}
        WHERE incident_id = ${incidentId} AND ordinal = ${attempt.ordinal} AND outcome = 'open'
      `.pipe(Effect.mapError(unavailable));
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
          Effect.tapError(
            () => sql`
          UPDATE incident_fix_attempts SET retire_outcome = NULL, retire_command_id = NULL
          WHERE incident_id = ${incidentId} AND ordinal = ${attempt.ordinal} AND retire_command_id = ${commandId}
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${commandId} AND status = 'accepted'
            )
        `,
          ),
          Effect.mapError((cause) => new IncidentFixError({ reason: "retire-failed", cause })),
        );
      acceptedAt = yield* acceptedArchiveTime(commandId);
    }
    yield* finishAttempt(
      incidentId,
      attempt.ordinal,
      outcome,
      acceptedAt ?? DateTime.formatIso(yield* DateTime.now),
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
    yield* finishAttempt(incidentId, attempt.ordinal, outcome, finishedAt);
    return { outcome, finishedAt };
  });

  const verifyOutcome = Effect.fn("IncidentFixes.verifyOutcome")(function* (
    attempt: Attempt,
    outcome: IncidentFixOutcome["outcome"],
    thread: OrchestrationV2ThreadShell,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    if (outcome === "fixed") {
      const { commitSha, cwd } = yield* defaultHead(ProjectId.make(attempt.project_id), true);
      const advanced = yield* isStrictAncestor(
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
      if (!advanced) return yield* new IncidentFixError({ reason: "main-unchanged" });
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

  const applyOutcome = Effect.fn("IncidentFixes.applyOutcome")(function* (
    incidentId: number,
    attempt: Attempt,
    thread: OrchestrationV2ThreadShell,
    outcome: IncidentFixOutcome["outcome"],
  ) {
    const { runs } = yield* threads
      .getThreadRecords(thread.id, ["runs"], { turnItemTypes: [] })
      .pipe(Effect.mapError(unavailable));
    if (runs.some((run) => !isOrchestrationV2TerminalRunStatus(run.status))) return false;
    yield* verifyOutcome(attempt, outcome, thread, runs).pipe(
      Effect.tapError((error) =>
        sql`
          UPDATE incident_fix_attempts SET outcome_refusal = ${error.reason}
          WHERE incident_id = ${incidentId} AND ordinal = ${attempt.ordinal}
        `.pipe(Effect.mapError(unavailable)),
      ),
    );
    yield* finish(incidentId, attempt, thread, outcome);
    return true;
  });

  const reportOutcome: IncidentFixes["Service"]["reportOutcome"] = Effect.fn(
    "IncidentFixes.reportOutcome",
  )(function* ({ incidentId, threadId, outcome }, callerId) {
    return yield* gate(
      String(incidentId),
      Effect.gen(function* () {
        const latest = yield* latestAttempt(incidentId);
        if (latest === undefined || attemptIds(incidentId, latest.ordinal).threadId !== threadId) {
          return yield* new IncidentFixError({ reason: "unavailable" });
        }
        const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        if (thread === null) return yield* new IncidentFixError({ reason: "unavailable" });
        if (
          callerId === undefined ||
          (callerId !== threadId && callerId !== thread.launchedFrom?.threadId)
        ) {
          return yield* new IncidentFixError({ reason: "outcome-access" });
        }
        const retired =
          latest.outcome === "open" ? yield* recoverRetirement(incidentId, latest) : undefined;
        const recorded = retired?.outcome ?? latest.outcome;
        if (recorded === outcome) return { pending: false };
        if (recorded !== "open")
          return yield* new IncidentFixError({
            reason: "outcome-recorded",
            recordedOutcome: recorded,
          });

        yield* sql`
          UPDATE incident_fix_attempts SET pending_outcome = ${outcome}, outcome_refusal = NULL
          WHERE incident_id = ${incidentId} AND ordinal = ${latest.ordinal}
        `.pipe(Effect.mapError(unavailable));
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
        const { threadId } = attemptIds(incidentId, attempt.ordinal);
        if (expectedThreadId !== undefined && expectedThreadId !== threadId) return;
        if ((yield* recoverRetirement(incidentId, attempt)) !== undefined) return;
        if (attempt.pending_outcome === null || attempt.outcome_refusal !== null) return;
        const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        if (thread !== null)
          yield* applyOutcome(incidentId, attempt, thread, attempt.pending_outcome);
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
    Effect.tapError((cause) => Effect.logWarning("Incident outcome worker stopped", { cause })),
    Effect.ignore,
  );

  const withClaim: IncidentFixes["Service"]["withClaim"] = Effect.fn("IncidentFixes.withClaim")(
    function* (input, projectId, use) {
      if (input.environmentId !== (yield* environment.getEnvironmentId)) {
        return yield* yield* wrongEnvironment(input.incidentId, input.environmentId);
      }
      const { incidentId } = input;
      return yield* gate(
        String(incidentId),
        Effect.gen(function* () {
          const [canonical] = yield* sql<IncidentRow>`
            SELECT * FROM monitoring_incidents WHERE incident_id = ${incidentId}
          `.pipe(Effect.mapError(unavailable));
          if (canonical !== undefined && canonical.owner_environment_id !== input.environmentId) {
            return yield* yield* wrongEnvironment(
              incidentId,
              EnvironmentId.make(canonical.owner_environment_id),
            );
          }
          if (canonical !== undefined && canonical.project_id !== projectId) {
            return yield* new IncidentFixError({ reason: "wrong-project" });
          }
          const now = yield* Clock.currentTimeMillis;
          const seen = Date.parse(canonical?.last_seen_at ?? input.lastSeenAt ?? "");
          const reproduced =
            canonical === undefined ? input.reproduced === true : canonical.reproduced === 1;
          if (
            (canonical?.disposition ?? input.disposition) !== "code" ||
            (!reproduced && !(seen <= now && now - seen <= RECENT_MS))
          ) {
            return yield* new IncidentFixError({ reason: "ineligible" });
          }
          const latest = yield* latestAttempt(incidentId);
          if (latest?.outcome === "fixed" && !(seen > Date.parse(latest.finished_at ?? ""))) {
            return yield* new IncidentFixError({ reason: "resolved" });
          }
          if (latest?.outcome === "open") {
            if (latest.project_id !== projectId) {
              return yield* new IncidentFixError({ reason: "wrong-project" });
            }
            const ids = attemptIds(incidentId, latest.ordinal);
            const thread = yield* threads
              .getThreadShell(ids.threadId)
              .pipe(Effect.mapError(unavailable));
            const retired = yield* recoverRetirement(incidentId, latest);
            if (retired?.outcome === "fixed" && !(seen > Date.parse(retired.finishedAt))) {
              return yield* new IncidentFixError({ reason: "resolved" });
            }
            if (retired === undefined && thread === null) {
              const [deleted] = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${ids.threadId} AND deleted_at IS NOT NULL
              `.pipe(Effect.mapError(unavailable));
              if (deleted === undefined) return yield* use({ ...ids, thread, run: null });
              yield* finish(incidentId, latest, null, "abandoned");
            } else if (retired === undefined && thread !== null) {
              const runId = thread?.activeRunId ?? thread?.latestRunId ?? null;
              const closed =
                thread !== null && (thread.deletedAt != null || thread.archivedAt != null);
              if (runId === null && !closed) return yield* use({ ...ids, thread, run: null });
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
                thread?.settledAt != null && ended && run.status !== "completed";
              if (latest.pending_outcome !== null || (!closed && !recurred && !settledFailure)) {
                if (run === undefined) return yield* unavailable();
                return yield* use({ ...ids, thread, run });
              }
              const failed =
                recurred || (run?.status === "failed" && thread?.lastErrorClass !== "usage_limit");
              yield* finish(incidentId, latest, thread, failed ? "failed" : "abandoned");
            }
          }

          const { commitSha } = yield* defaultHead(projectId);
          const failures = yield* sql`
            SELECT 1 FROM incident_fix_attempts
            WHERE incident_id = ${incidentId} AND main_sha = ${commitSha} AND outcome = 'failed'
            LIMIT ${MAX_FAILURES_PER_HEAD}
          `.pipe(Effect.mapError(unavailable));
          if (failures.length >= MAX_FAILURES_PER_HEAD) {
            return yield* new IncidentFixError({ reason: "blocked" });
          }
          const ordinal = (latest?.ordinal ?? 0) + 1;
          const inserted = yield* sql`
            INSERT INTO incident_fix_attempts (incident_id, ordinal, project_id, main_sha)
            SELECT ${incidentId}, ${ordinal}, ${projectId}, ${commitSha}
            WHERE NOT EXISTS (
              SELECT 1 FROM monitoring_incidents WHERE incident_id = ${incidentId}
                AND (project_id <> ${projectId} OR owner_environment_id <> ${input.environmentId})
            )
            RETURNING ordinal
          `.pipe(Effect.mapError(unavailable));
          if (inserted.length === 0)
            return yield* new IncidentFixError({ reason: "wrong-project" });
          return yield* use({ ...attemptIds(incidentId, ordinal), thread: null, run: null });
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
  });
});

export const layer = Layer.effect(IncidentFixes, make);

export const layerStarted = Layer.effect(
  IncidentFixes,
  make.pipe(Effect.tap((service) => forkParked(service.runOutcomeWorker))),
);
