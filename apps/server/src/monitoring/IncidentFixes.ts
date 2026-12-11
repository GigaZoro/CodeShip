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
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeKeyedGate } from "../keyedGate.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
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
    "unknown-project",
    "worker-stopped",
  ]),
  owner: Schema.optionalKey(EnvironmentId),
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
    readonly reportOutcome: (input: IncidentFixOutcome) => Effect.Effect<void, IncidentFixError>;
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
  readonly finished_at: string | null;
}

interface IncidentRow {
  readonly incident_id: number;
  readonly project_id: string;
  readonly owner_environment_id: string;
  readonly disposition: IncidentFixRequest["disposition"];
  readonly last_seen_at: string;
  readonly reproduced: 0 | 1;
}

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
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const gate = makeKeyedGate();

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
        INSERT INTO monitoring_incidents (incident_id, project_id, owner_environment_id, disposition, reproduced, last_seen_at)
        VALUES (${incidentId}, ${projectId}, ${incidentFix.environmentId}, ${disposition}, ${reproduced}, ${observedAt})
        ON CONFLICT (incident_id) DO NOTHING
      `;
          const [stored] = yield* sql<IncidentRow>`
            SELECT project_id, owner_environment_id FROM monitoring_incidents WHERE incident_id = ${incidentId}
          `;
          if (stored?.owner_environment_id !== incidentFix.environmentId) {
            return yield* new IncidentFixError({
              reason: "wrong-environment",
              owner: EnvironmentId.make(stored?.owner_environment_id ?? incidentFix.environmentId),
            });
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
        SET disposition = ${disposition}, reproduced = ${reproduced}, last_seen_at = ${observedAt}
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
    const groups = yield* Effect.forEach(threadIds, (threadId) =>
      sql<IncidentRow & { readonly thread_id: string }>`
        SELECT DISTINCT occurrence.thread_id, incident.*
        FROM monitoring_incident_occurrences AS occurrence
        JOIN monitoring_incidents AS incident USING (incident_id)
        WHERE occurrence.thread_id = ${threadId} AND occurrence.finding_code = ${code}
        LIMIT 2
      `.pipe(Effect.mapError(unavailable)),
    );
    const rows = groups.flat();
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

  const finish = Effect.fn("IncidentFixes.finish")(function* (
    incidentId: number,
    attempt: Attempt,
    thread: OrchestrationV2ThreadShell | null,
    outcome: IncidentFixOutcome["outcome"],
  ) {
    const ids = attemptIds(incidentId, attempt.ordinal);
    if (thread !== null && thread.deletedAt === null) {
      yield* sql`
        UPDATE incident_fix_attempts SET retire_outcome = ${outcome}
        WHERE incident_id = ${incidentId} AND ordinal = ${attempt.ordinal} AND outcome = 'open'
      `.pipe(Effect.mapError(unavailable));
      // Archive checks live work and queued messages in the dispatch that retires the thread.
      yield* threads
        .dispatch({
          type: "thread.archive",
          threadId: ids.threadId,
          commandId: CommandId.make(`${ids.commandId}:retire:${yield* Random.nextInt}`),
          onlyIfNoQueuedMessage: true,
          expectedLatestRunId: thread.latestRunId ?? thread.activeRunId,
          retireIncidentFix: true,
        })
        .pipe(Effect.mapError((cause) => new IncidentFixError({ reason: "retire-failed", cause })));
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE incident_fix_attempts SET outcome = ${outcome}, finished_at = ${now}, retire_outcome = NULL
      WHERE incident_id = ${incidentId} AND ordinal = ${attempt.ordinal} AND outcome = 'open'
    `.pipe(Effect.mapError(unavailable));
  });

  const latestAttempt = Effect.fn("IncidentFixes.latestAttempt")(function* (incidentId: number) {
    const [latest] = yield* sql<Attempt>`
      SELECT ordinal, project_id, outcome, finished_at, retire_outcome FROM incident_fix_attempts
      WHERE incident_id = ${incidentId} ORDER BY ordinal DESC LIMIT 1
    `.pipe(Effect.mapError(unavailable));
    return latest;
  });

  const reportOutcome: IncidentFixes["Service"]["reportOutcome"] = Effect.fn(
    "IncidentFixes.reportOutcome",
  )(function* ({ incidentId, threadId, outcome }) {
    yield* gate(
      String(incidentId),
      Effect.gen(function* () {
        const latest = yield* latestAttempt(incidentId);
        if (latest === undefined || attemptIds(incidentId, latest.ordinal).threadId !== threadId) {
          return yield* new IncidentFixError({ reason: "unavailable" });
        }
        if (latest.outcome === outcome) return;
        if (latest.outcome !== "open") return yield* new IncidentFixError({ reason: "resolved" });
        const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        if (thread === null) return yield* new IncidentFixError({ reason: "unavailable" });
        if (outcome === "failed") {
          const runId = thread.activeRunId ?? thread.latestRunId;
          const run =
            runId === null
              ? undefined
              : (yield* threads
                  .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
                  .pipe(Effect.mapError(unavailable))).runs[0];
          if (
            thread.lastErrorClass === "usage_limit" ||
            run?.status === "interrupted" ||
            run?.status === "cancelled"
          ) {
            return yield* new IncidentFixError({ reason: "worker-stopped" });
          }
        }
        yield* finish(incidentId, latest, thread, outcome);
      }),
    );
  });

  const withClaim: IncidentFixes["Service"]["withClaim"] = Effect.fn("IncidentFixes.withClaim")(
    function* (input, projectId, use) {
      if (input.environmentId !== (yield* environment.getEnvironmentId)) {
        return yield* new IncidentFixError({
          reason: "wrong-environment",
          owner: input.environmentId,
        });
      }
      const { incidentId } = input;
      return yield* gate(
        String(incidentId),
        Effect.gen(function* () {
          const [canonical] = yield* sql<IncidentRow>`
            SELECT * FROM monitoring_incidents WHERE incident_id = ${incidentId}
          `.pipe(Effect.mapError(unavailable));
          if (canonical !== undefined && canonical.owner_environment_id !== input.environmentId) {
            return yield* new IncidentFixError({
              reason: "wrong-environment",
              owner: EnvironmentId.make(canonical.owner_environment_id),
            });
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
            if (thread === null) {
              const [deleted] = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${ids.threadId} AND deleted_at IS NOT NULL
              `.pipe(Effect.mapError(unavailable));
              if (deleted === undefined) return yield* use({ ...ids, thread, run: null });
              yield* finish(incidentId, latest, null, latest.retire_outcome ?? "abandoned");
            } else {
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
              if (!closed && !recurred && !settledFailure) {
                if (run === undefined) return yield* unavailable();
                return yield* use({ ...ids, thread, run });
              }
              const failed =
                recurred || (run?.status === "failed" && thread?.lastErrorClass !== "usage_limit");
              yield* finish(
                incidentId,
                latest,
                thread,
                latest.retire_outcome ?? (failed ? "failed" : "abandoned"),
              );
            }
            if (latest.retire_outcome === "fixed")
              return yield* new IncidentFixError({ reason: "resolved" });
          }

          const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
          if (Option.isNone(project))
            return yield* new IncidentFixError({ reason: "unknown-project" });
          const cwd = project.value.workspaceRoot;
          const branch = yield* git
            .resolveDefaultBranchName(cwd, DEFAULT_REMOTE)
            .pipe(Effect.mapError(unavailable));
          if (branch === null) return yield* new IncidentFixError({ reason: "no-default-branch" });
          const { commitSha } = yield* git
            .resolveCommit({ cwd, revision: `refs/remotes/${DEFAULT_REMOTE}/${branch}` })
            .pipe(Effect.mapError(unavailable));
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
  return IncidentFixes.of({ recordOccurrence, fromEvidence, reportOutcome, withClaim });
});

export const layer = Layer.effect(IncidentFixes, make);
