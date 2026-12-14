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
import type { ServerProviderFunding } from "@t3tools/contracts/model";
import type { AutoRouteExclusion, AutoRoutingConstraints } from "@t3tools/contracts/modelSelection";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  AutoRouteDecision,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as EventStore from "../persistence/OrchestrationEventStore.ts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderMcp } from "../provider/ProviderMcp.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { classifyClaudeStreamedOverageFunding } from "../provider/claudeFunding.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { readQuotaRotationStarts } from "./AutoQuotaHistory.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { recordQuotaShadow } from "./AutoQuotaShadow.ts";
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
  proposed,
  rotation: { ...selection, options: [...selection.options].reverse() },
  atMs,
  requestedAtMs: atMs,
  fundingEvidence: "known" as const,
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
      expect((yield* readQuotaShadowReport(0)).migrationPresent).toBe(false);
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const { create, start, refuse } = yield* makeFixture();
      yield* create(sample.requestId, "old");
      yield* recordQuotaShadow(sample);
      const run = yield* create(sample.requestId, "run");
      yield* recordQuotaShadow({ ...sample, proposed: null });
      const rows = yield* sql`SELECT * FROM auto_quota_shadow`;
      expect(rows).toHaveLength(1);
      expect(encode(rows)).not.toContain("private-");

      yield* start(run, atMs + 2000, { strength: "weak" });
      yield* start(run, atMs + 2000, { strength: "strong", displaced: true });
      const setup = yield* readQuotaShadowReport(0);
      expect(setup.auto).toMatchObject({
        plannedVersusDispatched: { known: 0 },
        startLatency: { known: 0, p95Ms: null },
        dispatchEvidence: { nativeStarts: 0, refusedBeforeSend: 0, unknown: 1 },
      });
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
      expect(report.auto).toMatchObject({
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
      report = yield* readQuotaShadowReport(0);
      expect(report.auto.panels).toMatchObject({ full: 1, completedRounds: 2 });
      const later = atMs + 1;
      expect((yield* readQuotaShadowReport(later)).auto.requested).toBe(0);
      yield* recordQuotaShadow({
        ...sample,
        atMs: later,
        requestId: "missing-workspace-proof",
        proposed: null,
        requestedRounds: 2,
        fundingEvidence: "unknown",
      });
      const missingProof = yield* readQuotaShadowReport(later);
      expect(missingProof.auto).toMatchObject({
        incompleteFundingDecisions: 1,
        panels: { noStart: 0, unknown: 1 },
      });

      yield* recordQuotaShadow({
        ...sample,
        atMs: later,
        requestId: "no-capacity",
        proposed: null,
        requestedRounds: 2,
      });
      yield* recordQuotaShadow({
        ...sample,
        atMs: later,
        requestId: "unlinked",
        requestedRounds: 1,
      });
      report = yield* readQuotaShadowReport(later);
      expect(report.auto).toMatchObject({
        requested: 3,
        linkedRuns: 0,
        startLatency: { known: 0, p95Ms: null },
        panels: { noStart: 1, unknown: 2 },
      });
      yield* recordQuotaShadow({ ...sample, atMs: later, requestId: "mismatch" });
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
      const failed = yield* readQuotaShadowReport(later);
      expect(failed.auto).toMatchObject({
        quotaStops: { known: 1, count: 1 },
        plannedVersusDispatched: { known: 1, mismatches: 1 },
        ordinary: { requested: 1, terminal: 1, completed: 0 },
      });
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
      };
      yield* recordQuotaShadow(original);
      const initial = yield* create(original.requestId, runId, { autoRoute: proposed });
      yield* recordQuotaShadow({
        ...original,
        requestId: "auto-refusal:attempt",
        retryOfRunId: runId,
        proposed: replacement,
      });
      const reboundRun = yield* refuse(initial, replacement);
      yield* recordQuotaShadow({
        ...original,
        requestId: "auto-refusal:stale",
        retryOfRunId: runId,
        proposed: null,
        requestedRounds: 2,
      });
      yield* start(reboundRun, atMs + 3000, { strength: "strong", attemptOrdinal: 2 });
      const rebound = yield* readQuotaShadowReport(retryTime);
      expect(rebound.auto).toMatchObject({
        requested: 1,
        completed: 1,
        plannedVersusDispatched: { known: 1, mismatches: 0, acceptedRebinds: 1 },
        panels: { noStart: 0 },
      });
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json=json_set(payload_json, '$.modelSelection.model', 'later-selection')
        WHERE run_id=${runId}`;
      expect((yield* readQuotaShadowReport(retryTime)).auto.plannedVersusDispatched).toEqual({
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
      expect(attempts.auto).toMatchObject({
        plannedVersusDispatched: { known: 1, acceptedRebinds: 1, mismatches: 0 },
        dispatchEvidence: { nativeStarts: 1, refusedBeforeSend: 1, unknown: 1 },
      });
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("persists a verified winner even when another account has no funding proof", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make(sample.projectId);
    const providers = ["first", "second", "unknown"].map((id) => ({
      instanceId: ProviderInstanceId.make(id),
      driver: proposed.driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      checkedAt: proposed.decidedAt,
      auth: {
        status: "authenticated" as const,
        fundingScope: "workspace" as const,
        email: id + "@example.com",
      },
      models: [{ slug: "main", name: "main", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
    }));
    const [first, second, other] = providers.map((p) => p.instanceId);
    const routing = AutoQuotaRouting.layer.pipe(
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          quotaCandidateContext: () =>
            Effect.succeed({
              projectId,
              nowMs: atMs,
              providers,
              selections: providers.map((p) => ({ instanceId: p.instanceId, model: "main" })),
              executableInstanceIds: new Set(providers.map((p) => p.instanceId)),
              workspaceFundingByModel: new Map<
                ProviderInstanceId,
                ReadonlyMap<string, ServerProviderFunding>
              >([
                [first!, new Map([["main", "included"]])],
                [second!, new Map([["main", "included"]])],
                [other!, new Map([["main", "unknown"]])],
              ]),
              catalogEvidence: "unknown" as const,
              mcpSignInsNeeded: new Map(),
              recordedLimits: new Map(),
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: Object.fromEntries(
                  providers.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
                ),
              },
            }),
        }),
      ),
    );
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "AutoQuotaRouting.candidates") spans.push(span);
        return span;
      },
    });
    yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      yield* routes.select({
        requestId: CommandId.make("mixed-funding"),
        projectId,
        cwd: "/workspace",
        workClass: "interactive",
        accepts: () => true,
      });
    }).pipe(Effect.provide(routing), Effect.withTracer(tracer));
    expect(spans.map((span) => span.attributes.get("auto.comparison_failure"))).toEqual([
      "missing_arrivals",
    ]);
    expect(
      yield* sql`SELECT funding_evidence, json_extract(exclusions_json, '$[0].reason') AS dropped
      FROM auto_quota_shadow`,
    ).toEqual([{ funding_evidence: "known", dropped: "funding_unverified" }]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("a refused workflow participant is named instead of a funding shortfall", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const projectId = ProjectId.make(sample.projectId);
    const provider = {
      instanceId: ProviderInstanceId.make("funded"),
      driver: proposed.driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      checkedAt: proposed.decidedAt,
      auth: { status: "authenticated" as const, fundingScope: "workspace" as const },
      models: [{ slug: "main", name: "main", isCustom: false, capabilities: null }],
      skills: [],
      slashCommands: [],
    };
    const routing = AutoQuotaRouting.layer.pipe(
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
      Layer.provide(
        Layer.mock(AccountRouting.AccountRouting)({
          quotaCandidateContext: () =>
            Effect.succeed({
              projectId,
              nowMs: atMs,
              providers: [provider],
              selections: [{ instanceId: provider.instanceId, model: "main" }],
              executableInstanceIds: new Set([provider.instanceId]),
              workspaceFundingByModel: new Map<
                ProviderInstanceId,
                ReadonlyMap<string, ServerProviderFunding>
              >([[provider.instanceId, new Map([["main", "included"]])]]),
              catalogEvidence: "unknown" as const,
              mcpSignInsNeeded: new Map(),
              recordedLimits: new Map(),
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  [provider.instanceId]: { driver: provider.driver, enabled: true },
                },
              },
            }),
        }),
      ),
    );

    const refused = yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      return yield* routes.select({
        requestId: CommandId.make("finished-workflow"),
        projectId,
        cwd: "/workspace",
        workClass: "delegated",
        workflow: { declaredBy: NodeId.make("finished"), participant: "critic" },
        accepts: () => true,
      });
    }).pipe(Effect.provide(routing), Effect.flip);

    expect(refused).toMatchObject({
      _tag: "QuotaRouteUnavailable",
      message: expect.stringMatching(
        /^Workflow refusal \[declaration_inactive\]: Workflow declaration "finished" is not active/,
      ),
    });
  }).pipe(Effect.provide(fixtureLayer)),
);

const quotaRouting = (
  projectId: ProjectId,
  providers: readonly ServerProvider[],
  funding: ReadonlyMap<ProviderInstanceId, ServerProviderFunding>,
  recordedLimits: AccountRouting.AccountRoutingContext["recordedLimits"] = new Map(),
) =>
  AutoQuotaRouting.layer.pipe(
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([]) })),
    Layer.provide(
      Layer.mock(AccountRouting.AccountRouting)({
        quotaCandidateContext: () =>
          Effect.succeed({
            projectId,
            nowMs: atMs,
            providers,
            selections: providers.map((p) => ({ instanceId: p.instanceId, model: "main" })),
            executableInstanceIds: new Set(providers.map((p) => p.instanceId)),
            workspaceFundingByModel: new Map(
              [...funding].map(([id, value]) => [id, new Map([["main", value]])] as const),
            ),
            catalogEvidence: "unknown" as const,
            mcpSignInsNeeded: new Map(),
            recordedLimits,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: Object.fromEntries(
                providers.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
              ),
            },
          }),
      }),
    ),
  );

const workspaceAccount = (id: string, auth: Partial<ServerProvider["auth"]> = {}) => ({
  instanceId: ProviderInstanceId.make(id),
  driver: proposed.driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready" as const,
  checkedAt: proposed.decidedAt,
  auth: { status: "authenticated" as const, fundingScope: "workspace" as const, ...auth },
  models: [{ slug: "main", name: "main", isCustom: false, capabilities: null }],
  skills: [],
  slashCommands: [],
});

it.effect(
  "records no eligible account when no setup token has a free overage reading and a login lapsed",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make(sample.projectId);
      const observedAt = DateTime.formatIso(DateTime.makeUnsafe(atMs));
      const reading = (overage: NonNullable<ServerProviderUsageLimits["overage"]>) =>
        classifyClaudeStreamedOverageFunding(
          { checkedAt: observedAt, windows: [], overage, overageObservedAt: observedAt },
          atMs,
        );
      const setupToken = { type: "oauthToken" } as const;
      const unread = workspaceAccount("unread", setupToken);
      const unclear = workspaceAccount("unclear", setupToken);
      const billable = workspaceAccount("billable", setupToken);
      const lapsed = workspaceAccount("lapsed", { loginExpiresAt: "2026-11-25T08:00:00.000Z" });
      const routing = quotaRouting(
        projectId,
        [unread, unclear, billable, lapsed],
        new Map([
          [unread.instanceId, classifyClaudeStreamedOverageFunding(undefined, atMs)],
          [unclear.instanceId, reading({ status: "rejected", disabledReason: "fetch_error" })],
          [billable.instanceId, reading({ status: "allowed", inUse: false })],
          [lapsed.instanceId, "included"],
        ]),
      );

      const refused = yield* Effect.gen(function* () {
        const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
        return yield* routes.select({
          requestId: CommandId.make("no-funded-account"),
          projectId,
          cwd: "/workspace",
          workClass: "scheduled",
          accepts: () => true,
        });
      }).pipe(Effect.provide(routing), Effect.flip);

      expect(refused.message).toMatch(/^Auto has no eligible provider with verified funding/);
      const [row] = yield* sql<{
        readonly refusal: string | null;
        readonly exclusions_json: string;
      }>`SELECT refusal, exclusions_json FROM auto_quota_shadow`;
      expect(row?.refusal).toBe("no_eligible_account");
      expect(JSON.parse(row?.exclusions_json ?? "[]")).toEqual([
        {
          instanceId: "unread",
          model: "main",
          reason: "funding_unverified",
          fundingSource: "workspace",
          fundingIssue: "claude_setup_token",
        },
        {
          instanceId: "unclear",
          model: "main",
          reason: "funding_unverified",
          fundingSource: "workspace",
          fundingIssue: "claude_setup_token",
        },
        { instanceId: "billable", model: "main", reason: "metered", fundingSource: "workspace" },
        {
          instanceId: "lapsed",
          model: "main",
          reason: "not_eligible",
          fundingSource: "workspace",
          accountIssue: "signed_out",
        },
      ]);
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("records no refusal when Auto routes to a funded account", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make(sample.projectId);
    const funded = workspaceAccount("funded");

    yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      return yield* routes.select({
        requestId: CommandId.make("funded-account"),
        projectId,
        cwd: "/workspace",
        workClass: "scheduled",
        accepts: () => true,
      });
    }).pipe(
      Effect.provide(quotaRouting(projectId, [funded], new Map([[funded.instanceId, "included"]]))),
    );

    expect(
      yield* sql`SELECT refusal, proposed_route IS NOT NULL AS routed FROM auto_quota_shadow`,
    ).toEqual([{ refusal: null, routed: 1 }]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect.each([
  { scenario: "a runtime mode no account supports", request: { accepts: (): boolean => false } },
  {
    scenario: "an inactive workflow declaration",
    request: {
      workflow: { declaredBy: NodeId.make("finished"), participant: "critic" },
      accepts: (): boolean => true,
    },
  },
])("records $scenario as a constrained refusal while a funded account is ready", ({ request }) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make(sample.projectId);
    const funded = workspaceAccount("funded");

    yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      return yield* routes.select({
        requestId: CommandId.make("constrained-request"),
        projectId,
        cwd: "/workspace",
        workClass: "delegated",
        ...request,
      });
    }).pipe(
      Effect.provide(quotaRouting(projectId, [funded], new Map([[funded.instanceId, "included"]]))),
      Effect.flip,
    );

    expect(yield* sql`SELECT refusal FROM auto_quota_shadow`).toEqual([{ refusal: "constrained" }]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("names the workflow when a retry no longer matches an accepted assignment", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const projectId = ProjectId.make(sample.projectId);
    const funded = workspaceAccount("funded");

    const refused = yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      return yield* routes.select({
        requestId: CommandId.make("unmatched-retry"),
        projectId,
        cwd: "/workspace",
        workClass: "delegated",
        retryWorkflowAssignment: {
          taskId: NodeId.make("reassigned"),
          expectedDriver: proposed.driver,
        },
        accepts: () => true,
      });
    }).pipe(
      Effect.provide(quotaRouting(projectId, [funded], new Map([[funded.instanceId, "included"]]))),
      Effect.flip,
    );

    expect(refused.message).toBe(
      "Auto could not match this request to an accepted workflow declaration or assignment, so it has no route for it.",
    );
  }).pipe(Effect.provide(fixtureLayer)),
);

/**
 * The real account and quota routing over a provider registry whose funding reads, like the real
 * one, are cached briefly per account and model and come back "unknown" when never probed.
 */
const liveQuotaRouting = Effect.fn("AutoQuotaShadow.test.liveQuotaRouting")(function* (
  providers: readonly ServerProvider[],
  funding: (provider: ServerProvider, model: string) => ServerProviderFunding,
  policy: Pick<typeof DEFAULT_SERVER_SETTINGS, "projectSettingsOverrides"> & {
    readonly interactiveOnly?: readonly string[];
    /** Accounts with a workspace catalog, cold until a live read. */
    readonly workspaceCatalogs?: readonly string[];
    /** A defect the machine-wide pass meets when it lists the accounts. */
    readonly machinePassDefect?: string;
  } = { projectSettingsOverrides: {} },
) {
  const probed = yield* Ref.make<ReadonlyArray<string>>([]);
  const readings = yield* Ref.make(new Map<string, ServerProviderFunding>());
  const catalogs = yield* Ref.make(new Set<string>());
  const listed = yield* Ref.make(0);
  const limits = yield* Ref.make<AccountRouting.AccountRoutingContext["recordedLimits"]>(new Map());
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: policy.projectSettingsOverrides,
    providerInstances: Object.fromEntries(
      providers.map((p) => [
        p.instanceId,
        {
          driver: p.driver,
          enabled: true,
          ...(policy.interactiveOnly?.includes(p.instanceId) ? { allowBackground: false } : {}),
        },
      ]),
    ),
  };
  const accounts = AccountRouting.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(settings),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Ref.get(limits),
        }),
        Layer.mock(ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed(providers),
          refreshUsageIfStale: () => Effect.succeed(providers),
          autoWorkspaceModels: ({ provider, cachedOnly }) =>
            !policy.workspaceCatalogs?.includes(provider.instanceId)
              ? Effect.succeed(provider.models)
              : cachedOnly
                ? Ref.get(catalogs).pipe(
                    Effect.map((read) => (read.has(provider.instanceId) ? provider.models : null)),
                  )
                : Ref.update(catalogs, (read) => new Set(read).add(provider.instanceId)).pipe(
                    Effect.as(provider.models),
                  ),
          fundingForWorkspace: ({ provider, model }) =>
            Effect.gen(function* () {
              const key = `${provider.instanceId}:${model}`;
              const verdict = funding(provider, model);
              yield* Ref.update(probed, (keys) => [...keys, key]);
              yield* Ref.update(readings, (cache) => new Map(cache).set(key, verdict));
              return verdict;
            }),
          observedWorkspaceFunding: ({ provider, model }) =>
            Ref.get(readings).pipe(
              Effect.map((cache) => cache.get(`${provider.instanceId}:${model}`)),
            ),
          streamChanges: Stream.empty,
        }),
      ),
    ),
  );
  const layer = AutoQuotaRouting.layer.pipe(
    Layer.provide(accounts),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(
      Layer.mock(ProviderInstanceRegistry)({
        listInstances: Ref.updateAndGet(listed, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            policy.machinePassDefect !== undefined && count > 1
              ? Effect.die(new Error(policy.machinePassDefect))
              : Effect.succeed(
                  providers.map((p) => ({ instanceId: p.instanceId, enabled: true })) as never,
                ),
          ),
        ),
      }),
    ),
  );
  return { layer, probed, limits };
});

const liveAccount = (
  id: string,
  driver: "claudeAgent" | "codex",
  slugs: readonly string[],
  auth: Partial<ServerProvider["auth"]>,
  usedPercent = 10,
): ServerProvider => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(id),
  installed: true,
  enabled: true,
  status: "ready",
  version: null,
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
  auth: { status: "authenticated", ...auth },
  slashCommands: [],
  skills: [],
  models: slugs.map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: driver === "codex" ? "reasoningEffort" : "effort",
          label: "Effort",
          type: "select" as const,
          options: [{ id: "xhigh", label: "Extra high" }],
        },
      ],
    },
  })),
  usageLimits: {
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
    accountKey: id,
    windows: [
      {
        id: "included",
        label: "Included",
        scope: "account",
        kind: "other",
        windowDurationMins: 300,
        usedPercent,
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(atMs + 3_600_000)),
      },
    ],
  },
});

const refusals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly refusal: string | null }>`
    SELECT refusal FROM auto_quota_shadow ORDER BY rowid`;
  return rows.map((row) => row.refusal);
});

it.effect(
  "judges a vendor-excluded refusal by reading the accounts it left out, reusing fresh readings",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(atMs);
      yield* runMigrations();
      const projectId = ProjectId.make(sample.projectId);
      const setupToken = liveAccount(
        "claude_token",
        "claudeAgent",
        ["claude-opus-5-5", "claude-sonnet-4-5"],
        { type: "oauthToken", funding: "unknown", fundingScope: "workspace" },
      );
      const lapsed = liveAccount("codex_lapsed", "codex", ["gpt-6.3-astra"], {
        status: "unauthenticated",
      });
      const live = yield* liveQuotaRouting([setupToken, lapsed], () => "unknown");
      const scheduled = (requestId: string, routingConstraints?: AutoRoutingConstraints) =>
        AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
          routes.select({
            requestId: CommandId.make(requestId),
            projectId,
            cwd: "/workspace",
            workClass: "scheduled",
            ...(routingConstraints === undefined ? {} : { routingConstraints }),
            accepts: () => true,
          }),
        ).pipe(Effect.provide(live.layer), Effect.flip);

      yield* scheduled("excludes-anthropic", { excludeVendorFamily: "anthropic" });
      const excluded = { refusals: yield* refusals, probed: yield* Ref.get(live.probed) };
      yield* scheduled("any-vendor");

      expect({
        excluded,
        anyVendor: { refusals: yield* refusals, probed: yield* Ref.get(live.probed) },
      }).toEqual({
        excluded: {
          refusals: ["no_eligible_account"],
          probed: ["claude_token:claude-opus-5-5", "claude_token:claude-sonnet-4-5"],
        },
        anyVendor: {
          refusals: ["no_eligible_account", "no_eligible_account"],
          probed: [
            "claude_token:claude-opus-5-5",
            "claude_token:claude-sonnet-4-5",
            "claude_token:claude-opus-5-5",
          ],
        },
      });
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect(
  "counts no machine-wide outage from a tier-only account a vendor-excluded request never read",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(atMs);
      yield* runMigrations();
      const sonnetOnly = liveAccount("claude_sonnet", "claudeAgent", ["claude-sonnet-4-5"], {
        type: "oauthToken",
        funding: "unknown",
        fundingScope: "workspace",
      });
      const lapsed = liveAccount("codex_lapsed", "codex", ["gpt-6.3-astra"], {
        status: "unauthenticated",
      });
      const live = yield* liveQuotaRouting([sonnetOnly, lapsed], () => "included");

      yield* AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
        routes.select({
          requestId: CommandId.make("excludes-anthropic"),
          projectId: ProjectId.make(sample.projectId),
          cwd: "/workspace",
          workClass: "scheduled",
          routingConstraints: { excludeVendorFamily: "anthropic" },
          accepts: () => true,
        }),
      ).pipe(Effect.provide(live.layer), Effect.flip);

      expect({ refusals: yield* refusals, probed: yield* Ref.get(live.probed) }).toEqual({
        refusals: ["constrained"],
        probed: ["claude_sonnet:claude-sonnet-4-5"],
      });
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect.each([
  {
    scenario: "an account kept for interactive work",
    workClass: "scheduled",
    policy: { projectSettingsOverrides: {}, interactiveOnly: ["claude_funded"] },
  },
  {
    scenario: "an account kept for interactive work whose workspace catalog nobody has read",
    workClass: "scheduled",
    policy: {
      projectSettingsOverrides: {},
      interactiveOnly: ["claude_funded"],
      workspaceCatalogs: ["claude_funded"],
    },
  },
  {
    scenario: "an account this project turned off",
    workClass: "interactive",
    policy: {
      projectSettingsOverrides: {
        [sample.projectId]: { providerInstances: { claude_funded: { enabled: false } } },
      },
    },
  },
] as const)(
  "counts no machine-wide outage while the machine has $scenario",
  ({ workClass, policy }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(atMs);
      yield* runMigrations();
      const funded = liveAccount("claude_funded", "claudeAgent", ["claude-opus-5-5"], {
        funding: "included",
      });
      const lapsed = liveAccount("codex_lapsed", "codex", ["gpt-6.3-astra"], {
        status: "unauthenticated",
      });
      const live = yield* liveQuotaRouting(
        [funded, lapsed],
        () => "included",
        policy as Parameters<typeof liveQuotaRouting>[2],
      );

      const refused = yield* AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
        routes.select({
          requestId: CommandId.make("policy-request"),
          projectId: ProjectId.make(sample.projectId),
          cwd: "/workspace",
          workClass,
          accepts: () => true,
        }),
      ).pipe(Effect.provide(live.layer), Effect.flip);

      expect({ refused: refused._tag, refusals: yield* refusals }).toEqual({
        refused: "QuotaRouteUnavailable",
        refusals: ["constrained"],
      });
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect(
  "counts a machine-wide outage when the only login a vendor-excluded request left has expired",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(atMs);
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const expired = liveAccount("claude_expired", "claudeAgent", ["claude-opus-5-5"], {
        type: "oauthToken",
        funding: "unknown",
        fundingScope: "workspace",
        loginExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(atMs - 60_000)),
      });
      const lapsed = liveAccount("codex_lapsed", "codex", ["gpt-6.3-astra"], {
        status: "unauthenticated",
      });
      const live = yield* liveQuotaRouting([expired, lapsed], () => "unknown");

      yield* AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
        routes.select({
          requestId: CommandId.make("excludes-anthropic"),
          projectId: ProjectId.make(sample.projectId),
          cwd: "/workspace",
          workClass: "scheduled",
          routingConstraints: { excludeVendorFamily: "anthropic" },
          accepts: () => true,
        }),
      ).pipe(Effect.provide(live.layer), Effect.flip);

      const rows = yield* sql<{ readonly refusal: string; readonly exclusions_json: string }>`
      SELECT refusal, exclusions_json FROM auto_quota_shadow`;
      expect(
        rows.map((row) => ({
          refusal: row.refusal,
          signedOut: (JSON.parse(row.exclusions_json) as AutoRouteExclusion[]).flatMap((entry) =>
            entry.accountIssue === "signed_out" ? [entry.instanceId] : [],
          ),
        })),
      ).toEqual([
        { refusal: "no_eligible_account", signedOut: ["claude_expired", "codex_lapsed"] },
      ]);
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("counts no machine-wide outage while a model-scoped hold leaves another model room", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const account = liveAccount(
      "claude_max",
      "claudeAgent",
      ["claude-opus-5-5", "claude-sonnet-4-5"],
      { fundingScope: "workspace" },
    );
    const opusHeld: ServerProvider = {
      ...account,
      usageLimits: {
        ...account.usageLimits!,
        windows: [
          ...account.usageLimits!.windows,
          {
            id: "seven_day_opus",
            label: "Weekly Opus",
            scope: "model",
            kind: "other",
            windowDurationMins: 7 * 24 * 60,
            usedPercent: 100,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(atMs + 3_600_000)),
          },
        ],
      },
    };
    const live = yield* liveQuotaRouting([opusHeld], () => "included");

    yield* AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
      routes.select({
        requestId: CommandId.make("plain-scheduled"),
        projectId: ProjectId.make(sample.projectId),
        cwd: "/workspace",
        workClass: "scheduled",
        accepts: () => true,
      }),
    ).pipe(Effect.provide(live.layer), Effect.flip);

    expect(yield* refusals).toEqual(["constrained"]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("names the model a tier request tried on a setup token whose funding is unread", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const sonnetOnly = liveAccount("claude_sonnet", "claudeAgent", ["claude-sonnet-4-5"], {
      type: "oauthToken",
      funding: "unknown",
      fundingScope: "workspace",
    });
    const live = yield* liveQuotaRouting([sonnetOnly], () => "unknown");

    yield* AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
      routes.select({
        requestId: CommandId.make("standard-tier"),
        projectId: ProjectId.make(sample.projectId),
        cwd: "/workspace",
        workClass: "delegated",
        routingConstraints: { capabilityTier: "standard" },
        accepts: () => true,
      }),
    ).pipe(Effect.provide(live.layer), Effect.flip);

    const rows = yield* sql<{
      readonly refusal: string;
      readonly funding_evidence: string;
      readonly exclusions_json: string;
    }>`SELECT refusal, funding_evidence, exclusions_json FROM auto_quota_shadow`;
    expect(
      rows.map((row) => ({ ...row, exclusions_json: JSON.parse(row.exclusions_json) })),
    ).toEqual([
      {
        refusal: "no_eligible_account",
        funding_evidence: "unknown",
        exclusions_json: [
          {
            instanceId: "claude_sonnet",
            model: "claude-sonnet-4-5",
            reason: "funding_unverified",
            fundingSource: "workspace",
            fundingIssue: "claude_setup_token",
          },
        ],
      },
    ]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("logs only the failure's tag when Auto cannot judge or record a refusal", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const projectId = ProjectId.make(sample.projectId);
    const lapsed = liveAccount("codex_lapsed", "codex", ["gpt-6.3-astra"], {
      status: "unauthenticated",
    });
    const live = yield* liveQuotaRouting([lapsed], () => "unknown", {
      projectSettingsOverrides: {},
      machinePassDefect: "private-payload",
    });
    const logs: Array<Logger.Options<unknown>> = [];
    const captured = Logger.layer([Logger.make((entry) => logs.push(entry))], {
      mergeWithExisting: false,
    });
    const unreadable = Object.defineProperty(
      { instanceId: lapsed.instanceId, model: null, fundingSource: "none" },
      "reason",
      {
        enumerable: true,
        get: () => {
          throw new Error("private-payload");
        },
      },
    ) as unknown as AutoRouteExclusion;

    yield* AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
      Effect.gen(function* () {
        yield* Effect.flip(
          routes.select({
            requestId: CommandId.make("machine-pass-defect"),
            projectId,
            cwd: "/workspace",
            workClass: "scheduled",
            accepts: () => true,
          }),
        );
        yield* routes.recordRefusal(
          {
            projectId,
            workClass: "scheduled",
            proposed: null,
            rotation: null,
            atMs,
            requestedAtMs: atMs,
            fundingEvidence: "unknown",
            exclusions: [unreadable],
          },
          "unreadable-refusal",
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(live.layer, captured)));

    const lines = logs.map((entry) => Logger.formatLogFmt.log(entry));
    expect({
      leaked: lines.filter((line) => line.includes("private-payload")),
      tagged: lines.filter((line) => /could not record a refusal[\s\S]*failure\W+defect/.test(line))
        .length,
    }).toEqual({ leaked: [], tagged: 2 });
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect.each([
  {
    scenario: "a frontier floor sees a funded standard model",
    constraints: { minTier: "frontier" },
    usedPercent: 10,
    expected: "constrained",
  },
  {
    scenario: "a standard request keeps the recovery it measured",
    constraints: { capabilityTier: "standard" },
    usedPercent: 100,
    expected: "recovery_known",
  },
] satisfies ReadonlyArray<{
  scenario: string;
  constraints: AutoRoutingConstraints;
  usedPercent: number;
  expected: string;
}>)(
  "judges a tier request's refusal against the whole catalog: $scenario",
  ({ constraints, usedPercent, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(atMs);
      yield* runMigrations();
      const projectId = ProjectId.make(sample.projectId);
      const sonnet = liveAccount(
        "claude_sonnet",
        "claudeAgent",
        ["claude-sonnet-4-5"],
        { funding: "included" },
        usedPercent,
      );
      const live = yield* liveQuotaRouting([sonnet], () => "included");

      yield* AutoQuotaRouting.AutoQuotaRouting.use((routes) =>
        routes.select({
          requestId: CommandId.make("tier-request"),
          projectId,
          cwd: "/workspace",
          workClass: "delegated",
          routingConstraints: constraints,
          accepts: () => true,
        }),
      ).pipe(Effect.provide(live.layer), Effect.flip);

      expect(yield* refusals).toEqual([expected]);
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("records a skipped request's refusal as judged, once, after its usage hold lifts", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make(sample.projectId);
    const limited = liveAccount("codex_limited", "codex", ["gpt-6.3-astra"], {
      funding: "included",
    });
    const live = yield* liveQuotaRouting([limited], () => "included");
    yield* Ref.set(
      live.limits,
      new Map([
        [
          limited.instanceId,
          [{ resetAt: null, refusedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs - 60_000)) }],
        ],
      ]),
    );
    const key = "scheduled-skip:task:2026-11-26T08:00:00.000Z";

    yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      const judged = yield* routes.availability({
        projectId,
        cwd: "/workspace",
        workClass: "scheduled",
        accepts: () => true,
        keepRefusal: true,
      });
      yield* Ref.set(live.limits, new Map());
      const refusal = judged.kind === "ready" ? undefined : judged.refusal;
      expect(refusal).toBeDefined();
      yield* routes.recordRefusal(refusal!, key);
      yield* routes.recordRefusal(refusal!, key);
    }).pipe(Effect.provide(live.layer));

    expect(yield* sql`SELECT refusal, work_class FROM auto_quota_shadow`).toEqual([
      { refusal: "recovery_known", work_class: "scheduled" },
    ]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("dates a request from before its delayed workspace lookup", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(atMs);
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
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
    );
    const requestId = CommandId.make("slow-workspace");
    const waiting = yield* Effect.gen(function* () {
      const routes = yield* AutoQuotaRouting.AutoQuotaRouting;
      yield* routes
        .select({ requestId, projectId, workClass: "interactive", accepts: () => true })
        .pipe(Effect.ignore);
    }).pipe(Effect.provide(routing), Effect.forkChild);
    yield* Deferred.await(readingWorkspace);
    yield* TestClock.adjust("3 seconds");
    yield* Deferred.succeed(workspace, undefined);
    yield* Fiber.join(waiting);

    const rows = yield* sql<{
      readonly requested_ms: number;
      readonly observed_ms: number;
      readonly funding_evidence: string;
    }>`
      SELECT requested_ms, observed_ms, funding_evidence FROM auto_quota_shadow`;
    expect(rows).toEqual([
      { requested_ms: atMs, observed_ms: atMs + 3000, funding_evidence: "unknown" },
    ]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("rotates once per logical demand and excludes setup and displaced starts", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const { create, start } = yield* makeFixture();
    const demandId = "demand:" + "1".repeat(64);
    const selectionA = selection;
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
