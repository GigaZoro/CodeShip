import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IncidentFixRequest } from "@t3tools/contracts/monitoring";
import type {
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Project from "../project/ProjectService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as IncidentFixes from "./IncidentFixes.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as SqlClient from "effect/sql/SqlClient";

const projectId = ProjectId.make("codeship");
const environmentId = EnvironmentId.make("owning-machine");
const runId = RunId.make("opening-run");
const launcher = ThreadId.make("launcher");
const createdAt = "2026-12-11T00:00:00.000Z";
const request: IncidentFixRequest = {
  incidentId: 9688,
  environmentId,
  disposition: "code",
  lastSeenAt: createdAt,
};

const harness = () => {
  let main = "1".repeat(40);
  let descendsFromStart = true;
  const workers = new Map<ThreadId, OrchestrationV2RunStatus>();
  const archived = new Set<ThreadId>();
  const refused = new Set<ThreadId>();
  const deleted = new Set<ThreadId>();
  let branch: string | null = "trunk";
  const settled = new Set<ThreadId>();
  const limited = new Set<ThreadId>();
  const stamp = DateTime.makeUnsafe(createdAt);
  const rebuild = IncidentFixes.IncidentFixes.pipe(
    Effect.provide(
      IncidentFixes.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(environmentId),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.sync(() =>
                  workers.has(threadId)
                    ? ({
                        id: threadId,
                        launchedFrom: { threadId: launcher },
                        activeRunId: null,
                        latestRunId: runId,
                        archivedAt: archived.has(threadId) ? stamp : null,
                        settledAt: settled.has(threadId) ? stamp : null,
                        deletedAt: deleted.has(threadId) ? stamp : null,
                        lastErrorClass: limited.has(threadId) ? "usage_limit" : null,
                      } as OrchestrationV2ThreadShell)
                    : null,
                ),
              dispatch: (command) =>
                command.type === "thread.archive" && refused.has(command.threadId)
                  ? Effect.fail(
                      new OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: "Unfinished work",
                      }),
                    )
                  : Effect.sync(() => {
                      if (command.type === "thread.archive") archived.add(command.threadId);
                      return { sequence: 1 } as never;
                    }),
              getThreadRecords: (threadId) =>
                Effect.sync(
                  () =>
                    ({
                      runs: [{ id: runId, status: workers.get(threadId), completedAt: stamp }],
                    }) as never,
                ),
            }),
            Layer.mock(Project.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "CodeShip",
                  workspaceRoot: "/workspace/codeship",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt,
                  updatedAt: createdAt,
                  deletedAt: null,
                }),
            }),
            Layer.mock(VcsProcess.VcsProcess)({
              run: () =>
                Effect.sync(
                  () =>
                    ({
                      exitCode: descendsFromStart ? 0 : 1,
                      stdout: "",
                    }) as VcsProcess.VcsProcessOutput,
                ),
            }),
            Layer.mock(Git.GitVcsDriver)({
              resolveDefaultBranchName: () => Effect.sync(() => branch),
              resolveCommit: () => Effect.sync(() => ({ commitSha: main })),
              fetchRemoteTrackingBranch: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
  const start = ({ threadId, run }: IncidentFixes.IncidentFixClaim) =>
    Effect.sync(() => {
      if (run === null) workers.set(threadId, "running");
      return threadId;
    });
  return {
    rebuild,
    start,
    workers,
    archived,
    refused,
    deleted,
    clearDefaultBranch: () => {
      branch = null;
    },
    settled,
    limited,
    rejectAncestry: () => {
      descendsFromStart = false;
    },
    advanceMain: () => {
      main = "2".repeat(40);
    },
  };
};

it.layer(Sqlite.layerMemory)("IncidentFixes", (it) => {
  it.effect(
    "concurrent selectors adopt the worker while tracking-only and stale incidents stay idle",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt) + 3 * 60 * 60 * 1000);
        const { rebuild, start, workers } = harness();
        const claims = yield* rebuild;
        const requested = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const starter = yield* claims
          .withClaim(request, projectId, (claim) =>
            Deferred.succeed(requested, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(start(claim)),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(requested);
        const doctor = yield* claims.withClaim(request, projectId, start).pipe(Effect.forkChild);
        const monitoring = yield* claims
          .withClaim(request, projectId, start)
          .pipe(Effect.forkChild);
        const tracking = yield* claims
          .withClaim(
            { ...request, incidentId: 100, disposition: "tracking", reproduced: true },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        const stale = yield* claims
          .withClaim(
            { ...request, incidentId: 101, lastSeenAt: "2026-12-09T00:00:00.000Z" },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        expect(tracking.reason).toBe("ineligible");
        expect(stale.reason).toBe("ineligible");
        yield* Deferred.succeed(release, undefined);
        const winner = yield* Fiber.join(starter);
        expect(yield* Fiber.join(doctor)).toBe(winner);
        expect(yield* Fiber.join(monitoring)).toBe(winner);
        expect(workers.size).toBe(1);
      }),
  );

  it.effect("recovers an unknown launch with the same ids after rebuilding the service", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, advanceMain } = harness();
      const input = { ...request, incidentId: 9689, reproduced: true };
      const claims = yield* rebuild;
      const lost = yield* claims
        .withClaim(input, projectId, (claim) =>
          Effect.fail({ commandId: claim.commandId, threadId: claim.threadId }),
        )
        .pipe(Effect.flip);
      advanceMain();
      const recovered = yield* rebuild;
      const actual = yield* recovered.withClaim(input, projectId, (claim) =>
        start(claim).pipe(Effect.as({ commandId: claim.commandId, threadId: claim.threadId })),
      );
      expect(actual).toEqual(lost);
      expect(yield* recovered.withClaim(input, projectId, start)).toBe(actual.threadId);
      expect(workers.size).toBe(1);
    }),
  );

  it.effect("keeps an interrupted worker available for recovery instead of starting another", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers } = harness();
      const input = { ...request, incidentId: 9691, reproduced: true };
      const claims = yield* rebuild;
      const first = yield* claims.withClaim(input, projectId, start);
      workers.set(first, "interrupted");
      expect(yield* claims.withClaim(input, projectId, start)).toBe(first);
      expect(workers.size).toBe(1);
    }),
  );

  it.effect("stops at two failed runs on a main SHA and permits a new run on a new SHA", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, archived, settled, advanceMain } = harness();
      const input = { ...request, incidentId: 9690, reproduced: true };
      const claims = yield* rebuild;
      const first = yield* claims.withClaim(input, projectId, start);
      workers.set(first, "failed");
      settled.add(first);
      const second = yield* claims.withClaim(input, projectId, start);
      expect(second).not.toBe(first);
      expect(archived.has(first)).toBe(true);
      workers.set(second, "failed");
      settled.add(second);
      const restarted = yield* rebuild;
      expect((yield* restarted.withClaim(input, projectId, start).pipe(Effect.flip)).reason).toBe(
        "blocked",
      );
      expect(workers.size).toBe(2);
      advanceMain();
      const third = yield* restarted.withClaim(input, projectId, start);
      expect(third).not.toBe(second);
      expect(workers.size).toBe(3);
    }),
  );

  it.effect("retirement after a usage limit or interruption never consumes a fix failure", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, archived, limited, settled } = harness();
      const input = { ...request, incidentId: 9692, reproduced: true };
      const claims = yield* rebuild;
      const first = yield* claims.withClaim(input, projectId, start);
      workers.set(first, "failed");
      limited.add(first);
      expect(yield* claims.withClaim(input, projectId, start)).toBe(first);
      settled.add(first);
      const second = yield* claims.withClaim(input, projectId, start);
      expect(archived.has(first)).toBe(true);
      workers.set(second, "interrupted");
      settled.add(second);
      const third = yield* claims.withClaim(input, projectId, start);
      expect(third).not.toBe(second);
      expect(archived.has(second)).toBe(true);
    }),
  );

  it.effect("retires a completed worker only after the incident recurs", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, archived } = harness();
      const input = { ...request, incidentId: 9693, reproduced: true };
      const claims = yield* rebuild;
      const first = yield* claims.withClaim(input, projectId, start);
      workers.set(first, "completed");
      expect(yield* claims.withClaim(input, projectId, start)).toBe(first);
      const recurring = { ...input, lastSeenAt: "2026-12-11T01:00:00.000Z" };
      yield* TestClock.setTime(Date.parse(recurring.lastSeenAt));
      expect(yield* claims.withClaim(recurring, projectId, start)).not.toBe(first);
      expect(archived.has(first)).toBe(true);
    }),
  );

  it.effect("recovers an accepted retirement with the archive receipt time", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, archived } = harness();
      const input = { ...request, incidentId: 9714, reproduced: true };
      const claims = yield* rebuild;
      const worker = yield* claims.withClaim(input, projectId, start);
      workers.set(worker, "completed");
      archived.add(worker);
      const sql = yield* SqlClient.SqlClient;
      const commandId = `${worker}:retire:123`;
      yield* sql`
        UPDATE incident_fix_attempts SET retire_outcome = 'fixed', retire_command_id = ${commandId}
        WHERE incident_id = ${input.incidentId}
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES (${commandId}, 'thread', ${worker}, ${createdAt}, 1, 'accepted')
      `;
      const restarted = yield* rebuild;
      expect((yield* restarted.withClaim(input, projectId, start).pipe(Effect.flip)).reason).toBe(
        "resolved",
      );
      expect(
        yield* sql`SELECT outcome, finished_at FROM incident_fix_attempts WHERE incident_id = ${input.incidentId}`,
      ).toEqual([{ outcome: "fixed", finished_at: createdAt }]);
    }),
  );

  it.effect(
    "clears retirement state while keeping the report when guarded retirement refuses",
    () =>
      Effect.gen(function* () {
        const { rebuild, start, workers, advanceMain, refused } = harness();
        const input = { ...request, incidentId: 9715, reproduced: true };
        const claims = yield* rebuild;
        const worker = yield* claims.withClaim(input, projectId, start);
        workers.set(worker, "completed");
        advanceMain();
        refused.add(worker);
        expect(
          (yield* claims
            .reportOutcome(
              { incidentId: input.incidentId, threadId: worker, outcome: "fixed" },
              worker,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("retire-failed");
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT retire_outcome, pending_outcome FROM incident_fix_attempts WHERE incident_id = ${input.incidentId}`,
        ).toEqual([{ retire_outcome: null, pending_outcome: "fixed" }]);
      }),
  );

  it.effect("requires a worker or launcher and branch progress to report a fix", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, advanceMain } = harness();
      const input = { ...request, incidentId: 9716, reproduced: true };
      const claims = yield* rebuild;
      const worker = yield* claims.withClaim(input, projectId, start);
      workers.set(worker, "completed");
      const report = { incidentId: input.incidentId, threadId: worker, outcome: "fixed" as const };
      expect(
        (yield* claims.reportOutcome(report, ThreadId.make("unrelated")).pipe(Effect.flip)).reason,
      ).toBe("outcome-access");
      expect((yield* claims.reportOutcome(report, worker).pipe(Effect.flip)).reason).toBe(
        "main-unchanged",
      );
      advanceMain();
      yield* claims.reportOutcome(report, launcher);
    }),
  );

  it.effect("refuses a fixed report after a branch rewrite that drops the starting commit", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, advanceMain, rejectAncestry } = harness();
      const input = { ...request, incidentId: 9717, reproduced: true };
      const claims = yield* rebuild;
      const worker = yield* claims.withClaim(input, projectId, start);
      workers.set(worker, "completed");
      advanceMain();
      rejectAncestry();
      expect(
        (yield* claims
          .reportOutcome(
            { incidentId: input.incidentId, threadId: worker, outcome: "fixed" },
            launcher,
          )
          .pipe(Effect.flip)).reason,
      ).toBe("main-unchanged");
    }),
  );

  it.effect("honors a reported fix until evidence recurs", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(createdAt));
      const { rebuild, start, workers, archived, advanceMain } = harness();
      const input = { ...request, incidentId: 9694, reproduced: true };
      const claims = yield* rebuild;
      const first = yield* claims.withClaim(input, projectId, start);
      workers.set(first, "completed");
      advanceMain();
      yield* claims.reportOutcome(
        {
          incidentId: input.incidentId,
          threadId: first,
          outcome: "fixed",
        },
        first,
      );
      expect(archived.has(first)).toBe(true);
      expect((yield* claims.withClaim(input, projectId, start).pipe(Effect.flip)).reason).toBe(
        "resolved",
      );
      const recurring = { ...input, lastSeenAt: "2026-12-11T01:00:00.000Z" };
      yield* TestClock.setTime(Date.parse(recurring.lastSeenAt));
      expect(yield* claims.withClaim(recurring, projectId, start)).not.toBe(first);
    }),
  );

  it.effect("a deleted worker releases its claim without attempting to reopen it", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, deleted, archived } = harness();
      const input = { ...request, incidentId: 9695, reproduced: true };
      const claims = yield* rebuild;
      const first = yield* claims.withClaim(input, projectId, start);
      workers.set(first, "completed");
      deleted.add(first);
      expect(yield* claims.withClaim(input, projectId, start)).not.toBe(first);
      expect(archived.has(first)).toBe(false);
    }),
  );

  it.effect("rebinds evidence to a registered project until a worker holds the claim", () =>
    Effect.gen(function* () {
      const { rebuild, start } = harness();
      const claims = yield* rebuild;
      const other = ProjectId.make("correct-project");
      const receipt = {
        incidentFix: { ...request, incidentId: 9696, reproduced: true },
        projectId,
        threadId: ThreadId.make("evidence"),
        code: "run_failures" as const,
        receiptId: "receipt-1",
        observedAt: "1970-01-01T00:00:00.000Z",
      };
      yield* claims.recordOccurrence(receipt);
      yield* claims.recordOccurrence({ ...receipt, projectId: other });
      expect((yield* claims.fromEvidence([receipt.threadId], receipt.code))[0]?.projectId).toBe(
        other,
      );
      yield* claims.withClaim(receipt.incidentFix, other, start);
      expect((yield* claims.recordOccurrence(receipt).pipe(Effect.flip)).reason).toBe(
        "wrong-project",
      );
    }),
  );

  it.effect("gives a specific refusal when origin has no known default branch", () =>
    Effect.gen(function* () {
      const { rebuild, start, clearDefaultBranch } = harness();
      const claims = yield* rebuild;
      clearDefaultBranch();
      expect(
        (yield* claims
          .withClaim({ ...request, incidentId: 9697, reproduced: true }, projectId, start)
          .pipe(Effect.flip)).reason,
      ).toBe("no-default-branch");
    }),
  );

  it.effect("refuses an incident routed outside its owning environment", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers } = harness();
      const claims = yield* rebuild;
      const error = yield* claims
        .withClaim(
          { ...request, environmentId: EnvironmentId.make("elsewhere"), reproduced: true },
          projectId,
          start,
        )
        .pipe(Effect.flip);
      expect(error.reason).toBe("wrong-environment");
      expect(workers.size).toBe(0);
    }),
  );
});
