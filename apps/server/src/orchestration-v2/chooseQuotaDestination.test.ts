import { assert, expect, it } from "@effect/vitest";
import { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AutoCapabilityTier,
  AutoRouteExclusion,
  statesAutoTier,
  type AutoRouteConstraints,
  type AutoRoutingConstraints,
  type ModelSelection,
} from "@t3tools/contracts/modelSelection";
import { AutoRouteDecision, type AutoRouteRefusal } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderWorkflowParticipant } from "@t3tools/contracts/providerWorkflow";
import type { ServerProviderFunding } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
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
import { buildAntigravityModelsFromSession } from "../provider/AntigravityProvider.ts";
import { makePendingClaudeProvider } from "../provider/ClaudeProvider.ts";
import { claudeRateLimitEventToUpdate } from "../provider/claudeUsageLimits.ts";
import { CLAUDE_RATE_LIMIT_FRAMES } from "../provider/testFixtures/claudeRateLimitFrames.ts";
import { BUNDLED_MODEL_MANIFEST, resolveProviderCatalog } from "../provider/ModelManifest.ts";
import { resolveQuotaAwareAutoProfiles } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderMcp } from "../provider/ProviderMcp.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import { autoQuotaCapacities, type AutoQuotaEntitlement } from "./autoQuotaCapacity.ts";
import { acceptedLinkedSeat, describeAutoRouteExclusions } from "./AutoQuotaRouting.ts";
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
it.effect(
  "records only the winning funding proof and explains unverified and skipped alternatives",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const [winner, peer, skipped] = providers as [ServerProvider, ServerProvider, ServerProvider];
      const result = yield* chooseQuotaDestination(
        {
          ...context,
          providers: providers.map((p) => ({
            ...p,
            auth: { ...p.auth, fundingScope: "workspace" as const },
          })),
          workspaceFundingByModel: new Map([
            [
              winner.instanceId,
              new Map([
                ["main", "included" as const],
                ["alternative", "unknown" as const],
              ]),
            ],
            [peer.instanceId, new Map([["main", "unknown" as const]])],
            [skipped.instanceId, new Map([["main", "included" as const]])],
          ]),
        },
        "interactive",
        { accepts: (p) => p.driver !== skipped.driver },
      );
      expect(result).toMatchObject({
        kind: "selected",
        decision: { driver: winner.driver },
        fundingEvidence: "known",
        exclusions: [
          { instanceId: peer.instanceId, reason: "funding_unverified", fundingSource: "workspace" },
          { instanceId: skipped.instanceId, reason: "not_eligible" },
        ],
      });
      expect(result.exclusions.every((row) => row.fundingIssue === undefined)).toBe(true);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("explains the model a request could have run, not the first one an account lists", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const [account, other] = providers as [ServerProvider, ServerProvider];
    const result = yield* chooseQuotaDestination(
      {
        ...context,
        providers: providers.map((p) => ({
          ...p,
          auth: { ...p.auth, fundingScope: "workspace" as const },
        })),
        workspaceFundingByModel: new Map([
          [
            account.instanceId,
            new Map([
              ["main", "included" as const],
              ["alternative", "metered" as const],
            ]),
          ],
        ]),
      },
      "interactive",
      { accepts: (p, s) => p.driver === account.driver && s.model === "alternative" },
    );
    expect(result).toMatchObject({
      kind: "unavailable",
      exclusions: [
        { instanceId: account.instanceId, model: "alternative", reason: "metered" },
        { instanceId: other.instanceId, model: null, reason: "not_eligible" },
        { model: null, reason: "not_eligible" },
      ],
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([
  {
    what: "no model when the workflow's own is below the tier asked for",
    models: { "claude-sonnet-5-5": "metered" },
    options: {
      routingConstraints: { minTier: "frontier" },
      linkedSeat: {
        participant: { id: "seat", targets: [{ model: "claude-sonnet-5-5" }] },
        assignments: [],
        excludedDrivers: [],
      },
    },
    excluded: { model: null, reason: "not_eligible" },
  },
  {
    what: "the workflow's own model when only its funding stops it",
    models: { "claude-opus-5-6": "included", "claude-sonnet-5-5": "metered" },
    options: {
      linkedSeat: {
        participant: { id: "seat", targets: [{ model: "claude-sonnet-5-5" }] },
        assignments: [],
        excludedDrivers: [],
      },
    },
    excluded: { model: "claude-sonnet-5-5", reason: "metered" },
  },
  {
    what: "the accepted older version, not the newer one that displaces it",
    models: { "claude-opus-5-6": "metered", "claude-opus-5-5": "unknown" },
    options: { accepts: (_: ServerProvider, s: ModelSelection) => s.model === "claude-opus-5-5" },
    excluded: { model: "claude-opus-5-5", reason: "funding_unverified" },
  },
  {
    what: "the newest version of those whose funding is unknown",
    models: {
      "claude-opus-5-4": "unknown",
      "claude-opus-5-6": "metered",
      "claude-opus-5-5": "unknown",
    },
    options: {},
    excluded: { model: "claude-opus-5-5", reason: "funding_unverified" },
  },
  {
    what: "no model when its workflow wants another provider than the author's",
    models: { "claude-opus-5-6": "unknown" },
    options: {
      linkedSeat: {
        participant: {
          id: "critic",
          targets: [{ model: "claude-opus-5-6", differentDriverFrom: ["author"] }],
        },
        assignments: [["author", ProviderDriverKind.make("claudeAgent")]],
        excludedDrivers: [],
      },
    },
    excluded: { model: null, reason: "not_eligible" },
  },
  {
    what: "no model when its workflow excludes the provider",
    models: { "claude-opus-5-6": "unknown" },
    options: {
      linkedSeat: {
        participant: { id: "critic", targets: [{ model: "claude-opus-5-6" }] },
        assignments: [],
        excludedDrivers: [ProviderDriverKind.make("claudeAgent")],
      },
    },
    excluded: { model: null, reason: "not_eligible" },
  },
  {
    what: "the usage limit that holds a model whose funding is unknown too",
    models: { "claude-opus-5-6": "unknown" },
    full: ["claude-opus-5-6"],
    options: {},
    excluded: { model: "claude-opus-5-6", reason: "usage_limited" },
  },
  {
    what: "the version only its funding stops, not the newer one at its limit",
    models: { "claude-opus-5-6": "unknown", "claude-opus-5-5": "unknown" },
    full: ["claude-opus-5-6"],
    options: {},
    excluded: { model: "claude-opus-5-5", reason: "funding_unverified" },
  },
] satisfies ReadonlyArray<{
  readonly what: string;
  readonly models: Record<string, ServerProviderFunding>;
  /** Those at their own usage limit. */
  readonly full?: ReadonlyArray<string>;
  readonly options: NonNullable<Parameters<typeof chooseQuotaDestination>[2]>;
  readonly excluded: Partial<AutoRouteExclusion>;
}>)("an account left out explains $what", ({ models, options, excluded, full = [] }) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const base = provider("claudeAgent");
    const usageLimits = base.usageLimits!;
    const account: ServerProvider = {
      ...base,
      auth: { status: "authenticated", fundingScope: "workspace" },
      usageLimits: {
        ...usageLimits,
        windows: [
          ...usageLimits.windows,
          ...full.map((model) => ({
            ...usageLimits.windows[0]!,
            id: `full ${model}`,
            scope: { models: [model] as const },
            usedPercent: 100,
          })),
        ],
      },
      models: Object.keys(models).map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [{ id: "xhigh", label: "Extra high" }],
            },
          ],
        },
      })),
    };
    const result = yield* chooseQuotaDestination(
      {
        ...context,
        providers: [account],
        selections: [],
        executableInstanceIds: new Set([account.instanceId]),
        workspaceFundingByModel: new Map([[account.instanceId, new Map(Object.entries(models))]]),
      },
      "delegated",
      options,
    );
    expect(result).toMatchObject({ kind: "unavailable", exclusions: [excluded] });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([
  { when: "its workflow wants any provider", excludedDrivers: [], reason: "metered" },
  { when: "its workflow wants another provider", excludedDrivers: [a], reason: "not_eligible" },
  {
    when: "its login expired",
    excludedDrivers: [],
    loginExpiresAt: time(-1),
    reason: "not_eligible",
  },
] as const)(
  "a pay-per-use account is left out as $reason when $when",
  ({ excludedDrivers, reason, ...login }) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const plan = provider("a");
      const paid: ServerProvider = {
        ...plan,
        billingKind: "payPerUse",
        auth: { ...plan.auth, ...login },
      };
      const result = yield* chooseQuotaDestination(
        {
          ...context,
          providers: [paid],
          selections: [],
          executableInstanceIds: new Set(),
          dropped: [
            {
              instanceId: paid.instanceId,
              model: null,
              reason: "metered",
              fundingSource: "snapshot",
            },
          ],
        },
        "delegated",
        {
          linkedSeat: {
            participant: { id: "critic", targets: [{ model: "main" }] },
            assignments: [],
            excludedDrivers,
          },
        },
      );
      expect(result.exclusions.map((entry) => entry.reason)).toEqual([reason]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

/** The same object, telling which of its fields is read. */
const watched = <T extends object>(target: T, onRead: (key: PropertyKey) => void): T =>
  new Proxy(target, {
    get: (model, key, receiver) => {
      onRead(key);
      return Reflect.get(model, key, receiver);
    },
  });

it.effect.each([
  { field: "slug", driver: "claudeAgent" },
  { field: "capabilities", driver: "claudeAgent" },
  // Its ids say nothing: the account names the family each belongs to, and so its usage window.
  { field: "slug", driver: "antigravity" },
] as const)(
  "explaining a $driver account reads the $field of each of its models a fixed number of times",
  ({ field, driver }) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const readsPerModel = (count: number) => {
        let reads = 0;
        const base = provider(driver);
        const opaque = driver === "antigravity";
        const account: ServerProvider = {
          ...base,
          auth: { status: "authenticated", funding: "unknown" },
          ...(opaque && {
            usageLimits: {
              ...base.usageLimits!,
              windows: [
                {
                  ...base.usageLimits!.windows[0]!,
                  id: "gemini-5h",
                  scope: "gemini-default" as const,
                  usedPercent: 100,
                },
              ],
            },
          }),
          models: Array.from({ length: count }, (_, minor) => {
            const slug = opaque ? `model-${minor}` : `claude-opus-5-${minor}`;
            const model = {
              slug,
              name: slug,
              isCustom: false,
              ...(opaque && { nativeModelFamily: `gemini-3.${minor}-neon` }),
              capabilities: opaque
                ? {
                    optionDescriptors: [
                      {
                        id: "thought_level",
                        label: "Thinking",
                        type: "select" as const,
                        options: [{ id: "xhigh", label: "Extra high" }],
                      },
                    ],
                  }
                : null,
            };
            return watched(model, (key) => {
              if (key === field) reads += 1;
            });
          }),
        };
        return chooseQuotaDestination(
          { ...configuredContext([account]), selections: [] },
          "interactive",
        ).pipe(Effect.map(() => reads / count));
      };
      expect(Math.abs((yield* readsPerModel(80)) - (yield* readsPerModel(10)))).toBeLessThan(1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each(["unknown", "included"] as const)(
  "explaining an account reads each model a fixed number of times when another one on its plan lists others (%s)",
  (funding) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const readsPerModel = (count: number) => {
        let reads = 0;
        const base = provider("claudeAgent");
        const account = (id: string, family: string, usedPercent: number): ServerProvider => ({
          ...base,
          instanceId: ProviderInstanceId.make(id),
          auth: { status: "authenticated", funding: id === "owner" ? funding : "included" },
          usageLimits: {
            ...base.usageLimits!,
            accountKey: "one-plan",
            windows: [{ ...base.usageLimits!.windows[0]!, usedPercent }],
          },
          models: Array.from({ length: count }, (_, minor) => {
            const slug = `${family}-${minor}`;
            return watched({ slug, name: slug, isCustom: false, capabilities: null }, () => {
              reads += 1;
            });
          }),
        });
        return chooseQuotaDestination(
          {
            ...configuredContext([
              account("owner", "claude-opus-5", 20),
              account("peer", "claude-sonnet-5", 100),
            ]),
            selections: [],
          },
          "interactive",
        ).pipe(Effect.map(() => reads / count));
      };
      expect(Math.abs((yield* readsPerModel(80)) - (yield* readsPerModel(10)))).toBeLessThan(1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

/** A Claude account that lists the models given, each with its efforts. */
const claudeAccount = (
  id: string,
  efforts: Readonly<Record<string, ReadonlyArray<string>>>,
  usageLimits: Partial<NonNullable<ServerProvider["usageLimits"]>> = {},
): ServerProvider => {
  const base = provider("claudeAgent");
  return {
    ...base,
    instanceId: ProviderInstanceId.make(id),
    usageLimits: { ...base.usageLimits!, ...usageLimits },
    models: Object.entries(efforts).map(([slug, ids]) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: ids.map((effort) => ({ id: effort, label: effort })),
          },
        ],
      },
    })),
  };
};
const configuredContext = (accounts: ReadonlyArray<ServerProvider>) => ({
  ...context,
  providers: accounts,
  executableInstanceIds: new Set(accounts.map(({ instanceId }) => instanceId)),
  settings: {
    ...context.settings,
    providerInstances: Object.fromEntries(
      accounts.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
    ),
  },
});

it.effect.each(["unknown", "included"] as const)(
  "an account is out of usage once another one on its plan saw that, whatever its funding (%s)",
  (funding) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const model = "claude-opus-5-6";
      const [window] = provider("claudeAgent").usageLimits!.windows;
      const [owner, peer] = [
        { id: "owner", usedPercent: 20, checkedAt: time(-2) },
        { id: "peer", usedPercent: 100, checkedAt: time(0) },
      ].map(({ id, usedPercent, checkedAt }) => ({
        ...claudeAccount(
          id,
          { [model]: ["xhigh"] },
          { accountKey: "one-plan", checkedAt, windows: [{ ...window!, usedPercent }] },
        ),
        auth: { status: "authenticated" as const, fundingScope: "workspace" as const },
      })) as [ServerProvider, ServerProvider];
      const result = yield* chooseQuotaDestination(
        {
          ...configuredContext([owner, peer]),
          selections: [owner, peer].map(({ instanceId }) => ({
            instanceId,
            model,
            options: [{ id: "effort", value: "xhigh" }],
          })),
          workspaceFundingByModel: new Map([
            [owner.instanceId, new Map([[model, funding]])],
            [peer.instanceId, new Map([[model, "included" as const]])],
          ]),
        },
        "interactive",
        { accepts: (account) => account.instanceId === owner.instanceId },
      );
      expect(result.exclusions).toContainEqual(
        expect.objectContaining({ instanceId: owner.instanceId, reason: "usage_limited" }),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([
  {
    outcome: "keeps a picked effort when the replacement still offers it",
    saved: "low",
    full: [],
    expected: {
      kind: "selected",
      decision: { selection: { model: "claude-opus-5-6" } },
      requiredOptions: [{ id: "effort", value: "low" }],
    },
  },
  {
    outcome: "keeps a picked effort over the one its recovery names",
    saved: "medium",
    full: [],
    expected: {
      kind: "selected",
      decision: {
        selection: { model: "claude-opus-5-6", options: [{ id: "effort", value: "low" }] },
      },
      requiredOptions: [{ id: "effort", value: "low" }],
    },
  },
  {
    outcome: "takes the next way when the best one is at its limit",
    saved: "low",
    full: ["claude-opus-5-6"],
    expected: {
      kind: "selected",
      decision: { selection: { model: "claude-opus-5-5" } },
      requiredOptions: undefined,
    },
  },
  {
    outcome: "says what stops the best way when no way is left",
    saved: "low",
    full: ["claude-opus-5-6", "claude-opus-5-5"],
    expected: {
      kind: "unavailable",
      exclusions: [{ model: "claude-opus-5-6", reason: "usage_limited" }],
    },
  },
])("a started chat with two ways to go on $outcome", ({ saved, full, expected }) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const [window] = provider("claudeAgent").usageLimits!.windows;
    const account = claudeAccount(
      "owner",
      { "claude-opus-5-6": ["low", "medium"], "claude-opus-5-5": ["xhigh"] },
      {
        windows: [
          window!,
          ...full.map((model) => ({
            ...window!,
            id: `full ${model}`,
            scope: { models: [model] as const },
            usedPercent: 100,
          })),
        ],
      },
    );
    const ranOn = [{ id: "effort", value: saved }];
    const result = yield* chooseQuotaDestination(
      {
        ...configuredContext([account]),
        selections: [ranOn, undefined].flatMap((options) =>
          resolveQuotaAwareAutoProfiles(account, undefined, options),
        ),
      },
      "interactive",
      {
        keepPicks: { driver: account.driver, options: [{ id: "effort", value: "low" }] },
        continuation: AccountRouting.autoContinuationWays(
          { instanceId: account.instanceId, model: "claude-opus-5-4", options: ranOn },
          { keepsOptions: true },
        ),
      },
    );
    expect(result).toMatchObject(expected);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const effort = (value: string) => ({ id: "effort", value });
it.effect.each([
  {
    name: "takes a picked effort over its own",
    picks: { driver: "claudeAgent", options: [effort("low")] },
    options: [effort("low")],
    kept: [effort("low")],
  },
  {
    name: "takes the picks the model has and leaves the others",
    picks: { driver: "claudeAgent", options: [effort("low"), { id: "fastMode", value: true }] },
    options: [effort("low")],
    kept: [effort("low")],
  },
  {
    name: "chooses the effort when the model lacks the picked one",
    picks: { driver: "claudeAgent", options: [effort("max")] },
    options: [effort("high")],
    kept: undefined,
  },
  {
    name: "chooses the effort when the picks are another provider's",
    picks: { driver: "codex", options: [effort("low")] },
    options: [effort("high")],
    kept: undefined,
  },
])("a route for a chat with saved picks $name", ({ picks, options, kept }) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const model = "claude-opus-5-6";
    const account = claudeAccount("owner", { [model]: ["low", "high"] });
    const result = yield* chooseQuotaDestination(
      {
        ...configuredContext([account]),
        selections: [{ instanceId: account.instanceId, model, options: [effort("high")] }],
      },
      "interactive",
      { keepPicks: { ...picks, driver: ProviderDriverKind.make(picks.driver) } },
    );
    expect(result).toMatchObject({
      kind: "selected",
      decision: { selection: { model, options } },
      requiredOptions: kept,
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("explains unverified managed Codex and Claude token logins even with quota left", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const accounts = ["codex", "codex", "claudeAgent"].map((driver, i): ServerProvider => {
      const codex = driver === "codex";
      const slug = codex ? "gpt-6.3-astra" : "claude-opus-5-5";
      return {
        ...provider(driver),
        instanceId: providers[i]!.instanceId,
        auth: {
          status: "authenticated",
          funding: "unknown",
          ...(codex
            ? { type: "chatgpt", subscriptionSharing: true }
            : { type: "oauthToken", fundingScope: "workspace" }),
        },
        models: [
          {
            slug,
            name: slug,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: codex ? "reasoningEffort" : "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "xhigh", label: "Extra high" }],
                },
              ],
            },
          },
        ],
      };
    });
    const result = yield* chooseQuotaDestination(
      { ...context, providers: accounts, selections: [] },
      "interactive",
    );
    expect(result.kind).toBe("unavailable");
    expect(result.exclusions.map((row) => row.reason)).toEqual(Array(3).fill("funding_unverified"));
    const stored = Schema.fromJsonString(Schema.Array(AutoRouteExclusion));
    const encoded = yield* Schema.encodeEffect(stored)(result.exclusions);
    const message = describeAutoRouteExclusions(yield* Schema.decodeEffect(stored)(encoded));
    expect(message.match(/Codex's own login/g)).toHaveLength(1);
    expect(message).toContain("Claude setup token");
    expect(message).toContain("extra usage");
    const codex = accounts[0]!;
    const restored = yield* selectAccount({
      ...codex,
      auth: { ...codex.auth, workspaceId: "verified", fundingScope: "workspace" },
    });
    expect(restored).toMatchObject({
      kind: "selected",
      decision: { selection: { instanceId: codex.instanceId } },
      exclusions: [],
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("preserves the actual observed time within the Auto clock skew allowance", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    for (const minutes of [2, 3]) {
      const result = yield* chooseQuotaDestination(
        {
          ...context,
          providers: providers.map((p) => ({
            ...p,
            usageLimits: { ...p.usageLimits!, checkedAt: time(minutes) },
          })),
        },
        "interactive",
      );
      expect(result).toMatchObject({
        kind: "selected",
        decision:
          minutes === 2
            ? { inventory: "measured", observedAt: time(2) }
            : { inventory: "unknown", observedAt: null },
      });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps discounted room out of the observed quota history", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const older = {
      ...context,
      providers: providers.map((p) => ({
        ...p,
        usageLimits: { ...p.usageLimits!, checkedAt: time(-45) },
      })),
    };
    yield* chooseQuotaDestination(older, "interactive");
    const sql = yield* SqlClient.SqlClient;
    const saved = yield* sql`SELECT DISTINCT observed_ms, percent_used FROM auto_quota_samples`;
    expect(saved).toEqual([{ observed_ms: Date.parse(time(-45)), percent_used: 90 }]);
    const window = autoQuotaCapacities(older)[0]!.routes[0]!.windows[0]!;
    expect(window.remainingPercent).toBeLessThan(10);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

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
      // Without the peer's route, any of its targets may name the author, so only the original driver is safe.
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_remove(payload_json,'$.modelSelection') WHERE subagent_id='peer'`;
      expect(yield* select({ ...retry, accepts: (p) => p.driver !== b })).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "no_route",
          message: expect.stringContaining(`A reassignment keeps ${b}`),
        },
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status='completed' WHERE subagent_id=${source}`;
      expect((yield* select(retry)).kind).toBe("unavailable");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "routes a participant whose reference was skipped or ended, and keeps a later joiner off its driver",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('a-1','thread',1,'a','running','today','{}')`;
      const optional = [
        {
          id: "work",
          participants: [{ id: "lead" }, { id: "scout", maySkip: true }, { id: "builder" }],
        },
        {
          id: "check",
          participants: [
            { id: "critic", targets: [{ driverKind: a, differentDriverFrom: ["scout"] }] },
            { id: "auditor", targets: [{ differentDriverFrom: ["builder"] }] },
          ],
        },
      ];
      const member = (id: string, participant: string, driver: string, status: string) =>
        sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
        VALUES (${id},'thread','a-1','a-1',${driver},${driver},'app_owned',${status},'today','pending',
        ${JSON.stringify({
          workflowParticipation:
            id === source ? { participant, rounds: optional } : { participant, declaredBy: source },
          modelSelection: { instanceId: driver, model: "main" },
        })})`;
      const join = (participant: string, only?: ProviderDriverKind) =>
        chooseQuotaDestination(context, "delegated", {
          workflow: { declaredBy: source, participant },
          ...(only ? { accepts: (p: ServerProvider) => p.driver === only } : {}),
        });
      yield* member(source, "lead", "b", "waiting");

      const waitingAuditor = yield* join("auditor");
      const critic = yield* join("critic");
      yield* member("critic-task", "critic", "a", "running");
      const scoutOnCriticsDriver = yield* join("scout", a);
      const scout = yield* join("scout");
      yield* member("builder-task", "builder", "c", "failed");
      const auditor = yield* join("auditor");

      expect(waitingAuditor.kind).toBe("unavailable");
      expect(critic).toMatchObject({ kind: "selected", decision: { driver: a } });
      expect(scoutOnCriticsDriver).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "no_route",
          message: expect.stringContaining(
            `accepted participants whose target names "scout" in differentDriverFrom: critic (a)`,
          ),
        },
      });
      expect(scout).toMatchObject({
        kind: "selected",
        decision: { driver: expect.not.stringMatching(/^a$/) },
      });
      expect(auditor.kind).toBe("selected");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "names the workflow refusal instead of blaming funding when a participant is refused",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('a-1','thread',1,'a','running','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES (${source},'thread','a-1','a-1','a','a','app_owned','waiting','today','pending',
      ${JSON.stringify({ workflowParticipation: { participant: "first", rounds } })})`;
      const join = (participant: string) =>
        chooseQuotaDestination(context, "delegated", {
          role: "review",
          workflow: { declaredBy: source, participant },
        });

      const taken = yield* join("first");
      const unknown = yield* join("third");
      const inactive = yield* chooseQuotaDestination(context, "delegated", {
        workflow: { declaredBy: NodeId.make("finished"), participant: "second" },
      });

      expect(taken).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "participant_taken",
          message: expect.stringContaining(`Active roster: first=${source} (waiting, a)`),
        },
      });
      expect(unknown).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "participant_unknown",
          message: expect.stringContaining("Declared participants: first, second"),
        },
      });
      expect(inactive).toMatchObject({
        kind: "unavailable",
        workflowRefusal: { reason: "declaration_inactive" },
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "blames no route on a workflow participant unless the task joins a declared workflow",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const unroutable = { ...context, executableInstanceIds: new Set<ProviderInstanceId>() };
      const solo = [
        { id: "solo", participants: [{ id: "writer", targets: [{ driverKind: a }] }] },
      ] as const;

      const bound = yield* chooseQuotaDestination(unroutable, "delegated", {
        linkedSeat: acceptedLinkedSeat(
          { driver: a, proof: "0123456789abcdef" },
          { instanceId: ProviderInstanceId.make("a"), model: "main" },
        ),
      });
      const participant = yield* chooseQuotaDestination(unroutable, "delegated", {
        declarationTaskId: NodeId.make("solo-declaration"),
        workflow: { participant: "writer", rounds: solo },
      });

      expect(bound.kind === "unavailable" ? bound.workflowRefusal : bound.kind).toBeUndefined();
      expect(participant).toMatchObject({
        kind: "unavailable",
        workflowRefusal: {
          reason: "no_route",
          message: expect.stringContaining(`workflow participant "writer"`),
        },
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const selectAccount = (
  account: ServerProvider,
  options: NonNullable<ModelSelection["options"]> = [],
  pinnedModel?: string,
  verify: NonNullable<ProviderRegistry["Service"]["fundingForWorkspace"]> = ({ model, cwd }) =>
    Effect.succeed(cwd === "/project" && model !== "paid" ? "included" : "metered"),
  routingConstraints?: AutoRouteConstraints,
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
    effortTier: AccountRouting.autoEffortTier(routingConstraints),
    includeTierAlternatives: statesAutoTier(routingConstraints),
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
      observedWorkspaceFunding: () => Effect.succeed("unknown"),
      streamChanges: Stream.empty,
    }),
  );
  return Effect.gen(function* () {
    const accounts = yield* AccountRouting.AccountRouting;
    const destination = {
      requiredOptions: options,
      routingConstraints,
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
      .toEqual({ ...profile, options: effort("high") });
    expect
      .soft(yield* select(native(["high", "xhigh"]), effort("xhigh")))
      .toEqual({ ...profile, options: effort("xhigh") });
    expect
      .soft(yield* select(native(["high"]), effort("high")))
      .toEqual({ ...profile, options: effort("high") });
    expect.soft(yield* select(native(["high", "xhigh"], ["high"]), effort("high"))).toBeNull();
    expect
      .soft(yield* select(native(["medium"])))
      .toEqual({ ...profile, options: effort("medium") });
    expect.soft(yield* select(native(["max"]))).toBeNull();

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

it.effect("proves the funding of the newest version of a model first (AB#20557)", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account = (
      driver: "claudeAgent" | "codex",
      status: "authenticated" | "unknown",
      slugs: ReadonlyArray<string>,
      defaultSlug: string,
    ): ServerProvider => ({
      ...provider(driver),
      auth: {
        status,
        funding: status === "unknown" ? "unknown" : "included",
        fundingScope: "workspace",
      },
      models: slugs.map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        isDefault: slug === defaultSlug,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [{ id: "xhigh", label: "Extra high" }],
            },
          ],
        },
      })),
    });
    const sonnets = ["claude-sonnet-5-5", "claude-sonnet-5-6"];
    const run = Effect.fn(function* (
      from: ServerProvider,
      capabilityTier: "standard" | "fast",
      ...metered: ReadonlyArray<string>
    ) {
      const checked: string[] = [];
      const choice = yield* selectAccount(
        from,
        [],
        undefined,
        ({ model }) => {
          checked.push(model);
          return Effect.succeed(metered.includes(model) ? "metered" : "included");
        },
        { capabilityTier },
      );
      return {
        model: choice.kind === "selected" ? choice.decision.selection.model : choice.kind,
        checked,
      };
    });
    const known = account(
      "claudeAgent",
      "authenticated",
      ["claude-opus-5-6", ...sonnets],
      "claude-sonnet-5-5",
    );

    // Every model shares one allowance, so a proof for the default would stand for both versions.
    expect(yield* run(known, "standard")).toEqual({
      model: "claude-sonnet-5-6",
      checked: ["claude-opus-5-6", "claude-sonnet-5-6"],
    });
    expect(yield* run(known, "standard", "claude-sonnet-5-6")).toEqual({
      model: "claude-sonnet-5-5",
      checked: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-sonnet-5-5"],
    });
    // Every other model of a login Auto cannot confirm could be paid, so only its default is asked.
    const unconfirmed = account("claudeAgent", "unknown", sonnets, "claude-sonnet-5-5");
    expect(yield* run(unconfirmed, "standard")).toEqual({
      model: "claude-sonnet-5-5",
      checked: ["claude-sonnet-5-5"],
    });
    // The account's default is Sol. While one version of it can run, Luna does not take its place.
    const twoFamilies = account(
      "codex",
      "authenticated",
      ["gpt-6.1-sol", "gpt-6-luna", "gpt-6.2-sol"],
      "gpt-6.1-sol",
    );
    expect(yield* run(twoFamilies, "fast")).toEqual({
      model: "gpt-6.2-sol",
      checked: ["gpt-6.2-sol"],
    });
    expect(yield* run(twoFamilies, "fast", "gpt-6.2-sol")).toEqual({
      model: "gpt-6.1-sol",
      checked: ["gpt-6.2-sol", "gpt-6.1-sol"],
    });
    expect(yield* run(twoFamilies, "fast", "gpt-6.2-sol", "gpt-6.1-sol")).toEqual({
      model: "gpt-6-luna",
      checked: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"],
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("compares independent model pools before choosing the catalog default on one login", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account = provider("custom");
    const models = account.models.map((model) => ({ ...model, isDefault: model.slug === "main" }));
    for (const roomier of ["alternative", "main"]) {
      const result = yield* selectAccount({
        ...account,
        models,
        usageLimits: {
          ...account.usageLimits!,
          windows: models.map(({ slug }) => ({
            ...account.usageLimits!.windows[0]!,
            id: slug,
            scope: { models: [slug] as const },
            usedPercent: slug === roomier ? 10 : 80,
          })),
        },
      });
      expect(result).toMatchObject({
        kind: "selected",
        decision: { selection: { instanceId: account.instanceId, model: roomier } },
      });
    }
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
      // Both independent pools have 20% left, but one 10% turn belongs to
      // the reviewer on the default model. Only the spare still has 20% free.
      expect(ample).toMatchObject({
        kind: "selected",
        decision: { selection: { model: sharedPool ? "z-default" : "a-spare" } },
      });
      if (!sharedPool && ample.kind === "selected") {
        expect(ample.replay.rows.map((row) => row.room)).toEqual([10, 20]);
        expect(yield* selectWorkspace(50)).toMatchObject({
          kind: "selected",
          decision: { selection: { model: "z-default" }, protectedTurns: 1 },
        });
      }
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

const codexCatalog = (): ServerProvider => ({
  ...provider("codex"),
  models: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.3-astra"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          options: ["low", "medium", "high", "xhigh", "max", "ultra"].map((id) => ({
            id,
            label: id,
          })),
        },
      ],
    },
  })),
});

/** Routes a linked seat on an account that lists every Codex model, whose review role can be pinned. */
const routeLinkedSeat = (
  options: Pick<
    NonNullable<Parameters<typeof chooseQuotaDestination>[2]>,
    "linkedSeat" | "requiredOptions" | "role"
  >,
  rolePin?: ModelSelection,
) => {
  const account = codexCatalog();
  return chooseQuotaDestination(
    {
      ...context,
      providers: [account],
      executableInstanceIds: new Set([account.instanceId]),
      settings: {
        ...context.settings,
        ...(rolePin ? { delegatedTaskModelSelections: { review: rolePin } } : {}),
      },
    },
    "delegated",
    options,
  ).pipe(Effect.map((choice) => (choice.kind === "selected" ? choice.decision.selection : null)));
};

it.effect.each(
  ["gpt-6.3-astra", "gpt-6.2-sol"].flatMap((model) =>
    ["workflow", "role"].map((pinnedBy) => ({ model, pinnedBy })),
  ),
)(
  "a linked seat its $pinnedBy pins to $model is offered with the tier's effort and runs as offered",
  ({ model, pinnedBy }) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const { driver, instanceId } = codexCatalog();
      const effort = (value: string) => [{ id: "reasoningEffort", value }];
      const preview = (options?: ModelSelection["options"], required?: ModelSelection["options"]) =>
        routeLinkedSeat(
          {
            linkedSeat: {
              participant: {
                id: "critic",
                role: "review",
                ...(pinnedBy === "workflow"
                  ? { targets: [{ driverKind: driver, model, options }] }
                  : {}),
              },
              assignments: [],
              excludedDrivers: [],
            },
            role: "review",
            ...(required ? { requiredOptions: required } : {}),
          },
          pinnedBy === "role" ? { instanceId, model, ...(options ? { options } : {}) } : undefined,
        );

      const offered = yield* preview();
      expect.soft(offered).toEqual({ instanceId, model, options: effort("high") });
      // An effort that someone named wins over the tier's.
      expect(yield* preview(effort("max"))).toEqual({ instanceId, model, options: effort("max") });
      expect(yield* preview(undefined, effort("low"))).toEqual({
        instanceId,
        model,
        options: effort("low"),
      });
      // An older destination offers no effort, and the seat still runs what was accepted.
      for (const accepted of [offered!, { instanceId, model }]) {
        const confirmed = yield* routeLinkedSeat({
          linkedSeat: acceptedLinkedSeat({ driver, proof: "0123456789abcdef" }, accepted),
          role: "review",
          ...(accepted.options ? { requiredOptions: accepted.options } : {}),
        });
        expect(confirmed).toEqual(accepted);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("matches Astra effort to the request without overriding explicit selections", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account = codexCatalog();
    const effort = (value: string) => [{ id: "reasoningEffort", value }];
    for (const [routing, expected] of [
      [{}, "high"],
      [{ capabilityTier: "fast" }, "low"],
      [{ capabilityTier: "standard" }, "medium"],
      [{ capabilityTier: "deep" }, "high"],
      [{ capabilityTier: "frontier" }, "xhigh"],
      [{ capabilityTier: "fast", minTier: "standard" }, "medium"],
      [{ capabilityTier: "fast", minTier: "deep" }, "xhigh"],
    ] as const) {
      const choice = yield* selectAccount(account, [], undefined, undefined, routing);
      expect.soft(choice).toMatchObject({
        kind: "selected",
        decision: { selection: { model: "gpt-6.3-astra", options: effort(expected) } },
      });
    }
    const review = yield* chooseQuotaDestination(
      {
        ...context,
        providers: [account],
        executableInstanceIds: new Set([account.instanceId]),
        selections: [{ instanceId: account.instanceId, model: "gpt-6.3-astra" }],
      },
      "delegated",
      { role: "review" },
    );
    expect(review).toMatchObject({
      kind: "selected",
      decision: { selection: { model: "gpt-6.3-astra", options: effort("high") } },
    });
    for (const model of ["gpt-6.3-astra", "gpt-6.2-sol"]) {
      const pinned = yield* selectAccount(account, [], model, undefined, {
        capabilityTier: "fast",
      });
      expect(pinned).toMatchObject({
        kind: "selected",
        decision: { selection: { model, options: effort("low") } },
      });
    }
    for (const model of [undefined, "gpt-6.2-sol"]) {
      const choice = yield* selectAccount(account, effort("ultra"), model, undefined, {
        capabilityTier: "standard",
      });
      expect(choice).toMatchObject({
        kind: "selected",
        decision: { selection: { model: model ?? "gpt-6.3-astra", options: effort("ultra") } },
      });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps a saved review role's high effort on delegated continuations", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account = codexCatalog();
    const chosen = yield* chooseQuotaDestination(
      {
        ...context,
        providers: [account],
        executableInstanceIds: new Set([account.instanceId]),
        selections: [{ instanceId: account.instanceId, model: "gpt-6.3-astra" }],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: { [account.instanceId]: { driver: account.driver, enabled: true } },
        },
      },
      "delegated",
      { routingConstraints: { role: "review", capabilityTier: "fast" } },
    );
    expect(chosen).toMatchObject({
      kind: "selected",
      decision: {
        role: "review",
        selection: {
          instanceId: account.instanceId,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([
  {
    driver: "claudeAgent",
    option: "effort",
    models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  },
  {
    driver: "antigravity",
    option: "thought_level",
    models: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"],
  },
  {
    driver: "codex",
    option: "reasoningEffort",
    models: ["gpt-6.3-astra", "gpt-6.1-terra", "gpt-6.2-sol"],
  },
])("picks $driver's model and effort by the tier asked for", ({ driver, option, ...row }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account: ServerProvider = {
      ...provider(driver),
      models: row.models.map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: option,
              label: "Effort",
              type: "select",
              options: ["low", "medium", "high", "xhigh"].map((id) => ({ id, label: id })),
            },
          ],
        },
      })),
    };
    const chosen = (
      constraints?: AutoRouteConstraints,
      options: NonNullable<ModelSelection["options"]> = [],
    ) =>
      selectAccount(account, options, undefined, undefined, constraints).pipe(
        Effect.map((choice) => {
          if (choice.kind !== "selected") return choice.kind;
          const { model, options } = choice.decision.selection;
          return [model, options?.find(({ id }) => id === option)?.value];
        }),
      );
    const best = row.models[0];

    expect.soft(yield* chosen({ capabilityTier: "frontier" })).toEqual([best, "xhigh"]);
    expect.soft(yield* chosen()).toEqual([best, "high"]);
    expect.soft(yield* chosen(undefined, [{ id: option, value: "low" }])).toEqual([best, "low"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("uses the preceding Astra when the newest model alone has exhausted its allowance", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account = codexCatalog();
    const limits = account.usageLimits!;
    const choice = yield* selectAccount(
      {
        ...account,
        usageLimits: {
          ...limits,
          windows: [
            ...limits.windows,
            {
              ...limits.windows[0]!,
              id: "model-limit",
              scope: { models: ["gpt-6.3-astra"] },
              usedPercent: 100,
            },
          ],
        },
      },
      [],
      undefined,
      undefined,
      { capabilityTier: "deep", minTier: "deep" },
    );
    expect(choice).toMatchObject({
      kind: "selected",
      decision: { selection: { model: "gpt-6.2-astra" } },
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("honors Auto routing constraints over native profiles with available allowance", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const frontier = "gpt-6.2-astra";
    const fast = "gpt-6-luna";
    const account: ServerProvider = {
      ...provider("codex"),
      models: [frontier, fast].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              options: [{ id: "xhigh", label: "Extra high" }],
            },
          ],
        },
      })),
    };
    const input = {
      ...context,
      providers: [account],
      executableInstanceIds: new Set([account.instanceId]),
      selections: [{ instanceId: account.instanceId, model: frontier }],
    };
    const rows: ReadonlyArray<{
      routing: AutoRoutingConstraints;
      expected: string | null;
      exhausted?: string;
    }> = [
      { routing: {}, expected: frontier },
      { routing: { capabilityTier: "fast" }, expected: fast },
      { routing: { capabilityTier: "fast" }, exhausted: fast, expected: frontier },
      { routing: { capabilityTier: "deep" }, expected: frontier },
      { routing: { capabilityTier: "fast", minTier: "deep" }, expected: frontier },
      { routing: { minTier: "deep" }, exhausted: frontier, expected: null },
      { routing: { excludeVendorFamily: "openai", minTier: "deep" }, expected: frontier },
    ];
    for (const { routing, expected, exhausted } of rows) {
      const { usageLimits } = account;
      const accounts: readonly ServerProvider[] =
        exhausted && usageLimits
          ? [
              {
                ...account,
                usageLimits: {
                  ...usageLimits,
                  windows: [
                    ...usageLimits.windows,
                    {
                      ...usageLimits.windows[0]!,
                      id: "model-limit",
                      scope: { models: [exhausted] },
                      usedPercent: 100,
                    },
                  ],
                },
              },
            ]
          : input.providers;
      const choice = yield* chooseQuotaDestination({ ...input, providers: accounts }, "delegated", {
        routingConstraints: routing,
      });
      expect(
        choice.kind === "selected" ? choice.decision.selection.model : null,
        JSON.stringify({ routing, exhausted }),
      ).toBe(expected);
      if (expected === null) {
        expect(choice).toMatchObject({
          kind: "unavailable",
          recovery: { selection: { model: frontier } },
        });
      }
    }

    const workspace: ServerProvider = {
      ...account,
      auth: { ...account.auth, fundingScope: "workspace" },
    };
    for (const funding of ["included", "metered"] as const) {
      const route = yield* selectAccount(
        workspace,
        [],
        undefined,
        ({ model }) => Effect.succeed(model === fast ? funding : "included"),
        { capabilityTier: "fast" },
      );
      expect(route).toMatchObject({
        kind: "selected",
        decision: { selection: { model: funding === "included" ? fast : frontier } },
      });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

/**
 * The family Auto picks on each bundled catalog: one row per requested tier, one column per floor.
 * Codex has no current standard or deep model, and Claude no deep one, so those cells prove a tier
 * the catalog lacks goes to the nearest one instead of the first model listed.
 */
const familyByTier: Record<string, Record<AutoCapabilityTier, ReadonlyArray<RegExp>>> = {
  // Floor:      none      fast      standard  deep      frontier
  claudeAgent: {
    fast: [/haiku/, /haiku/, /sonnet/, /opus/, /opus/],
    standard: [/sonnet/, /sonnet/, /sonnet/, /opus/, /opus/],
    deep: [/opus/, /opus/, /opus/, /opus/, /opus/],
    frontier: [/opus/, /opus/, /opus/, /opus/, /opus/],
  },
  codex: {
    fast: [/sol|luna/, /sol|luna/, /astra/, /astra/, /astra/],
    standard: [/sol|luna/, /sol|luna/, /astra/, /astra/, /astra/],
    deep: [/astra/, /astra/, /astra/, /astra/, /astra/],
    frontier: [/astra/, /astra/, /astra/, /astra/, /astra/],
  },
  antigravity: {
    fast: [/flash|hydrogen/, /flash|hydrogen/, /carbon|sonnet/, /argon/, /neon/],
    standard: [/carbon|sonnet/, /carbon|sonnet/, /carbon|sonnet/, /argon/, /neon/],
    deep: [/argon/, /argon/, /argon/, /argon/, /neon/],
    frontier: [/neon/, /neon/, /neon/, /neon/, /neon/],
  },
};

it("decides every requested Auto tier for each provider with a bundled catalog", () => {
  expect(Object.keys(familyByTier).sort()).toEqual(
    Object.keys(BUNDLED_MODEL_MANIFEST.providers ?? {}).sort(),
  );
});

it.effect.each(Object.entries(familyByTier))(
  "sends each requested tier to the nearest one the bundled %s catalog has",
  ([driver, rows]) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const catalog = resolveProviderCatalog(
        BUNDLED_MODEL_MANIFEST,
        ProviderDriverKind.make(driver),
      )!;
      const effort = {
        id: driver === "codex" ? "reasoningEffort" : "thought_level",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "xhigh", label: "Extra high" }],
      };
      const models = catalog.models.map((entry) => {
        const model = ModelCatalog.catalogServerModel(catalog, entry);
        return model.capabilities
          ? model
          : { ...model, capabilities: { optionDescriptors: [effort] } };
      });
      for (const listed of [models, models.toReversed()]) {
        const account: ServerProvider = { ...provider(driver), models: listed };
        for (const capabilityTier of AutoCapabilityTier.literals) {
          for (const [column, minTier] of [undefined, ...AutoCapabilityTier.literals].entries()) {
            const routingConstraints = { capabilityTier, ...(minTier ? { minTier } : {}) };
            const choice = yield* chooseQuotaDestination(
              {
                ...context,
                providers: [account],
                executableInstanceIds: new Set([account.instanceId]),
                selections: resolveQuotaAwareAutoProfiles(account).slice(0, 1),
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  providerInstances: {
                    [account.instanceId]: { driver: account.driver, enabled: true },
                  },
                },
              },
              "delegated",
              { routingConstraints },
            );
            expect(
              choice.kind === "selected" ? choice.decision.selection.model : choice.kind,
              JSON.stringify({ routingConstraints, first: listed[0]?.slug }),
            ).toMatch(rows[capabilityTier][column]!);
          }
        }
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("sends every requested tier on Antigravity to a single-agent model", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const thought = {
      id: "thought_level",
      label: "Thinking level",
      type: "select" as const,
      options: [{ id: "xhigh", label: "Extra high" }],
    };
    const account: ServerProvider = {
      ...provider("antigravity"),
      models: [
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator-argon",
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-4-hydrogen",
      ].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: { optionDescriptors: [thought] },
      })),
    };
    const expected: Record<AutoCapabilityTier, string> = {
      fast: "gemini-4-hydrogen",
      standard: "gemini-4-carbon",
      deep: "gemini-4-neon",
      frontier: "gemini-4-neon",
    };
    const chosen: Partial<Record<AutoCapabilityTier, string>> = {};
    for (const capabilityTier of AutoCapabilityTier.literals) {
      const choice = yield* chooseQuotaDestination(
        {
          ...context,
          providers: [account],
          executableInstanceIds: new Set([account.instanceId]),
          selections: [{ instanceId: account.instanceId, model: "gemini-4-neon" }],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [account.instanceId]: { driver: account.driver, enabled: true } },
          },
        },
        "delegated",
        { routingConstraints: { capabilityTier } },
      );
      chosen[capabilityTier] =
        choice.kind === "selected" ? choice.decision.selection.model : choice.kind;
    }

    expect(chosen).toEqual(expected);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "routes around an excluded vendor family and refuses when all families are excluded",
  () =>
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
      expect(yield* pick(["a", "b", "c"])).toBeNull();
      const delegated = yield* chooseQuotaDestination(context, "delegated", {
        routingConstraints: { excludeVendorFamily: ["a", "b", "c"] },
      });
      expect(delegated.kind).toBe("selected");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "uses a partial weekly plan reading on its final day without waiting for cost history",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      // Without final-day priority, a has more room than the weekly remainder and is not draining.
      const healthy = {
        ...providers[0]!,
        usageLimits: {
          ...providers[0]!.usageLimits!,
          windows: providers[0]!.usageLimits!.windows.map((w) => ({ ...w, usedPercent: 50 })),
        },
      };
      const pick = (
        minutes: number,
        usedPercent: number,
        observedAt = time(0),
        expiredSession = false,
      ) => {
        const weekly = {
          ...providers[1]!,
          expectedRateWindows: ["session", "week"],
          usageLimits: {
            ...providers[1]!.usageLimits!,
            streamOnly: true as const,
            windows: [
              {
                id: "week",
                label: "Weekly",
                kind: "weekly" as const,
                scope: "account" as const,
                usedPercent,
                observedAt,
                resetsAt: time(minutes),
              },
              ...(expiredSession
                ? [
                    {
                      id: "session",
                      kind: "session" as const,
                      label: "Session",
                      usedPercent: 100,
                      observedAt: time(-200),
                      resetsAt: time(-150),
                    },
                  ]
                : []),
            ],
          },
        };
        return chooseQuotaDestination({ ...context, providers: [healthy, weekly] }, "interactive");
      };
      expect(yield* pick(1_440, 95)).toMatchObject({
        kind: "selected",
        decision: {
          driver: b,
          reason: "upcoming_reset",
          resetsAt: time(1_440),
          inventory: "partial",
        },
      });
      // Only a new turn can refresh a stream. The age discount alone used up this estimate.
      expect(yield* pick(720, 90, time(-2160))).toMatchObject({
        kind: "selected",
        decision: { driver: b, reason: "upcoming_reset" },
      });
      for (const [minutes, used] of [
        [1_441, 95],
        [1_440, 100],
      ] as const) {
        expect(yield* pick(minutes, used)).toMatchObject({
          kind: "selected",
          decision: { driver: a },
        });
      }
      // Once the week has reset nothing is about to expire, but only a turn can read the new one.
      expect(yield* pick(0, 95)).toMatchObject({
        kind: "selected",
        decision: { driver: b, reason: "available_capacity", resetsAt: null },
      });
      const first = yield* pick(720, 94, time(-10));
      if (first.kind !== "selected") return expect.fail("no first turn");
      expect(first.decision.driver).toBe(b);
      const sql = yield* SqlClient.SqlClient;
      const payload = JSON.stringify({
        modelSelection: first.decision.selection,
        autoRoute: { ...first.decision, decidedAt: time(-5), workClass: "interactive" },
      });
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('thread','local','test','b','full-access','default','today','today','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,completed_at,payload_json)
        VALUES ('run','thread',1,'b','b','completed',${time(-5)},${time(-1)},${payload})`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
        VALUES ('try','thread','run',1,'node','b','remote','completed','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns(provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,completed_at,payload_json)
        VALUES ('turn','thread','remote','node','try',1,'completed',${time(-4)},${time(-1)},'{}')`;
      expect(yield* pick(720, 94, time(-10))).toMatchObject({ decision: { driver: a } });
      expect(yield* pick(720, 95, time(-2))).toMatchObject({
        decision: { driver: b, reason: "upcoming_reset" },
      });
      expect(yield* pick(720, 95, time(-2), true)).toMatchObject({
        decision: { driver: b, reason: "upcoming_reset" },
      });
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET completed_at = NULL WHERE provider_turn_id = 'turn'`;
      expect(yield* pick(720, 95, time(-2))).toMatchObject({ decision: { driver: a } });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

type ClaudeFrame = (typeof CLAUDE_RATE_LIMIT_FRAMES)[keyof typeof CLAUDE_RATE_LIMIT_FRAMES];
interface ClaudeReading {
  readonly frame?: ClaudeFrame;
  /** Percent, where the recorded one does not suit the test. */
  readonly used?: number;
  readonly resetHours: number;
  readonly readAt?: number;
  readonly sessionEndsAt?: number;
}
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

/** Setup-token logins as they stand after one of the CLI's own events, moved to the test's clock. */
const streamedClaudeAccounts = Effect.fn("test.streamedClaudeAccounts")(function* (
  readings: Record<string, ClaudeReading>,
) {
  const { expectedRateWindows } = yield* makePendingClaudeProvider(
    decodeClaudeSettings({ enabled: true }),
  );
  const accounts = Object.entries(readings).map(([id, reading]): ServerProvider => {
    const seconds = (minutes: number) => (now + minutes * 60_000) / 1_000;
    const frame = reading.frame ?? CLAUDE_RATE_LIMIT_FRAMES.weekly;
    const resetsAt = seconds(reading.resetHours * 60);
    const weekly = {
      ...frame.unifiedWindows.seven_day,
      resetsAt,
      ...(reading.used === undefined ? {} : { utilization: reading.used / 100 }),
    };
    const sessionEndsAt =
      reading.sessionEndsAt ?? ("five_hour" in frame.unifiedWindows ? 120 : undefined);
    const event = {
      ...frame,
      ...("resetsAt" in frame ? { resetsAt } : {}),
      unifiedWindows: {
        ...frame.unifiedWindows,
        seven_day: weekly,
        ...(sessionEndsAt === undefined
          ? {}
          : { five_hour: { utilization: 0.2, resetsAt: seconds(sessionEndsAt) } }),
      },
    };
    const usageLimits = applyUsageLimitsUpdate({
      previous: undefined,
      update: claudeRateLimitEventToUpdate(event, { overageIncluded: undefined })!,
      checkedAt: time(reading.readAt ?? -5),
    })!;
    return {
      ...provider(id),
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Opus",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [{ id: "xhigh", label: "Extra high" }],
              },
            ],
          },
        },
      ],
      ...(expectedRateWindows ? { expectedRateWindows } : {}),
      usageLimits: { ...usageLimits, credentialFingerprint: `provisional:${id}` },
    };
  });
  return accounts;
});
const contextOf = (accounts: readonly ServerProvider[]) => ({
  ...context,
  providers: accounts,
  executableInstanceIds: new Set(accounts.map((p) => p.instanceId)),
  selections: accounts.map((p) => ({ instanceId: p.instanceId, model: p.models[0]!.slug })),
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      accounts.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
    ),
  },
});

it.effect(
  "spends the Claude account whose week ends first when plans stream only a weekly meter",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      // Readings of four real logins. Auto rotated through them while the first had 36 hours left.
      const accounts = yield* streamedClaudeAccounts({
        far: { used: 10, resetHours: 113 },
        last: { used: 11, resetHours: 166 },
        soon: { used: 1, resetHours: 36, readAt: -40 },
        next: { used: 8, resetHours: 61 },
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
      for (let job = 0; job < 4; job++) {
        const chosen = yield* chooseQuotaDestination(contextOf(accounts), "interactive");
        expect(chosen).toMatchObject({
          kind: "selected",
          decision: {
            selection: { instanceId: "soon" },
            reason: "upcoming_reset",
            resetsAt: time(36 * 60),
            inventory: "measured",
          },
        });
        if (chosen.kind !== "selected") return;
        expect(chosen.decision.comparisonUnavailable).toBeUndefined();
        const { driver, entitlement, selection } = chosen.decision;
        const payload = JSON.stringify({
          modelSelection: selection,
          autoRoute: { driver, entitlement, decidedAt: time(job - 4), workClass: "interactive" },
        });
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES (${`job-${job}`},'thread',${job + 1},${driver},${selection.instanceId},'pending',${time(job - 4)},${payload})`;
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each(Object.entries(CLAUDE_RATE_LIMIT_FRAMES))(
  "compares Claude accounts and spends the one that resets first after a recorded event: %s",
  ([, frame]) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const accounts = yield* streamedClaudeAccounts({
        later: { frame, resetHours: 113 },
        soon: { frame, resetHours: 36 },
      });
      const chosen = yield* chooseQuotaDestination(contextOf(accounts), "interactive");
      expect(chosen).toMatchObject({
        kind: "selected",
        decision: { selection: { instanceId: "soon" }, inventory: "measured" },
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "returns to an idle Claude account whose reading has aged or whose session has ended",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const pick = (soon: ClaudeReading) =>
        streamedClaudeAccounts({ soon, busy: { used: 20, resetHours: 120 } }).pipe(
          Effect.flatMap((accounts) => chooseQuotaDestination(contextOf(accounts), "interactive")),
        );
      const first = { selection: { instanceId: "soon" }, reason: "upcoming_reset" };
      // Only a turn renews these readings, so passing the account over would keep it idle.
      for (const soon of [
        { used: 60, resetHours: 36, readAt: -4 * 24 * 60 },
        { used: 20, resetHours: 36, readAt: -6 * 60, sessionEndsAt: -60 },
      ]) {
        expect(yield* pick(soon)).toMatchObject({ kind: "selected", decision: first });
      }
      for (const spent of [92, 100]) {
        expect(yield* pick({ used: spent, resetHours: 36 })).toMatchObject({
          kind: "selected",
          decision: { selection: { instanceId: "busy" } },
        });
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

/** A job Auto gave `account`. Without `turn` it ended before the provider started one. */
const saveClaudeRun = Effect.fn(function* (
  account: AutoQuotaEntitlement,
  run: {
    readonly id: string;
    readonly status: string;
    readonly startedAt: number;
    readonly endedAt: number | null;
    readonly turn?: false;
    /** What Auto chose first, when those accounts refused to start this job. */
    readonly refused?: readonly AutoRouteRefusal[];
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const { id, status } = run;
  const { selection } = account.routes[0]!;
  const started = time(run.startedAt);
  const ended = run.endedAt === null ? null : time(run.endedAt);
  const payload = JSON.stringify({
    modelSelection: selection,
    autoRoute: {
      driver: account.driver,
      entitlement: account.key,
      decidedAt: started,
      workClass: "interactive",
    },
    autoRouteRefusals: run.refused,
  });
  yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,completed_at,payload_json)
    VALUES (${id},'thread',${-run.startedAt},'claudeAgent',${selection.instanceId},${status},${started},${ended},${payload})`;
  yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
    VALUES (${id},'thread',${id},1,${id},'claudeAgent',${id},${status},${JSON.stringify({ completedAt: ended })})`;
  if (run.turn === false) return;
  yield* sql`INSERT INTO orchestration_v2_projection_provider_turns(provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,completed_at,payload_json)
    VALUES (${id},'thread',${id},${id},${id},1,${status},${started},${ended},'{}')`;
});

it.effect("gives a Claude account the next job once its week has reset unread", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
    const busy = { used: 20, resetHours: 100 };
    const rolledOver = { used: 60, resetHours: -2, readAt: -30 * 60 };
    const pick = (rolled: ClaudeReading) =>
      streamedClaudeAccounts({ busy, rolled }).pipe(
        Effect.flatMap((accounts) => chooseQuotaDestination(contextOf(accounts), "interactive")),
      );
    const first = { selection: { instanceId: "rolled" }, reason: "available_capacity" };
    const other = { selection: { instanceId: "busy" } };
    // Two hours into the new week, after a used-up week, and with the session meter still live.
    for (const rolled of [
      rolledOver,
      { ...rolledOver, used: 100 },
      { ...rolledOver, readAt: -150, sessionEndsAt: 90 },
    ]) {
      const chosen = yield* pick(rolled);
      expect(chosen).toMatchObject({ kind: "selected", decision: { ...first, resetsAt: null } });
    }
    // Another provider's known allowance would otherwise keep the whole week unread.
    const alone = [providers[0]!, ...(yield* streamedClaudeAccounts({ rolled: rolledOver }))];
    expect(yield* chooseQuotaDestination(contextOf(alone), "interactive")).toMatchObject({
      kind: "selected",
      decision: first,
    });
    const [, account] = autoQuotaCapacities(
      contextOf(yield* streamedClaudeAccounts({ busy, rolled: rolledOver })),
    );
    const saveRun = (id: string, status: string, startedAt: number, endedAt: number | null) =>
      saveClaudeRun(account!, { id, status, startedAt, endedAt });
    // A turn ends after its last reading. That one belongs to the week that is over.
    yield* saveRun("last-week", "completed", -30 * 60 - 5, -30 * 60 + 5);
    expect(yield* pick(rolledOver)).toMatchObject({ kind: "selected", decision: first });
    // A turn can also end before it reads anything. A login that fails every turn must not
    // take all the work, so it gets one job an hour.
    yield* saveRun("failed", "failed", -80, -79);
    expect(yield* pick(rolledOver)).toMatchObject({ kind: "selected", decision: first });
    yield* saveRun("failed-again", "failed", -20, -19);
    expect(yield* pick(rolledOver)).toMatchObject({ kind: "selected", decision: other });
    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'failed-again'`;
    // One job is enough to read the new week, so the others go on in reset order.
    yield* saveRun("reads-it", "running", -70, null);
    expect(yield* pick(rolledOver)).toMatchObject({ kind: "selected", decision: other });
    // Its reading decides from here: six days left, so the sooner reset goes first.
    expect(yield* pick({ used: 1, resetHours: 167, readAt: -1 })).toMatchObject({
      kind: "selected",
      decision: { ...other, reason: "upcoming_reset" },
    });
    // The new week can also be nearly over by the time anything reads it.
    expect(yield* pick({ used: 1, resetHours: 30, readAt: -1 })).toMatchObject({
      kind: "selected",
      decision: { selection: { instanceId: "rolled" }, reason: "upcoming_reset" },
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([36, 20])(
  "gives a Claude account whose last job failed no priority for a week that ends in %i hours",
  (resetHours) =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
      const context = contextOf(
        yield* streamedClaudeAccounts({
          soon: { used: 60, resetHours },
          later: { used: 20, resetHours: 100 },
        }),
      );
      const [soon] = autoQuotaCapacities(context);
      const pick = chooseQuotaDestination(context, "interactive").pipe(
        Effect.map((chosen) =>
          chosen.kind === "selected" ? chosen.decision.selection.instanceId : chosen.kind,
        ),
      );
      const save = (run: Parameters<typeof saveClaudeRun>[1]) => saveClaudeRun(soon!, run);
      // An hour later it gets another chance.
      yield* save({ id: "old", status: "failed", startedAt: -80, endedAt: -79, turn: false });
      expect(yield* pick).toBe("soon");
      // A start that fails before its turn uses no allowance, so the reading never shows it.
      yield* save({ id: "no-turn", status: "failed", startedAt: -40, endedAt: -39, turn: false });
      expect(yield* pick).toBe("later");
      yield* save({ id: "works", status: "completed", startedAt: -30, endedAt: -25 });
      expect(yield* pick).toBe("soon");
      yield* save({ id: "with-turn", status: "failed", startedAt: -20, endedAt: -19 });
      expect(yield* pick).toBe("later");
      // Jobs overlap, so the one that ended last tells whether the account works.
      yield* save({ id: "long", status: "completed", startedAt: -50, endedAt: -15 });
      expect(yield* pick).toBe("soon");
      yield* save({ id: "long-failure", status: "failed", startedAt: -90, endedAt: -10 });
      expect(yield* pick).toBe("later");
      // A job that was stopped shows neither.
      yield* save({ id: "stopped", status: "cancelled", startedAt: -8, endedAt: -7, turn: false });
      expect(yield* pick).toBe("later");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("judges a Claude account by how its last job ended, also after a rollback", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
    const context = contextOf(
      yield* streamedClaudeAccounts({
        soon: { used: 60, resetHours: 20 },
        later: { used: 20, resetHours: 100 },
      }),
    );
    const [soon] = autoQuotaCapacities(context);
    const pick = chooseQuotaDestination(context, "interactive").pipe(
      Effect.map((chosen) =>
        chosen.kind === "selected" ? chosen.decision.selection.instanceId : chosen.kind,
      ),
    );
    const save = (id: string, status: string, endedAt: number) =>
      saveClaudeRun(soon!, { id, status, startedAt: endedAt - 1, endedAt });
    const rollBack = (id: string) =>
      sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back', completed_at = ${time(-5)} WHERE run_id = ${id}`;
    // Rolled back minutes ago, but it failed over an hour ago.
    yield* save("old-failure", "failed", -80);
    yield* rollBack("old-failure");
    expect(yield* pick).toBe("soon");
    yield* save("failure", "failed", -40);
    expect(yield* pick).toBe("later");
    yield* rollBack("failure");
    expect(yield* pick).toBe("later");
    yield* save("works", "completed", -30);
    expect(yield* pick).toBe("soon");
    yield* rollBack("works");
    expect(yield* pick).toBe("soon");
    // A job that was tried again ended as its last try did.
    yield* save("retried", "superseded", -20);
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
      VALUES ('second-try','thread','retried',2,'retried','claudeAgent','retried','failed',${JSON.stringify({ completedAt: time(-15) })})`;
    yield* rollBack("retried");
    expect(yield* pick).toBe("later");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each<[string, ClaudeReading]>([
  ["ends in 36 hours", { used: 60, resetHours: 36 }],
  ["ends in 20 hours", { used: 60, resetHours: 20 }],
  ["has reset unread", { used: 60, resetHours: -2, readAt: -30 * 60 }],
])("remembers which Claude account refused a job that moved, when its week %s", ([, reading]) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
    const context = contextOf(
      yield* streamedClaudeAccounts({ broken: reading, works: { used: 20, resetHours: 100 } }),
    );
    const [broken, works] = autoQuotaCapacities(context);
    const pick = chooseQuotaDestination(context, "interactive").pipe(
      Effect.map((chosen) =>
        chosen.kind === "selected" ? chosen.decision : expect.fail(chosen.kind),
      ),
    );
    const refusal = yield* pick;
    expect(refusal.selection.instanceId).toBe("broken");
    /** The job runs on `works` from the moment `broken` refused it. */
    const move = (id: string, decidedAt: number, refusedAt: number) =>
      saveClaudeRun(works!, {
        id,
        status: "completed",
        startedAt: refusedAt,
        endedAt: refusedAt + 5,
        refused: [{ ...refusal, decidedAt: time(decidedAt), refusedAt: time(refusedAt) }],
      });
    const worked = (id: string, startedAt: number, endedAt: number) =>
      saveClaudeRun(broken!, { id, status: "completed", startedAt, endedAt, turn: false });
    yield* move("over-an-hour-ago", -70, -65);
    expect((yield* pick).selection.instanceId).toBe("broken");
    yield* move("moved", -40, -30);
    expect((yield* pick).selection.instanceId).toBe("works");
    // A start can take minutes to be refused, and that is when the account failed.
    yield* worked("before-the-refusal", -75, -35);
    expect((yield* pick).selection.instanceId).toBe("works");
    yield* worked("after-the-refusal", -72, -10);
    expect((yield* pick).selection.instanceId).toBe("broken");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each<
  [
    string,
    {
      /** When the account was chosen, and when it refused. Older records have no second time. */
      readonly refusals: readonly { readonly on: string; readonly at: readonly number[] }[];
      /** When Auto last chose an account for the job that moved. */
      readonly decided: number;
      readonly workedAt?: number;
      readonly picks: string;
    },
  ]
>([
  [
    "the job got a new decision later",
    { refusals: [{ on: "broken", at: [-180, -175] }], decided: -1, picks: "broken" },
  ],
  [
    "the job got a new decision after another one worked there",
    { refusals: [{ on: "broken", at: [-180, -175] }], decided: -1, workedAt: -90, picks: "broken" },
  ],
  [
    "the job was refused again much later, elsewhere",
    {
      refusals: [
        { on: "broken", at: [-180, -175] },
        { on: "other", at: [-12, -10] },
      ],
      decided: -9,
      picks: "broken",
    },
  ],
  [
    "the refusal is recent",
    { refusals: [{ on: "broken", at: [-70, -30] }], decided: -30, picks: "works" },
  ],
  [
    "an older record holds only when the account was chosen",
    { refusals: [{ on: "broken", at: [-180] }], decided: -1, picks: "broken" },
  ],
  [
    "an older record of a recent choice",
    { refusals: [{ on: "broken", at: [-30] }], decided: -1, picks: "works" },
  ],
])("dates a refusal by when the account refused: %s", ([, job]) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
    const context = contextOf(
      yield* streamedClaudeAccounts({
        broken: { used: 60, resetHours: 20 },
        works: { used: 20, resetHours: 100 },
        other: { used: 90, resetHours: 110 },
      }),
    );
    const accounts = new Map(
      autoQuotaCapacities(context).map((a) => [`${a.routes[0]!.selection.instanceId}`, a]),
    );
    const pick = chooseQuotaDestination(context, "interactive").pipe(
      Effect.map((chosen) =>
        chosen.kind === "selected" ? chosen.decision : expect.fail(chosen.kind),
      ),
    );
    const first = yield* pick;
    expect(first.selection.instanceId).toBe("broken");
    if (job.workedAt !== undefined)
      yield* saveClaudeRun(accounts.get("broken")!, {
        id: "worked",
        status: "completed",
        startedAt: job.workedAt - 10,
        endedAt: job.workedAt,
        turn: false,
      });
    yield* saveClaudeRun(accounts.get("works")!, {
      id: "moved",
      status: "running",
      startedAt: job.decided,
      endedAt: null,
      refused: job.refusals.map(({ on, at: [decidedAt, refusedAt] }) => ({
        ...first,
        selection: accounts.get(on)!.routes[0]!.selection,
        entitlement: accounts.get(on)!.key,
        decidedAt: time(decidedAt!),
        ...(refusedAt === undefined ? {} : { refusedAt: time(refusedAt) }),
      })),
    });
    expect((yield* pick).selection.instanceId).toBe(job.picks);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps the reset order when only another provider's turn costs are known", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const codex = (usedPercent: number, resetHours: number): ServerProvider => ({
      ...provider("a"),
      usageLimits: {
        checkedAt: time(0),
        accountKey: "a",
        windows: [
          {
            id: "week",
            label: "Weekly",
            kind: "weekly",
            scope: "account",
            windowDurationMins: 10_080,
            refillKind: "renew",
            usedPercent,
            resetsAt: time(resetHours * 60),
          },
        ],
      },
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','a','full-access','default','today','today','{}')`;
    yield* seedRouteCosts(contextOf([codex(40, 100)]));
    const pick = Effect.fn(function* (
      other: ServerProvider,
      readings: Record<string, ClaudeReading>,
    ) {
      const accounts = [other, ...(yield* streamedClaudeAccounts(readings))];
      const chosen = yield* chooseQuotaDestination(contextOf(accounts), "interactive");
      if (chosen.kind !== "selected") return expect.fail("nothing selected");
      const { selection, reason, resetsAt } = chosen.decision;
      return { account: selection.instanceId, reason, resetsAt };
    });
    const unread = { used: 60, resetHours: -2, readAt: -30 * 60 };
    expect(yield* pick(codex(40, 100), { unread })).toEqual({
      account: "unread",
      reason: "available_capacity",
      resetsAt: null,
    });
    // One job can wait for allowance that is lost today.
    expect(yield* pick(codex(50, 2), { unread })).toEqual({
      account: "a",
      reason: "upcoming_reset",
      resetsAt: time(2 * 60),
    });
    expect(
      yield* pick(codex(98, 100), {
        later: { used: 20, resetHours: 150 },
        soon: { used: 20, resetHours: 60 },
      }),
    ).toEqual({ account: "soon", reason: "upcoming_reset", resetsAt: time(60 * 60) });
    expect(yield* pick(codex(10, 100), { today: { used: 60, resetHours: 20 } })).toEqual({
      account: "today",
      reason: "upcoming_reset",
      resetsAt: time(20 * 60),
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("counts a provider's used-up accounts when it compares providers", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const [codex] = providers as [ServerProvider];
    const withUse = (p: ServerProvider, usedPercent: number): ServerProvider => ({
      ...p,
      usageLimits: {
        ...p.usageLimits!,
        windows: p.usageLimits!.windows.map((window) => ({ ...window, usedPercent })),
      },
    });
    const pick = (spent: number) => {
      const accounts = [
        withUse(codex, 50),
        withUse({ ...provider("spent"), driver: b }, spent),
        withUse({ ...provider("fresh"), driver: b }, 40),
      ];
      return chooseQuotaDestination(
        {
          ...contextOf(accounts),
          selections: accounts.map((p) => ({ instanceId: p.instanceId, model: "main" })),
        },
        "interactive",
      );
    };
    // The last percent of one account must not make its provider look fuller.
    for (const spent of [99, 100])
      expect(yield* pick(spent)).toMatchObject({
        kind: "selected",
        decision: { driver: a, reason: "depletion_balance" },
      });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("returns to an idle Claude account whose turn costs are already known", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const days = 4 * 24;
    // The last seeded turn read the meter before it ended. Nothing has run on the account since.
    const accounts = yield* streamedClaudeAccounts({
      soon: { used: 60, resetHours: days + 36, readAt: -47.5 },
      busy: { used: 20, resetHours: days + 60, readAt: days * 60 - 5 },
    });
    const idle = contextOf(accounts);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test','claudeAgent','full-access','default','today','today','{}')`;
    yield* seedRouteCosts({
      ...idle,
      selections: [{ ...idle.selections[0]!, options: [{ id: "effort", value: "xhigh" }] }],
    });
    expect(
      yield* chooseQuotaDestination({ ...idle, nowMs: now + days * 3_600_000 }, "interactive"),
    ).toMatchObject({
      kind: "selected",
      decision: { selection: { instanceId: "soon" }, reason: "upcoming_reset" },
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps the same Auto choice after 250 manual native starts on the winning account", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const before = yield* chooseQuotaDestination(context, "interactive");
    if (before.kind !== "selected") return expect.fail(before.kind);
    const { driver, selection } = before.decision;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','local','test',${driver},'full-access','default',${time(-600)},${time(0)},'{}')`;
    // All the turns finished before the meter reading. None is an outstanding charge or an Auto decision.
    const starts = Array.from({ length: 250 }, (_, i) => time(-500 + 2 * i));
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,completed_at,payload_json)
      SELECT 'manual-' || key,'thread',key+1,${driver},${selection.instanceId},'completed',value,value,
        ${JSON.stringify({ modelSelection: selection })} FROM json_each(${JSON.stringify(starts)})`;
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_instance_id,provider_thread_id,status,payload_json)
      SELECT run_id,thread_id,run_id,1,run_id,provider,provider_instance_id,run_id,status,'{}'
      FROM orchestration_v2_projection_runs`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns(provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,started_at,completed_at,payload_json)
      SELECT run_id,thread_id,run_id,run_id,run_id,1,status,requested_at,completed_at,
        json_object('nativeTurnRef',json_object('driver',provider,'nativeId',run_id,'strength','strong'))
      FROM orchestration_v2_projection_runs`;

    const after = yield* chooseQuotaDestination(context, "interactive");
    if (after.kind !== "selected") return expect.fail(after.kind);
    expect(after.decision.selection).toEqual(selection);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reads native turn history at most once per Auto launch", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const { queries, trace } = traceSqlRouting();
    const chosen = yield* trace(chooseQuotaDestination(context, "interactive"));
    expect(chosen.kind).toBe("selected");
    expect(queries.length).toBeGreaterThan(0);
    const scans = queries.filter(({ query }) =>
      query.includes("orchestration_v2_projection_provider_turns"),
    );
    expect(scans.length).toBeLessThanOrEqual(1);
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

it.effect("keeps a refused account's turn in the rotation when its job moved", () =>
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
    const [, second] = autoQuotaCapacities(unknownMeters);
    const picks: Array<string> = [];
    for (let job = 0; job < 6; job++) {
      const chosen = yield* chooseQuotaDestination(unknownMeters, "delegated");
      if (chosen.kind !== "selected") return expect.fail(`job ${job} was ${chosen.kind}`);
      const { driver, entitlement } = chosen.decision;
      picks.push(driver);
      // Every job `a` gets is refused there and runs on `b`.
      const refused = driver === "a";
      const payload = {
        modelSelection: chosen.decision.selection,
        autoRoute: {
          driver: refused ? second!.driver : driver,
          entitlement: refused ? second!.key : entitlement,
          decidedAt: time(2 * job - 20),
          workClass: "delegated",
        },
        ...(refused
          ? {
              autoRouteRefusals: [
                {
                  ...chosen.decision,
                  decidedAt: time(2 * job - 21),
                  refusedAt: time(2 * job - 20.5),
                },
              ],
            }
          : {}),
      };
      const account = refused ? "b" : driver;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES (${`moved-${job}`},'thread',${job + 1},${account},${account},'pending',${time(2 * job - 20)},${JSON.stringify(payload)})`;
    }
    expect(picks).toEqual(["a", "c", "a", "c", "a", "c"]);
    // `a` refused the fifth job before `c` got the sixth. A new decision for that job is no turn of `a`.
    yield* sql`UPDATE orchestration_v2_projection_runs
      SET payload_json=json_set(payload_json,'$.autoRoute.decidedAt',${time(-1)}) WHERE run_id='moved-4'`;
    expect(yield* chooseQuotaDestination(unknownMeters, "delegated")).toMatchObject({
      kind: "selected",
      decision: { driver: "a" },
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("compares included Claude room with both Gemini logins on a cold start", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account = (id: string, claude: boolean, used: number | null): ServerProvider => {
      const base = provider(id);
      const slug = claude ? "claude-opus-5-5" : "gemini-4-neon";
      return {
        ...base,
        driver: ProviderDriverKind.make(claude ? "claudeAgent" : "antigravity"),
        auth: claude
          ? { status: "authenticated", funding: "unknown", fundingScope: "workspace" }
          : base.auth,
        models: [
          {
            slug,
            name: slug,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: claude ? "effort" : "thought_level",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "xhigh", label: "Extra high" }],
                },
              ],
            },
          },
        ],
        usageLimits: {
          checkedAt: time(-4),
          accountKey: id,
          windows:
            used === null
              ? []
              : [
                  {
                    id: "seven_day",
                    label: "Weekly",
                    kind: "weekly",
                    scope: claude ? "account" : "gemini-default",
                    windowDurationMins: 10_080,
                    usedPercent: used,
                    resetsAt: time(1440),
                  },
                ],
        },
      };
    };
    const thin = account("thin", false, 98.25);
    const other = account("other", false, 79.8);
    for (const [used, funding, expected] of [
      [40, "included", "claude"],
      [null, "included", "other"],
      [40, "unknown", "other"],
    ] as const) {
      const claude = account("claude", true, used);
      const accounts = [thin, other, claude];
      const result = yield* chooseQuotaDestination(
        {
          ...context,
          providers: accounts,
          executableInstanceIds: new Set(accounts.map((p) => p.instanceId)),
          selections: accounts.map((p) => ({ instanceId: p.instanceId, model: p.models[0]!.slug })),
          workspaceFundingByModel: new Map([
            [claude.instanceId, new Map([["claude-opus-5-5", funding]])],
          ]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: Object.fromEntries(
              accounts.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
            ),
          },
        },
        "interactive",
      );
      expect(result).toMatchObject({
        kind: "selected",
        fundingEvidence: "known",
        decision: {
          selection: { instanceId: expected },
          reason: "depletion_balance",
          inventory: "measured",
        },
      });
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("runs an older Opus only when no account can take the newer one (AB#20557)", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    yield* runMigrations();
    const account = (id: string, slug: string, used: number, resetHours: number) => {
      const claude = slug === "claude-opus-5-6";
      const base = provider(id);
      return {
        ...base,
        driver: ProviderDriverKind.make(claude ? "claudeAgent" : "antigravity"),
        models: [
          {
            slug,
            name: slug,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: claude ? "effort" : "thought_level",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "xhigh", label: "Extra high" }],
                },
              ],
            },
          },
        ],
        usageLimits: {
          checkedAt: time(0),
          accountKey: id,
          windows: [
            {
              id: "seven_day",
              label: "Weekly",
              kind: "weekly",
              scope:
                slug === "gemini-4-neon" ? "gemini-default" : claude ? "account" : "third-party",
              windowDurationMins: 10_080,
              usedPercent: used,
              resetsAt: time(resetHours * 60),
            },
          ],
        },
      } satisfies ServerProvider;
    };
    const choose = (
      accounts: ServerProvider[],
      routingConstraints: AutoRoutingConstraints = {},
      requestId?: string,
    ) =>
      chooseQuotaDestination(
        {
          ...context,
          providers: accounts,
          executableInstanceIds: new Set(accounts.map((p) => p.instanceId)),
          selections: accounts.map((p) => ({ instanceId: p.instanceId, model: p.models[0]!.slug })),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: Object.fromEntries(
              accounts.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
            ),
          },
        },
        "interactive",
        { routingConstraints, ...(requestId === undefined ? {} : { requestId }) },
      ).pipe(
        Effect.map((result) =>
          result.kind === "selected" ? result.decision.selection.model : result.kind,
        ),
      );
    // This allowance ends within a day, which otherwise puts it ahead of every other provider.
    const older = account("older", "claude-opus-5-5", 10, 6);
    const newer = account("newer", "claude-opus-5-6", 50, 100);
    const spent = account("newer", "claude-opus-5-6", 100, 100);
    expect(yield* choose([older, newer])).toBe("claude-opus-5-6");
    expect(yield* choose([older, spent])).toBe("claude-opus-5-5");
    // Another family is not a newer version, so its reset still decides.
    expect(yield* choose([account("neon", "gemini-4-neon", 10, 6), newer])).toBe("gemini-4-neon");
    // One account can offer two versions for a lower tier, and list the older one as its default.
    const models = (...slugs: ReadonlyArray<string>) =>
      slugs.map((slug, index) => ({
        ...newer.models[0]!,
        slug,
        name: slug,
        isDefault: index === 0,
      }));
    const sonnets = models("claude-sonnet-5-5", "claude-sonnet-5-6");
    expect(
      yield* choose([{ ...newer, models: [...newer.models, ...sonnets] }], {
        capabilityTier: "standard",
      }),
    ).toBe("claude-sonnet-5-6");
    // The newer version takes the older one's place, so Luna gains nothing from standing between
    // them. A preview has no request, and a second login can be the one that offers the newer.
    const codex = (id: string, ...slugs: ReadonlyArray<string>) => ({
      ...newer,
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make(id),
      models: models(...slugs),
    });
    for (const requestId of [undefined, "request"]) {
      const fast = (...accounts: ServerProvider[]) =>
        choose(accounts, { capabilityTier: "fast" }, requestId);
      expect(yield* fast(codex("one", "gpt-6.1-sol", "gpt-6-luna", "gpt-6.2-sol"))).toBe(
        "gpt-6.2-sol",
      );
      expect(
        yield* fast(codex("one", "gpt-6.1-sol", "gpt-6-luna"), codex("two", "gpt-6.2-sol")),
      ).toBe("gpt-6.2-sol");
      // A newer version that stands first already moves nothing, and neither does another family.
      expect(yield* fast(codex("one", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.1-sol"))).toBe(
        "gpt-6-luna",
      );
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "routes Auto to Antigravity Gemini Neon built from ACP thought_level options when Claude and Antigravity third-party pools are exhausted",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const thoughtLevel = (values: ReadonlyArray<string>, currentValue: string) => ({
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level" as const,
        type: "select" as const,
        currentValue,
        options: values.map((value) => ({ value, name: value })),
      });
      const agModels = buildAntigravityModelsFromSession(
        {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
              ],
            },
            thoughtLevel(["low", "medium", "high", "xhigh"], "high"),
          ],
        },
        new Map([
          ["gemini-4-neon", thoughtLevel(["low", "medium", "high", "xhigh"], "high")],
          ["claude-opus-5-5", thoughtLevel(["low", "medium", "high"], "medium")],
        ]),
      );
      const claudeId = ProviderInstanceId.make("claude_exhausted");
      const agId = ProviderInstanceId.make("antigravity_ready");
      const claudeAccount: ServerProvider = {
        ...provider("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: claudeId,
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra high" },
                  ],
                },
              ],
            },
          },
        ],
        usageLimits: {
          checkedAt: time(0),
          accountKey: "claude-exhausted",
          usageAllowed: false,
          windows: [
            {
              id: "weekly_all",
              label: "Weekly",
              scope: "account",
              kind: "weekly",
              windowDurationMins: 10_080,
              usedPercent: 100,
              resetsAt: time(1_440),
            },
          ],
        },
      };
      const agAccount: ServerProvider = {
        ...provider("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        instanceId: agId,
        models: agModels,
        usageLimits: {
          checkedAt: time(0),
          accountKey: "ag-ready",
          windows: [
            {
              id: "gemini-5h",
              label: "Gemini 5h",
              scope: "gemini-default",
              kind: "session",
              windowDurationMins: 300,
              usedPercent: 18,
              resetsAt: time(120),
            },
            {
              id: "gemini-weekly",
              label: "Gemini Weekly",
              scope: "gemini-default",
              kind: "weekly",
              windowDurationMins: 10_080,
              usedPercent: 22,
              resetsAt: time(4_000),
            },
            {
              id: "3p-weekly",
              label: "Third-party Weekly",
              scope: "third-party",
              kind: "weekly",
              windowDurationMins: 10_080,
              usedPercent: 100,
              resetsAt: time(3_000),
            },
          ],
        },
      };
      const autoProviders = [claudeAccount, agAccount];
      const baseSelections = autoProviders.flatMap((account) => {
        const first = resolveQuotaAwareAutoProfiles(account)[0];
        return first ? [first] : [];
      });
      const chosen = yield* chooseQuotaDestination(
        {
          ...context,
          providers: autoProviders,
          selections: baseSelections,
          executableInstanceIds: new Set([claudeId, agId]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [claudeId]: { driver: claudeAccount.driver, enabled: true },
              [agId]: { driver: agAccount.driver, enabled: true },
            },
          },
        },
        "interactive",
      );
      expect(chosen.kind).toBe("selected");
      if (chosen.kind !== "selected") return;
      expect(chosen.decision.selection).toEqual({
        instanceId: agId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      });

      // A seat target carrying legacy thinking_level overrides the default thought_level cleanly (no collision).
      const agContext = {
        ...context,
        providers: autoProviders,
        selections: baseSelections,
        executableInstanceIds: new Set([claudeId, agId]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [claudeId]: { driver: claudeAccount.driver, enabled: true },
            [agId]: { driver: agAccount.driver, enabled: true },
          },
        },
      };
      const seatChosen = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      model: "gemini-4-neon",
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(seatChosen.kind).toBe("selected");
      if (seatChosen.kind !== "selected") return;
      expect(seatChosen.decision.selection).toEqual({
        instanceId: agId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      });

      // Conflicting legacy thinking_level vs canonical thought_level required option skips the conflicting target.
      const conflicting = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        requiredOptions: [{ id: "thought_level", value: "low" }],
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      model: "gemini-4-neon",
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(conflicting.kind).not.toBe("selected");

      // Model-less seat target with legacy thinking_level reconciles cleanly against canonical thought_level
      // requiredOptions (compatible succeeds; conflicting skips the target).
      const modellessCompat = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        requiredOptions: [{ id: "thought_level", value: "high" }],
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(modellessCompat.kind).toBe("selected");
      if (modellessCompat.kind !== "selected") return;
      expect(modellessCompat.decision.selection).toEqual({
        instanceId: agId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      });

      const modellessConflict = yield* chooseQuotaDestination(agContext, "delegated", {
        declarationTaskId: source,
        requiredOptions: [{ id: "thought_level", value: "low" }],
        workflow: {
          participant: "seat",
          rounds: [
            {
              id: "r1",
              participants: [
                {
                  id: "seat",
                  targets: [
                    {
                      driverKind: agAccount.driver,
                      options: [{ id: "thinking_level", value: "high" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(modellessConflict.kind).not.toBe("selected");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "marks unavailable routes as limited only when every eligible route is usage-limited (AB#10745)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* runMigrations();
      const base = provider("a");
      const unverifiedFunding: ServerProvider = {
        ...base,
        auth: { ...base.auth, funding: "unknown" },
        usageLimits: {
          ...base.usageLimits!,
          usageAllowed: true,
          windows: [{ ...base.usageLimits!.windows[0]!, usedPercent: 10 }],
        },
      };
      const limitedUnknownReset: ServerProvider = {
        ...base,
        usageLimits: {
          ...base.usageLimits!,
          usageAllowed: false,
          windows: [],
        },
      };
      const ctx = (p: ServerProvider) => ({
        projectId,
        nowMs: now,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: { [p.instanceId]: { driver: p.driver, enabled: true } },
        },
        providers: [p],
        executableInstanceIds: new Set([p.instanceId]),
        recordedLimits: new Map(),
        mcpSignInsNeeded: new Map(),
        selections: [{ instanceId: p.instanceId, model: p.models[0]!.slug }],
      });

      const limitedChoice = yield* chooseQuotaDestination(ctx(limitedUnknownReset), "scheduled");
      expect(limitedChoice.kind).toBe("unavailable");
      if (limitedChoice.kind === "unavailable") {
        expect(limitedChoice.recovery.kind).toBe("unknown");
        expect(limitedChoice.limited).toEqual({
          driver: "a",
          accounts: [limitedUnknownReset.instanceId],
        });
      }

      const unverifiedChoice = yield* chooseQuotaDestination(ctx(unverifiedFunding), "scheduled");
      expect(unverifiedChoice.kind).toBe("unavailable");
      if (unverifiedChoice.kind === "unavailable") {
        expect(unverifiedChoice.recovery.kind).toBe("unknown");
        expect(unverifiedChoice.limited).toBeUndefined();
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "excludes models hidden in Settings from Auto routing, tier alternatives, role pins, and quota reset waits (AB#22246)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* runMigrations();
      const xhigh = (id: string) => ({
        optionDescriptors: [
          {
            id,
            label: "Effort",
            type: "select" as const,
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high" },
            ],
          },
        ],
      });
      const codexHiddenId = ProviderInstanceId.make("codex_hidden");
      const codexVisibleId = ProviderInstanceId.make("codex_visible");
      const agId = ProviderInstanceId.make("antigravity_hidden");
      const claudeId = ProviderInstanceId.make("claude_visible");
      const makeModel = (
        slug: string,
        optId: string,
        isCustom = false,
      ): ServerProvider["models"][number] => ({
        slug,
        name: slug,
        isCustom,
        capabilities: xhigh(optId),
      });
      const codexHidden: ServerProvider = {
        ...provider("codex"),
        instanceId: codexHiddenId,
        models: [
          makeModel("gpt-6.3-astra", "reasoningEffort"),
          makeModel("gpt-6.1-terra", "reasoningEffort"),
          makeModel("gpt-6.2-sol", "reasoningEffort"),
        ],
      };
      const codexVisible: ServerProvider = {
        ...provider("codex"),
        instanceId: codexVisibleId,
        models: [
          makeModel("gpt-6.3-astra", "reasoningEffort"),
          makeModel("gpt-6.1-terra", "reasoningEffort"),
        ],
      };
      const agHidden: ServerProvider = {
        ...provider("antigravity"),
        instanceId: agId,
        models: [
          makeModel("gemini-4-neon", "thought_level"),
          makeModel("gemini-4-carbon", "thought_level"),
        ],
      };
      const claudeAccount: ServerProvider = {
        ...provider("claudeAgent"),
        instanceId: claudeId,
        models: [makeModel("claude-opus-5-6", "effort"), makeModel("claude-sonnet-5-6", "effort")],
      };
      const standardFloor = { capabilityTier: "standard", minTier: "standard" } as const;
      const runWith = (
        accounts: ReadonlyArray<ServerProvider>,
        providerModelPreferences: typeof DEFAULT_SERVER_SETTINGS.providerModelPreferences,
        extra: {
          readonly delegatedTaskModelSelections?: typeof DEFAULT_SERVER_SETTINGS.delegatedTaskModelSelections;
          readonly routingConstraints?: AutoRoutingConstraints;
          readonly role?: "research" | "implementation";
          readonly workflow?: Parameters<typeof chooseQuotaDestination>[2] extends infer O
            ? O extends { readonly workflow?: infer W }
              ? W
              : never
            : never;
        } = {},
      ) =>
        chooseQuotaDestination(
          {
            projectId,
            nowMs: now,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: Object.fromEntries(
                accounts.map((a) => [a.instanceId, { driver: a.driver, enabled: true }]),
              ),
              providerModelPreferences,
              ...(extra.delegatedTaskModelSelections
                ? { delegatedTaskModelSelections: extra.delegatedTaskModelSelections }
                : {}),
            },
            providers: accounts,
            executableInstanceIds: new Set(accounts.map((a) => a.instanceId)),
            recordedLimits: new Map(),
            mcpSignInsNeeded: new Map(),
            selections: accounts.flatMap((a) => resolveQuotaAwareAutoProfiles(a).slice(0, 1)),
          },
          "delegated",
          {
            ...(extra.routingConstraints ? { routingConstraints: extra.routingConstraints } : {}),
            ...(extra.role ? { role: extra.role } : {}),
            ...(extra.workflow
              ? { workflow: extra.workflow, declarationTaskId: NodeId.make("node:ab22246-wf") }
              : {}),
          },
        );

      // Hides whichever model Auto picks here, so a change to Auto's ranking cannot empty this case.
      const unhiddenPick = yield* runWith([codexHidden], {}, { routingConstraints: standardFloor });
      assert(unhiddenPick.kind === "selected");
      const preferred = unhiddenPick.decision.selection.model;
      const codexPick = yield* runWith(
        [codexHidden],
        { [codexHiddenId]: { hiddenModels: [preferred], modelOrder: [] } },
        { routingConstraints: standardFloor },
      );
      assert(codexPick.kind === "selected");
      expect(codexPick.decision.selection.model).not.toBe(preferred);

      const agPick = yield* runWith(
        [agHidden],
        { [agId]: { hiddenModels: ["gemini-4-carbon"], modelOrder: [] } },
        { routingConstraints: standardFloor },
      );
      expect(agPick.kind).toBe("selected");
      if (agPick.kind === "selected") {
        expect(agPick.decision.selection.model).toBe("gemini-4-neon");
      }

      const claudePick = yield* runWith(
        [codexHidden, agHidden, claudeAccount],
        {
          [codexHiddenId]: { hiddenModels: ["gpt-6.1-terra"], modelOrder: [] },
          [agId]: { hiddenModels: ["gemini-4-carbon"], modelOrder: [] },
        },
        { routingConstraints: standardFloor },
      );
      expect(claudePick.kind).toBe("selected");
      if (claudePick.kind === "selected") {
        expect(claudePick.decision.selection.model).toBe("claude-sonnet-5-6");
      }

      // The same slug stays eligible on a different account where it is not hidden.
      const splitPick = yield* runWith(
        [codexHidden, codexVisible],
        { [codexHiddenId]: { hiddenModels: ["gpt-6.3-astra"], modelOrder: [] } },
        { routingConstraints: standardFloor },
      );
      expect(splitPick.kind).toBe("selected");
      if (splitPick.kind === "selected") {
        expect(splitPick.decision.selection.instanceId).toBe(codexVisibleId);
        expect(splitPick.decision.selection.model).toBe("gpt-6.3-astra");
      }

      // When every eligible model is hidden (even if usage-limited with a known reset), Auto waits
      // without picking it and never uses the hidden model's reset timestamp.
      const limitedReset = DateTime.formatIso(DateTime.makeUnsafe(now + 30 * 60_000));
      const allHiddenLimited: ServerProvider = {
        ...codexHidden,
        usageLimits: {
          ...codexHidden.usageLimits!,
          windows: [
            {
              ...codexHidden.usageLimits!.windows[0]!,
              usedPercent: 100,
              resetsAt: limitedReset,
            },
          ],
        },
      };
      const noneVisible = yield* runWith(
        [allHiddenLimited],
        {
          [codexHiddenId]: {
            hiddenModels: ["gpt-6.3-astra", "gpt-6.1-terra", "gpt-6.2-sol"],
            modelOrder: [],
          },
        },
        { routingConstraints: standardFloor },
      );
      expect(noneVisible.kind).toBe("unavailable");
      if (noneVisible.kind === "unavailable") {
        expect(noneVisible.recovery.kind).toBe("unknown");
        expect(noneVisible.limited).toBeUndefined();
        expect(noneVisible.hiddenModelsBlocked).toBe(true);
      }

      // A strict workflow role pin targeting a hidden built-in model is excluded instead of running it.
      const researchWorkflow = {
        participant: "researcher",
        rounds: [{ id: "r1", participants: [{ id: "researcher", role: "research" }] }],
      } as const;
      const pinnedHidden = yield* runWith(
        [codexHidden],
        { [codexHiddenId]: { hiddenModels: ["gpt-6.1-terra"], modelOrder: [] } },
        {
          role: "research",
          workflow: researchWorkflow,
          delegatedTaskModelSelections: {
            research: { instanceId: codexHiddenId, model: "gpt-6.1-terra" },
          },
        },
      );
      expect(pinnedHidden.kind).toBe("unavailable");
      if (pinnedHidden.kind === "unavailable") {
        expect(pinnedHidden.hiddenModelsBlocked).toBe(true);
      }

      // Custom models remain exempt even if their slug appears in hiddenModels.
      const customAccount: ServerProvider = {
        ...codexHidden,
        models: [makeModel("gpt-6.1-terra", "reasoningEffort", true)],
      };
      const customPinned = yield* runWith(
        [customAccount],
        { [codexHiddenId]: { hiddenModels: ["gpt-6.1-terra"], modelOrder: [] } },
        {
          role: "research",
          workflow: researchWorkflow,
          delegatedTaskModelSelections: {
            research: { instanceId: codexHiddenId, model: "gpt-6.1-terra" },
          },
        },
      );
      expect(customPinned.kind).toBe("selected");

      // F5a: An expired login with empty hiddenModels must NOT falsely report hiddenModelsBlocked.
      const expiredCodex: ServerProvider = {
        ...codexHidden,
        auth: {
          ...codexHidden.auth,
          loginExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)),
        },
      };
      const expiredResult = yield* runWith([expiredCodex], {});
      expect(expiredResult.kind).toBe("unavailable");
      if (expiredResult.kind === "unavailable") {
        expect(expiredResult.hiddenModelsBlocked).toBeUndefined();
      }
      // With its models hidden too, showing them would not help: the login still cannot run.
      const allHidden = {
        [codexHiddenId]: {
          hiddenModels: expiredCodex.models.map(({ slug }) => slug),
          modelOrder: [],
        },
      };
      const hiddenModelsBlockedFor = (account: ServerProvider) =>
        runWith([account], allHidden).pipe(
          Effect.map((result) =>
            result.kind === "unavailable" ? (result.hiddenModelsBlocked ?? false) : result.kind,
          ),
        );
      expect(yield* hiddenModelsBlockedFor(expiredCodex)).toBe(false);
      expect(yield* hiddenModelsBlockedFor(codexHidden)).toBe(true);

      // F5b: A workspace-funded account whose only models are hidden (and therefore unprobed) MUST report hiddenModelsBlocked.
      const workspaceOnlyHidden: ServerProvider = {
        ...codexHidden,
        auth: {
          status: "authenticated",
          fundingScope: "workspace",
          workspaceId: "ws-all-hidden",
        },
        models: [
          makeModel("gpt-6.3-astra", "reasoningEffort"),
          makeModel("gpt-6.1-terra", "reasoningEffort"),
        ],
      };
      const workspaceAllHiddenResult = yield* runWith(
        [workspaceOnlyHidden],
        {
          [codexHiddenId]: {
            hiddenModels: ["gpt-6.3-astra", "gpt-6.1-terra"],
            modelOrder: [],
          },
        },
        { routingConstraints: standardFloor },
      );
      expect(workspaceAllHiddenResult.kind).toBe("unavailable");
      if (workspaceAllHiddenResult.kind === "unavailable") {
        expect(workspaceAllHiddenResult.recovery.kind).toBe("unknown");
        expect(workspaceAllHiddenResult.hiddenModelsBlocked).toBe(true);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
