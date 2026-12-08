import { expect, it } from "@effect/vitest";
import { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AutoRoutingConstraints, ModelSelection } from "@t3tools/contracts/modelSelection";
import { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderWorkflowParticipant } from "@t3tools/contracts/providerWorkflow";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { verifyInitializedAutoRoute } from "./autoQuotaRetry.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AccountRouting from "./AccountRouting.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderMcp } from "../provider/ProviderMcp.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { autoQuotaCapacities } from "./autoQuotaCapacity.ts";
import {
  chooseQuotaDestination,
  excludesQuotaVendor,
  quotaWorkflowSeats,
} from "./chooseQuotaDestination.ts";

const storedDecision = Schema.fromJsonString(AutoRouteDecision);
const encodeDecision = Schema.encodeSync(storedDecision);
const decodeDecision = Schema.decodeSync(storedDecision);
const now = Date.parse("2026-11-03T12:00:00Z");
const time = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(now + minutes * 60_000));
const projectId = ProjectId.make("local");
const source = NodeId.make("declaration");
const provider = (id: string): ServerProvider => ({
  driver: ProviderDriverKind.make(id),
  instanceId: ProviderInstanceId.make(id),
  installed: true,
  enabled: true,
  status: "ready",
  version: null,
  checkedAt: time(0),
  auth: { status: "authenticated", funding: "included" },
  slashCommands: [],
  skills: [],
  models: ["main", "alternative"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  usageLimits: {
    checkedAt: time(0),
    accountKey: id,
    windows: [
      {
        id: "included",
        label: "Included",
        scope: "account",
        kind: "other",
        windowDurationMins: 300,
        usedPercent: 90,
        resetsAt: time(600),
      },
    ],
  },
});
const providers = ["a", "b", "c"].map(provider);
const context = {
  projectId,
  providers,
  nowMs: now,
  selections: providers.map((p) => ({ instanceId: p.instanceId, model: "main" })),
  executableInstanceIds: new Set(providers.map((p) => p.instanceId)),
  mcpSignInsNeeded: new Map(),
  recordedLimits: new Map(),
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
    ),
  },
};
const [a, b, c] = providers.map((p) => p.driver) as [
  ProviderDriverKind,
  ProviderDriverKind,
  ProviderDriverKind,
];
const rounds = [
  { id: "ideas", participants: [{ id: "first", role: "review", targets: [{ driverKind: a }] }] },
  {
    id: "review",
    participants: [
      {
        id: "second",
        role: "review",
        targets: [
          { driverKind: b, differentDriverFrom: ["first"] },
          { driverKind: c, differentDriverFrom: ["first"] },
        ],
      },
    ],
  },
] as const;

const seedRouteCosts = Effect.fn("chooseQuotaDestination.test.seedRouteCosts")(function* (
  input: Parameters<typeof autoQuotaCapacities>[0],
  sharedPool = false,
) {
  const sql = yield* SqlClient.SqlClient;
  let ordinal = 0;
  for (const account of autoQuotaCapacities(input)) {
    for (const [routeIndex, route] of account.routes.entries()) {
      const meter = route.windows[0]!.definitionKey!;
      // Independent samples price interactive and review turns; a design turn has no measured cost.
      for (let step = 0; step <= 6; step++) {
        const cycle = sharedPool ? 0 : -1_440 * routeIndex;
        const age = (sharedPool ? -180 + routeIndex * 70 : cycle - 100) + step * 10;
        const used = sharedPool
          ? 20 + routeIndex * 30 + step * (routeIndex === 0 ? 5 : 1)
          : 20 + step * 10;
        yield* sql`INSERT INTO auto_quota_samples VALUES (${account.key},${meter},${Date.parse(time(age))},${Date.parse(time(600 + cycle))},${used})`;
        if (!step) continue;
        const id =
          routeIndex === 0
            ? account.driver + "-" + step
            : account.driver + "-" + routeIndex + "-" + step;
        const start = time(age - 8),
          end = time(age - 7),
          role = step > 3 ? "review" : undefined;
        const payload = {
          modelSelection: route.selection,
          autoRoute: {
            driver: account.driver,
            entitlement: account.key,
            decidedAt: start,
            workClass: role ? "delegated" : "interactive",
            role,
          },
        };
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,completed_at,payload_json)
          VALUES (${id},'thread',${++ordinal},${account.driver},${route.selection.instanceId},'completed',${start},${end},${JSON.stringify(payload)})`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
          VALUES (${id},'thread',${id},1,${id},${account.driver},${id},'completed','{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns(provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,completed_at,payload_json)
          VALUES (${id},'thread',${id},${id},${id},1,'completed',${start},${end},'{}')`;
      }
    }
  }
});

it.effect(
  "prices declared future roles on this project and consumes an accepted seat only once",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
      yield* seedRouteCosts({
        ...context,
        selections: [
          ...context.selections,
          ...context.selections
            .filter((s) => s.instanceId !== providers[0]!.instanceId)
            .map((s) => ({ ...s, model: "alternative" })),
        ],
      });
      const first = yield* chooseQuotaDestination(context, "delegated", {
        declarationTaskId: source,
        workflow: { participant: "first", rounds },
      });
      expect(first).toMatchObject({
        kind: "selected",
        decision: { driver: a, role: "review", onCredits: false, protectedTurns: 0 },
        rotation: { instanceId: "a" },
      });
      const named = {
        declarationTaskId: source,
        workflow: {
          participant: "unique",
          rounds: [
            {
              id: "named",
              participants: [
                {
                  id: "unique",
                  targets: [{ driverKind: c, model: "alternative" }, { driverKind: b }],
                },
              ],
            },
          ],
        },
      } as const;
      const noDefault = {
        ...context,
        selections: context.selections.filter((s) => s.instanceId !== providers[2]!.instanceId),
      };
      const pin = yield* chooseQuotaDestination(noDefault, "delegated", named);
      expect(pin).toMatchObject({
        kind: "selected",
        decision: { driver: c, selection: { model: "alternative" } },
      });
      const workspace = {
        ...noDefault,
        providers: providers.map((p): ServerProvider =>
          p.driver === c ? { ...p, auth: { ...p.auth, fundingScope: "workspace" } } : p,
        ),
        workspaceFundingByModel: new Map([
          [providers[2]!.instanceId, new Map([["main", "included" as const]])],
        ]),
      };
      const fallback = yield* chooseQuotaDestination(workspace, "delegated", named);
      expect(fallback).toMatchObject({
        kind: "selected",
        decision: { driver: b, selection: { model: "main" } },
      });
      const proved = yield* chooseQuotaDestination(
        {
          ...workspace,
          workspaceFundingByModel: new Map([
            [providers[2]!.instanceId, new Map([["alternative", "included" as const]])],
          ]),
        },
        "delegated",
        named,
      );
      expect(proved).toMatchObject({
        kind: "selected",
        decision: { driver: c, selection: { model: "alternative" } },
      });
      const linkedSeat = {
        participant: {
          id: "next",
          role: "review",
          targets: [
            { driverKind: b, differentDriverFrom: ["earlier"] },
            { driverKind: c, model: "alternative" },
          ],
        },
        assignments: [["earlier", b]],
        excludedDrivers: [b],
      } as const;
      const unidentified = yield* chooseQuotaDestination(
        {
          ...context,
          providers: providers.map((p) => ({
            ...p,
            usageLimits: { ...p.usageLimits!, accountKey: undefined },
          })),
        },
        "delegated",
        { linkedSeat },
      );
      expect(unidentified.kind).toBe("unavailable");
      const unverified = yield* chooseQuotaDestination(workspace, "delegated", { linkedSeat });
      expect(unverified.kind).toBe("unavailable");
      const verified = yield* chooseQuotaDestination(
        {
          ...workspace,
          workspaceFundingByModel: new Map([
            [providers[2]!.instanceId, new Map([["alternative", "included" as const]])],
          ]),
        },
        "delegated",
        { linkedSeat },
      );
      expect(verified).toMatchObject({
        kind: "selected",
        decision: { driver: c, role: "review", selection: { model: "alternative" } },
      });
      const strictRounds = [
        rounds[0],
        {
          id: "review",
          participants: [
            {
              id: "second",
              role: "review",
              targets: [{ driverKind: b, differentDriverFrom: ["first"] }],
            },
          ],
        },
      ] as const;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'thread','a-1','a-1','a','a','app_owned','waiting','today','pending',
      ${JSON.stringify({ workflowParticipation: { participant: "first", rounds } })})`;
      const continuing = { workflow: { declaredBy: source, participant: "second" } } as const;
      expect((yield* quotaWorkflowSeats(projectId, continuing)).map((s) => s.id)).toEqual([
        "second",
      ]);
      const preferred = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b || p.driver === c,
      });
      expect(preferred).toMatchObject({
        kind: "selected",
        decision: { driver: c, reason: "workflow_headroom" },
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.workflowParticipation.rounds',json(${JSON.stringify(strictRounds)})) WHERE subagent_id=${source}`;
      const local = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b || p.driver === c,
      });
      expect(local).toMatchObject({
        kind: "selected",
        decision: { driver: c, reason: "workflow_required", protectedTurns: 0 },
        rotation: { instanceId: "b" },
      });
      const sole = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b,
      });
      expect(sole).toMatchObject({
        kind: "selected",
        decision: {
          driver: b,
          protectedTurns: 1,
          poolScope: "account",
          poolMinutes: 300,
          pool: expect.stringMatching(/^[a-f0-9]{16}$/),
        },
      });
      const continued = yield* chooseQuotaDestination(context, "delegated", continuing);
      expect(continued).toMatchObject({
        kind: "selected",
        decision: { driver: b, role: "review", protectedTurns: 0 },
      });
      const design = yield* chooseQuotaDestination(context, "delegated", {
        role: "design",
        accepts: (p) => p.driver === b,
      });
      expect(design.kind === "selected" && design.decision.protectedTurns).toBeUndefined();
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.workflowParticipation.rounds[1].participants[0].role','design') WHERE subagent_id=${source}`;
      const unknownFuture = yield* chooseQuotaDestination(context, "interactive", {
        accepts: (p) => p.driver === b,
      });
      expect(
        unknownFuture.kind === "selected" && unknownFuture.decision.protectedTurns,
      ).toBeUndefined();
      const stale = yield* chooseQuotaDestination(
        {
          ...context,
          projectId: ProjectId.make("other"),
          providers: providers.map((p) => ({
            ...p,
            usageLimits: { ...p.usageLimits!, checkedAt: time(-1_000) },
          })),
        },
        "interactive",
      );
      expect(stale).toMatchObject({
        kind: "selected",
        decision: {
          reason: "provider_rotation",
          comparisonUnavailable: true,
          inventory: "unknown",
          observedAt: time(-1_000),
        },
      });
      const foreign = yield* chooseQuotaDestination(
        { ...context, projectId: ProjectId.make("other") },
        "delegated",
        continuing,
      );
      expect(foreign).toMatchObject({
        kind: "unavailable",
        recovery: { kind: "unknown", selection: null },
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "reassigns only the unstarted local workflow task within its destination project and accepted constraints",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const child = ThreadId.make("child");
      const parent = ThreadId.make("parent");
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('parent','origin','test','a','full-access','default','today','today','{}'),('child','local','test','b','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES ('run','parent',1,'a','running','today','{}')`;
      const exchange = [
        {
          id: "ideas",
          minimumDistinctDrivers: 2,
          participants: [
            { id: "author", role: "design", targets: [{ model: "alternative" }] },
            { id: "critic", targets: [{ driverKind: b }, { driverKind: c }] },
          ],
        },
        {
          id: "follow-up",
          participants: [
            {
              id: "later",
              targets: [{ driverKind: a, differentDriverFrom: ["author"] }, { driverKind: c }],
            },
          ],
        },
      ] as const;
      const current = { participant: "author", rounds: exchange };
      const retry = {
        role: "design",
        workflow: current,
        declarationTaskId: source,
        requesterThreadId: child,
        retryWorkflowAssignment: { taskId: source, expectedDriver: b },
      } as const;
      const select = (opts: Parameters<typeof chooseQuotaDestination>[2], project = projectId) =>
        chooseQuotaDestination({ ...context, projectId: project }, "delegated", opts);
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,child_thread_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'parent','run','node','child','b','b','app_owned','pending','today','pending',${JSON.stringify({ workflowParticipation: current, workflowRole: "design", modelSelection: { instanceId: "b", model: "alternative" } })})`;
      const continued = {
        workflow: { participant: "critic", declaredBy: source },
        requesterThreadId: parent,
      };
      const first = yield* select(continued);
      expect(first).toMatchObject({ kind: "selected", decision: { driver: c } });
      for (const wrong of [
        { workflow: current, declarationTaskId: source, requesterThreadId: parent },
        { ...retry, requesterThreadId: parent },
        {
          ...retry,
          retryWorkflowAssignment: { ...retry.retryWorkflowAssignment, expectedDriver: a },
        },
        {
          ...retry,
          retryWorkflowAssignment: {
            ...retry.retryWorkflowAssignment,
            taskId: NodeId.make("other"),
          },
        },
        { ...retry, role: "review" as const },
        {
          ...retry,
          linkedSeat: { participant: { id: "bound" }, assignments: [], excludedDrivers: [] },
        },
      ])
        expect((yield* select(wrong)).kind).toBe("unavailable");
      expect((yield* select(retry, ProjectId.make("wrong-project"))).kind).toBe("unavailable");
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('peer','parent','run','node','a','a','app_owned','completed','today','delivered',${JSON.stringify({ workflowParticipation: { participant: "later", declaredBy: source }, modelSelection: { instanceId: "a", model: "main" } })})`;
      const next = yield* select({ ...retry, accepts: (p) => p.driver !== b });
      expect(next).toMatchObject({
        kind: "selected",
        decision: { driver: c, role: "design", selection: { model: "alternative" } },
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status='completed' WHERE subagent_id=${source}`;
      expect((yield* select(retry)).kind).toBe("unavailable");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const selectAccount = (
  account: ServerProvider,
  options: NonNullable<ModelSelection["options"]> = [],
  pinnedModel?: string,
  verify: NonNullable<ProviderRegistry["Service"]["fundingForWorkspace"]> = ({ model, cwd }) =>
    Effect.succeed(cwd === "/project" && model !== "paid" ? "included" : "metered"),
) => {
  const seat: ProviderWorkflowParticipant = {
    id: "worker",
    targets: [
      { providerInstanceId: account.instanceId, ...(pinnedModel ? { model: pinnedModel } : {}) },
    ],
  };
  const request = {
    projectId,
    cwd: "/project",
    registered: new Set([account.instanceId]),
    requiredOptions: options,
  };
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [account.instanceId]: { driver: account.driver, enabled: true } },
    }),
    Layer.mock(ProjectionStoreV2)({
      getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
    }),
    Layer.mock(ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
    Layer.mock(ProviderRegistry)({
      getProviders: Effect.succeed([account]),
      refreshUsageIfStale: () => Effect.succeed([account]),
      autoWorkspaceModels: ({ provider }) => Effect.succeed(provider.models),
      fundingForWorkspace: verify,
      streamChanges: Stream.empty,
    }),
  );
  return Effect.gen(function* () {
    const accounts = yield* AccountRouting.AccountRouting;
    const destination = {
      requiredOptions: options,
      ...(pinnedModel
        ? {
            declarationTaskId: source,
            workflow: {
              participant: seat.id,
              rounds: [{ id: "work", participants: [seat] }] as const,
            },
          }
        : {}),
    };
    const seats = yield* quotaWorkflowSeats(projectId, destination);
    const candidates = yield* accounts.quotaCandidateContext({ ...request, seats });
    return yield* chooseQuotaDestination(candidates, "interactive", destination);
  }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(dependencies))));
};

it.effect("respects explicit native effort and uses the funded catalog model that can run", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const select = (...args: Parameters<typeof selectAccount>) =>
      selectAccount(...args).pipe(
        Effect.map((choice) => (choice.kind === "selected" ? choice.decision.selection : null)),
      );
    const effort = (value: string) => [{ id: "reasoningEffort", value }];
    const codex = provider("codex");
    const native = (values: string[], promptInjectedValues: string[] = []): ServerProvider => ({
      ...codex,
      models: [
        {
          ...codex.models[0]!,
          slug: "gpt-6.2-astra",
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Effort",
                type: "select",
                options: values.map((id) => ({ id, label: id })),
                promptInjectedValues,
              },
            ],
          },
        },
      ],
    });
    const profile = { instanceId: codex.instanceId, model: "gpt-6.2-astra" };
    expect
      .soft(yield* select(native(["high", "xhigh"])))
      .toEqual({ ...profile, options: effort("xhigh") });
    expect
      .soft(yield* select(native(["high", "xhigh"]), effort("high")))
      .toEqual({ ...profile, options: effort("high") });
    expect
      .soft(yield* select(native(["high"]), effort("high")))
      .toEqual({ ...profile, options: effort("high") });
    expect.soft(yield* select(native(["high", "xhigh"], ["high"]), effort("high"))).toBeNull();
    expect.soft(yield* select(native(["high"]))).toBeNull();

    const generic = provider("custom");
    const catalog = (usedPercent: number): ServerProvider => ({
      ...generic,
      auth: { ...generic.auth, fundingScope: "workspace" },
      models: ["paid", "z-default", "a-spare"].map((slug) => ({
        ...generic.models[0]!,
        slug,
        isDefault: slug === "z-default",
        capabilities:
          slug === "a-spare"
            ? { optionDescriptors: [{ type: "boolean", id: "vision", label: "Vision" }] }
            : null,
      })),
      usageLimits: {
        ...generic.usageLimits!,
        windows: [
          { ...generic.usageLimits!.windows[0]!, scope: { models: ["z-default"] }, usedPercent },
        ],
      },
    });
    const pick = (model: string) => ({ instanceId: generic.instanceId, model });
    expect.soft(yield* select(catalog(20))).toEqual(pick("z-default"));
    expect.soft(yield* select(catalog(100))).toEqual(pick("a-spare"));
    expect.soft(yield* select(catalog(100), [], "z-default")).toBeNull();
    const vision = [{ id: "vision", value: true }];
    expect
      .soft(yield* select(catalog(20), vision))
      .toEqual({ ...pick("a-spare"), options: vision });
    const workspace: ServerProvider = {
      ...generic,
      auth: { ...generic.auth, fundingScope: "workspace" },
      models: ["z-default", "a-spare", "unused"].map((slug) => ({
        ...generic.models[0]!,
        slug,
        isDefault: slug === "z-default",
      })),
    };
    const checked: string[] = [];
    expect(
      yield* select(workspace, [], undefined, ({ model }) => {
        checked.push(model);
        return Effect.succeed(model === "a-spare" ? "included" : "unknown");
      }),
    ).toEqual(pick("a-spare"));
    expect(checked).toEqual(["z-default", "a-spare"]);
    const expiring = { ...workspace, auth: { ...workspace.auth, loginExpiresAt: time(1) } };
    expect(
      yield* select(expiring, [], undefined, () =>
        TestClock.setTime(Date.parse(time(2))).pipe(Effect.as("included" as const)),
      ),
    ).toBeNull();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([false, true])(
  "keeps a reviewer's last turn available on the same login (shared pool: %s)",
  (sharedPool) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const generic = provider("custom");
      const models = ["z-default", "a-spare"].map((slug) => ({
        ...generic.models[0]!,
        slug,
        isDefault: slug === "z-default",
      }));
      const inventory = (defaultUsed: number) => {
        const windows: NonNullable<ServerProvider["usageLimits"]>["windows"] = sharedPool
          ? [{ ...generic.usageLimits!.windows[0]!, usedPercent: defaultUsed }]
          : models.map((model) => ({
              ...generic.usageLimits!.windows[0]!,
              id: model.slug,
              scope: { models: [model.slug] as const },
              usedPercent: model.isDefault ? defaultUsed : 80,
            }));
        return {
          ...context,
          settings: {
            ...context.settings,
            providerInstances: { [generic.instanceId]: { driver: generic.driver, enabled: true } },
          },
          providers: [{ ...generic, models, usageLimits: { ...generic.usageLimits!, windows } }],
          executableInstanceIds: new Set([generic.instanceId]),
          selections: models.map((model) => ({
            instanceId: generic.instanceId,
            model: model.slug,
          })),
        };
      };
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','custom','full-access','default','today','today','{}')`;
      yield* seedRouteCosts(inventory(80), sharedPool);
      const workflow = {
        participant: "coordinator",
        rounds: [
          {
            id: "work",
            participants: [
              { id: "coordinator" },
              { id: "reserved-review", role: "review", targets: [{ model: "z-default" }] },
            ],
          },
        ],
      };
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'thread','custom-1','custom-1','custom','custom','app_owned','waiting','today','pending',
        ${JSON.stringify({ workflowParticipation: workflow })})`;
      const selectWorkspace = (used: number) => {
        const [account] = inventory(used).providers;
        return selectAccount({ ...account!, auth: { ...generic.auth, fundingScope: "workspace" } });
      };
      const ample = yield* selectWorkspace(sharedPool ? 90 : 80);
      expect(ample).toMatchObject({
        kind: "selected",
        decision: { selection: { model: "z-default" } },
      });
      const constrained = yield* selectWorkspace(sharedPool ? 94 : 90);
      expect(constrained).toMatchObject({
        kind: "selected",
        decision: {
          selection: { instanceId: generic.instanceId, model: "a-spare" },
          reason: "workflow_required",
        },
      });
      if (sharedPool) {
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET payload_json = json_remove(payload_json, '$.workflowParticipation.rounds[0].participants[1].targets')
          WHERE subagent_id = ${source}`;
        const flexibleReview = yield* selectWorkspace(94);
        expect(flexibleReview).toMatchObject({
          kind: "selected",
          decision: { selection: { model: "z-default" } },
        });
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each(["profile", "generation"] as const)(
  "binds an unpooled admission to its private %s after a restart",
  (identity) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const destination = (label: string) => {
        const { usageLimits: _limits, ...base } = provider("adapter");
        const account = {
          ...base,
          auth: { ...base.auth, ...(identity === "profile" ? { profileId: label } : {}) },
        };
        return {
          ...context,
          providers: [account],
          settings: {
            ...context.settings,
            providerInstances: {
              [base.instanceId]: {
                driver: base.driver,
                enabled: true,
                ...(identity === "generation"
                  ? { config: { loginGeneration: { id: label, binding: "home" } } }
                  : {}),
              },
            },
          },
          executableInstanceIds: new Set([base.instanceId]),
          selections: [{ instanceId: base.instanceId, model: "main" }],
        };
      };
      const admitted = destination("b692a232-5d2a-46cb-b52b-49a0ddbb3f1b");
      const choice = yield* chooseQuotaDestination(admitted, "interactive");
      if (choice.kind !== "selected") throw new Error("Expected an admission");
      const decision = decodeDecision(encodeDecision(choice.decision));
      expect(decision.entitlement).toBeNull();
      expect(decision.accountBinding).toMatch(/^[a-f0-9]+$/);
      const verify = (active: typeof admitted, receipt = decision) =>
        verifyInitializedAutoRoute({
          decision: receipt,
          projectId,
          cwd: "/repo",
          threadId: ThreadId.make("thread"),
          registered: active.executableInstanceIds,
          registry: { observeAutoStartAccount: () => Effect.succeed(active.providers[0]!) },
          accounts: { quotaCandidateContext: () => Effect.succeed(active) },
        }).pipe(Effect.result);
      expect((yield* verify(admitted))._tag).toBe("Success");
      expect((yield* verify(destination("ba8fb6c7-5f2c-4b8b-9665-03f51b18ebe1")))._tag).toBe(
        "Failure",
      );
      const { accountBinding: _missing, ...legacy } = decision;
      expect((yield* verify(admitted, legacy))._tag).toBe("Failure");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("reads vendor families across driver kinds and multi-vendor model slugs", () => {
  const excludes = (family: string, driver: string, model: string) =>
    excludesQuotaVendor({ excludeVendorFamily: family }, ProviderDriverKind.make(driver), model);
  expect(excludes("claude", "claudeAgent", "claude-opus-5-5")).toBe(true);
  expect(excludes("codex", "codex", "gpt-6.2-astra")).toBe(true);
  expect(excludes("anthropic", "antigravity", "claude-opus-4-6-thinking")).toBe(true);
  expect(excludes("google", "antigravity", "claude-opus-4-6-thinking")).toBe(false);
  expect(excludes("openai", "antigravity", "gpt-oss-120b")).toBe(true);
  expect(excludes("anthropic", "opencode", "anthropic/claude-sonnet-4-5")).toBe(true);
  expect(excludes("grok", "opencode", "xai/grok-4")).toBe(true);
});

it.effect("routes around an excluded vendor family and falls back when no other has room", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const pick = (excludeVendorFamily: string | string[]) =>
      chooseQuotaDestination(context, "scheduled", {
        routingConstraints: { excludeVendorFamily },
      }).pipe(
        Effect.map((choice) =>
          choice.kind === "selected" ? choice.decision.selection.instanceId : null,
        ),
      );
    const unconstrained = yield* pick([]);
    expect(unconstrained).not.toBeNull();
    const avoided = yield* pick(unconstrained!);
    expect(avoided).not.toBeNull();
    expect(avoided).not.toBe(unconstrained);
    expect(yield* pick(["a", "b", "c"])).toBe(unconstrained);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rotates a burst on committed decisions before any native turn starts", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
    const unknownMeters = {
      ...context,
      providers: providers.map((p) => ({
        ...p,
        usageLimits: { ...p.usageLimits!, checkedAt: time(-1_000) },
      })),
    };
    const picks: Array<string> = [];
    for (let job = 0; job < 6; job++) {
      const chosen = yield* chooseQuotaDestination(unknownMeters, "delegated");
      if (chosen.kind !== "selected") return expect.fail(`job ${job} was ${chosen.kind}`);
      const { driver, entitlement, selection } = chosen.decision;
      picks.push(driver);
      const id = `burst-${job}`;
      const payload = {
        modelSelection: selection,
        autoRoute: { driver, entitlement, decidedAt: time(job - 10), workClass: "delegated" },
      };
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES (${id},'thread',${job + 1},${driver},${selection.instanceId},'pending',${time(job - 10)},${JSON.stringify(payload)})`;
    }
    expect(picks).toEqual(["a", "b", "c", "a", "b", "c"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "starts delegated Auto workers at the standard tier and honors risk floor and escalation",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
      const claude = provider("claudeAgent");
      const effortChoices = ["low", "medium", "high", "xhigh", "max"].map((id) => ({
        id,
        label: id,
      }));
      const tiered = {
        ...claude,
        models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              { id: "effort", label: "Effort", type: "select" as const, options: effortChoices },
            ],
          },
        })),
      } satisfies ServerProvider;
      const claudeContext = {
        ...context,
        providers: [tiered],
        selections: [{ instanceId: tiered.instanceId, model: "claude-opus-5-5" }],
        executableInstanceIds: new Set([tiered.instanceId]),
        settings: {
          ...context.settings,
          providerInstances: { claudeAgent: { driver: tiered.driver, enabled: true } },
        },
      };
      const route = (
        workClass: "delegated" | "interactive" | "scheduled",
        routingConstraints?: AutoRoutingConstraints,
      ) =>
        chooseQuotaDestination(
          claudeContext,
          workClass,
          routingConstraints === undefined ? {} : { routingConstraints },
        ).pipe(
          Effect.map((chosen) =>
            chosen.kind === "selected"
              ? {
                  model: chosen.decision.selection.model,
                  effort: chosen.decision.selection.options?.[0]?.value,
                  tier: chosen.decision.capabilityTier,
                }
              : null,
          ),
        );

      expect(yield* route("delegated")).toEqual({
        model: "claude-sonnet-5-5",
        effort: "medium",
        tier: "standard",
      });
      expect(yield* route("delegated", { minTier: "deep" })).toEqual({
        model: "claude-opus-5-5",
        effort: "xhigh",
        tier: "deep",
      });
      expect(yield* route("delegated", { escalateFrom: "standard" })).toEqual({
        model: "claude-opus-5-5",
        effort: "xhigh",
        tier: "deep",
      });
      expect(yield* route("delegated", { capabilityTier: "frontier" })).toEqual({
        model: "claude-opus-5-5",
        effort: "max",
        tier: "frontier",
      });
      for (const undelegated of ["interactive", "scheduled"] as const) {
        expect(yield* route(undelegated)).toEqual({
          model: "claude-opus-5-5",
          effort: "xhigh",
          tier: undefined,
        });
      }
      expect(yield* route("scheduled", { capabilityTier: "standard" })).toEqual({
        model: "claude-sonnet-5-5",
        effort: "medium",
        tier: "standard",
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "verifies workspace funding for standard/fast models through AccountRouting and records climbed tiers truthfully",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
      const effortChoices = ["low", "medium", "high", "xhigh", "max"].map((id) => ({
        id,
        label: id,
      }));
      const makeWorkspaceAccount = (slugs: ReadonlyArray<string>): ServerProvider => ({
        ...provider("claudeAgent"),
        auth: { status: "authenticated", funding: "unknown", fundingScope: "workspace" },
        models: slugs.map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              { id: "effort", label: "Effort", type: "select" as const, options: effortChoices },
            ],
          },
        })),
      });

      const runWithAccount = (
        account: ServerProvider,
        verify: (input: { readonly model: string }) => Effect.Effect<"included" | "metered">,
        capabilityTier: "fast" | "standard" | "deep" | "frontier",
        workClass: "delegated" | "scheduled" = "delegated",
      ) => {
        const dependencies = Layer.mergeAll(
          ServerSettings.layerTest({
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [account.instanceId]: { driver: account.driver, enabled: true } },
          }),
          Layer.mock(ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed([account]),
            refreshUsageIfStale: () => Effect.succeed([account]),
            autoWorkspaceModels: ({ provider: p }) => Effect.succeed(p.models),
            fundingForWorkspace: ({ model }) => verify({ model }),
            streamChanges: Stream.empty,
          }),
        );
        return Effect.gen(function* () {
          const accounts = yield* AccountRouting.AccountRouting;
          const candidates = yield* accounts.quotaCandidateContext({
            projectId,
            cwd: "/project",
            registered: new Set([account.instanceId]),
            seats: [],
            capabilityTier,
          });
          return yield* chooseQuotaDestination(candidates, workClass, {
            routingConstraints: { capabilityTier },
          });
        }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(dependencies))));
      };

      const full = makeWorkspaceAccount([
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
      ]);
      const probed: string[] = [];
      const standardChoice = yield* runWithAccount(
        full,
        ({ model }) =>
          Effect.sync(() => {
            probed.push(model);
            return "included" as const;
          }),
        "standard",
      );
      expect(probed).toContain("claude-sonnet-5-5");
      expect(standardChoice.kind).toBe("selected");
      if (standardChoice.kind === "selected") {
        expect(standardChoice.decision.selection.model).toBe("claude-sonnet-5-5");
        expect(standardChoice.decision.capabilityTier).toBe("standard");
      }

      // When workspace funding rejects Sonnet and accepts Opus, routing climbs and reports "deep".
      const climbedChoice = yield* runWithAccount(
        full,
        ({ model }) => Effect.succeed(model === "claude-opus-5-5" ? "included" : "metered"),
        "standard",
      );
      expect(climbedChoice.kind).toBe("selected");
      if (climbedChoice.kind === "selected") {
        expect(climbedChoice.decision.selection.model).toBe("claude-opus-5-5");
        expect(climbedChoice.decision.capabilityTier).toBe("deep");
      }

      // An account offering only Sonnet (no Opus) still routes at standard instead of being skipped.
      const sonnetOnly = makeWorkspaceAccount(["claude-sonnet-5-5"]);
      const sonnetOnlyChoice = yield* runWithAccount(
        sonnetOnly,
        () => Effect.succeed("included"),
        "standard",
      );
      expect(sonnetOnlyChoice.kind).toBe("selected");
      if (sonnetOnlyChoice.kind === "selected") {
        expect(sonnetOnlyChoice.decision.selection.model).toBe("claude-sonnet-5-5");
        expect(sonnetOnlyChoice.decision.capabilityTier).toBe("standard");
      }

      // Scheduled tasks with explicit fast tier verify and run Haiku at low effort.
      const scheduledFast = yield* runWithAccount(
        full,
        () => Effect.succeed("included"),
        "fast",
        "scheduled",
      );
      expect(scheduledFast.kind).toBe("selected");
      if (scheduledFast.kind === "selected") {
        expect(scheduledFast.decision.selection.model).toBe("claude-haiku-5-5");
        expect(scheduledFast.decision.selection.options?.[0]?.value).toBe("low");
        expect(scheduledFast.decision.capabilityTier).toBe("fast");
      }

      // LinkedSeat with role: "review" (and no options.role) resolves deep (Opus), not standard.
      const linkedReview = yield* runWithAccount(
        full,
        () => Effect.succeed("included"),
        "deep",
      ).pipe(
        Effect.flatMap(() => {
          const dependencies = Layer.mergeAll(
            ServerSettings.layerTest({
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: { [full.instanceId]: { driver: full.driver, enabled: true } },
            }),
            Layer.mock(ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            }),
            Layer.mock(ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
            Layer.mock(ProviderRegistry)({
              getProviders: Effect.succeed([full]),
              refreshUsageIfStale: () => Effect.succeed([full]),
              autoWorkspaceModels: ({ provider: p }) => Effect.succeed(p.models),
              fundingForWorkspace: () => Effect.succeed("included"),
              streamChanges: Stream.empty,
            }),
          );
          return Effect.gen(function* () {
            const accounts = yield* AccountRouting.AccountRouting;
            const linkedSeat = {
              participant: { id: "rev-1", role: "review" as const },
              excludedDrivers: [],
              assignments: [],
            };
            const candidates = yield* accounts.quotaCandidateContext({
              projectId,
              cwd: "/project",
              registered: new Set([full.instanceId]),
              seats: [linkedSeat.participant],
              capabilityTier: "deep",
            });
            return yield* chooseQuotaDestination(candidates, "delegated", { linkedSeat });
          }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(dependencies))));
        }),
      );
      expect(linkedReview.kind).toBe("selected");
      if (linkedReview.kind === "selected") {
        expect(linkedReview.decision.role).toBe("review");
        expect(linkedReview.decision.selection.model).toBe("claude-opus-5-5");
        expect(linkedReview.decision.capabilityTier).toBe("deep");
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "preserves workflow_headroom and prospective protectedTurns under split-tier calibration on both account-scoped and workspace-scoped accounts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
      const effortChoices = ["low", "medium", "high", "xhigh", "max"].map((id) => ({
        id,
        label: id,
      }));
      const makeTieredProvider = (
        driver: "claudeAgent" | "codex",
        slugs: ReadonlyArray<string>,
        usedPercent: number,
        fundingScope: "account" | "workspace",
      ): ServerProvider => {
        const baseProvider = provider(driver);
        return {
          ...baseProvider,
          usageLimits: {
            ...baseProvider.usageLimits!,
            windows: baseProvider.usageLimits!.windows.map((window) => ({
              ...window,
              usedPercent,
            })),
          },
          auth:
            fundingScope === "workspace"
              ? { status: "authenticated", funding: "unknown", fundingScope: "workspace" }
              : { status: "authenticated", funding: "included" },
          models: slugs.map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: driver === "claudeAgent" ? "effort" : "reasoningEffort",
                  label: "Effort",
                  type: "select" as const,
                  options: effortChoices,
                },
              ],
            },
          })),
        };
      };

      const claudeAccount = makeTieredProvider(
        "claudeAgent",
        ["claude-opus-5-5", "claude-sonnet-5-5"],
        88,
        "account",
      );
      const codexAccount = makeTieredProvider(
        "codex",
        ["gpt-6.2-astra", "gpt-6.2-sol"],
        20,
        "account",
      );

      // Seed split-tier calibration: delegated/general on standard (@medium), interactive on deep (@xhigh).
      const claudeStandardSel: ModelSelection = {
        instanceId: claudeAccount.instanceId,
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "medium" }],
      };
      const claudeDeepSel: ModelSelection = {
        instanceId: claudeAccount.instanceId,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "xhigh" }],
      };
      const codexStandardSel: ModelSelection = {
        instanceId: codexAccount.instanceId,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      };
      const codexDeepSel: ModelSelection = {
        instanceId: codexAccount.instanceId,
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      };
      const splitContext = {
        ...context,
        providers: [claudeAccount, codexAccount],
        selections: [claudeDeepSel, claudeStandardSel, codexDeepSel, codexStandardSel],
        executableInstanceIds: new Set([claudeAccount.instanceId, codexAccount.instanceId]),
        settings: {
          ...context.settings,
          providerInstances: {
            [claudeAccount.instanceId]: { driver: claudeAccount.driver, enabled: true },
            [codexAccount.instanceId]: { driver: codexAccount.driver, enabled: true },
          },
        },
      };

      const capacities = autoQuotaCapacities(splitContext);
      let ordinal = 0;
      for (const account of capacities) {
        const meter = account.routes[0]!.windows[0]!.definitionKey!;
        const isClaude = account.driver === "claudeAgent";
        const standardSel = isClaude ? claudeStandardSel : codexStandardSel;
        const deepSel = isClaude ? claudeDeepSel : codexDeepSel;
        const series = [
          { selection: standardSel, workClass: "delegated" as const, role: "general" as const },
          { selection: deepSel, workClass: "delegated" as const, role: "review" as const },
          { selection: deepSel, workClass: "interactive" as const, role: undefined },
        ];
        for (const [seriesIdx, entry] of series.entries()) {
          const cycle = -1_440 * (seriesIdx + 1);
          for (let step = 0; step <= 4; step++) {
            const age = cycle - 100 + step * 10;
            const used = 10 + step * 10;
            yield* sql`INSERT INTO auto_quota_samples VALUES (${account.key},${meter},${Date.parse(time(age))},${Date.parse(time(600 + cycle))},${used})`;
            if (step === 0) continue;
            const id = `split-${account.driver}-${seriesIdx}-${step}`;
            const start = time(age - 8);
            const end = time(age - 7);
            const payload = {
              modelSelection: entry.selection,
              autoRoute: {
                driver: account.driver,
                entitlement: account.key,
                decidedAt: start,
                workClass: entry.workClass,
                ...(entry.role ? { role: entry.role } : {}),
              },
            };
            yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,completed_at,payload_json)
              VALUES (${id},'thread',${++ordinal},${account.driver},${entry.selection.instanceId},'completed',${start},${end},${JSON.stringify(payload)})`;
            yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
              VALUES (${id},'thread',${id},1,${id},${account.driver},${id},'completed','{}')`;
            yield* sql`INSERT INTO orchestration_v2_projection_provider_turns(provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,completed_at,payload_json)
              VALUES (${id},'thread',${id},${id},${id},1,'completed',${start},${end},'{}')`;
          }
        }
      }

      // Account-scoped: both delegated/standard and interactive/deep prefer 20%-used codex with workflow_headroom & protectedTurns: 1.
      const accountDelegated = yield* chooseQuotaDestination(splitContext, "delegated");
      expect(accountDelegated).toMatchObject({
        kind: "selected",
        decision: {
          driver: "codex",
          selection: { model: "gpt-6.2-sol" },
          capabilityTier: "standard",
          reason: "workflow_headroom",
          protectedTurns: 1,
        },
      });
      const accountInteractive = yield* chooseQuotaDestination(splitContext, "interactive");
      expect(accountInteractive).toMatchObject({
        kind: "selected",
        decision: {
          driver: "codex",
          selection: { model: "gpt-6.2-astra" },
          reason: "workflow_headroom",
          protectedTurns: 1,
        },
      });

      // Workspace-scoped through AccountRouting.layer: proves standard for prospective seat on both delegated and interactive.
      const claudeWorkspace = makeTieredProvider(
        "claudeAgent",
        ["claude-opus-5-5", "claude-sonnet-5-5"],
        88,
        "workspace",
      );
      const codexWorkspace = makeTieredProvider(
        "codex",
        ["gpt-6.2-astra", "gpt-6.2-sol"],
        20,
        "workspace",
      );
      const wsDeps = Layer.mergeAll(
        ServerSettings.layerTest({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [claudeWorkspace.instanceId]: { driver: claudeWorkspace.driver, enabled: true },
            [codexWorkspace.instanceId]: { driver: codexWorkspace.driver, enabled: true },
          },
        }),
        Layer.mock(ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([claudeWorkspace, codexWorkspace]),
          refreshUsageIfStale: () => Effect.succeed([claudeWorkspace, codexWorkspace]),
          autoWorkspaceModels: ({ provider: p }) => Effect.succeed(p.models),
          fundingForWorkspace: () => Effect.succeed("included"),
          streamChanges: Stream.empty,
        }),
      );
      const [wsDelegated, wsInteractive, wsLinkedReview] = yield* Effect.gen(function* () {
        const accounts = yield* AccountRouting.AccountRouting;
        const registered = new Set([claudeWorkspace.instanceId, codexWorkspace.instanceId]);
        const delegatedCtx = yield* accounts.quotaCandidateContext({
          projectId,
          cwd: "/project",
          registered,
          seats: [],
          capabilityTier: "standard",
        });
        const interactiveCtx = yield* accounts.quotaCandidateContext({
          projectId,
          cwd: "/project",
          registered,
          seats: [],
        });
        const linkedReviewSeat = {
          participant: { id: "delegate", role: "review" as const },
          excludedDrivers: [],
          assignments: [],
        };
        const linkedReviewCtx = yield* accounts.quotaCandidateContext({
          projectId,
          cwd: "/project",
          registered,
          seats: [],
          currentSeat: linkedReviewSeat.participant,
          capabilityTier: "deep",
        });
        return [
          yield* chooseQuotaDestination(delegatedCtx, "delegated"),
          yield* chooseQuotaDestination(interactiveCtx, "interactive"),
          yield* chooseQuotaDestination(linkedReviewCtx, "delegated", {
            linkedSeat: linkedReviewSeat,
          }),
        ] as const;
      }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(wsDeps))));

      expect(wsDelegated).toMatchObject({
        kind: "selected",
        decision: {
          driver: "codex",
          selection: { model: "gpt-6.2-sol" },
          capabilityTier: "standard",
          reason: "workflow_headroom",
          protectedTurns: 1,
        },
      });
      expect(wsInteractive).toMatchObject({
        kind: "selected",
        decision: {
          driver: "codex",
          selection: { model: "gpt-6.2-astra" },
          reason: "workflow_headroom",
          protectedTurns: 1,
        },
      });
      expect(wsLinkedReview).toMatchObject({
        kind: "selected",
        decision: {
          driver: "codex",
          role: "review",
          selection: { model: "gpt-6.2-astra" },
          capabilityTier: "deep",
          reason: "workflow_headroom",
          protectedTurns: 1,
        },
      });

      // Option-constrained standard future seat probes the option-matching standard model even when the current request is deep.
      const probedForOptions: string[] = [];
      const fastModeDescriptor = {
        id: "fastMode",
        label: "Fast Mode",
        type: "select" as const,
        options: [{ id: "on", label: "On" }],
      };
      const optionWorkspace: ServerProvider = {
        ...claudeWorkspace,
        models: [
          {
            ...claudeWorkspace.models[0]!,
            capabilities: {
              optionDescriptors: [
                ...(claudeWorkspace.models[0]!.capabilities?.optionDescriptors ?? []),
                fastModeDescriptor,
              ],
            },
          },
          claudeWorkspace.models[1]!,
          {
            slug: "claude-sonnet-5-4",
            name: "claude-sonnet-5-4",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                ...(claudeWorkspace.models[1]!.capabilities?.optionDescriptors ?? []),
                fastModeDescriptor,
              ],
            },
          },
        ],
      };
      const optionSeatDeps = Layer.mergeAll(
        ServerSettings.layerTest({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [optionWorkspace.instanceId]: { driver: optionWorkspace.driver, enabled: true },
          },
        }),
        Layer.mock(ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([optionWorkspace]),
          refreshUsageIfStale: () => Effect.succeed([optionWorkspace]),
          autoWorkspaceModels: ({ provider: p }) => Effect.succeed(p.models),
          fundingForWorkspace: ({ model }) =>
            Effect.sync(() => {
              probedForOptions.push(model);
              return "included" as const;
            }),
          streamChanges: Stream.empty,
        }),
      );
      yield* Effect.gen(function* () {
        const accounts = yield* AccountRouting.AccountRouting;
        yield* accounts.quotaCandidateContext({
          projectId,
          cwd: "/project",
          registered: new Set([optionWorkspace.instanceId]),
          seats: [
            {
              id: "impl-1",
              role: "implementation",
              targets: [{ options: [{ id: "fastMode", value: "on" }] }],
            },
          ],
          capabilityTier: "deep",
        });
      }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(optionSeatDeps))));
      expect(probedForOptions).toContain("claude-sonnet-5-4");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
