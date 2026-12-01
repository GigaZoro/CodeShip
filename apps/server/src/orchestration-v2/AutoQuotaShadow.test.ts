import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RunAttemptId,
  ThreadId,
  ProviderThreadId,
  ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import type {
  AutoRouteDecision,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as EventStore from "../persistence/OrchestrationEventStore.ts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { readQuotaRotationStarts } from "./AutoQuotaHistory.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { quotaEvidenceKey, recordQuotaShadow } from "./AutoQuotaShadow.ts";
import { readQuotaShadowReport } from "./autoQuotaReport.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const selection = {
  instanceId: ProviderInstanceId.make("private-account"),
  model: "private-model",
  options: [
    { id: "effort", value: "xhigh" },
    { id: "tier", value: "standard" },
  ],
};
const atMs = Date.parse("2026-11-26T08:00:00Z");
const proposed: AutoRouteDecision = {
  version: 1,
  driver: ProviderDriverKind.make("custom"),
  selection,
  entitlement: null,
  decidedAt: "2026-11-26T08:00:00Z",
  workClass: "interactive",
  reason: "upcoming_reset",
  alternative: null,
  observedAt: "2026-11-26T07:59:00Z",
  resetsAt: "2026-11-26T09:00:00Z",
  inventory: "measured",
};
const sample = {
  requestId: "private-command",
  projectId: "private-project",
  workClass: "interactive" as const,
  actual: selection,
  legacy: selection,
  proposed,
  rotation: { ...selection, options: [...selection.options].reverse() },
  atMs,
  requestedAtMs: atMs,
  fundingEvidence: "known" as const,
  mode: "shadow" as const,
};

const threadId = ThreadId.make("thread");
const fixtureLayer = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const makeFixture = Effect.fn("AutoQuotaShadow.testFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* EventStore.OrchestrationEventStore;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES (${threadId},${sample.projectId},'title','custom','full-access','default','today','today','{}')`;
  let sequence = 0;
  let ordinal = 0;
  const providerTurnOrdinals = new Map<ProviderThreadId, number>();
  const persist = (events: readonly OrchestrationV2DomainEvent[], request?: string) =>
    store
      .appendAgentEvents({
        events,
        ...(request === undefined ? {} : { commandId: CommandId.make(request) }),
      })
      .pipe(Effect.andThen(Effect.forEach(events, projection.apply, { discard: true })));
  const event = (run: OrchestrationV2Run, when: number) => ({
    id: EventId.make("event-" + ++sequence),
    threadId,
    runId: run.id,
    occurredAt: DateTime.makeUnsafe(when),
  });
  const create = (request: string, id: string, fields?: Partial<OrchestrationV2Run>) => {
    const run: OrchestrationV2Run = {
      id: RunId.make(id),
      threadId,
      ordinal: ++ordinal,
      providerInstanceId: selection.instanceId,
      modelSelection: selection,
      providerThreadId: ProviderThreadId.make("native-thread-" + id),
      userMessageId: MessageId.make("message-" + id),
      rootNodeId: NodeId.make("root-" + id),
      activeAttemptId: RunAttemptId.make("attempt-" + id),
      status: "queued",
      requestedAt: DateTime.makeUnsafe(atMs),
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...fields,
    };
    return persist([{ ...event(run, atMs), type: "run.created", payload: run }], request).pipe(
      Effect.as(run),
    );
  };
  const makeAttempt = (run: OrchestrationV2Run, attemptOrdinal = 1): OrchestrationV2RunAttempt => ({
    id: run.activeAttemptId!,
    runId: run.id,
    attemptOrdinal,
    rootNodeId: run.rootNodeId!,
    providerInstanceId: run.providerInstanceId,
    providerThreadId: run.providerThreadId!,
    providerTurnId: null,
    reason: attemptOrdinal === 1 ? "initial" : "retry",
    status: "pending",
    startedAt: null,
    completedAt: null,
  });
  const refuse = (run: OrchestrationV2Run, replacement?: AutoRouteDecision) => {
    const previous = makeAttempt(run);
    const refused = { ...run, autoRouteRefusals: [proposed] };
    if (!replacement) {
      return persist([
        {
          ...event(run, atMs),
          type: "run-attempt.created",
          payload: {
            ...previous,
            status: "failed",
            completedAt: DateTime.makeUnsafe(atMs),
          },
        },
        {
          ...event(run, atMs),
          type: "run.updated",
          payload: {
            ...refused,
            status: "failed",
            completedAt: DateTime.makeUnsafe(atMs),
          },
        },
      ]).pipe(Effect.as(refused));
    }
    const rebound = {
      ...refused,
      activeAttemptId: RunAttemptId.make("replacement-" + run.id),
      providerThreadId: ProviderThreadId.make("replacement-thread-" + run.id),
      providerInstanceId: replacement.selection.instanceId,
      modelSelection: replacement.selection,
      autoRoute: replacement,
      status: "starting" as const,
    };
    return persist(
      [
        {
          ...event(run, atMs),
          type: "run-attempt.updated",
          payload: {
            ...previous,
            status: "superseded",
            completedAt: DateTime.makeUnsafe(atMs),
          },
        },
        { ...event(run, atMs), type: "run-attempt.created", payload: makeAttempt(rebound, 2) },
        { ...event(run, atMs), type: "run.updated", payload: rebound },
      ],
      "auto-refusal:" + previous.id,
    ).pipe(Effect.as(rebound));
  };
  const start = (
    run: OrchestrationV2Run,
    when: number,
    options: {
      strength?: "strong" | "weak";
      displaced?: boolean;
      metered?: boolean;
      attemptOrdinal?: number;
      status?: "completed" | "failed";
    } = {},
  ) => {
    const startedAt = DateTime.makeUnsafe(when);
    const attempt = makeAttempt(run, options.attemptOrdinal);
    const turnOrdinal = (providerTurnOrdinals.get(attempt.providerThreadId) ?? 0) + 1;
    if (options.strength !== undefined) {
      providerTurnOrdinals.set(attempt.providerThreadId, turnOrdinal);
    }
    return persist([
      {
        ...event(run, when),
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "running",
          startedAt,
        },
      },
      {
        ...event(run, when),
        type: "run.updated",
        payload: { ...run, status: "running", startedAt },
      },
      ...(options.strength === undefined
        ? []
        : [
            {
              ...event(run, when),
              type: "provider-turn.updated" as const,
              payload: {
                id: ProviderTurnId.make("provider-turn-" + sequence),
                runAttemptId: attempt.id,
                providerThreadId: attempt.providerThreadId,
                nodeId: options.displaced ? NodeId.make("unrelated-node") : attempt.rootNodeId,
                nativeTurnRef: {
                  nativeId: "provider-native-turn-" + sequence,
                  driver: proposed.driver,
                  strength: options.strength,
                },
                ...(options.metered
                  ? {
                      turnTokenUsage: {
                        usageScope: "main_agent" as const,
                        usageStatus: "complete" as const,
                        inputTokens: 12,
                        outputTokens: 8,
                        hasSubagents: false,
                      },
                    }
                  : {}),
                ordinal: turnOrdinal,
                startedAt,
                completedAt: null,
                status: "running" as const,
              },
            },
          ]),
      {
        ...event(run, when + 100),
        type: "run.updated",
        payload: {
          ...run,
          startedAt,
          status: options.status ?? "completed",
          completedAt: DateTime.makeUnsafe(when + 100),
        },
      },
    ]);
  };
  return { create, refuse, start };
});

it.effect(
  "keeps the first pre-dispatch comparison and correlates actual run and workflow outcomes without storing identifying labels",
  () =>
    Effect.gen(function* () {
      // Fork 57 is the last migration before the shadow table, as main's upstream 132 was.
      yield* runMigrations({ toCodeShipMigrationInclusive: 57 });
      const sqlBeforeShadow = yield* SqlClient.SqlClient;
      expect(
        yield* sqlBeforeShadow`SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_quota_shadow'`,
      ).toEqual([]);
      expect((yield* readQuotaShadowReport(0)).decision).toBe("collect-shadow");
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const { create, start, refuse } = yield* makeFixture();
      yield* create(sample.requestId, "old");
      yield* recordQuotaShadow(sample);
      const run = yield* create(sample.requestId, "run");
      yield* recordQuotaShadow({ ...sample, mode: "canary", proposed: null });
      const rows = yield* sql`SELECT * FROM auto_quota_shadow`;
      expect(rows).toHaveLength(1);
      expect(encode(rows)).not.toContain("private-");

      yield* start(run, atMs + 2000, { strength: "weak" });
      yield* start(run, atMs + 2000, { strength: "strong", displaced: true });
      const setup = yield* readQuotaShadowReport(0);
      expect(setup.shadow).toMatchObject({
        plannedVersusDispatched: { known: 0 },
        startLatency: { known: 0, p95Ms: null },
        dispatchEvidence: { nativeStarts: 0, refusedBeforeSend: 0, unknown: 1 },
      });
      expect(setup.observedRotation.requested).toBe(0);
      yield* start(run, atMs + 2000, { strength: "strong" });
      const rounds = [
        {
          id: "first",
          minimumDistinctDrivers: 2,
          participants: [{ id: "author" }, { id: "critic" }],
        },
        { id: "later", participants: [{ id: "review" }] },
      ];
      const member = (
        id: string,
        participant: string,
        driver: string,
        status: string,
      ) => sql`INSERT INTO orchestration_v2_projection_subagents(
      subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${id},'thread','run','root',${driver},${driver},'app_owned',${status},'today','delivered',
      ${encode({ workflowParticipation: { participant, ...(id === "owner" ? { rounds } : { declaredBy: "owner" }) }, modelSelection: selection })})`;
      yield* member("owner", "author", "custom", "completed");
      yield* member("same-provider", "critic", "custom", "completed");
      yield* member("later", "review", "custom", "completed");
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(
      subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('broken','thread','run','root','custom','custom','app_owned','completed','today','delivered','{broken')`;
      let report = yield* readQuotaShadowReport(0);
      expect(report.shadow).toMatchObject({
        requested: 1,
        completed: 1,
        vsRotation: { comparable: 1, different: 0 },
        startLatency: { known: 1, p95Ms: 2000 },
        panels: { requested: 1, full: 0, partial: 1, requiredRounds: 2, completedRounds: 1 },
        completedTurnsStartedBeforeSelectedReset: { count: 1, known: 1 },
        actualPaidUsd: null,
        qualityAccepted: null,
      });
      yield* member("zz-later-retry", "critic", "other", "completed");
      yield* recordQuotaShadow({
        ...sample,
        requestId: "missing-workspace-proof",
        actual: null,
        proposed: null,
        mode: "canary",
        requestedRounds: 2,
        fundingEvidence: "unknown",
      });
      const missingProof = yield* readQuotaShadowReport(0);
      expect(missingProof.canary).toMatchObject({
        incompleteFundingDecisions: 1,
        noProposalWithLegacy: 0,
        panels: { noStart: 0, unknown: 1 },
      });
      expect(missingProof.decision).toBe("need-comparable-panels");

      yield* recordQuotaShadow({
        ...sample,
        requestId: "no-capacity",
        actual: null,
        proposed: null,
        mode: "canary",
        requestedRounds: 2,
      });
      yield* recordQuotaShadow({
        ...sample,
        requestId: "unlinked",
        mode: "canary",
        requestedRounds: 1,
      });
      report = yield* readQuotaShadowReport(0);
      expect(report.shadow.panels).toMatchObject({ full: 1, completedRounds: 2 });
      expect(report.observedRotation.panels.full).toBe(1);
      expect(report.canary).toMatchObject({
        requested: 3,
        linkedRuns: 0,
        startLatency: { known: 0, p95Ms: null },
        panels: { noStart: 1, unknown: 2 },
        noProposalWithLegacy: 1,
      });
      expect(report.comparablePanels.evidence).toBe("inconclusive");
      expect(report.decision).toBe("continue-observing");
      yield* recordQuotaShadow({ ...sample, requestId: "mismatch", mode: "canary" });
      const failedRun = yield* create("mismatch", "failed", {
        modelSelection: { ...selection, model: "unexpected" },
      });
      yield* start(failedRun, atMs + 2500, { strength: "strong", status: "failed" });
      const failure = (
        id: string,
        node: string,
        ordinal: number,
        kind: string,
      ) => sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,run_id,node_id,ordinal,type,status,updated_at,payload_json)
        VALUES (${id},'thread','failed',${node},${ordinal},'error','failed','today',${encode({ failure: { class: kind } })})`;
      yield* failure("root", "root-failed", 1, "usage_limit");
      yield* failure("other", "child-failed", 2, "permission_error");
      const failed = yield* readQuotaShadowReport(0);
      expect(failed.canary).toMatchObject({
        quotaStops: { known: 1, count: 1 },
        plannedVersusDispatched: { known: 1, mismatches: 1 },
        ordinary: { requested: 1, terminal: 1, completed: 0 },
      });
      expect(failed.decision).toBe("rollback");
      expect((yield* readQuotaShadowReport(atMs + 1)).shadow.requested).toBe(0);
      yield* recordQuotaShadow({
        ...sample,
        atMs: atMs + 1,
        requestId: "unverified-shadow",
        fundingEvidence: "unknown",
      });
      const unverified = yield* readQuotaShadowReport(atMs + 1);
      expect(unverified.shadow).toMatchObject({
        incompleteFundingDecisions: 1,
        vsLegacy: { comparable: 0 },
      });
      expect(unverified.decision).toBe("collect-shadow");
      const retryTime = atMs + 2;
      const runId = RunId.make("rebound");
      const replacement = {
        ...proposed,
        selection: { ...selection, instanceId: ProviderInstanceId.make("fallback") },
      };
      const original = {
        ...sample,
        requestId: "initial-auto",
        atMs: retryTime,
        mode: "canary" as const,
      };
      yield* recordQuotaShadow(original);
      const initial = yield* create(original.requestId, runId, { autoRoute: proposed });
      yield* recordQuotaShadow({
        ...original,
        requestId: "auto-refusal:attempt",
        retryOfRunId: runId,
        proposed: replacement,
        actual: replacement.selection,
      });
      const reboundRun = yield* refuse(initial, replacement);
      yield* recordQuotaShadow({
        ...original,
        requestId: "auto-refusal:stale",
        retryOfRunId: runId,
        proposed: null,
        actual: null,
        requestedRounds: 2,
      });
      yield* start(reboundRun, atMs + 3000, { strength: "strong", attemptOrdinal: 2 });
      const rebound = yield* readQuotaShadowReport(retryTime);
      expect(rebound.canary).toMatchObject({
        requested: 1,
        completed: 1,
        noProposalWithLegacy: 0,
        plannedVersusDispatched: { known: 1, mismatches: 0, acceptedRebinds: 1 },
        panels: { noStart: 0 },
      });
      expect(rebound.decision).not.toBe("rollback");
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json=json_set(payload_json, '$.modelSelection.model', 'later-selection')
        WHERE run_id=${runId}`;
      expect((yield* readQuotaShadowReport(retryTime)).canary.plannedVersusDispatched).toEqual({
        known: 1,
        mismatches: 0,
        acceptedRebinds: 1,
      });
      yield* recordQuotaShadow({ ...original, requestId: "refused-before-send" });
      const refused = yield* create("refused-before-send", "refused", { autoRoute: proposed });
      yield* refuse(refused);
      yield* recordQuotaShadow({ ...original, requestId: "ambiguous-send" });
      const ambiguous = yield* create("ambiguous-send", "ambiguous", { autoRoute: proposed });
      yield* start(ambiguous, atMs + 4000, { strength: "weak", status: "failed" });
      const attempts = yield* readQuotaShadowReport(retryTime);
      expect(attempts.canary).toMatchObject({
        plannedVersusDispatched: { known: 1, acceptedRebinds: 1, mismatches: 0 },
        dispatchEvidence: { nativeStarts: 1, refusedBeforeSend: 1, unknown: 1 },
      });
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("measures request-to-native-start latency across a delayed workspace lookup", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const { create, start } = yield* makeFixture();
    const readingWorkspace = yield* Deferred.make<void>();
    const workspace = yield* Deferred.make<void>();
    const projectId = ProjectId.make(sample.projectId);
    const routing = AutoQuotaRouting.layer.pipe(
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Deferred.succeed(readingWorkspace, undefined).pipe(
              Effect.andThen(Deferred.await(workspace)),
              Effect.as(
                Option.some({
                  id: projectId,
                  title: "Test project",
                  workspaceRoot: "/workspace",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
                  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
                  deletedAt: null,
                }),
              ),
            ),
        }),
      ),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          quotaCandidateContext: () =>
            Effect.map(DateTime.now, (time) => ({
              projectId,
              nowMs: DateTime.toEpochMillis(time),
              providers: [],
              selections: [],
              executableInstanceIds: new Set<ProviderInstanceId>(),
              mcpSignInsNeeded: new Map(),
              recordedLimits: new Map(),
              settings: DEFAULT_SERVER_SETTINGS,
            })),
        }),
      ),
      Layer.provide(Layer.succeed(HostProcess.Environment)({ T3CODE_QUOTA_AWARE_AUTO: "shadow" })),
    );
    const requestId = CommandId.make("slow-workspace");
    const waiting = yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      yield* routes.shadow(
        { requestId, projectId, workClass: "interactive", accepts: () => true },
        selection,
      );
    }).pipe(Effect.provide(routing), Effect.forkChild);
    yield* Deferred.await(readingWorkspace);
    yield* TestClock.adjust("3 seconds");
    yield* Deferred.succeed(workspace, undefined);
    yield* Fiber.join(waiting);
    const run = yield* create(requestId, "slow-workspace");
    yield* TestClock.adjust("2 seconds");
    const time = DateTime.toEpochMillis(yield* DateTime.now);
    yield* start(run, time, { strength: "strong" });

    const report = yield* readQuotaShadowReport(0);
    expect(report.shadow.startLatency).toEqual({ known: 1, p95Ms: 5000 });
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("rotates once per logical demand and excludes setup and displaced starts", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const { create, start } = yield* makeFixture();
    const demandId = "demand:" + "1".repeat(64);
    const selectionA = { ...selection, autoAccount: true };
    const alternate = { ...selectionA, instanceId: ProviderInstanceId.make("alternate") };
    const first = yield* create("first", "first", { demandId, modelSelection: selectionA });
    yield* start(first, atMs + 1000, { strength: "strong" });
    const duplicate = yield* create("retry", "retry", {
      demandId,
      providerInstanceId: alternate.instanceId,
      modelSelection: alternate,
    });
    yield* start(duplicate, atMs + 2000, { strength: "strong" });
    const setup = yield* create("setup", "setup", { modelSelection: selectionA });
    yield* start(setup, atMs + 3000, { strength: "weak" });
    const displaced = yield* create("displaced", "displaced", { modelSelection: selectionA });
    yield* start(displaced, atMs + 4000, { strength: "strong", displaced: true });
    const next = yield* create("next", "next", {
      providerInstanceId: alternate.instanceId,
      modelSelection: alternate,
    });
    yield* start(next, atMs + 5000, { strength: "weak", metered: true });

    const history = yield* readQuotaRotationStarts(
      [selectionA.instanceId, alternate.instanceId],
      DateTime.formatIso(DateTime.makeUnsafe(atMs)),
      DateTime.formatIso(DateTime.makeUnsafe(atMs + 6000)),
    );
    expect(history).toMatchObject([
      { demand: demandId, account: selectionA.instanceId, started: "2026-11-26T08:00:01.000Z" },
      { account: alternate.instanceId, started: "2026-11-26T08:00:05.000Z" },
    ]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("records the legacy Auto baseline under the request's routing constraints", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make(sample.projectId);
    const claude = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    const account = (driver: typeof claude, model: string) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver,
      enabled: true,
      installed: true,
      status: "ready" as const,
      version: null,
      checkedAt: "2026-11-26T08:00:00Z",
      auth: { status: "authenticated" as const },
      models: [
        { slug: model, name: model, aliases: ["primary"], isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    });
    const providers = [account(claude, "claude-opus-5-5"), account(codex, "gpt-6.2-astra")];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        providers.map((p) => [p.instanceId, { driver: p.driver }]),
      ),
      providerInstanceFailoverOrder: providers.map((p) => p.instanceId),
      autoModeProvider: claude,
      autoModeModels: {
        [claude]: { model: "claude-opus-5-5" },
        [codex]: { model: "gpt-6.2-astra" },
      },
    };
    const routing = AutoQuotaRouting.layer.pipe(
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Test project",
              workspaceRoot: "/workspace",
              defaultModelSelection: null,
              scripts: [],
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
              deletedAt: null,
            }),
        }),
      ),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          quotaCandidateContext: () =>
            Effect.succeed({
              projectId,
              nowMs: atMs,
              providers,
              selections: [],
              executableInstanceIds: new Set(providers.map((p) => p.instanceId)),
              mcpSignInsNeeded: new Map(),
              recordedLimits: new Map(),
              settings,
            }),
        }),
      ),
      Layer.provide(Layer.succeed(HostProcess.Environment)({ T3CODE_QUOTA_AWARE_AUTO: "canary" })),
    );
    const legacyRoute = (request: string, excludeVendorFamily?: string) =>
      Effect.gen(function* () {
        const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
        yield* routes
          .select({
            requestId: CommandId.make(request),
            projectId,
            workClass: "interactive",
            accepts: () => true,
            ...(excludeVendorFamily === undefined
              ? {}
              : { routingConstraints: { excludeVendorFamily } }),
          })
          .pipe(Effect.ignore);
        const rows = yield* sql<{ readonly legacy_route: string | null }>`
          SELECT legacy_route FROM auto_quota_shadow WHERE request_key = ${quotaEvidenceKey("request", request)}`;
        return rows[0]?.legacy_route ?? null;
      }).pipe(Effect.provide(routing));

    const unconstrained = yield* legacyRoute("legacy-unconstrained");
    const constrained = yield* legacyRoute("legacy-constrained", "anthropic");

    expect(unconstrained).not.toBeNull();
    expect(constrained).not.toBeNull();
    expect(constrained).not.toBe(unconstrained);
  }).pipe(Effect.provide(fixtureLayer)),
);
