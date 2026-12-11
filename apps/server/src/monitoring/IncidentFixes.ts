import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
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
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeKeyedGate } from "../keyedGate.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../project/ProjectService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";

const RECENT_MS = 24 * 60 * 60 * 1000;
const MAX_FAILURES_PER_HEAD = 2;
const MAIN_REF = "refs/remotes/origin/main";

export class IncidentFixError extends Schema.TaggedError<IncidentFixError>()("IncidentFixError", {
  reason: Schema.Literals([
    "ineligible",
    "wrong-environment",
    "wrong-project",
    "blocked",
    "ambiguous",
    "unavailable",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "ineligible":
        return "An incident fix needs a code disposition and a recent occurrence or a reproducing drill.";
      case "wrong-environment":
        return "Start this fix in the incident's owning environment.";
      case "wrong-project":
        return "This incident already has a claim in a different project.";
      case "blocked":
        return "Blocked-Needs-Human: two incident fix attempts failed on this main commit.";
      case "ambiguous":
        return "These chats cover more than one incident. Open a chat for the incident you want to fix.";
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
    ) => Effect.Effect<
      { readonly incidentFix: IncidentFixRequest; readonly projectId: ProjectId } | undefined,
      IncidentFixError
    >;
    readonly withClaim: <A, E, R>(
      input: IncidentFixRequest,
      projectId: ProjectId,
      use: (claim: IncidentFixClaim) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | IncidentFixError, R>;
  }
>()("t3/monitoring/IncidentFixes") {}

interface Attempt {
  readonly ordinal: number;
  readonly project_id: string;
  readonly failed: 0 | 1;
}

interface IncidentRow {
  readonly incident_id: number;
  readonly project_id: string;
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
  const owningEnvironment = environment.getEnvironmentId;

  const recordOccurrence = Effect.fn("IncidentFixes.recordOccurrence")(function* (
    input: IncidentOccurrence,
  ) {
    const { incidentFix, projectId, receiptId, threadId, code } = input;
    if (incidentFix.environmentId !== (yield* owningEnvironment)) {
      return yield* new IncidentFixError({ reason: "wrong-environment" });
    }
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
        INSERT INTO monitoring_incidents (incident_id, project_id, disposition, reproduced, last_seen_at)
        VALUES (${incidentId}, ${projectId}, ${disposition}, ${reproduced}, ${observedAt})
        ON CONFLICT (incident_id) DO NOTHING
      `;
          const [stored] = yield* sql<IncidentRow>`
        SELECT project_id FROM monitoring_incidents WHERE incident_id = ${incidentId}
      `;
          if (stored?.project_id !== projectId)
            return yield* new IncidentFixError({ reason: "wrong-project" });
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
    if (threadIds.length === 0) return undefined;
    const [incident, other] = yield* sql<IncidentRow>`
        SELECT DISTINCT incident.* FROM monitoring_incident_occurrences AS occurrence
        JOIN monitoring_incidents AS incident USING (incident_id)
        WHERE occurrence.thread_id IN ${sql.in(threadIds)} AND occurrence.finding_code = ${code}
        LIMIT 2
      `.pipe(Effect.mapError(unavailable));
    if (other !== undefined) return yield* new IncidentFixError({ reason: "ambiguous" });
    if (incident === undefined) return undefined;
    return {
      projectId: ProjectId.make(incident.project_id),
      incidentFix: {
        incidentId: incident.incident_id,
        environmentId: yield* owningEnvironment,
        disposition: incident.disposition,
        lastSeenAt: incident.last_seen_at,
        reproduced: incident.reproduced === 1,
      },
    };
  });

  const withClaim: IncidentFixes["Service"]["withClaim"] = Effect.fn("IncidentFixes.withClaim")(
    function* (input, projectId, use) {
      if (input.environmentId !== (yield* environment.getEnvironmentId)) {
        return yield* new IncidentFixError({ reason: "wrong-environment" });
      }
      const { incidentId } = input;
      return yield* gate(
        String(incidentId),
        Effect.gen(function* () {
          const [canonical] = yield* sql<IncidentRow>`
            SELECT * FROM monitoring_incidents WHERE incident_id = ${incidentId}
          `.pipe(Effect.mapError(unavailable));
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
          const [latest] = yield* sql<Attempt>`
            SELECT ordinal, project_id, failed FROM incident_fix_attempts
            WHERE incident_id = ${incidentId} ORDER BY ordinal DESC LIMIT 1
          `.pipe(Effect.mapError(unavailable));
          if (latest !== undefined && latest.project_id !== projectId) {
            return yield* new IncidentFixError({ reason: "wrong-project" });
          }
          if (latest?.failed === 0) {
            const ids = attemptIds(incidentId, latest.ordinal);
            const thread = yield* threads
              .getThreadShell(ids.threadId)
              .pipe(Effect.mapError(unavailable));
            const runId = thread?.activeRunId ?? thread?.latestRunId ?? null;
            // A lost response before the opening run was recorded can only replay this attempt.
            if (runId === null) return yield* use({ ...ids, thread, run: null });
            const {
              runs: [run],
            } = yield* threads
              .getThreadRecords(ids.threadId, ["runs"], { runIds: [runId] })
              .pipe(Effect.mapError(unavailable));
            if (run === undefined) return yield* unavailable();
            if (run.status === "completed" || !isOrchestrationV2TerminalRunStatus(run.status)) {
              return yield* use({ ...ids, thread, run });
            }
            yield* sql`
              UPDATE incident_fix_attempts SET failed = 1
              WHERE incident_id = ${incidentId} AND ordinal = ${latest.ordinal}
            `.pipe(Effect.mapError(unavailable));
          }

          const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
          if (Option.isNone(project)) return yield* unavailable();
          const { commitSha } = yield* git
            .resolveCommit({ cwd: project.value.workspaceRoot, revision: MAIN_REF })
            .pipe(Effect.mapError(unavailable));
          const failures = yield* sql`
            SELECT 1 FROM incident_fix_attempts
            WHERE incident_id = ${incidentId} AND main_sha = ${commitSha} AND failed = 1
            LIMIT ${MAX_FAILURES_PER_HEAD}
          `.pipe(Effect.mapError(unavailable));
          if (failures.length >= MAX_FAILURES_PER_HEAD) {
            return yield* new IncidentFixError({ reason: "blocked" });
          }
          const ordinal = (latest?.ordinal ?? 0) + 1;
          yield* sql`
            INSERT INTO incident_fix_attempts (incident_id, ordinal, project_id, main_sha)
            VALUES (${incidentId}, ${ordinal}, ${projectId}, ${commitSha})
          `.pipe(Effect.mapError(unavailable));
          return yield* use({ ...attemptIds(incidentId, ordinal), thread: null, run: null });
        }),
      );
    },
  );
  return IncidentFixes.of({ recordOccurrence, fromEvidence, withClaim });
});

export const layer = Layer.effect(IncidentFixes, make);
