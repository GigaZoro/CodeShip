import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { IncidentFixPlatform, IncidentFixRequest } from "@t3tools/contracts/monitoring";
import type {
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Project from "../project/ProjectService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as IncidentFixes from "./IncidentFixes.ts";

const isIncidentFixError = Schema.is(IncidentFixes.IncidentFixError);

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

interface HarnessOptions {
  readonly hostOs?: IncidentFixPlatform;
  readonly peers?: ReadonlyArray<PeerLinkSummary>;
  readonly beforeResolve?: Effect.Effect<void>;
}

const harness = (options: HarnessOptions = {}) => {
  let main = "1".repeat(40);
  let ancestryResult: { readonly exitCode: number } | null = { exitCode: 0 };
  let fetchFails = false;
  let hostOs: IncidentFixPlatform = options.hostOs ?? "linux";
  const workers = new Map<ThreadId, OrchestrationV2RunStatus>();
  const archived = new Set<ThreadId>();
  const refused = new Set<ThreadId>();
  const deleted = new Set<ThreadId>();
  const missingProjects = new Set<ProjectId>();
  let branch: string | null = "trunk";
  const settled = new Set<ThreadId>();
  const limited = new Set<ThreadId>();
  const awaitingCommand = new Set<ThreadId>();
  const watchingPullRequest = new Set<ThreadId>();
  let peerProbes = 0;
  const stamp = DateTime.makeUnsafe(createdAt);

  const rebuild = IncidentFixes.IncidentFixes.pipe(
    Effect.provide(
      IncidentFixes.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(environmentId),
              getDescriptor: Effect.sync(
                () =>
                  ({
                    environmentId,
                    label: "Owning machine",
                    platform: { os: hostOs, arch: "x64" },
                    serverVersion: "test",
                  }) as unknown as ExecutionEnvironmentDescriptor,
              ),
            }),
            ...(options.peers === undefined
              ? []
              : [
                  Layer.mock(PeerLinks.PeerLinks)({
                    list: Effect.sync(() => {
                      peerProbes += 1;
                      return options.peers ?? [];
                    }),
                    names: Effect.succeed(options.peers),
                  }),
                ]),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.sync(() =>
                  workers.has(threadId)
                    ? ({
                        id: threadId,
                        projectId,
                        launchedFrom: { threadId: launcher },
                        activeRunId: null,
                        latestRunId: runId,
                        status: workers.get(threadId),
                        pendingRuntimeRequest: null,
                        pendingBackgroundTasks: watchingPullRequest.has(threadId)
                          ? [
                              {
                                taskId: "pull-request-watch:example.test/app#1",
                                kind: "monitor",
                                awaited: true,
                              },
                            ]
                          : [],
                        archivedAt: archived.has(threadId) ? stamp : null,
                        settledAt: settled.has(threadId) ? stamp : null,
                        deletedAt: deleted.has(threadId) ? stamp : null,
                        lastErrorClass: limited.has(threadId) ? "usage_limit" : null,
                      } as unknown as OrchestrationV2ThreadShell)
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
                      subagents: awaitingCommand.has(threadId)
                        ? [{ origin: "app_owned", status: "running", updatedAt: stamp }]
                        : [],
                    }) as never,
                ),
            }),
            Layer.mock(Project.ProjectService)({
              getById: (id) =>
                Effect.sync(() =>
                  missingProjects.has(id)
                    ? Option.none()
                    : Option.some({
                        id,
                        title: "CodeShip",
                        workspaceRoot: "/workspace/codeship",
                        defaultModelSelection: null,
                        scripts: [],
                        createdAt,
                        updatedAt: createdAt,
                        deletedAt: null,
                      }),
                ),
            }),
            Layer.mock(VcsProcess.VcsProcess)({
              run: () => {
                const current = ancestryResult;
                return current === null
                  ? Effect.fail(new Error("git spawn failed") as never)
                  : Effect.sync(
                      () =>
                        ({
                          exitCode: current.exitCode,
                          stdout: "",
                        }) as VcsProcess.VcsProcessOutput,
                    );
              },
            }),
            Layer.mock(Git.GitVcsDriver)({
              resolveDefaultBranchName: () => Effect.sync(() => branch),
              resolveCommit: () =>
                Effect.map(options.beforeResolve ?? Effect.void, () => ({ commitSha: main })),
              fetchRemoteTrackingBranch: () =>
                fetchFails ? Effect.fail(new Error("fetch timed out") as never) : Effect.void,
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
    missingProjects,
    setHostOs: (next: IncidentFixPlatform) => {
      hostOs = next;
    },
    clearDefaultBranch: () => {
      branch = null;
    },
    settled,
    limited,
    awaitingCommand,
    watchingPullRequest,
    peerProbes: () => peerProbes,
    rejectAncestry: () => {
      ancestryResult = { exitCode: 1 };
    },
    setAncestryResult: (next: { readonly exitCode: number } | null) => {
      ancestryResult = next;
    },
    setFetchFails: (next: boolean) => {
      fetchFails = next;
    },
    advanceMain: () => {
      main = "2".repeat(40);
    },
  };
};

const quietEvents = EventSink.EventSinkV2.of({
  latestSequence: () => Effect.succeed(0),
  stream: () => Stream.never,
} as never);

const incidentState = Effect.fn("incidentState")(function* (incidentId: number) {
  const sql = yield* SqlClient.SqlClient;
  const [incident] = yield* sql<{
    readonly claimRevision: number;
    readonly requiredPlatform: string | null;
    readonly pendingOwner: string | null;
    readonly lastSeenAt: string;
  }>`
    SELECT claim_revision AS "claimRevision",
           required_platform AS "requiredPlatform",
           pending_owner_reason AS "pendingOwner",
           last_seen_at AS "lastSeenAt"
    FROM monitoring_incidents WHERE incident_id = ${incidentId}
  `;
  const [latestAttempt] = yield* sql<{ readonly entryPoint: string; readonly outcome: string }>`
    SELECT ordinal,
           entry_point AS "entryPoint",
           claim_revision AS "claimRevision",
           launch_command_id AS "launchCommandId",
           launch_thread_id AS "launchThreadId",
           launch_message_id AS "launchMessageId",
           outcome
    FROM incident_fix_attempts WHERE incident_id = ${incidentId} ORDER BY ordinal DESC LIMIT 1
  `;
  const history = yield* sql<{ readonly event_type: string }>`
    SELECT event_type FROM incident_claim_history WHERE incident_id = ${incidentId} ORDER BY id
  `;
  return {
    ...incident,
    latestAttempt: latestAttempt ?? null,
    history: history.map((entry) => entry.event_type),
  };
});

it.layer(Sqlite.layerMemory)("IncidentFixes", (it) => {
  it.effect(
    "concurrent selectors across entry points adopt one worker while tracking-only and stale incidents stay idle",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt) + 3 * 60 * 60 * 1000);
        const { rebuild, start, workers } = harness();
        const claims = yield* rebuild;
        const requested = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const starter = yield* claims
          .withClaim({ ...request, entryPoint: "starter" }, projectId, (claim) =>
            Deferred.succeed(requested, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(start(claim)),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(requested);
        const doctor = yield* claims
          .withClaim({ ...request, entryPoint: "chat_doctor" }, projectId, start)
          .pipe(Effect.forkChild);
        const monitoring = yield* claims
          .withClaim({ ...request, entryPoint: "monitoring" }, projectId, start)
          .pipe(Effect.forkChild);
        const manual = yield* claims
          .withClaim({ ...request, entryPoint: "manual" }, projectId, start)
          .pipe(Effect.forkChild);
        const peer = yield* claims
          .withClaim({ ...request, entryPoint: "peer" }, projectId, start)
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
        expect(yield* Fiber.join(manual)).toBe(winner);
        expect(yield* Fiber.join(peer)).toBe(winner);
        expect(workers.size).toBe(1);
        const state = yield* incidentState(request.incidentId);
        expect(state.claimRevision).toBe(1);
        expect(state.latestAttempt?.entryPoint).toBe("starter");
        expect(state.history.filter((event) => event === "claimed")).toHaveLength(1);
        expect(state.history.filter((event) => event === "reattached")).toHaveLength(4);
      }),
  );

  it.effect.each([
    ["starter", 9740],
    ["chat_doctor", 9741],
    ["monitoring", 9742],
    ["manual", 9743],
    ["peer", 9744],
  ] as const)("accepts a live worker's own outcome after a %s launch", ([entryPoint, incidentId]) =>
    Effect.gen(function* () {
      const { rebuild, start } = harness();
      const claims = yield* rebuild;
      const worker = yield* claims.withClaim(
        { ...request, incidentId, entryPoint, reproduced: true },
        projectId,
        (claim) => start(claim).pipe(Effect.as(claim)),
      );
      const { threadId, fencingRevision } = worker;
      expect(
        yield* claims.reportOutcome(
          { incidentId, threadId, fencingRevision, outcome: "fixed" },
          threadId,
        ),
      ).toEqual({ pending: true });
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT entry_point, outcome, pending_outcome FROM incident_fix_attempts WHERE incident_id = ${incidentId}`,
      ).toEqual([{ entry_point: entryPoint, outcome: "open", pending_outcome: "fixed" }]);
    }),
  );

  it.effect(
    "does not launch if an occurrence marks the incident tracking-only during the branch lookup",
    () =>
      Effect.gen(function* () {
        const resolving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const { rebuild, start, workers } = harness({
          beforeResolve: Deferred.succeed(resolving, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        });
        const claims = yield* rebuild;
        const input = { ...request, incidentId: 9724, reproduced: true };
        const pending = yield* claims
          .withClaim(input, projectId, start)
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(resolving);
        yield* claims.recordOccurrence({
          incidentFix: { ...input, disposition: "tracking" },
          projectId,
          threadId: ThreadId.make("tracking-evidence"),
          code: "run_failures",
          receiptId: "tracking-receipt",
          observedAt: "1970-01-01T00:00:00.000Z",
        });
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "Failure",
          failure: { reason: "ineligible" },
        });
        expect(workers.size).toBe(0);
        expect((yield* incidentState(input.incidentId)).latestAttempt).toBeNull();
      }),
  );

  it.effect(
    "recovers persisted launch identity and fencing revision after restart before the worker thread is recorded",
    () =>
      Effect.gen(function* () {
        const { rebuild, start, workers, advanceMain } = harness();
        const input = { ...request, incidentId: 9689, reproduced: true };
        const claims = yield* rebuild;
        const lost = yield* claims
          .withClaim(input, projectId, (claim) =>
            Effect.fail({
              commandId: claim.commandId,
              threadId: claim.threadId,
              firstMessageId: claim.firstMessageId,
              fencingRevision: claim.fencingRevision,
            }),
          )
          .pipe(Effect.flip);
        if (isIncidentFixError(lost)) return yield* Effect.die(lost);
        advanceMain();
        const recovered = yield* rebuild;
        const actual = yield* recovered.withClaim(input, projectId, (claim) =>
          start(claim).pipe(
            Effect.as({
              commandId: claim.commandId,
              threadId: claim.threadId,
              firstMessageId: claim.firstMessageId,
              fencingRevision: claim.fencingRevision,
            }),
          ),
        );
        expect(actual).toEqual(lost);
        expect(yield* recovered.withClaim(input, projectId, start)).toBe(actual.threadId);
        expect(workers.size).toBe(1);
        const state = yield* incidentState(input.incidentId);
        expect(state.latestAttempt).toMatchObject({
          ordinal: 1,
          claimRevision: lost.fencingRevision,
          launchCommandId: lost.commandId,
          launchThreadId: lost.threadId,
          launchMessageId: lost.firstMessageId,
        });
      }),
  );

  it.effect("rejects stale callbacks by thread ID or fencing revision without mutating state", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, settled, archived, advanceMain } = harness();
      const input = { ...request, incidentId: 9720, reproduced: true };
      const claims = yield* rebuild;
      const firstClaim = yield* claims.withClaim(input, projectId, (claim) =>
        start(claim).pipe(Effect.as(claim)),
      );
      expect(firstClaim.fencingRevision).toBe(1);

      // Fail attempt 1 so attempt 2 mints fencingRevision = 2.
      workers.set(firstClaim.threadId, "failed");
      settled.add(firstClaim.threadId);
      const secondClaim = yield* claims.withClaim(input, projectId, (claim) =>
        start(claim).pipe(Effect.as(claim)),
      );
      expect(secondClaim.fencingRevision).toBe(2);
      expect(archived.has(firstClaim.threadId)).toBe(true);

      workers.set(secondClaim.threadId, "completed");
      advanceMain();

      // Stale threadId callback from attempt 1 is rejected.
      const staleThread = yield* claims
        .reportOutcome(
          {
            incidentId: input.incidentId,
            threadId: firstClaim.threadId,
            outcome: "fixed",
            fencingRevision: firstClaim.fencingRevision,
          },
          firstClaim.threadId,
        )
        .pipe(Effect.flip);
      expect(staleThread.reason).toBe("stale-callback");

      // Stale fencingRevision on attempt 2's threadId is also rejected.
      const staleRevision = yield* claims
        .reportOutcome(
          {
            incidentId: input.incidentId,
            threadId: secondClaim.threadId,
            outcome: "fixed",
            fencingRevision: 1,
          },
          secondClaim.threadId,
        )
        .pipe(Effect.flip);
      expect(staleRevision.reason).toBe("stale-callback");

      // Attempt 2 remains open and untouched; valid revision succeeds.
      expect((yield* incidentState(input.incidentId)).latestAttempt?.outcome).toBe("open");
      yield* claims.reportOutcome(
        {
          incidentId: input.incidentId,
          threadId: secondClaim.threadId,
          outcome: "fixed",
          fencingRevision: secondClaim.fencingRevision,
        },
        secondClaim.threadId,
      );
      const finalState = yield* incidentState(input.incidentId);
      expect(finalState.latestAttempt?.outcome).toBe("fixed");
      expect(finalState.history.filter((event) => event === "stale_rejected")).toHaveLength(2);
    }),
  );

  it.effect(
    "checks live project existence on both new and open attempts and preserves visible pending owner",
    () =>
      Effect.gen(function* () {
        const { rebuild, start, workers, missingProjects } = harness();
        const claims = yield* rebuild;

        // Missing project on a new incident refuses cleanly and never starts a worker.
        const missingId = ProjectId.make("deleted-project");
        missingProjects.add(missingId);
        const newRefusal = yield* claims
          .withClaim({ ...request, incidentId: 9721, reproduced: true }, missingId, start)
          .pipe(Effect.flip);
        expect(newRefusal.reason).toBe("unknown-project");
        expect(workers.size).toBe(0);

        // Existing open attempt whose project disappears refuses reattach AND progress transition.
        const openInput = { ...request, incidentId: 9722, reproduced: true };
        const worker = yield* claims.withClaim(openInput, projectId, start);
        workers.set(worker, "completed");
        missingProjects.add(projectId);

        const reattachRefusal = yield* claims
          .withClaim(openInput, projectId, start)
          .pipe(Effect.flip);
        expect(reattachRefusal.reason).toBe("unknown-project");
        const outcomeRefusal = yield* claims
          .reportOutcome(
            { incidentId: openInput.incidentId, threadId: worker, outcome: "abandoned" },
            worker,
          )
          .pipe(Effect.flip);
        expect(outcomeRefusal.reason).toBe("unknown-project");
        const state = yield* incidentState(openInput.incidentId);
        expect(state.pendingOwner).toContain("registered project");
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT pending_outcome FROM incident_fix_attempts WHERE incident_id = ${openInput.incidentId}`,
        ).toEqual([{ pending_outcome: null }]);
      }),
  );

  it.effect(
    "enforces platform-matched worker placement and names a matching reachable peer when mismatched",
    () =>
      Effect.gen(function* () {
        const linuxPeer = {
          environmentId: EnvironmentId.make("vps-linux"),
          label: "Linux VPS",
          status: "reachable" as const,
          platform: { os: "linux" as const, arch: "x64" as const },
        } as unknown as PeerLinkSummary;
        const { rebuild, start, workers, setHostOs } = harness({
          hostOs: "darwin",
          peers: [linuxPeer],
        });
        const claims = yield* rebuild;
        const incidentInput: IncidentFixRequest = {
          ...request,
          incidentId: 9723,
          reproduced: true,
          platform: "linux",
        };
        yield* claims.recordOccurrence({
          incidentFix: incidentInput,
          projectId,
          threadId: ThreadId.make("evidence-linux"),
          code: "run_failures",
          receiptId: "receipt-linux-1",
          observedAt: "1970-01-01T00:00:00.000Z",
        });

        // Running on darwin refuses a linux incident and names the reachable Linux peer.
        const mismatch = yield* claims.withClaim(incidentInput, projectId, start).pipe(Effect.flip);
        expect(mismatch.reason).toBe("wrong-platform");
        expect(mismatch.message).toContain("Linux VPS (vps-linux)");
        expect(workers.size).toBe(0);
        const pending = yield* incidentState(incidentInput.incidentId);
        expect(pending.requiredPlatform).toBe("linux");
        expect(pending.pendingOwner).toContain("Linux VPS (vps-linux)");
        expect(pending.history.includes("platform_mismatch")).toBe(true);

        // On a matching linux host, the fix claims and launches cleanly.
        setHostOs("linux");
        const worker = yield* claims.withClaim(incidentInput, projectId, start);
        expect(worker).toBe("incident-fix:9723:1");
        expect(workers.size).toBe(1);
        expect((yield* incidentState(incidentInput.incidentId)).pendingOwner).toBeNull();
      }),
  );

  it.effect(
    "enforces the capped whole-commit revert path (same platform, 45m refused, no fix queued, 2/day across restarts)",
    () =>
      Effect.gen(function* () {
        const verdictAt = "2026-12-21T10:00:00.000Z";
        const verdictMs = Date.parse(verdictAt);
        const { rebuild, start, workers } = harness({ hostOs: "linux" });
        const claims = yield* rebuild;
        const baseRevert = {
          culpritSha: "abcdef1234567",
          culpritPlatform: "linux" as const,
          verdictAt,
          landingRefused: true,
          fixQueued: false,
        };

        // 1. Before 45 minutes: refused.
        yield* TestClock.setTime(verdictMs + 44 * 60 * 1000);
        const tooSoon = yield* claims
          .withClaim(
            { ...request, incidentId: 9730, reproduced: true, revert: baseRevert },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        expect(tooSoon.reason).toBe("revert-not-allowed");

        // Advance to 45 minutes after verdict.
        yield* TestClock.setTime(verdictMs + 45 * 60 * 1000);

        // 2. Wrong platform culprit: refused.
        const wrongPlatform = yield* claims
          .withClaim(
            {
              ...request,
              incidentId: 9731,
              reproduced: true,
              revert: { ...baseRevert, culpritPlatform: "windows" },
            },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        expect(wrongPlatform.reason).toBe("revert-not-allowed");

        // 3. Landing not refused: refused.
        const notRefused = yield* claims
          .withClaim(
            {
              ...request,
              incidentId: 9732,
              reproduced: true,
              revert: { ...baseRevert, landingRefused: false },
            },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        expect(notRefused.reason).toBe("revert-not-allowed");

        // 4. Fix queued: refused.
        const fixQueued = yield* claims
          .withClaim(
            {
              ...request,
              incidentId: 9733,
              reproduced: true,
              revert: { ...baseRevert, fixQueued: true },
            },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        expect(fixQueued.reason).toBe("revert-not-allowed");
        expect(workers.size).toBe(0);

        // 5. Two eligible reverts succeed on the same UTC day and carry land-main approval instructions.
        const firstClaim = yield* claims.withClaim(
          { ...request, incidentId: 9734, reproduced: true, revert: baseRevert },
          projectId,
          (claim) => start(claim).pipe(Effect.as(claim)),
        );
        expect(firstClaim.revertAuthorized).toEqual({
          culpritSha: baseRevert.culpritSha,
          platform: "linux",
        });
        expect(IncidentFixes.incidentWorkerInstructions(firstClaim)).toContain(
          "land-main's approval path",
        );

        const secondClaim = yield* claims.withClaim(
          { ...request, incidentId: 9735, reproduced: true, revert: baseRevert },
          projectId,
          (claim) => start(claim).pipe(Effect.as(claim)),
        );
        expect(secondClaim.revertAuthorized?.culpritSha).toBe(baseRevert.culpritSha);

        // 6. Third revert on the same UTC day is blocked even after restarting the service.
        const restarted = yield* rebuild;
        yield* restarted.recordOccurrence({
          incidentFix: { ...request, incidentId: 9736, reproduced: true },
          projectId,
          threadId: ThreadId.make("revert-evidence"),
          code: "run_failures",
          receiptId: "revert-receipt",
          observedAt: verdictAt,
        });
        const thirdRefused = yield* restarted
          .withClaim(
            { ...request, incidentId: 9736, reproduced: true, revert: baseRevert },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        expect(thirdRefused.reason).toBe("revert-cap-reached");
        expect(workers.size).toBe(2);
        expect((yield* incidentState(9736)).pendingOwner).toBe(thirdRefused.message);

        // 7. Next UTC day resets the daily revert allowance.
        yield* TestClock.setTime(Date.parse("2026-12-22T01:00:00.000Z"));
        const nextDay = yield* restarted.withClaim(
          { ...request, incidentId: 9737, reproduced: true, revert: baseRevert },
          projectId,
          start,
        );
        expect(nextDay).toBe("incident-fix:9737:1");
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

  it.effect(
    "stops at two failed runs on a main SHA across restarts and permits a new run on a new SHA",
    () =>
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
        const blockedState = yield* incidentState(input.incidentId);
        expect(blockedState.pendingOwner).toContain("Blocked-Needs-Human");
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
      expect((yield* incidentState(input.incidentId)).lastSeenAt).toBe(recurring.lastSeenAt);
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

  it.effect(
    "refuses an incident routed outside its owning environment and records pending owner",
    () =>
      Effect.gen(function* () {
        const { rebuild, start, workers } = harness();
        const claims = yield* rebuild;
        const foreignEnv = EnvironmentId.make("elsewhere");
        yield* claims.recordOccurrence({
          incidentFix: {
            ...request,
            incidentId: 9698,
            environmentId: foreignEnv,
            platform: "linux",
            reproduced: true,
          },
          ownerLabel: "Foreign Box",
          projectId,
          threadId: ThreadId.make("evidence-foreign"),
          code: "run_failures",
          receiptId: "receipt-foreign",
          observedAt: "1970-01-01T00:00:00.000Z",
        });
        const error = yield* claims
          .withClaim(
            { ...request, incidentId: 9698, environmentId: foreignEnv, platform: "windows" },
            projectId,
            start,
          )
          .pipe(Effect.flip);
        expect(error.reason).toBe("wrong-environment");
        expect(error.message).toContain("Foreign Box");
        expect(workers.size).toBe(0);
        const state = yield* incidentState(9698);
        expect(state.pendingOwner).toContain("Foreign Box");
        expect(state.requiredPlatform).toBe("linux");
      }),
  );

  it.effect(
    "counts a refused fixed report as failed on recurrence and blocks after two failures",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-11T01:00:00.000Z"));
        const { rebuild, start, workers, archived } = harness();
        const claims = yield* rebuild;
        const input = { ...request, incidentId: 9751, reproduced: true };

        const first = yield* claims.withClaim(input, projectId, start);
        workers.set(first, "completed");
        expect(
          (yield* claims
            .reportOutcome(
              { incidentId: input.incidentId, threadId: first, outcome: "fixed" },
              first,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("main-unchanged");
        expect(archived.has(first)).toBe(false);

        const recurredOnce = { ...input, lastSeenAt: "2026-12-11T00:30:00.000Z" };
        const second = yield* claims.withClaim(recurredOnce, projectId, start);
        expect(second).not.toBe(first);
        expect(archived.has(first)).toBe(true);

        workers.set(second, "completed");
        expect(
          (yield* claims
            .reportOutcome(
              { incidentId: input.incidentId, threadId: second, outcome: "fixed" },
              second,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("main-unchanged");

        const recurredTwice = { ...input, lastSeenAt: "2026-12-11T00:45:00.000Z" };
        expect(
          (yield* claims.withClaim(recurredTwice, projectId, start).pipe(Effect.flip)).reason,
        ).toBe("blocked");
        expect(archived.has(second)).toBe(true);
      }),
  );

  it.effect("retires a refused fixed report as abandoned when the worker thread is archived", () =>
    Effect.gen(function* () {
      const { rebuild, start, workers, archived } = harness();
      const claims = yield* rebuild;
      const sql = yield* SqlClient.SqlClient;
      const input = { ...request, incidentId: 9752, reproduced: true };

      const first = yield* claims.withClaim(input, projectId, start);
      workers.set(first, "completed");
      expect(
        (yield* claims
          .reportOutcome({ incidentId: input.incidentId, threadId: first, outcome: "fixed" }, first)
          .pipe(Effect.flip)).reason,
      ).toBe("main-unchanged");

      archived.add(first);
      const second = yield* claims.withClaim(input, projectId, start);
      expect(second).not.toBe(first);
      expect(
        yield* sql<{ readonly ordinal: number; readonly outcome: string }>`
            SELECT ordinal, outcome FROM incident_fix_attempts
            WHERE incident_id = ${input.incidentId} ORDER BY ordinal ASC
          `,
      ).toEqual([
        { ordinal: 1, outcome: "abandoned" },
        { ordinal: 2, outcome: "open" },
      ]);
    }),
  );

  it.effect(
    "keeps a transient fetch-failed pending outcome open until fetch recovers and resolves on retry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt));
        const { rebuild, start, workers, archived, advanceMain, setFetchFails } = harness();
        const claims = yield* rebuild;
        const sql = yield* SqlClient.SqlClient;
        const input = { ...request, incidentId: 9753, reproduced: true };

        const first = yield* claims.withClaim(input, projectId, start);
        workers.set(first, "completed");
        advanceMain();
        setFetchFails(true);
        expect(
          (yield* claims
            .reportOutcome(
              { incidentId: input.incidentId, threadId: first, outcome: "fixed" },
              first,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("fetch-failed");
        expect(
          yield* sql<{
            readonly outcome: string;
            readonly pending_outcome: string | null;
            readonly outcome_refusal: string | null;
          }>`
            SELECT outcome, pending_outcome, outcome_refusal FROM incident_fix_attempts
            WHERE incident_id = ${input.incidentId}
          `,
        ).toEqual([{ outcome: "open", pending_outcome: "fixed", outcome_refusal: null }]);
        expect(archived.has(first)).toBe(false);

        setFetchFails(false);
        expect((yield* claims.withClaim(input, projectId, start).pipe(Effect.flip)).reason).toBe(
          "resolved",
        );
        expect(archived.has(first)).toBe(true);
        expect(
          yield* sql<{ readonly outcome: string; readonly outcome_refusal: string | null }>`
            SELECT outcome, outcome_refusal FROM incident_fix_attempts
            WHERE incident_id = ${input.incidentId}
          `,
        ).toEqual([{ outcome: "fixed", outcome_refusal: null }]);
      }),
  );

  it.effect(
    "treats git ancestry exit errors as transient instead of permanently refusing as main-unchanged",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt));
        const { rebuild, start, workers, archived, advanceMain, setAncestryResult } = harness();
        const claims = yield* rebuild;
        const sql = yield* SqlClient.SqlClient;
        const input = { ...request, incidentId: 9754, reproduced: true };

        const first = yield* claims.withClaim(input, projectId, start);
        workers.set(first, "completed");
        advanceMain();
        setAncestryResult({ exitCode: 128 });
        expect(
          (yield* claims
            .reportOutcome(
              { incidentId: input.incidentId, threadId: first, outcome: "fixed" },
              first,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("unavailable");
        expect(
          yield* sql<{
            readonly outcome: string;
            readonly pending_outcome: string | null;
            readonly outcome_refusal: string | null;
          }>`
            SELECT outcome, pending_outcome, outcome_refusal FROM incident_fix_attempts
            WHERE incident_id = ${input.incidentId}
          `,
        ).toEqual([{ outcome: "open", pending_outcome: "fixed", outcome_refusal: null }]);

        setAncestryResult({ exitCode: 0 });
        expect((yield* claims.withClaim(input, projectId, start).pipe(Effect.flip)).reason).toBe(
          "resolved",
        );
        expect(archived.has(first)).toBe(true);
      }),
  );

  it.effect(
    "restarts the outcome worker after an event stream failure and applies pending outcomes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt));
        const { rebuild, start, workers, archived, advanceMain } = harness();
        const claims = yield* rebuild;
        const input = { ...request, incidentId: 9755, reproduced: true };

        const first = yield* claims.withClaim(input, projectId, start);
        yield* claims.reportOutcome(
          { incidentId: input.incidentId, threadId: first, outcome: "fixed" },
          first,
        );
        let streamCalls = 0;
        const workerFiber = yield* claims.runOutcomeWorker.pipe(
          Effect.provideService(
            EventSink.EventSinkV2,
            EventSink.EventSinkV2.of({
              latestSequence: () => Effect.succeed(0),
              stream: () =>
                Stream.suspend(() => {
                  streamCalls += 1;
                  if (streamCalls === 1) {
                    return Stream.fail(new Error("transient event stream disconnect") as never);
                  }
                  workers.set(first, "completed");
                  advanceMain();
                  return Stream.succeed({
                    event: {
                      type: "run.updated",
                      threadId: first,
                      payload: { status: "completed" },
                    },
                  } as never);
                }),
            } as never),
          ),
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(workerFiber);
        expect(streamCalls).toBe(2);
        expect(archived.has(first)).toBe(true);
      }),
  );

  it.effect(
    "uses worker completion time as the recurrence boundary during delayed direct-claim and sweep verification",
    () =>
      Effect.gen(function* () {
        const completedAt = "2026-12-11T00:00:00.000Z";
        const recurredAt = "2026-12-11T00:05:00.000Z";
        const recoveredAt = "2026-12-11T00:10:00.000Z";
        yield* TestClock.setTime(Date.parse(completedAt));

        // Direct claim recovery path
        const direct = harness();
        const directClaims = yield* direct.rebuild;
        const directInput = { ...request, incidentId: 9761, reproduced: true };
        const firstDirect = yield* directClaims.withClaim(directInput, projectId, direct.start);
        direct.workers.set(firstDirect, "completed");
        direct.advanceMain();
        direct.setFetchFails(true);
        expect(
          (yield* directClaims
            .reportOutcome(
              { incidentId: directInput.incidentId, threadId: firstDirect, outcome: "fixed" },
              firstDirect,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("fetch-failed");

        // Occurrence arrived after worker completion (00:00) but before verification recovered (00:10).
        yield* TestClock.setTime(Date.parse(recoveredAt));
        direct.setFetchFails(false);
        const secondDirect = yield* directClaims.withClaim(
          { ...directInput, lastSeenAt: recurredAt },
          projectId,
          direct.start,
        );
        expect(secondDirect).not.toBe(firstDirect);
        expect(direct.archived.has(firstDirect)).toBe(true);

        // Startup sweep recovery path
        yield* TestClock.setTime(Date.parse(completedAt));
        const sweep = harness();
        const sweepClaims = yield* sweep.rebuild;
        const sweepInput = { ...request, incidentId: 9762, reproduced: true };
        const firstSweep = yield* sweepClaims.withClaim(sweepInput, projectId, sweep.start);
        sweep.workers.set(firstSweep, "completed");
        sweep.advanceMain();
        sweep.setFetchFails(true);
        expect(
          (yield* sweepClaims
            .reportOutcome(
              { incidentId: sweepInput.incidentId, threadId: firstSweep, outcome: "fixed" },
              firstSweep,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("fetch-failed");

        yield* TestClock.setTime(Date.parse(recoveredAt));
        sweep.setFetchFails(false);
        yield* sweepClaims.runOutcomeWorker.pipe(
          Effect.provideService(
            EventSink.EventSinkV2,
            EventSink.EventSinkV2.of({
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
            } as never),
          ),
        );
        expect(sweep.archived.has(firstSweep)).toBe(true);
        const secondSweep = yield* sweepClaims.withClaim(
          { ...sweepInput, lastSeenAt: recurredAt },
          projectId,
          sweep.start,
        );
        expect(secondSweep).not.toBe(firstSweep);
      }),
  );

  it.effect(
    "propagates retirement persistence failures and refuses to adopt an archived worker during a fetch outage",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt));
        const sql = yield* SqlClient.SqlClient;

        // 1. Failed retire_completed history insert must propagate and not leave attempt fixed while adopting.
        const persist = harness();
        const persistClaims = yield* persist.rebuild;
        const persistInput = { ...request, incidentId: 9763, reproduced: true };
        const firstPersist = yield* persistClaims.withClaim(persistInput, projectId, persist.start);
        persist.workers.set(firstPersist, "completed");
        persist.advanceMain();
        persist.setFetchFails(true);
        expect(
          (yield* persistClaims
            .reportOutcome(
              { incidentId: persistInput.incidentId, threadId: firstPersist, outcome: "fixed" },
              firstPersist,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("fetch-failed");
        persist.setFetchFails(false);
        yield* sql`
          CREATE TRIGGER fail_retire_completed_history
          BEFORE INSERT ON incident_claim_history
          WHEN NEW.incident_id = 9763 AND NEW.event_type = 'retire_completed'
          BEGIN
            SELECT RAISE(ABORT, 'simulated history write failure');
          END
        `;
        const persistErr = yield* persistClaims
          .withClaim(persistInput, projectId, persist.start)
          .pipe(Effect.flip);
        expect(persistErr.reason).toBe("unavailable");
        yield* sql`DROP TRIGGER fail_retire_completed_history`;
        expect(
          yield* sql<{ readonly outcome: string }>`
            SELECT outcome FROM incident_fix_attempts WHERE incident_id = ${persistInput.incidentId}
          `,
        ).toEqual([{ outcome: "open" }]);

        // 2. Archived worker during a continuing fetch outage must not be returned as adopted.
        const archivedOutage = harness();
        const archivedClaims = yield* archivedOutage.rebuild;
        const archivedInput = { ...request, incidentId: 9764, reproduced: true };
        const firstArchived = yield* archivedClaims.withClaim(
          archivedInput,
          projectId,
          archivedOutage.start,
        );
        archivedOutage.workers.set(firstArchived, "completed");
        archivedOutage.advanceMain();
        archivedOutage.setFetchFails(true);
        expect(
          (yield* archivedClaims
            .reportOutcome(
              { incidentId: archivedInput.incidentId, threadId: firstArchived, outcome: "fixed" },
              firstArchived,
            )
            .pipe(Effect.flip)).reason,
        ).toBe("fetch-failed");
        archivedOutage.archived.add(firstArchived);
        expect(
          (yield* archivedClaims
            .withClaim(archivedInput, projectId, archivedOutage.start)
            .pipe(Effect.flip)).reason,
        ).toBe("fetch-failed");
        // Once fetch recovers, pending outcome still verifies and resolves cleanly.
        archivedOutage.setFetchFails(false);
        expect(
          (yield* archivedClaims
            .withClaim(archivedInput, projectId, archivedOutage.start)
            .pipe(Effect.flip)).reason,
        ).toBe("resolved");
      }),
  );

  it.effect(
    "keeps the worker whose run ended while its landing command is still going, however often the incident recurs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt) + 10 * 60 * 1000);
        const { rebuild, start, workers, archived, settled, awaitingCommand } = harness();
        const claims = yield* rebuild;
        const recur = (incidentId: number, minute: number) => ({
          ...request,
          incidentId,
          reproduced: true,
          lastSeenAt: `2026-12-11T00:0${minute}:00.000Z`,
        });

        const landing = yield* claims.withClaim(recur(9770, 0), projectId, start);
        workers.set(landing, "completed");
        awaitingCommand.add(landing);
        expect(yield* claims.withClaim(recur(9770, 5), projectId, start)).toBe(landing);
        expect(yield* claims.withClaim(recur(9770, 6), projectId, start)).toBe(landing);

        // CodeShip keeps the command going when the run that started it fails.
        const failed = yield* claims.withClaim(recur(9771, 0), projectId, start);
        workers.set(failed, "failed");
        settled.add(failed);
        awaitingCommand.add(failed);
        expect(yield* claims.withClaim(recur(9771, 5), projectId, start)).toBe(failed);
        expect(archived.size).toBe(0);

        awaitingCommand.clear();
        expect(yield* claims.withClaim(recur(9770, 7), projectId, start)).not.toBe(landing);
        expect(yield* claims.withClaim(recur(9771, 7), projectId, start)).not.toBe(failed);
        expect([...archived]).toEqual([landing, failed]);
      }),
  );

  it.effect(
    "checks a reported outcome once the worker's awaited command ends without a new run",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt));
        const { rebuild, start, workers, archived, awaitingCommand, advanceMain } = harness();
        const claims = yield* rebuild;
        const input = { ...request, incidentId: 9772, reproduced: true };
        const worker = yield* claims.withClaim(input, projectId, start);
        workers.set(worker, "completed");
        awaitingCommand.add(worker);
        expect(
          yield* claims.reportOutcome(
            { incidentId: input.incidentId, threadId: worker, outcome: "fixed" },
            worker,
          ),
        ).toEqual({ pending: true });
        const outcomeWorker = yield* claims.runOutcomeWorker.pipe(
          Effect.provideService(EventSink.EventSinkV2, quietEvents),
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 hour");
        expect(archived.has(worker)).toBe(false);

        awaitingCommand.delete(worker);
        advanceMain();
        yield* TestClock.adjust("5 minutes");
        expect(archived.has(worker)).toBe(true);
        expect((yield* incidentState(input.incidentId)).latestAttempt?.outcome).toBe("fixed");
        yield* Fiber.interrupt(outcomeWorker);
      }),
  );

  it.effect(
    "a watched pull request holds a fix until it lands, but not a worker that gave up on it",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt) + 10 * 60 * 1000);
        const { rebuild, start, workers, archived, watchingPullRequest, advanceMain } = harness();
        const claims = yield* rebuild;
        const recurring = (incidentId: number) => ({
          ...request,
          incidentId,
          reproduced: true,
          lastSeenAt: "2026-12-11T00:05:00.000Z",
        });
        const report = (incidentId: number, worker: ThreadId, outcome: "fixed" | "failed") =>
          claims.reportOutcome({ incidentId, threadId: worker, outcome }, worker);

        const landing = yield* claims.withClaim(recurring(9778), projectId, start);
        const gaveUp = yield* claims.withClaim(recurring(9779), projectId, start);
        for (const worker of [landing, gaveUp]) {
          workers.set(worker, "completed");
          watchingPullRequest.add(worker);
        }
        // Main moves without this fix while its pull request is still open.
        advanceMain();
        expect(yield* claims.withClaim(recurring(9778), projectId, start)).toBe(landing);
        expect(yield* report(9778, landing, "fixed")).toEqual({ pending: true });
        expect(yield* report(9779, gaveUp, "failed")).toEqual({ pending: false });
        expect([...archived]).toEqual([gaveUp]);

        watchingPullRequest.delete(landing);
        expect(yield* report(9778, landing, "fixed")).toEqual({ pending: false });
        expect([...archived]).toEqual([gaveUp, landing]);
      }),
  );

  it.effect("a retirement that keeps being refused fills one history entry, not the history", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(createdAt));
      const { rebuild, start, workers, archived, refused, advanceMain } = harness();
      const claims = yield* rebuild;
      const input = { ...request, incidentId: 9780, reproduced: true };
      const worker = yield* claims.withClaim(input, projectId, start);
      workers.set(worker, "completed");
      advanceMain();
      refused.add(worker);
      yield* claims
        .reportOutcome({ incidentId: input.incidentId, threadId: worker, outcome: "fixed" }, worker)
        .pipe(Effect.flip);
      const outcomeWorker = yield* claims.runOutcomeWorker.pipe(
        Effect.provideService(EventSink.EventSinkV2, quietEvents),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 hour");
      expect((yield* incidentState(input.incidentId)).history).toEqual([
        "claimed",
        "outcome_pending",
        "retire_failed",
      ]);

      refused.delete(worker);
      yield* TestClock.adjust("5 minutes");
      expect(archived.has(worker)).toBe(true);
      yield* Fiber.interrupt(outcomeWorker);
    }),
  );

  it.effect("a running outcome worker retries a check that failed and records the wait once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(createdAt));
      const { rebuild, start, workers, archived, advanceMain, setFetchFails } = harness();
      const claims = yield* rebuild;
      const input = { ...request, incidentId: 9773, reproduced: true };
      const worker = yield* claims.withClaim(input, projectId, start);
      yield* claims.reportOutcome(
        { incidentId: input.incidentId, threadId: worker, outcome: "fixed" },
        worker,
      );
      const outcomeWorker = yield* claims.runOutcomeWorker.pipe(
        Effect.provideService(EventSink.EventSinkV2, quietEvents),
        Effect.forkChild,
      );
      workers.set(worker, "completed");
      advanceMain();
      setFetchFails(true);
      yield* TestClock.adjust("1 hour");
      expect(archived.has(worker)).toBe(false);
      expect(
        (yield* incidentState(input.incidentId)).history.filter(
          (event) => event === "outcome_retry_pending",
        ),
      ).toHaveLength(1);

      setFetchFails(false);
      yield* TestClock.adjust("5 minutes");
      expect(archived.has(worker)).toBe(true);
      yield* Fiber.interrupt(outcomeWorker);
    }),
  );

  it.effect("names the owning environment from stored links, without asking any peer", () =>
    Effect.gen(function* () {
      const { rebuild, start, peerProbes } = harness({
        peers: [
          { environmentId: EnvironmentId.make("elsewhere"), label: "Linked Box" },
        ] as unknown as ReadonlyArray<PeerLinkSummary>,
      });
      const claims = yield* rebuild;
      const receipt = {
        incidentFix: {
          ...request,
          incidentId: 9774,
          environmentId: EnvironmentId.make("elsewhere"),
          reproduced: true,
        },
        projectId,
        threadId: ThreadId.make("evidence-owner"),
        code: "run_failures" as const,
        receiptId: "owner-1",
        observedAt: "1970-01-01T00:00:00.000Z",
      };
      yield* claims.recordOccurrence(receipt);
      const moved = yield* claims
        .recordOccurrence({
          ...receipt,
          receiptId: "owner-2",
          incidentFix: { ...receipt.incidentFix, environmentId },
        })
        .pipe(Effect.flip);
      const refused = yield* claims
        .withClaim(receipt.incidentFix, projectId, start)
        .pipe(Effect.flip);
      expect([moved.reason, moved.owner]).toEqual(["wrong-environment", "Linked Box"]);
      expect([refused.reason, refused.owner]).toEqual(["wrong-environment", "Linked Box"]);
      expect(peerProbes()).toBe(0);
    }),
  );

  it.effect("an unrelated chat cannot write to an incident's history", () =>
    Effect.gen(function* () {
      const { rebuild, start } = harness();
      const claims = yield* rebuild;
      const input = { ...request, incidentId: 9775, reproduced: true };
      const worker = yield* claims.withClaim(input, projectId, start);
      const before = (yield* incidentState(input.incidentId)).history;
      const unrelated = ThreadId.make("unrelated");
      for (const [threadId, fencingRevision] of [
        [unrelated, undefined],
        [worker, 99],
        [ThreadId.make("incident-fix:9775:7"), undefined],
      ] as const) {
        const refused = yield* claims
          .reportOutcome(
            {
              incidentId: input.incidentId,
              threadId,
              outcome: "failed",
              ...(fencingRevision === undefined ? {} : { fencingRevision }),
            },
            unrelated,
          )
          .pipe(Effect.flip);
        expect(refused.reason).toBe("outcome-access");
      }
      expect((yield* incidentState(input.incidentId)).history).toEqual(before);
      // The same answer for an incident without a claim, so a refusal tells nothing about one.
      const unclaimed = yield* claims
        .reportOutcome({ incidentId: 9799, threadId: unrelated, outcome: "failed" }, unrelated)
        .pipe(Effect.flip);
      expect(unclaimed.reason).toBe("outcome-access");
    }),
  );

  it.effect("keeps a bounded history of the newest entries for each incident", () =>
    Effect.gen(function* () {
      const { rebuild, start } = harness();
      const claims = yield* rebuild;
      const input = { ...request, incidentId: 9776, reproduced: true };
      const other = { ...request, incidentId: 9777, reproduced: true };
      yield* claims.withClaim(other, projectId, start);
      const worker = yield* claims.withClaim(input, projectId, start);
      yield* Effect.forEach(
        Array.from({ length: 210 }, (_, index) => index + 2),
        (fencingRevision) =>
          claims
            .reportOutcome(
              {
                incidentId: input.incidentId,
                threadId: worker,
                outcome: "failed",
                fencingRevision,
              },
              worker,
            )
            .pipe(Effect.flip),
        { discard: true },
      );
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly detail: string }>`
        SELECT detail FROM incident_claim_history
        WHERE incident_id = ${input.incidentId} ORDER BY id DESC
      `;
      expect(rows).toHaveLength(200);
      expect(rows[0]?.detail).toContain("revision=211,");
      expect((yield* incidentState(other.incidentId)).history).toEqual(["claimed"]);
    }),
  );
});
