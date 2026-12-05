// @effect-diagnostics nodeBuiltinImport:off
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as SqlClient from "effect/sql/SqlClient";
import * as AccountRouting from "./AccountRouting.ts";
import { verifyInitializedAutoRoute } from "./autoQuotaRetry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { assert, describe, it } from "@effect/vitest";
import { MessageId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderMcpServer } from "@t3tools/contracts/providerMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import { METER_REFUSAL_MIN_HOLD_MS, meterReadingShowsRoom } from "@t3tools/shared/usageLimits";
import {
  DEFAULT_SERVER_SETTINGS,
  type CodexCreditSpending,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";

import {
  type AccountRoutingContext,
  accountsWithRoom,
  automaticAccountEligibility,
  autoRoute,
  failoverLimitedLaunch,
  routeAutoAccount,
  routeAutoAccountWithDetails,
  threadLimitStand,
  usageBlock,
} from "./AccountRouting.ts";

const nowMs = Date.parse("2026-11-03T12:00:00.000Z");
const projectId = ProjectId.make("project:routing");
const primary = ProviderInstanceId.make("claude_primary");
const second = ProviderInstanceId.make("claude_second");
const third = ProviderInstanceId.make("claude_third");

const provider = (instanceId: ProviderInstanceId, overrides: Partial<ServerProvider> = {}) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-03T11:59:00.000Z",
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["primary"],
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) satisfies ServerProvider;

const claude = ProviderDriverKind.make("claudeAgent");
const settings = (order: ReadonlyArray<ProviderInstanceId>) => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: Object.fromEntries(
    order.map((instanceId) => [instanceId, { driver: claude }]),
  ),
  providerInstanceFailoverOrder: order,
  failoverLimitedThreads: true,
  autoModeProvider: claude,
});

const auto: ModelSelection = { instanceId: third, model: "claude-opus-5-5", autoAccount: true };

describe("pay-per-use account priority", () => {
  const full = {
    checkedAt: "2026-11-03T11:59:00.000Z",
    windows: [
      {
        id: "seven_day",
        label: "Weekly",
        kind: "weekly" as const,
        usedPercent: 100,
        resetsAt: "2026-11-04T12:00:00.000Z",
      },
    ],
  };
  const api = (balanceState: "available" | "exhausted", cycleEnd = "2026-11-05T12:00:00.000Z") =>
    provider(primary, {
      billingKind: "payPerUse",
      auth: { status: "authenticated", type: "apiKey" },
      payPerUse: {
        balanceState,
        linkedPlanInstanceId: second,
        grantUsd: 50,
        meteringStartedAt: "2026-09-01T00:00:00.000Z",
        unpricedUsage: false,
        cycleStart: "2026-11-01T00:00:00.000Z",
        cycleEnd,
        estimatedRemainingUsd: 46.5,
        checkedAt: "2026-11-03T11:59:00.000Z",
        spendUsd: 3.5,
        spendSource: "metered",
      },
    });
  const input = (providers: ReadonlyArray<ServerProvider>) => ({
    settings: settings([primary, second, third]),
    providers,
    recordedLimits: new Map(),
    nowMs,
    projectId,
    model: auto.model,
    driver: claude,
    mcpSignInsNeeded: new Map(),
  });

  it.each([
    [
      "plan room with no known reset precedes API balance",
      provider(second),
      "available",
      [second, primary],
    ],
    [
      "API balance follows exhausted plan windows",
      provider(second, { usageLimits: full }),
      "available",
      [primary],
    ],
    [
      "API balance precedes extra plan credits",
      provider(second, { usageLimits: { ...full, credits: { unlimited: false, balance: "50" } } }),
      "available",
      [primary, second],
    ],
    [
      "spent API credits stay unavailable with no reset clock",
      provider(second, { usageLimits: full }),
      "exhausted",
      [],
    ],
  ] as const)("%s", (_, plan, balance, expected) => {
    assert.deepEqual(
      accountsWithRoom(input([api(balance), plan])).map((account) => account.instanceId),
      [...expected],
    );
  });

  it("leaves API billing when plan capacity returns, even on an existing turn or with switching off", () => {
    const search = input([api("available"), provider(second)]);
    for (const autoAccount of [false, true]) {
      for (const failoverLimitedThreads of [false, true]) {
        for (const currentHoldsThinking of [false, true]) {
          assert.strictEqual(
            routeAutoAccount({
              ...search,
              settings: { ...search.settings, failoverLimitedThreads },
              selection: { instanceId: primary, model: auto.model, autoAccount },
              currentInstanceId: primary,
              currentHoldsThinking,
              started: true,
            }).instanceId,
            second,
          );
        }
      }
    }
  });

  const plan = (instanceId: ProviderInstanceId, resetsAt: string, usedPercent = 20) =>
    provider(instanceId, {
      usageLimits: {
        ...full,
        windows: [{ ...full.windows[0]!, usedPercent, resetsAt }],
      },
    });

  it.each([
    { history: "no saved thinking", currentHoldsThinking: false, expected: third },
    { history: "saved thinking", currentHoldsThinking: true, expected: second },
  ])(
    "gives a thread with $history the account its API-billing rank calls for",
    ({ currentHoldsThinking, expected }) => {
      const search = input([
        api("available"),
        plan(second, "2026-11-06T12:00:00.000Z"),
        plan(third, "2026-11-04T12:00:00.000Z"),
      ]);
      assert.strictEqual(
        routeAutoAccount({
          ...search,
          selection: { instanceId: second, model: auto.model, autoAccount: true },
          currentInstanceId: second,
          currentHoldsThinking,
          started: true,
        }).instanceId,
        expected,
      );
    },
  );

  it.each([true, false])(
    "keeps the plan account a selection names (API account enabled: %s)",
    (enabled) => {
      const search = input([
        { ...api("available"), enabled },
        plan(second, "2026-11-06T12:00:00.000Z"),
        plan(third, "2026-11-04T12:00:00.000Z"),
      ]);
      const selection = { instanceId: second, model: auto.model };
      for (const failoverLimitedThreads of [false, true]) {
        for (const started of [false, true]) {
          assert.deepEqual(
            autoRoute({
              ...search,
              settings: { ...search.settings, failoverLimitedThreads },
              selection,
              currentInstanceId: started ? second : null,
              started,
              background: true,
            }),
            { selection, move: null },
          );
        }
      }
    },
  );

  it.each([
    ["is disabled", { enabled: false }, {}],
    [
      "is off for the project",
      {},
      {
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [primary]: { enabled: false } } },
        },
      },
    ],
    [
      "may not take background work",
      {},
      {
        providerInstances: {
          [primary]: { driver: claude, allowBackground: false },
          [second]: { driver: claude },
          [third]: { driver: claude },
        },
      },
    ],
  ])("ranks plan accounts as usual when the API account %s", (_, account, overrides) => {
    // Expiry order would pick the third account. Without it, the second has more headroom.
    const search = input([
      { ...api("available"), ...account },
      plan(second, "2026-11-06T12:00:00.000Z"),
      plan(third, "2026-11-04T12:00:00.000Z", 60),
    ]);
    const context = {
      ...search,
      settings: { ...search.settings, ...overrides },
      background: true,
    };
    assert.deepEqual(
      accountsWithRoom(context).map((entry) => entry.instanceId),
      [second, third],
    );
    assert.strictEqual(
      routeAutoAccount({
        ...context,
        selection: { instanceId: second, model: auto.model, autoAccount: true },
        currentInstanceId: second,
        started: true,
      }).instanceId,
      second,
    );
  });

  it.effect("reads no usage to place a launch that names a plan account with switching off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      let usageReads = 0;
      const layer = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              ...settings([primary, second]),
              failoverLimitedThreads: false,
            }).pipe(Layer.orDie),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([api("available"), provider(second)]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () =>
                Effect.sync(() => {
                  usageReads += 1;
                  return new Map();
                }),
            }),
            Layer.mock(ProviderMcp.ProviderMcp)({
              listLoaded: () => Effect.succeedNone,
              discover: () => Effect.succeedNone,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        const named = { instanceId: second, model: auto.model };
        const kept = yield* routing.failoverLaunch({ selection: named, projectId });
        assert.deepEqual(kept, { selection: named, failover: null });
        assert.strictEqual(usageReads, 0);
        // Control: naming the API account still needs a reading, so the count can move.
        const moved = yield* routing.failoverLaunch({
          selection: { instanceId: primary, model: auto.model },
          projectId,
        });
        assert.strictEqual(moved.selection.instanceId, second);
        assert.strictEqual(usageReads, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it("keeps the model and options a selection names when it leaves API billing", () => {
    // Neither plan lists the default model, so Auto would offer two other models here.
    const catalog = (opus: string) =>
      [opus, "claude-sonnet-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select" as const,
              options: [
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra high" },
              ],
            },
          ],
        },
      }));
    const options = [{ id: "effort", value: "high" }];
    assert.deepEqual(
      routeAutoAccount({
        ...input([
          { ...api("available"), models: catalog("claude-opus-6") },
          provider(second, { models: catalog("claude-opus-6") }),
          provider(third, { models: catalog("claude-opus-7") }),
        ]),
        selection: { instanceId: primary, model: "claude-sonnet-5-5", options },
        currentInstanceId: null,
        started: false,
      }),
      { instanceId: second, model: "claude-sonnet-5-5", options },
    );
  });

  it("keeps provider admission open until API credits are spent, then waits for a real plan reset", () => {
    for (const balance of ["available", "exhausted"] as const) {
      const search = input([api(balance), provider(second, { usageLimits: full })]);
      const block = usageBlock({
        ...search,
        selection: { ...auto, instanceId: second },
        delegates: [],
      });
      assert.deepEqual(
        block,
        balance === "available"
          ? null
          : { driver: claude, until: "2026-11-04T12:00:00.000Z", accounts: [primary, second] },
      );
    }
  });

  it("waits until the exhausted credit snapshot becomes available", () => {
    const search = input([api("exhausted")]);
    assert.deepEqual(accountsWithRoom(search), []);
    assert.deepEqual(
      accountsWithRoom({ ...search, providers: [api("available")] }).map(
        (account) => account.instanceId,
      ),
      [primary],
    );
  });

  it.each([
    ["plan expires first", "2026-11-04T12:00:00.000Z", "2026-11-05T12:00:00.000Z", second],
    ["API cycle expires first", "2026-11-05T12:00:00.000Z", "2026-11-04T12:00:00.000Z", primary],
    ["equal expiry prefers plan", "2026-11-04T12:00:00.000Z", "2026-11-04T12:00:00.000Z", second],
  ] as const)("%s for named and Auto accounts", (_, planReset, cycleEnd, expected) => {
    const search = input([
      api("available", cycleEnd),
      provider(second, {
        usageLimits: {
          ...full,
          windows: [{ ...full.windows[0]!, usedPercent: 20, resetsAt: planReset }],
        },
      }),
    ]);
    assert.equal(accountsWithRoom(search)[0]?.instanceId, expected);
    for (const autoAccount of [false, true]) {
      for (const failoverLimitedThreads of [false, true]) {
        const selected = routeAutoAccount({
          ...search,
          settings: { ...search.settings, failoverLimitedThreads },
          selection: {
            instanceId: expected === primary ? second : primary,
            model: auto.model,
            autoAccount,
          },
          currentInstanceId: expected === primary ? second : primary,
          started: true,
        });
        // A plan account named without Auto stays, even when an API cycle expires first.
        assert.equal(selected.instanceId, autoAccount || expected !== primary ? expected : second);
        assert.equal(selected.model, auto.model);
      }
    }
  });

  it("uses the earliest of multiple API cycles ahead of extra plan credit", () => {
    const early = { ...api("available", "2026-11-04T12:00:00.000Z"), instanceId: third };
    const plan = provider(second, {
      usageLimits: { ...full, credits: { unlimited: false, balance: "50" } },
    });
    assert.deepEqual(
      accountsWithRoom(input([api("available"), plan, early])).map((account) => account.instanceId),
      [third, primary, second],
    );
    assert.deepEqual(
      accountsWithRoom(input([api("exhausted"), plan, provider(third)])).map(
        (account) => account.instanceId,
      ),
      [third, second],
    );
  });
});

const THREADPAGE = "threadpage";
const signIns = (needing: ReadonlyArray<ProviderInstanceId> = []) =>
  new Map(needing.map((instanceId) => [instanceId, [THREADPAGE]]));

const route = (input: {
  readonly selection?: ModelSelection;
  readonly currentInstanceId: ProviderInstanceId | null;
  readonly limited?: ReadonlyArray<ProviderInstanceId>;
  readonly needingSignIn?: ReadonlyArray<ProviderInstanceId>;
  readonly switching?: boolean;
  readonly signedOut?: ReadonlyArray<ProviderInstanceId>;
  /** Accounts limited until a reset the provider reported. */
  readonly limitedUntil?: ReadonlyArray<readonly [ProviderInstanceId, string]>;
  /** API-key accounts, which have no usage limits. */
  readonly metered?: ReadonlyArray<ProviderInstanceId>;
  readonly holdsThinking?: boolean;
}) =>
  routeAutoAccount({
    selection: input.selection ?? auto,
    projectId,
    currentInstanceId: input.currentInstanceId,
    currentHoldsThinking: input.holdsThinking,
    mcpSignInsNeeded: signIns(input.needingSignIn),
    started: input.currentInstanceId !== null,
    // Listed out of settings order, so the saved order decides.
    providers: [third, second, primary].map((id) =>
      provider(id, {
        auth: {
          status: input.signedOut?.includes(id) === true ? "unauthenticated" : "authenticated",
          ...(input.metered?.includes(id) === true ? { type: "apiKey" } : {}),
        },
      }),
    ),
    settings: {
      ...settings([primary, second, third]),
      failoverLimitedThreads: input.switching ?? true,
    },
    recordedLimits: new Map(
      [
        ...(input.limited ?? []).map((id) => [id, null] as const),
        ...(input.limitedUntil ?? []),
      ].map(([id, resetAt]) => [id, [{ resetAt, refusedAt: "2026-11-03T11:00:00Z" }]] as const),
    ),
    nowMs,
  });

describe("routeAutoAccount", () => {
  it.each([
    ["a new thread starts on the primary account", null, [], primary],
    ["a new thread skips a limited primary", null, [primary], second],
    ["a thread stays on its account while it has room", second, [], second],
    ["a thread on a limited account moves to the highest with room", third, [third], primary],
    ["a thread stays put when every account is limited", second, [primary, second, third], second],
  ] as const)("%s", (_, currentInstanceId, limited, expected) => {
    assert.deepEqual(route({ currentInstanceId, limited }), {
      ...auto,
      instanceId: expected,
    });
  });

  // Claude refuses a conversation's saved thinking from another account, so a move starts fresh.
  it.each([
    {
      name: "moves for an MCP sign-in",
      holdsThinking: false,
      blocked: "signIn",
      expected: primary,
    },
    {
      name: "keeps it for an MCP sign-in",
      holdsThinking: true,
      blocked: "signIn",
      expected: second,
    },
    { name: "leaves a limited one", holdsThinking: true, blocked: "limit", expected: primary },
    { name: "waits on it, all limited", holdsThinking: true, blocked: "all", expected: second },
    { name: "leaves a signed-out one", holdsThinking: true, blocked: "signOut", expected: primary },
  ])(
    "a thread on an account (saved thinking: $holdsThinking) $name",
    ({ holdsThinking, blocked, expected }) => {
      const current = [second];
      assert.strictEqual(
        route({
          currentInstanceId: second,
          holdsThinking,
          ...(blocked === "signIn" ? { needingSignIn: current } : {}),
          ...(blocked === "limit" ? { limited: current } : {}),
          ...(blocked === "all" ? { limited: [primary, second, third] } : {}),
          ...(blocked === "signOut" ? { signedOut: current } : {}),
        }).instanceId,
        expected,
      );
    },
  );

  // Every account is limited here, in reverse of the saved order: third gets room first.
  const limitedUntil = [
    [primary, "2026-11-03T15:00:00.000Z"],
    [second, "2026-11-03T14:00:00.000Z"],
    [third, "2026-11-03T13:00:00.000Z"],
  ] as const;
  it.each([
    ["a new thread skips a signed-out primary", null, [primary], [], second],
    ["a thread leaves a signed-out account for the highest with room", third, [third], [], primary],
    [
      "a new thread with every account limited starts where a limit ends first",
      null,
      [],
      limitedUntil,
      third,
    ],
    [
      "a new thread with every account limited skips a signed-out one",
      null,
      [third],
      limitedUntil,
      second,
    ],
    [
      "a thread on a signed-out account moves to where a limit ends first",
      third,
      [third],
      limitedUntil,
      second,
    ],
    [
      "a thread on a limited account that can still run stays put",
      second,
      [],
      limitedUntil,
      second,
    ],
    [
      "a new thread stays named when no account can run",
      null,
      [primary, second, third],
      [],
      primary,
    ],
    [
      "a thread on an API-key account stays while every subscription is limited",
      primary,
      [],
      limitedUntil,
      primary,
      [primary],
    ],
    [
      "a new thread starts on a first API-key account while every subscription is limited",
      null,
      [],
      limitedUntil,
      primary,
      [primary],
    ],
  ] as const)(
    "%s",
    (
      _,
      currentInstanceId,
      signedOut,
      until,
      expected,
      metered: ReadonlyArray<ProviderInstanceId> = [],
    ) => {
      assert.deepEqual(route({ currentInstanceId, signedOut, limitedUntil: until, metered }), {
        ...auto,
        instanceId: expected,
      });
    },
  );

  it("never picks a limited account while one has room, or a signed-out one while one can run", () => {
    const accounts = [primary, second, third];
    const states = ["room", "limited", "signedOut"] as const;
    const mixes = states.flatMap((a) => states.flatMap((b) => states.map((c) => [a, b, c])));
    for (const mix of mixes) {
      const inState = (state: (typeof states)[number]) =>
        accounts.filter((_, index) => mix[index] === state);
      const best = Math.min(...mix.map((state) => states.indexOf(state)));
      for (const currentInstanceId of [null, ...accounts]) {
        const { instanceId } = route({
          currentInstanceId,
          signedOut: inState("signedOut"),
          limitedUntil: inState("limited").map((id) => [id, "2026-11-03T13:00:00.000Z"] as const),
        });
        const picked = mix[accounts.indexOf(instanceId)];
        assert.strictEqual(
          picked === undefined ? -1 : states.indexOf(picked),
          best,
          `${mix.join(",")} from ${currentInstanceId ?? "a new thread"}`,
        );
      }
    }
  });

  it.each([
    ["a new thread starts on the primary account", null, primary],
    ["a thread stays on its account", third, third],
  ] as const)(
    "while account switching is off, %s even when it is limited",
    (_, current, expected) => {
      assert.deepEqual(
        route({ currentInstanceId: current, limited: [primary, third], switching: false }),
        { ...auto, instanceId: expected },
      );
    },
  );

  it.each([
    [
      "a new thread starts on the first account whose sign-ins are in place",
      null,
      [primary],
      second,
    ],
    [
      "a thread leaves an account that must sign in again for one that need not",
      third,
      [third],
      primary,
    ],
    [
      "a thread stays when every account must sign in again",
      third,
      [primary, second, third],
      third,
    ],
    ["a thread on an account with its sign-ins in place stays", third, [primary], third],
  ] as const)("%s", (_, currentInstanceId, needingSignIn, expected) => {
    assert.deepEqual(route({ currentInstanceId, needingSignIn }), {
      ...auto,
      instanceId: expected,
    });
  });

  it("stays on an account that must sign in again while account switching is off", () => {
    assert.deepEqual(
      route({ currentInstanceId: third, needingSignIn: [third], switching: false }),
      { ...auto, instanceId: third },
    );
  });

  it("skips an account whose usage window is used up until it resets", () => {
    const exhausted = (resetsAt: string, id = "5h") =>
      routeAutoAccount({
        selection: { ...auto, instanceId: second },
        projectId,
        currentInstanceId: null,
        providers: [
          provider(primary, {
            usageLimits: {
              checkedAt: "2026-11-03T11:59:00.000Z",
              windows: [{ id, kind: "session", label: id, usedPercent: 100, resetsAt }],
            },
          }),
          provider(second),
        ],
        settings: settings([primary, second]),
        mcpSignInsNeeded: signIns(),
        recordedLimits: new Map(),
        nowMs,
        started: false,
      }).instanceId;
    assert.equal(exhausted("2026-11-03T13:00:00.000Z"), second);
    assert.equal(exhausted("2026-11-03T11:00:00.000Z"), primary);
    // Opus still has room when only the Fable weekly window is full.
    assert.equal(exhausted("2026-11-03T13:00:00.000Z", "seven_day_fable"), primary);
  });

  it.each([
    ["a scheduled run takes the account whose weekly usage resets first", true, third],
    ["any other run prefers remaining headroom over an earlier weekly reset", false, primary],
  ] as const)("%s", (_, scheduled, expected) => {
    const weekly = (
      windows: ReadonlyArray<{
        readonly id: string;
        readonly usedPercent: number;
        readonly resetsAt: string;
      }>,
    ) => ({
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: windows.map((window) => ({
          ...window,
          kind: "weekly" as const,
          label: window.id,
        })),
      },
    });
    const routed = routeAutoAccount({
      selection: auto,
      projectId,
      currentInstanceId: null,
      providers: [
        provider(
          primary,
          weekly([{ id: "seven_day", usedPercent: 20, resetsAt: "2026-11-08T00:00:00.000Z" }]),
        ),
        // Fable's own weekly meter does not hold Opus, so it does not move this account up.
        provider(
          second,
          weekly([
            { id: "seven_day", usedPercent: 50, resetsAt: "2026-11-09T00:00:00.000Z" },
            { id: "seven_day_fable", usedPercent: 50, resetsAt: "2026-11-04T00:00:00.000Z" },
          ]),
        ),
        provider(
          third,
          weekly([{ id: "seven_day", usedPercent: 50, resetsAt: "2026-11-05T00:00:00.000Z" }]),
        ),
      ],
      settings: settings([primary, second, third]),
      mcpSignInsNeeded: signIns(),
      recordedLimits: new Map(),
      nowMs,
      started: false,
      scheduled,
    });
    assert.equal(routed.instanceId, expected);
  });

  describe("Auto models", () => {
    const codex = ProviderInstanceId.make("codex_main");
    const codexDriver = ProviderDriverKind.make("codex");
    const effort = (value: string) => [{ id: "effort", value }];
    const models = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["primary"],
        isCustom: false,
        capabilities: null,
      },
      { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", isCustom: false, capabilities: null },
    ];
    // The second account lists the same model under an id of its own.
    const secondModels = [
      models[0]!,
      { slug: "sonnet-5-5-latest", name: "Claude Sonnet 5.5", isCustom: false, capabilities: null },
    ];
    const routeWith = (input: {
      readonly selection: ModelSelection;
      readonly currentInstanceId: ProviderInstanceId | null;
    }) =>
      routeAutoAccount({
        selection: input.selection,
        projectId,
        currentInstanceId: input.currentInstanceId,
        started: input.currentInstanceId !== null,
        mcpSignInsNeeded: signIns(),
        providers: [
          provider(primary, { models }),
          provider(second, { models: secondModels }),
          provider(codex, {
            driver: codexDriver,
            models: [
              { slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: null },
            ],
          }),
        ],
        settings: {
          ...settings([primary, second]),
          providerInstances: {
            ...settings([primary, second]).providerInstances,
            [codex]: { driver: codexDriver },
          },
          autoModeModels: {
            [claude]: { model: "Claude Sonnet 5.5", options: effort("max") },
            [codexDriver]: { model: "gpt-6-astra", options: effort("ultra") },
          },
        },
        recordedLimits: new Map(
          [primary].map((id) => [id, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]]),
        ),
        nowMs,
      });

    it.each([
      [
        "a new thread runs the primary's Auto model and effort on the first account with room",
        { instanceId: codex, model: "gpt-5.5", autoAccount: true },
        null,
        { instanceId: second, model: "sonnet-5-5-latest", options: effort("max") },
      ],
      [
        "a thread runs its provider's Auto model, not an effort of its own",
        { instanceId: second, model: "claude-opus-5-5", options: effort("low"), autoAccount: true },
        second,
        { instanceId: second, model: "sonnet-5-5-latest", options: effort("max") },
      ],
      [
        "a thread on a limited account moves to the id the next account lists",
        { instanceId: primary, model: "claude-opus-5-5", autoAccount: true },
        primary,
        { instanceId: second, model: "sonnet-5-5-latest", options: effort("max") },
      ],
      [
        "a thread that already ran keeps its provider",
        { instanceId: codex, model: "gpt-5.5", autoAccount: true },
        codex,
        { instanceId: codex, model: "gpt-6-astra", options: effort("ultra") },
      ],
    ] as const)("%s", (_, selection, currentInstanceId, expected) => {
      assert.deepEqual(routeWith({ selection, currentInstanceId }), {
        ...expected,
        autoAccount: true,
      });
    });

    it("a scheduled run moves to an account with room but keeps the model its task names", () => {
      const named = { instanceId: primary, model: "claude-opus-5-5", autoAccount: true } as const;
      const routed = (scheduled: boolean) =>
        routeAutoAccount({
          selection: named,
          projectId,
          currentInstanceId: null,
          started: false,
          scheduled,
          mcpSignInsNeeded: signIns(),
          providers: [provider(primary, { models }), provider(second, { models: secondModels })],
          settings: {
            ...settings([primary, second]),
            autoModeModels: { [claude]: { model: "Claude Sonnet 5.5", options: effort("max") } },
          },
          recordedLimits: new Map([
            [primary, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]],
          ]),
          nowMs,
        });
      assert.deepEqual(routed(true), { ...named, instanceId: second, model: "claude-opus-5-5" });
      assert.equal(routed(false).model, "sonnet-5-5-latest");
    });

    it("routes an unsaved Antigravity Auto primary across Gemini accounts before falling back to Claude Opus", () => {
      const antigravity = ProviderDriverKind.make("antigravity");
      const agFirst = ProviderInstanceId.make("ag_first");
      const agSecond = ProviderInstanceId.make("ag_second");
      const thinkingXhigh = {
        optionDescriptors: [
          {
            id: "thinking_level",
            label: "Thinking",
            type: "select" as const,
            options: [{ id: "xhigh", label: "Extra high" }],
          },
        ],
      };
      const agModels = [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          aliases: ["antigravity-default"],
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          aliases: [],
          isDefault: false,
          isCustom: false,
          capabilities: thinkingXhigh,
        },
      ];
      const ag = (id: ProviderInstanceId, geminiUsed: number, thirdPartyUsed: number) =>
        provider(id, {
          driver: antigravity,
          models: agModels,
          usageLimits: {
            checkedAt: "2026-11-03T11:59:00.000Z",
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini",
                usedPercent: geminiUsed,
                resetsAt: "2026-11-04T06:00:00.000Z",
              },
              {
                id: "3p-5h",
                kind: "session",
                label: "Third-party",
                usedPercent: thirdPartyUsed,
                resetsAt: "2026-11-04T12:00:00.000Z",
              },
            ],
          },
        });
      const routeAg = (providers: ReadonlyArray<ServerProvider>) =>
        routeAutoAccount({
          selection: { instanceId: agFirst, model: "antigravity-default", autoAccount: true },
          projectId,
          currentInstanceId: null,
          started: false,
          mcpSignInsNeeded: signIns(),
          providers,
          settings: {
            ...settings([agFirst, agSecond]),
            autoModeProvider: antigravity,
            autoModeModels: {},
            providerInstances: {
              [agFirst]: { driver: antigravity, enabled: true },
              [agSecond]: { driver: antigravity, enabled: true },
            },
          },
          recordedLimits: new Map(),
          nowMs,
        });

      // First account's Gemini is exhausted, second account's Gemini is free -> picks second on Gemini Neon.
      assert.deepEqual(routeAg([ag(agFirst, 100, 0), ag(agSecond, 10, 100)]), {
        instanceId: agSecond,
        model: "gemini-4-neon",
        options: [{ id: "thinking_level", value: "xhigh" }],
        autoAccount: true,
      });

      // Both accounts' Gemini is exhausted, first account's 3P is free -> falls back to Claude Opus on first.
      assert.deepEqual(routeAg([ag(agFirst, 100, 10), ag(agSecond, 100, 100)]), {
        instanceId: agFirst,
        model: "claude-opus-5-5",
        autoAccount: true,
      });
    });
  });

  it("leaves a pinned selection on the account it names", () => {
    const pinned: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };
    assert.strictEqual(
      route({ selection: pinned, currentInstanceId: null, limited: [third] }),
      pinned,
    );
  });
});

describe("failoverLimitedLaunch", () => {
  const pinned: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };
  const launch = (input: {
    readonly selection?: ModelSelection;
    readonly limited: ReadonlyArray<ProviderInstanceId>;
    readonly needingSignIn?: ReadonlyArray<ProviderInstanceId>;
    readonly switching?: boolean;
    readonly ownWindowFull?: boolean;
    readonly windowId?: string;
  }) =>
    failoverLimitedLaunch({
      selection: input.selection ?? pinned,
      projectId,
      mcpSignInsNeeded: signIns(input.needingSignIn),
      providers: [
        provider(
          third,
          input.ownWindowFull === true
            ? {
                usageLimits: {
                  checkedAt: "2026-11-03T11:59:00.000Z",
                  windows: [
                    {
                      id: input.windowId ?? "seven_day",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 100,
                      resetsAt: "2026-11-05T00:00:00.000Z",
                    },
                  ],
                },
              }
            : {},
        ),
        provider(second),
        provider(primary),
      ],
      settings: {
        ...settings([primary, second, third]),
        failoverLimitedThreads: input.switching ?? true,
      },
      recordedLimits: new Map(
        input.limited.map((id) => [id, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]]),
      ),
      nowMs,
    });
  const launchOn = (input: Parameters<typeof launch>[0]) => launch(input).selection.instanceId;

  it.each([
    ["moves off a limited account to the highest with room", [third], primary],
    ["skips other limited accounts", [third, primary], second],
    ["stays on its account while it has room", [primary], third],
    ["stays put when every account is limited", [primary, second, third], third],
  ] as const)("%s", (_, limited, expected) => {
    assert.equal(launchOn({ limited }), expected);
  });

  it.each([
    ["moves off an account that must sign in again to one that need not", [third], [], primary],
    [
      "leaves a limited account for the first with its sign-ins in place",
      [third],
      [primary],
      second,
    ],
    ["stays when every account must sign in again", [], [primary, second, third], third],
  ] as const)("%s", (_, limited, needingSignIn, expected) => {
    assert.equal(launchOn({ limited, needingSignIn }), expected);
  });

  it("says why it moved", () => {
    assert.deepEqual(launch({ limited: [third] }).failover, { reason: "usageLimit" });
    assert.deepEqual(launch({ limited: [], needingSignIn: [third] }).failover, {
      reason: "mcpSignIn",
      mcpServers: [THREADPAGE],
    });
    assert.isNull(launch({ limited: [] }).failover);
  });

  it("treats a used-up usage window as a limit", () => {
    assert.equal(launchOn({ limited: [], ownWindowFull: true }), primary);
    assert.equal(
      launchOn({
        limited: [],
        ownWindowFull: true,
        windowId: "seven_day_opus",
        selection: { ...pinned, model: "primary" },
      }),
      primary,
    );
  });

  it("leaves the account alone while account switching is off, and leaves Auto to its routing", () => {
    assert.equal(launchOn({ limited: [third], switching: false }), third);
    assert.equal(launchOn({ selection: auto, limited: [third] }), third);
    assert.equal(launchOn({ limited: [], needingSignIn: [third], switching: false }), third);
  });

  it.each([
    { type: "amazonBedrock" },
    { type: "gcp" },
    { type: "chatgpt", funding: "metered" },
  ] as const)("keeps $type out of named subscription failover", (auth) => {
    const codex = ProviderDriverKind.make("codex");
    const model = { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null };
    const context = {
      projectId,
      mcpSignInsNeeded: signIns(),
      providers: [
        provider(third, { driver: codex, models: [model] }),
        provider(primary, {
          driver: codex,
          models: [model],
          auth: { status: "authenticated", ...auth },
        }),
        provider(second, { driver: codex, models: [model] }),
      ],
      settings: {
        ...settings([primary, second, third]),
        providerInstances: Object.fromEntries(
          [primary, second, third].map((instanceId) => [instanceId, { driver: codex }]),
        ),
      },
      recordedLimits: new Map([
        [third, [{ resetAt: "2026-11-03T13:00:00Z", refusedAt: "2026-11-03T11:00:00Z" }]],
      ]),
      nowMs,
    };

    assert.deepEqual(
      failoverLimitedLaunch({ ...context, selection: { instanceId: third, model: model.slug } }),
      { selection: { instanceId: second, model: model.slug }, failover: { reason: "usageLimit" } },
    );
    const explicit = { instanceId: primary, model: model.slug };
    assert.deepEqual(failoverLimitedLaunch({ ...context, selection: explicit }), {
      selection: explicit,
      failover: null,
    });
  });
});

it.effect.each([
  { id: "5h", model: "claude-opus-5-5", resetsAt: undefined, limited: true, accountWide: true },
  {
    id: "5h",
    model: "claude-opus-5-5",
    resetsAt: "2099-01-01T00:00:00.000Z",
    limited: true,
    accountWide: true,
  },
  {
    id: "seven_day_opus",
    model: "claude-opus-5-5",
    resetsAt: undefined,
    limited: true,
    accountWide: false,
  },
  {
    id: "seven_day_opus",
    model: "primary",
    resetsAt: undefined,
    limited: true,
    accountWide: false,
  },
  {
    id: "seven_day_opus",
    model: "claude-sonnet-5-5",
    resetsAt: undefined,
    limited: false,
    accountWide: false,
  },
  {
    id: "5h",
    model: "claude-opus-5-5",
    resetsAt: undefined,
    limited: false,
    accountWide: false,
    // Five hours after the check that saw the window used up.
    at: "2026-11-08T05:00:00Z",
  },
])(
  "launchLimit and capabilities availability respect $id for $model (reset $resetsAt, limited $limited)",
  ({ id, model, resetsAt, limited, accountWide, ...row }) =>
    Effect.gen(function* () {
      // An hour after the check, so the hold must not move with the clock.
      yield* TestClock.setTime(Date.parse("at" in row ? row.at : "2026-11-08T01:00:00Z"));
      const routing = yield* AccountRouting.AccountRouting;
      const expected = {
        instanceId: primary,
        limitedUntil: resetsAt ?? "2026-11-08T05:00:00.000Z",
      };
      assert.deepEqual(
        yield* routing.launchLimit({
          projectId,

          selection: { instanceId: primary, model },
        }),
        limited ? expected : null,
      );
      assert.deepEqual(
        [...(yield* routing.limits()).accounts],
        accountWide ? [[primary, resetsAt ?? "2026-11-08T05:00:00.000Z"]] : [],
      );
    }).pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(primary, {
                    usageLimits: {
                      checkedAt: "2026-11-08T00:00:00Z",
                      windows: [
                        {
                          id,
                          kind: "session",
                          label: id,
                          usedPercent: 100,
                          ...(resetsAt === undefined ? {} : { resetsAt }),
                        },
                      ],
                    },
                  }),
                ]),
              }),
            ),
          ),
        ),
      ),
    ),
);

it.effect.each([
  {
    name: "ChatGPT's app cap is tried again an hour after the refusal",
    refusal: { resetAt: "2026-11-18T08:00:00.000Z", appCap: true as const },
    at: "2026-11-08T00:30:00Z",
    until: "2026-11-08T01:00:00.000Z",
    estimated: true,
    hold: {
      heldUntil: "2026-11-08T01:00:00.000Z",
      estimated: true as const,
      appCap: true as const,
    },
  },
  {
    name: "ChatGPT's app cap holds no longer than the hour once the hour has passed",
    refusal: { resetAt: "2026-11-18T08:00:00.000Z", appCap: true as const },
    at: "2026-11-08T01:30:00Z",
    until: undefined,
    estimated: false,
    hold: { appCap: true as const },
  },
  {
    name: "a plan limit with a read reset holds until it",
    refusal: { resetAt: "2026-11-08T03:00:00.000Z" },
    at: "2026-11-08T01:30:00Z",
    until: "2026-11-08T03:00:00.000Z",
    estimated: false,
    hold: { heldUntil: "2026-11-08T03:00:00.000Z" },
  },
  {
    name: "a plan limit with no reset holds on T3's guess",
    refusal: { resetAt: null },
    at: "2026-11-08T01:30:00Z",
    until: "2026-11-08T05:00:00.000Z",
    estimated: true,
    hold: { heldUntil: "2026-11-08T05:00:00.000Z", estimated: true as const },
  },
  {
    name: "a used-up usage window holds the account by itself, so it lists no hold",
    refusal: { resetAt: null },
    at: "2026-11-08T01:30:00Z",
    usedPercent: 100,
    until: "2026-11-18T08:00:00.000Z",
    estimated: false,
    hold: undefined,
  },
])("limits and holds mark the end of a held account as read or estimated: $name", (row) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(row.at));
    const routing = yield* AccountRouting.AccountRouting;
    const limits = yield* routing.limits();
    assert.deepEqual([...limits.accounts], row.until === undefined ? [] : [[primary, row.until]]);
    assert.deepEqual([...limits.estimated], row.estimated ? [primary] : []);
    assert.deepEqual(
      yield* routing.holds,
      row.hold === undefined ? [] : [{ instanceId: primary, ...row.hold }],
    );
  }).pipe(
    Effect.provide(
      AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderMcp.ProviderMcp)({}),
            ServerSettings.layerTest(),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () =>
                Effect.succeed(
                  new Map([[primary, [{ refusedAt: "2026-11-08T00:00:00.000Z", ...row.refusal }]]]),
                ),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider(primary, {
                  usageLimits: {
                    checkedAt: "2026-11-08T00:00:00Z",
                    windows: [
                      {
                        id: "secondary",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: "usedPercent" in row ? row.usedPercent : 27,
                        resetsAt: "2026-11-18T08:00:00.000Z",
                        windowDurationMins: 10080,
                      },
                    ],
                  },
                }),
              ]),
            }),
          ),
        ),
      ),
    ),
  ),
);

it.effect.each([
  { name: "no reporting holds Auto and named launches", minutes: 1, limited: true },
  { name: "no reporting recovers at five hours", minutes: 300, limited: false },
  { name: "unavailable reporting recovers", minutes: 301, limited: false, unavailable: true },
  { name: "fresh room does not lift the hold", minutes: 1, limited: true, durations: [10_080, 60] },
  { name: "shortest window ends the hold", minutes: 60, limited: false, durations: [10_080, 60] },
  { name: "a weekly window holds five hours", minutes: 299, limited: true, durations: [10_080] },
  { name: "a weekly window ends at five hours", minutes: 300, limited: false, durations: [10_080] },
])("$name", (row) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs + row.minutes * 60_000);
    const current = provider(
      primary,
      "durations" in row || "unavailable" in row
        ? {
            usageLimits: {
              checkedAt: "2026-11-03T12:00:30Z",
              windows:
                "durations" in row
                  ? row.durations!.map((windowDurationMins) => ({
                      id: String(windowDurationMins),
                      kind: "session" as const,
                      label: "Session",
                      usedPercent: 10,
                      windowDurationMins,
                    }))
                  : [],
              ...("unavailable" in row ? { unavailable: { reason: "unsupported" as const } } : {}),
            },
          }
        : {},
    );
    const recordedLimits = new Map([
      [primary, [{ resetAt: null, refusedAt: "2026-11-03T12:00:00Z" }]],
    ]);
    const routing = yield* AccountRouting.AccountRouting.pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(recordedLimits),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([current]),
              }),
            ),
          ),
        ),
      ),
    );
    for (const autoAccount of [true, false]) {
      assert.deepEqual(
        yield* routing.launchLimit({
          projectId,
          selection: { instanceId: primary, model: "primary", autoAccount },
        }),
        row.limited
          ? {
              instanceId: primary,
              limitedUntil: DateTime.formatIso(
                DateTime.makeUnsafe(nowMs + Math.min(300, ...(row.durations ?? [])) * 60_000),
              ),
            }
          : null,
      );
    }
    assert.equal(
      AccountRouting.modelWithRoom(current, {
        settings: settings([primary]),
        providers: [current],
        recordedLimits,
        nowMs: nowMs + row.minutes * 60_000,
        projectId,
        model: "primary",
      }),
      row.limited ? null : "claude-opus-5-5",
    );
  }),
);

describe("model-scoped refusals", () => {
  const refusedAt = "2026-11-03T11:59:00Z";
  const scopeWindow = (id: string, checkedAt: string, usedPercent: number) => ({
    usageLimits: {
      checkedAt,
      windows: [{ id, kind: "weekly" as const, label: id, usedPercent }],
    },
  });
  const scopedProvider = (overrides: Partial<ServerProvider> = {}) =>
    provider(primary, {
      models: [
        ...provider(primary).models,
        { slug: "claude-opus-4-8", name: "Opus 4.8", isCustom: false, capabilities: null },
        { slug: "claude-sonnet-5-5", name: "Sonnet", isCustom: false, capabilities: null },
      ],
      ...overrides,
    });
  const roomFor = (
    refusal: Partial<ProjectionStore.RecordedUsageLimit>,
    overrides: Partial<ServerProvider> = {},
  ) => {
    const current = scopedProvider(overrides);
    const context = {
      settings: settings([primary]),
      providers: [current],
      projectId,
      nowMs,
      recordedLimits: new Map([
        [primary, [{ resetAt: null, refusedAt, modelScope: "opus", ...refusal }]],
      ]),
    };
    return ["primary", "claude-opus-4-8", "claude-sonnet-5-5"].map((model) =>
      AccountRouting.modelWithRoom(current, { ...context, model }),
    );
  };
  const held = [null, null, "claude-sonnet-5-5"];

  it.each([
    ["a later run of another model keeps it", "claude-sonnet-5-5", false],
    ["a later run in its scope lifts it", "claude-opus-4-8", true],
    ["a later run by alias lifts it", "primary", true],
  ] as const)("%s", (_, model, lifts) => {
    assert.equal(AccountRouting.runLiftsScope([scopedProvider()])(primary, "opus", model), lifts);
  });

  it.each([
    ["holds every model of its scope and no other", {}, {}, held],
    [
      // A partial update can refresh `checkedAt` while this bar is stale, so it proves nothing.
      "a newer check with room in its window keeps it",
      {},
      scopeWindow("seven_day_opus", "2026-11-03T12:00:00Z", 40),
      held,
    ],
    [
      "an older check with room keeps it",
      {},
      scopeWindow("seven_day_opus", "2026-11-03T11:58:00Z", 40),
      held,
    ],
    [
      "a newer check with room in another window keeps it",
      {},
      scopeWindow("seven_day_sonnet", "2026-11-03T12:00:00Z", 40),
      held,
    ],
  ] as const)("%s", (_, refusal, overrides, expected) => {
    assert.deepEqual(roomFor(refusal, overrides), expected);
  });
});

describe("failoverLimitedLaunch with a signed-out account", () => {
  const codex = ProviderInstanceId.make("codex");
  const pinned: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };
  const launch = (input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly fallback?: ModelSelection | null;
  }) =>
    failoverLimitedLaunch({
      selection: pinned,
      projectId,
      providers: input.providers,
      settings: {
        ...settings([primary, second, third]),
        fallbackModelSelection: input.fallback ?? null,
      },
      mcpSignInsNeeded: signIns(),
      recordedLimits: new Map(),
      nowMs,
    }).selection;
  const signedOut = provider(third, { status: "error", auth: { status: "unauthenticated" } });

  it("starts on the first other account of its driver that can run", () => {
    assert.equal(
      launch({ providers: [signedOut, provider(second), provider(primary)] }).instanceId,
      primary,
    );
  });

  it("skips another signed-out account", () => {
    const providers = [
      signedOut,
      provider(second),
      provider(primary, { status: "error", auth: { status: "unauthenticated" } }),
    ];
    assert.equal(launch({ providers }).instanceId, second);
  });

  it("uses the fallback model when no account of its driver can run", () => {
    const codexModel = {
      slug: "gpt-5.5",
      name: "GPT 5.5",
      isCustom: false,
      capabilities: null,
    };
    const providers = [
      signedOut,
      provider(second, { auth: { status: "unauthenticated" }, status: "error" }),
      provider(codex, { driver: ProviderDriverKind.make("codex"), models: [codexModel] }),
    ];
    assert.deepEqual(launch({ providers, fallback: { instanceId: codex, model: "gpt-5.5" } }), {
      instanceId: codex,
      model: "gpt-5.5",
    });
    // Without a fallback the launch stays where it is, so the sign-in shows on the account.
    assert.equal(launch({ providers }).instanceId, third);
  });

  it("does not hand a usage-limited account to the fallback", () => {
    assert.equal(
      failoverLimitedLaunch({
        selection: pinned,
        projectId,
        providers: [provider(third), provider(codex, { driver: ProviderDriverKind.make("codex") })],
        settings: {
          ...settings([primary, second, third]),
          fallbackModelSelection: { instanceId: codex, model: "gpt-5.5" },
        },
        mcpSignInsNeeded: signIns(),
        recordedLimits: new Map([[third, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]]]),
        nowMs,
      }).selection.instanceId,
      third,
    );
  });
});

describe("codexSignInChanges", () => {
  const codexAccount = (config: Record<string, unknown>, codexHome?: string) => ({
    driver: ProviderDriverKind.make("codex"),
    config,
    ...(codexHome === undefined
      ? {}
      : { environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }] }),
  });

  it.each([
    {
      name: "a move from CodeShip's ChatGPT sign-in to Codex's own login",
      before: { codex_work: codexAccount({ setupMode: "managed" }) },
      after: { codex_work: codexAccount({ setupMode: "existing" }) },
      changed: ["codex_work"],
    },
    {
      name: "the built-in account taking a private login it had no settings for",
      before: {},
      after: { codex: codexAccount({ privateLogin: true }) },
      changed: ["codex"],
    },
    {
      name: "another login home",
      before: { codex: codexAccount({ homePath: "/a" }) },
      after: { codex: codexAccount({ homePath: " /b " }) },
      changed: ["codex"],
    },
    {
      name: "another CODEX_HOME in the account's environment",
      before: { codex: codexAccount({}, "/a") },
      after: { codex: codexAccount({}, "/b") },
      changed: ["codex"],
    },
    {
      name: "a later CODEX_HOME in another case, which Windows reads",
      platform: "win32" as const,
      before: { codex: codexAccount({}, "/a") },
      after: {
        codex: {
          ...codexAccount({}, "/a"),
          environment: [
            { name: "CODEX_HOME", value: "/a", sensitive: false },
            { name: "codex_home", value: "/b", sensitive: false },
          ],
        },
      },
      changed: ["codex"],
    },
    {
      name: "no other spelling of CODEX_HOME, which Linux does not read",
      before: { codex: codexAccount({}, "/a") },
      after: {
        codex: {
          ...codexAccount({}, "/a"),
          environment: [
            { name: "CODEX_HOME", value: "/a", sensitive: false },
            { name: "codex_home", value: "/b", sensitive: false },
          ],
        },
      },
      changed: [],
    },
    {
      name: "no CODEX_HOME that a later one overrides",
      platform: "win32" as const,
      before: {
        codex: {
          ...codexAccount({}),
          environment: [
            { name: "codex_home", value: "/a", sensitive: false },
            { name: "CODEX_HOME", value: "/c", sensitive: false },
          ],
        },
      },
      after: {
        codex: {
          ...codexAccount({}),
          environment: [
            { name: "codex_home", value: "/b", sensitive: false },
            { name: "CODEX_HOME", value: "/c", sensitive: false },
          ],
        },
      },
      changed: [],
    },
    {
      name: "no setting that keeps the login, even on its first save",
      before: {},
      after: { codex: codexAccount({ launchArgs: "--verbose", setupMode: "existing" }) },
      changed: [],
    },
    {
      name: "no other provider's home",
      before: {
        claudeAgent: { driver: ProviderDriverKind.make("claudeAgent"), config: { homePath: "/a" } },
      },
      after: {
        claudeAgent: { driver: ProviderDriverKind.make("claudeAgent"), config: { homePath: "/b" } },
      },
      changed: [],
    },
  ])("lists $name", ({ before, after, changed, platform }) => {
    assert.deepEqual(
      AccountRouting.codexSignInChanges(before, after, platform ?? "linux"),
      changed,
    );
  });
});

describe("releasing a held account", () => {
  const codex = ProviderInstanceId.make("codex");
  const settingsWith = (config: Record<string, unknown>): ServerSettingsValue => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [codex]: { driver: ProviderDriverKind.make("codex"), config } },
  });
  const routingLayer = (
    changes: Queue.Queue<ServerSettingsValue>,
    lifted: Queue.Queue<ProviderInstanceId>,
  ) =>
    AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderMcp.ProviderMcp)({}),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(settingsWith({ setupMode: "managed" })),
            subscribeChanges: Effect.succeed(Stream.fromQueue(changes)),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            liftUsageLimitHolds: (instanceId) =>
              Queue.offer(lifted, instanceId).pipe(Effect.asVoid),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(codex, { driver: ProviderDriverKind.make("codex") }),
            ]),
          }),
        ),
      ),
    );

  it.effect("only when this machine has the account", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettingsValue>();
      const lifted = yield* Queue.unbounded<ProviderInstanceId>();
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        const missing = yield* routing
          .retryAccount(ProviderInstanceId.make("codex_gone"))
          .pipe(Effect.flip);
        assert.instanceOf(missing, AccountRouting.UnknownAccountError);
        yield* routing.retryAccount(codex);
        assert.equal(yield* Queue.take(lifted), codex);
      }).pipe(Effect.provide(routingLayer(changes, lifted)));
    }),
  );

  it.effect("each time its sign-in moves to another login, and back", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettingsValue>();
      const lifted = yield* Queue.unbounded<ProviderInstanceId>();
      yield* Effect.gen(function* () {
        yield* AccountRouting.AccountRouting;
        yield* Queue.offerAll(changes, [
          settingsWith({ setupMode: "existing" }),
          settingsWith({ setupMode: "managed" }),
        ]);
        assert.deepEqual([yield* Queue.take(lifted), yield* Queue.take(lifted)], [codex, codex]);
      }).pipe(Effect.provide(routingLayer(changes, lifted)));
    }),
  );
});

describe("cross-provider launch routing", () => {
  const codex = ProviderDriverKind.make("codex");
  const muse = ProviderDriverKind.make("muse");
  const codexMain = ProviderInstanceId.make("codex_main");
  const codexSpare = ProviderInstanceId.make("codex_spare");
  const museMain = ProviderInstanceId.make("muse_main");
  const named = { instanceId: primary, model: auto.model };
  const codexPick = { instanceId: codexMain, model: "gpt-explicit" };
  const musePick = { instanceId: museMain, model: "muse-explicit" };
  const claudeReset = "2026-11-05T00:00:00.000Z";
  const codexReset = "2026-11-04T00:00:00.000Z";
  const fallbackProvider = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    models: ReadonlyArray<string>,
    resetsAt: string,
  ) =>
    provider(instanceId, {
      driver,
      models: models.map((slug) => ({ ...provider(primary).models[0]!, slug, aliases: [] })),
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20, resetsAt }],
      },
    });

  const input = (limited: ReadonlyArray<ProviderInstanceId> = [primary, second]) => ({
    selection: named,
    projectId,
    nowMs,
    scheduled: true,
    mcpSignInsNeeded: signIns(),
    providers: [
      provider(primary),
      provider(second),
      fallbackProvider(codexMain, codex, ["gpt-auto", codexPick.model], claudeReset),
      fallbackProvider(codexSpare, codex, ["gpt-auto", codexPick.model], codexReset),
      fallbackProvider(museMain, muse, [musePick.model], claudeReset),
    ],
    settings: {
      ...settings([primary, second, codexMain, codexSpare, museMain]),
      autoModeModels: { codex: { model: "gpt-auto" }, muse: { model: musePick.model } },
      providerInstances: {
        ...settings([primary, second]).providerInstances,
        [codexMain]: { driver: codex, enabled: true },
        [codexSpare]: { driver: codex, enabled: true },
        [museMain]: { driver: muse, enabled: true },
      },
    },
    recordedLimits: new Map(
      limited.map((id) => [
        id,
        [
          {
            resetAt: id === codexSpare ? codexReset : claudeReset,
            refusedAt: "2026-11-03T11:00:00Z",
          },
        ],
      ]),
    ),
  });

  it.each([
    {
      name: "takes the first configured alternative",
      alternatives: [musePick, codexPick],
      expected: musePick,
    },
    {
      name: "moves on when the first alternative is limited",
      alternatives: [musePick, codexPick],
      limited: [primary, second, museMain],
      expected: codexPick,
    },
    {
      name: "passes over a disabled alternative",
      alternatives: [musePick, codexPick],
      disabled: museMain,
      expected: codexPick,
    },
    {
      name: "tries the named alternative's model on another account with room",
      alternatives: [codexPick, musePick],
      limited: [primary, second, codexMain],
      expected: { ...codexPick, instanceId: codexSpare },
    },
    {
      name: "uses the other provider's Auto model without a configured alternative",
      alternatives: [],
      expected: { instanceId: codexSpare, model: "gpt-auto" },
    },
  ])("$name and admits the scheduled run", ({ alternatives, limited, disabled, expected }) => {
    const base = input(limited);
    const context = {
      ...base,
      settings: {
        ...base.settings,
        projectSettingsOverrides:
          disabled === undefined
            ? {}
            : { [projectId]: { providerInstances: { [disabled]: { enabled: false } } } },
      },
      fallbackModelSelections: alternatives,
    };
    assert.include(failoverLimitedLaunch(context).selection, expected);
    const unresolved = { ...named, quotaAwareAuto: true };
    assert.deepEqual(failoverLimitedLaunch({ ...context, selection: unresolved }), {
      selection: unresolved,
      failover: null,
    });
    assert.isNull(usageBlock({ ...context, delegates: [] }));
  });

  it("reports the earliest return of room across providers", () => {
    assert.include(
      usageBlock({
        ...input([primary, second, codexMain, codexSpare, museMain]),
        delegates: [],
      }),
      { driver: codex, until: codexReset },
    );
  });

  it("keeps all limited accounts in the Auto wait when they advertise different model IDs", () => {
    const base = input([primary, second, codexMain, codexSpare, museMain]);
    const block = usageBlock({
      ...base,
      selection: auto,
      providers: base.providers.map((account) =>
        account.instanceId === second
          ? {
              ...account,
              models: account.models.map((model) => ({ ...model, slug: "other-opus-id" })),
            }
          : account,
      ),
      settings: {
        ...base.settings,
        autoModeModels: { ...base.settings.autoModeModels, [claude]: { model: "primary" } },
      },
      delegates: [],
    });
    assert.includeMembers([...(block?.accounts ?? [])], [primary, second]);
  });

  it("fails over an Auto launch to Antigravity's top Auto profile when Claude and Codex are exhausted, even if antigravity-default aliases an exhausted third-party model", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agMain = ProviderInstanceId.make("antigravity_main");
    const agSpare = ProviderInstanceId.make("antigravity_spare");
    const neonReset = "2026-11-04T06:00:00.000Z";
    const thirdPartyReset = "2026-11-04T12:00:00.000Z";
    const thinkingXhigh = {
      optionDescriptors: [
        {
          id: "thinking_level",
          label: "Thinking",
          type: "select" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ],
    };
    const agModels = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["antigravity-default"],
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        aliases: [],
        isDefault: false,
        isCustom: false,
        capabilities: thinkingXhigh,
      },
    ];
    const agAccount = (
      id: ProviderInstanceId,
      geminiUsed: number,
      thirdPartyUsed: number,
    ): ServerProvider =>
      provider(id, {
        driver: antigravity,
        models: agModels,
        usageLimits: {
          checkedAt: "2026-11-03T11:59:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini",
              usedPercent: geminiUsed,
              resetsAt: neonReset,
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "Third-party",
              usedPercent: thirdPartyUsed,
              resetsAt: thirdPartyReset,
            },
          ],
        },
      });
    const base = input([primary, second, codexMain, codexSpare, museMain]);
    const makeContext = (agProviders: ReadonlyArray<ServerProvider>) => ({
      ...base,
      selection: auto,
      scheduled: false,
      providers: [...base.providers, ...agProviders],
      settings: {
        ...base.settings,
        providerInstanceFailoverOrder: [
          primary,
          second,
          codexMain,
          codexSpare,
          museMain,
          agMain,
          agSpare,
        ],
        providerInstances: {
          ...base.settings.providerInstances,
          [agMain]: { driver: antigravity, enabled: true },
          [agSpare]: { driver: antigravity, enabled: true },
        },
      },
    });

    // Main Antigravity account has 3P exhausted (and aliased by antigravity-default) but Gemini free.
    const geminiContext = makeContext([agAccount(agMain, 10, 100), agAccount(agSpare, 20, 0)]);
    const geminiRoute = failoverLimitedLaunch(geminiContext);
    assert.deepEqual(geminiRoute.failover, {
      reason: "usageLimit",
      crossProviderFrom: primary,
    });
    assert.include(geminiRoute.selection, {
      instanceId: agMain,
      model: "gemini-4-neon",
      autoAccount: true,
    });
    assert.deepEqual(geminiRoute.selection.options, [{ id: "thinking_level", value: "xhigh" }]);
    assert.isNull(usageBlock({ ...geminiContext, delegates: [] }));

    // When Gemini is exhausted on all Antigravity accounts, falls back to rank-2 Claude Opus 3P.
    const thirdPartyContext = makeContext([
      agAccount(agMain, 100, 100),
      agAccount(agSpare, 100, 5),
    ]);
    const thirdPartyRoute = failoverLimitedLaunch(thirdPartyContext);
    assert.deepEqual(thirdPartyRoute.failover, {
      reason: "usageLimit",
      crossProviderFrom: primary,
    });
    assert.include(thirdPartyRoute.selection, {
      instanceId: agSpare,
      model: "claude-opus-5-5",
      autoAccount: true,
    });
    assert.isNull(usageBlock({ ...thirdPartyContext, delegates: [] }));

    // When both Gemini and 3P pools are exhausted on every Antigravity account, reports the earliest reset.
    const allExhaustedContext = makeContext([
      agAccount(agMain, 100, 100),
      agAccount(agSpare, 100, 100),
    ]);
    assert.isNull(failoverLimitedLaunch(allExhaustedContext).failover);
    const block = usageBlock({ ...allExhaustedContext, delegates: [] });
    assert.isNotNull(block);
    assert.equal(block.until, codexReset);
    assert.equal(
      block.accounts.filter((id) => id === agMain).length,
      1,
      "antigravity accounts should not be duplicated across profile ranks",
    );
  });
});

describe("a thread whose provider has no account with room", () => {
  const codex = ProviderDriverKind.make("codex");
  const codexMain = ProviderInstanceId.make("codex_main");
  const codexSpare = ProviderInstanceId.make("codex_spare");
  const codexModel = "gpt-main";
  const mainReset = "2026-11-29T19:31:00.000Z";
  const spareReset = "2026-11-28T08:59:00.000Z";
  const claudeReset = "2026-11-30T00:00:00.000Z";
  const codexAccount = (instanceId: ProviderInstanceId) =>
    provider(instanceId, {
      driver: codex,
      models: [{ ...provider(primary).models[0]!, slug: codexModel, aliases: [] }],
    });
  const onCodex = (autoAccount: boolean): ModelSelection => ({
    instanceId: codexMain,
    model: codexModel,
    ...(autoAccount ? { autoAccount: true } : {}),
  });
  const input = (
    limited: ReadonlyArray<readonly [ProviderInstanceId, string]>,
    overrides: {
      readonly selection?: ModelSelection;
      readonly switching?: boolean;
      readonly needingSignIn?: ReadonlyArray<ProviderInstanceId>;
      readonly currentInstanceId?: ProviderInstanceId | null;
    } = {},
  ) => ({
    selection: overrides.selection ?? onCodex(true),
    projectId,
    nowMs,
    started: true,
    currentInstanceId:
      overrides.currentInstanceId === undefined ? codexMain : overrides.currentInstanceId,
    mcpSignInsNeeded: signIns(overrides.needingSignIn),
    providers: [
      codexAccount(codexMain),
      codexAccount(codexSpare),
      provider(primary, { displayName: "akucheri" }),
      provider(second),
    ],
    settings: {
      ...settings([codexMain, codexSpare, primary, second]),
      failoverLimitedThreads: overrides.switching ?? true,
      providerInstances: {
        [codexMain]: { driver: codex, enabled: true },
        [codexSpare]: { driver: codex, enabled: true },
        [primary]: { driver: claude, enabled: true },
        [second]: { driver: claude, enabled: true },
      },
      autoModeModels: {
        [codex]: { model: codexModel },
        [claude]: { model: "claude-opus-5-5" },
      },
    },
    recordedLimits: new Map(
      limited.map(([id, resetAt]) => [id, [{ resetAt, refusedAt: "2026-11-03T11:00:00Z" }]]),
    ),
  });
  const codexOut = [
    [codexMain, mainReset],
    [codexSpare, spareReset],
  ] as const;

  describe("autoRoute", () => {
    it("moves a started Auto thread to the other provider and names why", () => {
      const routed = autoRoute(input(codexOut));
      assert.deepEqual(
        {
          selection: routed.selection,
          from: routed.move?.from,
          until: routed.move?.until,
          notice: routed.move?.notice,
        },
        {
          selection: { instanceId: primary, model: "claude-opus-5-5", autoAccount: true },
          from: codexMain,
          until: spareReset,
          notice:
            "Every Codex account is out of plan usage until 2026-11-28 08:59 UTC. Continued on Claude account akucheri (claude-opus-5-5).",
        },
      );
    });

    it("moves a started Auto thread off a provider whose every account is signed out", () => {
      const base = input([]);
      const signedOut = base.providers.map((account) =>
        account.driver === codex
          ? { ...account, status: "error" as const, auth: { status: "unauthenticated" as const } }
          : account,
      );
      const routed = autoRoute({ ...base, providers: signedOut });
      assert.deepEqual(
        {
          instanceId: routed.selection.instanceId,
          autoAccount: routed.selection.autoAccount,
          move: routed.move,
        },
        {
          instanceId: primary,
          autoAccount: true,
          move: {
            from: codexMain,
            until: null,
            notice:
              "No Codex account can run right now (signed out, disabled or unavailable). Continued on Claude account akucheri (claude-opus-5-5).",
          },
        },
      );
    });

    it("keeps a started Auto thread on its provider while its accounts await their first check", () => {
      const base = input([]);
      const pending = base.providers.map((account) =>
        account.driver === codex
          ? {
              ...account,
              installed: false,
              status: "warning" as const,
              auth: { status: "unknown" as const },
            }
          : account,
      );
      const routed = autoRoute({ ...base, providers: pending });
      assert.deepEqual(
        {
          driver: pending.find((p) => p.instanceId === routed.selection.instanceId)?.driver,
          move: routed.move,
        },
        { driver: codex, move: null },
      );
    });

    it("keeps a started Auto thread on its provider while another account of it can run", () => {
      const base = input([]);
      const mainSignedOut = base.providers.map((account) =>
        account.instanceId === codexMain
          ? { ...account, status: "error" as const, auth: { status: "unauthenticated" as const } }
          : account,
      );
      const routed = autoRoute({ ...base, providers: mainSignedOut });
      assert.deepEqual(
        { instanceId: routed.selection.instanceId, move: routed.move },
        { instanceId: codexSpare, move: null },
      );
    });

    const codexWith = (change: (account: ServerProvider) => ServerProvider) => {
      const base = input([]);
      return {
        ...base,
        providers: base.providers.map((account) =>
          account.driver === codex ? change(account) : account,
        ),
      };
    };
    const movedFrom = (routed: ReturnType<typeof autoRoute>) => routed.move?.from ?? null;

    it("keeps a started Auto thread on its provider when a health check failed but no account is signed out", () => {
      const routed = autoRoute(codexWith((account) => ({ ...account, status: "error" })));
      assert.equal(movedFrom(routed), null);
    });

    it("keeps a started Auto thread on its provider when only background turns are barred from it", () => {
      const base = codexWith((account) => account);
      const routed = autoRoute({
        ...base,
        background: true,
        settings: {
          ...base.settings,
          providerInstances: {
            ...base.settings.providerInstances,
            [codexMain]: { driver: codex, enabled: true, allowBackground: false },
            [codexSpare]: { driver: codex, enabled: true, allowBackground: false },
          },
        },
      });
      assert.equal(movedFrom(routed), null);
    });

    it("keeps a started thread on its signed-out provider while Auto mode is off", () => {
      const base = codexWith((account) => ({
        ...account,
        auth: { status: "unauthenticated" },
      }));
      const routed = autoRoute({
        ...base,
        settings: { ...base.settings, autoModeProvider: null },
      });
      assert.equal(movedFrom(routed), null);
    });

    it("moves a started Auto thread off a provider disabled for its project", () => {
      const base = codexWith((account) => account);
      const routed = autoRoute({
        ...base,
        settings: {
          ...base.settings,
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: {
                [codexMain]: { enabled: false },
                [codexSpare]: { enabled: false },
              },
            },
          },
        },
      });
      assert.equal(movedFrom(routed), codexMain);
    });

    it("does not move back once the old provider has room again", () => {
      const moved = autoRoute(input(codexOut)).selection;
      const later = autoRoute(input([], { selection: moved, currentInstanceId: primary }));
      assert.deepEqual(
        { instanceId: later.selection.instanceId, move: later.move },
        { instanceId: primary, move: null },
      );
    });

    it("keeps the thread on its provider while one of its accounts has room", () => {
      const routed = autoRoute(input([[codexMain, mainReset]]));
      assert.deepEqual(
        { instanceId: routed.selection.instanceId, move: routed.move },
        { instanceId: codexSpare, move: null },
      );
    });

    it("tries accounts that need no MCP sign-in before the ones that do", () => {
      assert.equal(
        autoRoute(input(codexOut, { needingSignIn: [primary] })).selection.instanceId,
        second,
      );
    });

    it.each([
      ["a pinned selection", { selection: onCodex(false) }],
      ["account switching off", { switching: false }],
    ] as const)("keeps %s on its provider", (_, overrides) => {
      const routed = autoRoute(input(codexOut, overrides));
      assert.deepEqual(
        { onCodex: routed.selection.instanceId.startsWith("codex"), move: routed.move },
        { onCodex: true, move: null },
      );
    });

    it("moves no thread that never ran, which starts where Auto puts it", () => {
      assert.isNull(
        autoRoute({ ...input(codexOut, { currentInstanceId: null }), started: false }).move,
      );
    });

    it("stays when no provider has room", () => {
      const routed = autoRoute(input([...codexOut, [primary, claudeReset], [second, claudeReset]]));
      assert.deepEqual(
        { provider: routed.selection.instanceId.startsWith("claude"), move: routed.move },
        { provider: false, move: null },
      );
    });

    it("leaves the move to the caller when told to stay on the provider", () => {
      assert.isNull(autoRoute(input(codexOut), false).move);
    });
  });

  describe("threadLimitStand", () => {
    const stand = (
      limited: ReadonlyArray<readonly [ProviderInstanceId, string]>,
      overrides: Parameters<typeof input>[1] = { selection: onCodex(false) },
    ) => threadLimitStand(input(limited, overrides));

    it("offers the other provider's account with room to a pinned chat", () => {
      assert.deepEqual(stand(codexOut), {
        driver: codex,
        until: spareReset,
        alternatives: [
          { instanceId: primary, driver: claude, model: "claude-opus-5-5" },
          { instanceId: second, driver: claude, model: "claude-opus-5-5" },
        ],
      });
    });

    it("offers it when account switching is off for an Auto chat, which waits on its own account", () => {
      assert.deepEqual(stand(codexOut, { switching: false })?.until, mainReset);
    });

    it("names the earliest reset and offers nothing when no account anywhere has room", () => {
      const earlierClaudeReset = "2026-11-27T12:00:00.000Z";
      const limited = [...codexOut, [primary, earlierClaudeReset], [second, claudeReset]] as const;
      assert.deepEqual(stand(limited), {
        driver: codex,
        until: spareReset,
        alternatives: [],
      });
      assert.equal(stand(limited, { selection: onCodex(true) })?.until, earlierClaudeReset);
      assert.equal(stand(limited, { switching: false })?.until, mainReset);
    });

    it("shows no limit while another account of the chat's provider can run", () => {
      assert.isNull(stand([[codexMain, mainReset]]));
    });

    it("shows none when an Auto chat's next turn moves on its own", () => {
      assert.isNull(stand(codexOut, { selection: onCodex(true) }));
    });
  });

  describe("Antigravity per-meter Auto routing and known-room switching (AB#7597)", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agMain = ProviderInstanceId.make("antigravity_asd");
    const agSpare = ProviderInstanceId.make("antigravity_akucheri");
    const meterReset = "2026-11-04T12:00:00.000Z";
    const spareReset = "2026-11-04T10:00:00.000Z";
    const refusedAt = "2026-11-03T11:50:00.000Z";

    const thinkingXhigh = {
      optionDescriptors: [
        {
          id: "thinking_level",
          label: "Thinking",
          type: "select" as const,
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ],
    };
    const agModels: ServerProvider["models"] = [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: thinkingXhigh,
      },
      {
        slug: "gemini-4-argon",
        name: "Gemini 4 Argon",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: null,
      },
    ];

    const agAccount = (
      instanceId: ProviderInstanceId,
      usage: {
        readonly gemini?: number;
        readonly argon?: number;
        readonly thirdParty?: number;
      } = {},
    ) =>
      provider(instanceId, {
        driver: antigravity,
        models: agModels,
        usageLimits: {
          checkedAt: "2026-11-03T11:59:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session" as const,
              label: "Gemini",
              usedPercent: usage.gemini ?? 10,
              resetsAt: meterReset,
            },
            {
              id: "gemini-argon-5h",
              kind: "session" as const,
              label: "Argon",
              usedPercent: usage.argon ?? 10,
              resetsAt: meterReset,
            },
            {
              id: "3p-5h",
              kind: "session" as const,
              label: "Third-party",
              usedPercent: usage.thirdParty ?? 10,
              resetsAt: meterReset,
            },
          ],
        },
      });

    const agSettings = (savedModel?: string) => ({
      ...settings([agMain, agSpare, primary]),
      autoModeProvider: antigravity,
      autoModeModels: {
        [claude]: { model: "claude-opus-5-5" },
        ...(savedModel === undefined ? {} : { [antigravity]: { model: savedModel } }),
      },
      providerInstances: {
        [agMain]: { driver: antigravity, enabled: true },
        [agSpare]: { driver: antigravity, enabled: true },
        [primary]: { driver: claude, enabled: true },
      },
    });

    it.each([
      {
        meter: "third-party",
        model: "claude-opus-5-5",
        otherMeter: "gemini-default",
      },
      {
        meter: "gemini-default",
        model: "gemini-4-neon",
        otherMeter: "third-party",
      },
      {
        meter: "gemini-argon",
        model: "gemini-4-argon",
        otherMeter: "third-party",
      },
    ] as const)(
      "routes a started Antigravity Auto chat on $meter by per-meter room",
      ({ meter, model, otherMeter }) => {
        const providers = [agAccount(agMain), agAccount(agSpare), provider(primary)];
        const base = {
          settings: agSettings(model),
          providers,
          mcpSignInsNeeded: new Map(),
          nowMs,
          projectId,
          currentInstanceId: agMain,
          started: true,
          selection: { instanceId: agMain, model, autoAccount: true },
        };

        // Refused on agMain only -> moves to agSpare on the same provider.
        const peerMove = autoRoute({
          ...base,
          recordedLimits: new Map([
            [agMain, [{ resetAt: meterReset, refusedAt, modelScope: meter }]],
          ]),
        });
        assert.isNull(peerMove.move);
        assert.include(peerMove.selection, { instanceId: agSpare, model, autoAccount: true });

        // Refused on every Antigravity account -> moves to Claude with a cross-provider notice.
        const crossMove = autoRoute({
          ...base,
          recordedLimits: new Map([
            [agMain, [{ resetAt: meterReset, refusedAt, modelScope: meter }]],
            [agSpare, [{ resetAt: spareReset, refusedAt, modelScope: meter }]],
          ]),
        });
        assert.include(crossMove.selection, {
          instanceId: primary,
          model: "claude-opus-5-5",
          autoAccount: true,
        });
        assert.isNotNull(crossMove.move);
        assert.equal(crossMove.move.from, agMain);
        assert.equal(crossMove.move.until, spareReset);

        // Another meter refused on every Antigravity account -> own meter still has room, so stays put.
        const staysPut = autoRoute({
          ...base,
          recordedLimits: new Map([
            [agMain, [{ resetAt: meterReset, refusedAt, modelScope: otherMeter }]],
            [agSpare, [{ resetAt: spareReset, refusedAt, modelScope: otherMeter }]],
          ]),
        });
        assert.isNull(staysPut.move);
        assert.include(staysPut.selection, { instanceId: agMain, model, autoAccount: true });
      },
    );

    it("falls back across Antigravity native Auto meters before leaving for another provider", () => {
      const providers = [agAccount(agMain), agAccount(agSpare), provider(primary)];
      const base = {
        settings: agSettings(),
        providers,
        mcpSignInsNeeded: new Map(),
        nowMs,
        projectId,
        currentInstanceId: agMain,
        started: true,
        selection: { instanceId: agMain, model: "claude-opus-5-5", autoAccount: true },
      };

      // Third-party refused on all Antigravity accounts, but Gemini still has room -> stays on Antigravity Gemini.
      const geminiFallback = autoRoute({
        ...base,
        recordedLimits: new Map([
          [agMain, [{ resetAt: meterReset, refusedAt, modelScope: "third-party" }]],
          [agSpare, [{ resetAt: spareReset, refusedAt, modelScope: "third-party" }]],
        ]),
      });
      assert.isNull(geminiFallback.move);
      assert.include(geminiFallback.selection, {
        instanceId: agMain,
        model: "gemini-4-neon",
        autoAccount: true,
      });

      // Both third-party and Gemini refused on every Antigravity account -> moves to Claude.
      const crossMove = autoRoute({
        ...base,
        recordedLimits: new Map([
          [
            agMain,
            [
              { resetAt: meterReset, refusedAt, modelScope: "third-party" },
              { resetAt: meterReset, refusedAt, modelScope: "gemini-default" },
            ],
          ],
          [
            agSpare,
            [
              { resetAt: spareReset, refusedAt, modelScope: "third-party" },
              { resetAt: spareReset, refusedAt, modelScope: "gemini-default" },
            ],
          ],
        ]),
      });
      assert.isNotNull(crossMove.move);
      assert.include(crossMove.selection, {
        instanceId: primary,
        model: "claude-opus-5-5",
        autoAccount: true,
      });
    });

    // A refusal 90 minutes before `nowMs`, so readings past the minimum hold are still in the past.
    const meterRefusedAt = "2026-11-03T10:30:00.000Z";
    const meterReadAt = (
      usage: Parameters<typeof agAccount>[1],
      readAt: string,
      extra: ReadonlyArray<NonNullable<ServerProvider["usageLimits"]>["windows"][number]> = [],
      drop: ReadonlyArray<string> = [],
    ): ServerProvider => {
      const read = agAccount(agMain, usage);
      return {
        ...read,
        usageLimits: {
          ...read.usageLimits!,
          windows: [...read.usageLimits!.windows, ...extra]
            .filter((window) => !drop.includes(window.id))
            .map((window) => ({ ...window, observedAt: window.observedAt ?? readAt })),
        },
      };
    };
    const meterContext = (account: ServerProvider) => ({
      settings: agSettings(),
      providers: [account],
      mcpSignInsNeeded: new Map(),
      nowMs,
      projectId,
      recordedLimits: new Map([
        [
          agMain,
          [
            { resetAt: meterReset, refusedAt: meterRefusedAt, modelScope: "gemini-default" },
            { resetAt: meterReset, refusedAt: meterRefusedAt, modelScope: "gemini-argon" },
            { resetAt: meterReset, refusedAt: meterRefusedAt, modelScope: "third-party" },
          ],
        ],
      ]),
    });
    const roomsFor = (account: ServerProvider) => {
      const context = meterContext(account);
      return ["gemini-4-neon", "gemini-4-argon", "claude-opus-5-5"].map((model) =>
        AccountRouting.modelWithRoom(account, { ...context, model }),
      );
    };

    it.each([
      {
        case: "a reading past the minimum hold shows room",
        usedPercent: 1,
        readAt: "2026-11-03T11:59:00.000Z",
        room: true,
      },
      {
        case: "a later reading is still used up",
        usedPercent: 100,
        readAt: "2026-11-03T11:59:00.000Z",
        room: false,
      },
      {
        // The server re-reads usage right after a refusal; Antigravity can refuse under 100%.
        case: "the reading falls inside the minimum hold",
        usedPercent: 1,
        readAt: "2026-11-03T11:20:00.000Z",
        room: false,
      },
      {
        case: "the reading predates the refusal",
        usedPercent: 1,
        readAt: "2026-11-03T10:20:00.000Z",
        room: false,
      },
    ])("frees a Gemini meter refusal only when $case", ({ usedPercent, readAt, room }) => {
      const account = meterReadAt(
        { gemini: usedPercent, argon: usedPercent, thirdParty: 100 },
        readAt,
      );
      assert.deepEqual(
        roomsFor(account),
        room ? ["gemini-4-neon", "gemini-4-argon", null] : [null, null, null],
      );
      assert.equal(
        AccountRouting.recoveryRoomAt({
          ...meterContext(account),
          selection: { instanceId: agMain, model: "gemini-4-neon" },
          stopped: { instanceId: agMain, model: "gemini-4-neon" },
        }),
        room ? nowMs : Infinity,
      );
    });

    it("keeps a meter held while any of its windows is used up or was not read again", () => {
      const weekly = {
        id: "gemini-weekly",
        kind: "weekly" as const,
        label: "Gemini weekly",
        // The parser tags each Antigravity window with its meter; an untagged weekly bar is unknown.
        scope: "gemini-default" as const,
        resetsAt: meterReset,
      };
      const readAt = "2026-11-03T11:59:00.000Z";
      const usage = { gemini: 1, argon: 1, thirdParty: 100 };
      assert.deepEqual(roomsFor(meterReadAt(usage, readAt, [{ ...weekly, usedPercent: 100 }])), [
        null,
        "gemini-4-argon",
        null,
      ]);
      assert.deepEqual(
        roomsFor(
          meterReadAt(usage, readAt, [
            { ...weekly, usedPercent: 1, observedAt: "2026-11-03T11:00:00.000Z" },
          ]),
        ),
        [null, "gemini-4-argon", null],
      );
      // No Argon bar in the reading: nothing shows its meter has room, so its refusal holds.
      assert.deepEqual(roomsFor(meterReadAt(usage, readAt, [], ["gemini-argon-5h"])), [
        "gemini-4-neon",
        null,
        null,
      ]);
    });

    it("frees no refusal from an unavailable reading or a scope without its own meter", () => {
      const account = meterReadAt(
        { gemini: 1, argon: 1, thirdParty: 1 },
        "2026-11-03T11:59:00.000Z",
      );
      assert.isFalse(
        meterReadingShowsRoom(
          {
            ...account,
            usageLimits: { ...account.usageLimits!, unavailable: { reason: "probeFailed" } },
          },
          "gemini-default",
          meterRefusedAt,
        ),
      );
      assert.isFalse(meterReadingShowsRoom(account, "opus", meterRefusedAt));
      assert.isTrue(meterReadingShowsRoom(account, "third-party", meterRefusedAt));
    });

    it("frees a meter refusal from the first reading a full hold after it, not before", () => {
      const holdEndsAt = Date.parse(meterRefusedAt) + METER_REFUSAL_MIN_HOLD_MS;
      const usage = { gemini: 1, argon: 1, thirdParty: 1 };
      const readAt = (ms: number) =>
        meterReadAt(usage, DateTime.formatIso(DateTime.makeUnsafe(ms)));
      assert.isTrue(meterReadingShowsRoom(readAt(holdEndsAt), "gemini-default", meterRefusedAt));
      assert.isFalse(
        meterReadingShowsRoom(readAt(holdEndsAt - 1), "gemini-default", meterRefusedAt),
      );
      const unread = readAt(holdEndsAt);
      const withoutReadTimes: ServerProvider = {
        ...unread,
        usageLimits: {
          ...unread.usageLimits!,
          windows: unread.usageLimits!.windows.map(
            ({ observedAt: _observedAt, ...window }) => window,
          ),
        },
      };
      assert.isFalse(meterReadingShowsRoom(withoutReadTimes, "gemini-default", meterRefusedAt));
      assert.isFalse(meterReadingShowsRoom(readAt(holdEndsAt), "gemini-default", "not a time"));
    });

    it("gates account switching on known per-model room rather than only a driver allow-list", () => {
      const customDriver = ProviderDriverKind.make("custom-quota-driver");
      const customA = ProviderInstanceId.make("custom_a");
      const customB = ProviderInstanceId.make("custom_b");
      const customModels: ServerProvider["models"] = [
        { slug: "custom-pro", name: "Custom Pro", isCustom: false, capabilities: null },
      ];
      const customAccount = (
        instanceId: ProviderInstanceId,
        usedPercent?: number,
      ): ServerProvider =>
        provider(instanceId, {
          driver: customDriver,
          models: customModels,
          ...(usedPercent === undefined
            ? {}
            : {
                usageLimits: {
                  checkedAt: "2026-11-03T11:59:00.000Z",
                  windows: [
                    {
                      id: "pro-5h",
                      kind: "session" as const,
                      label: "Pro",
                      model: "custom-pro",
                      usedPercent,
                      resetsAt: meterReset,
                    },
                  ],
                },
              }),
        });
      const customSettings = {
        ...settings([customA, customB, primary]),
        autoModeProvider: claude,
        autoModeModels: { [claude]: { model: "claude-opus-5-5" } },
        providerInstances: {
          [customA]: { driver: customDriver, enabled: true },
          [customB]: { driver: customDriver, enabled: true },
          [primary]: { driver: claude, enabled: true },
        },
      };

      // Without usage windows or refusals, an unknown driver is not switched.
      assert.deepEqual(
        accountsWithRoom({
          settings: customSettings,
          providers: [customAccount(customA), customAccount(customB)],
          recordedLimits: new Map(),
          mcpSignInsNeeded: new Map(),
          nowMs,
          projectId,
          driver: customDriver,
          model: "custom-pro",
        }),
        [],
      );

      // With live per-model usage windows, switching moves from exhausted customA to customB.
      const peerRoute = autoRoute({
        settings: customSettings,
        providers: [customAccount(customA, 100), customAccount(customB, 15), provider(primary)],
        recordedLimits: new Map(),
        mcpSignInsNeeded: new Map(),
        nowMs,
        projectId,
        currentInstanceId: customA,
        started: true,
        selection: { instanceId: customA, model: "custom-pro", autoAccount: true },
      });
      assert.isNull(peerRoute.move);
      assert.include(peerRoute.selection, {
        instanceId: customB,
        model: "custom-pro",
        autoAccount: true,
      });

      // When every account of the custom driver is out on custom-pro, moves to Claude.
      const crossRoute = autoRoute({
        settings: customSettings,
        providers: [customAccount(customA, 100), customAccount(customB, 100), provider(primary)],
        recordedLimits: new Map(),
        mcpSignInsNeeded: new Map(),
        nowMs,
        projectId,
        currentInstanceId: customA,
        started: true,
        selection: { instanceId: customA, model: "custom-pro", autoAccount: true },
      });
      assert.isNotNull(crossRoute.move);
      assert.include(crossRoute.selection, {
        instanceId: primary,
        model: "claude-opus-5-5",
        autoAccount: true,
      });
    });
  });
});

describe("usageBlock", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const codexMain = ProviderInstanceId.make("codex_main");
  const codexSpare = ProviderInstanceId.make("codex_spare");
  const resets = new Map([
    [primary, "2026-11-03T15:00:00.000Z"],
    [second, "2026-11-03T14:00:00.000Z"],
    [third, "2026-11-03T16:00:00.000Z"],
    [codexMain, "2026-11-03T18:00:00.000Z"],
    [codexSpare, "2026-11-03T17:00:00.000Z"],
  ]);
  const base = settings([primary, second, third]);
  const block = (input: {
    readonly limited: ReadonlyArray<ProviderInstanceId>;
    readonly launches?: boolean;
    readonly switching?: boolean;
    readonly delegates?: ReadonlyArray<ProviderDriverKind>;
  }) =>
    usageBlock({
      selection: input.launches === false ? null : { instanceId: third, model: "claude-opus-5-5" },
      projectId,
      delegates: input.delegates ?? [],
      providers: [
        provider(third),
        provider(second),
        provider(primary),
        provider(codexMain, { driver: codexDriver }),
        provider(codexSpare, { driver: codexDriver }),
      ],
      settings: {
        ...base,
        providerInstances: {
          ...base.providerInstances,
          [codexMain]: { driver: codexDriver },
          [codexSpare]: { driver: codexDriver },
        },
        failoverLimitedThreads: input.switching ?? true,
      },
      recordedLimits: new Map(
        input.limited.map((id) => [
          id,
          [{ resetAt: resets.get(id) ?? null, refusedAt: "2026-11-03T11:00:00Z" }],
        ]),
      ),
      nowMs,
    });

  it.each([
    {
      name: "holds a launch while every account of its provider is out, until the first has room",
      input: { limited: [primary, second, third] },
      expected: {
        driver: claude,
        until: "2026-11-03T14:00:00.000Z",
        accounts: [third, second, primary],
      },
    },
    { name: "starts while any account has room", input: { limited: [third, primary] } },
    {
      name: "with switching off, judges the task's own account alone",
      input: { limited: [third], switching: false },
      expected: { driver: claude, until: "2026-11-03T16:00:00.000Z", accounts: [third] },
    },
    {
      name: "holds a run while every account of a delegate provider is out",
      input: { limited: [codexMain, codexSpare], delegates: [codexDriver] },
      expected: {
        driver: codexDriver,
        until: "2026-11-03T17:00:00.000Z",
        accounts: [codexMain, codexSpare],
      },
    },
    {
      name: "judges a run sent to an existing thread by its delegates alone",
      input: {
        limited: [primary, second, third, codexMain],
        launches: false,
        delegates: [codexDriver],
      },
    },
    {
      name: "names the provider that has room last",
      input: { limited: [primary, second, third, codexMain, codexSpare], delegates: [codexDriver] },
      expected: {
        driver: codexDriver,
        until: "2026-11-03T17:00:00.000Z",
        accounts: [third, second, primary, codexMain, codexSpare],
      },
    },
  ])("$name", ({ input, expected }) => {
    assert.deepEqual(block(input), expected ?? null);
  });
});

it.effect("reads a held account's usage at most hourly, and frees it once the usage has room", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-03T12:00:00.000Z"));
    const lifted = yield* Ref.make(false);
    const reads = yield* Ref.make(0);
    const usage = (checkedAt: string, usedPercent: number) => ({
      checkedAt,
      windows: [
        {
          id: "five_hour",
          kind: "session" as const,
          label: "5h",
          usedPercent,
          resetsAt: "2026-11-03T20:00:00.000Z",
        },
      ],
    });
    const layer = AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderMcp.ProviderMcp)({}),
          ServerSettings.layerTest({ providerInstances: { [primary]: { driver: claude } } }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () =>
              Ref.get(lifted).pipe(
                Effect.map(
                  (done) =>
                    new Map(
                      done
                        ? []
                        : [
                            [
                              primary,
                              [
                                {
                                  refusedAt: "2026-11-03T11:00:00.000Z",
                                  resetAt: "2026-11-03T20:00:00.000Z",
                                },
                              ],
                            ],
                          ],
                    ),
                ),
              ),
            liftUsageLimitHolds: () => Ref.set(lifted, true),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(primary, { usageLimits: usage("2026-11-03T10:00:00.000Z", 40) }),
            ]),
            // A stream-only reply cannot establish which windows exist; the full read an hour later finds room.
            refreshInstance: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(reads, (value) => value + 1);
                const now = DateTime.formatIso(yield* DateTime.now);
                return [
                  provider(primary, {
                    usageLimits: {
                      ...usage(now, 30),
                      ...(count === 1 ? { streamOnly: true as const } : {}),
                    },
                  }),
                ];
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const routing = yield* AccountRouting.AccountRouting;
      const check = routing.scheduledRunBlock({
        selection: { instanceId: primary, model: "claude-opus-5-5" },
        projectId,
        delegates: [],
      });
      assert.deepEqual(yield* check, {
        driver: claude,
        until: "2026-11-03T20:00:00.000Z",
        accounts: [primary],
      });
      yield* TestClock.adjust("59 minutes");
      assert.equal((yield* check)?.until, "2026-11-03T20:00:00.000Z");
      assert.equal(yield* Ref.get(reads), 1);

      yield* TestClock.adjust("1 minute");
      assert.equal(yield* check, null);
      assert.equal(yield* Ref.get(reads), 2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  {
    name: "frees it on the first read whose app-server says usage is allowed",
    answers: [false, true],
    usedPercent: 20,
    freed: true,
  },
  {
    name: "leaves it to the hourly path while the app-server gives no answer",
    answers: [null, undefined],
    usedPercent: 20,
    freed: false,
  },
  {
    name: "believes the app-server's yes over a window it still shows at 100%",
    answers: [false, true],
    usedPercent: 100,
    freed: true,
  },
  {
    // A failed read keeps the last one, whose yes predates the refusal.
    name: "does not believe a yes read before the refusal that a streamed update carried past it",
    answers: [false, true],
    usedPercent: 20,
    freed: false,
    readBeforeRefusal: true,
  },
] as const)(
  "reads a held Codex account every ten minutes: $name",
  ({ answers, usedPercent, freed, ...row }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-03T12:00:00.000Z"));
      const codexAccount = ProviderInstanceId.make("codex_main");
      const codexDriver = ProviderDriverKind.make("codex");
      const lifted = yield* Ref.make<string | null>(null);
      const reads = yield* Ref.make(0);
      // What the app-server answers to account/rateLimits/read on each read.
      const appServerRead = (allowed: boolean | null | undefined) => ({
        rateLimits: { primary: { usedPercent, windowDurationMins: 300 } },
        ...(allowed === undefined ? {} : { ordinaryUsageAllowed: allowed }),
      });
      const codexProvider = (usageLimits?: ServerProvider["usageLimits"]) =>
        provider(codexAccount, { driver: codexDriver, ...(usageLimits ? { usageLimits } : {}) });
      const latest = yield* Ref.make(codexProvider());
      const layer = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderMcp.ProviderMcp)({}),
            ServerSettings.layerTest({
              providerInstances: { [codexAccount]: { driver: codexDriver } },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () =>
                Ref.get(lifted).pipe(
                  Effect.map(
                    (done) =>
                      new Map(
                        done !== null
                          ? []
                          : [
                              [
                                codexAccount,
                                [
                                  {
                                    refusedAt: "2026-11-03T11:55:00.000Z",
                                    resetAt: "2026-11-03T20:00:00.000Z",
                                  },
                                ],
                              ],
                            ],
                      ),
                  ),
                ),
              liftUsageLimitHolds: (_, at) => Ref.set(lifted, DateTime.formatIso(at)),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Ref.get(latest).pipe(Effect.map((entry) => [entry])),
              refreshInstance: () =>
                Effect.gen(function* () {
                  const count = yield* Ref.updateAndGet(reads, (value) => value + 1);
                  // A reading taken a minute ago, as a cached one is.
                  const readAt = DateTime.formatIso(
                    DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
                  );
                  const read = appServerRead(answers[count - 1]);
                  const limits = codexRateLimitsToLimits({
                    read,
                    checkedAt: "readBeforeRefusal" in row ? "2026-11-03T11:50:00.000Z" : readAt,
                  });
                  const next = codexProvider(
                    "readBeforeRefusal" in row
                      ? { ...limits, checkedAt: readAt, accountReadAt: limits.checkedAt }
                      : limits,
                  );
                  yield* Ref.set(latest, next);
                  return [next];
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        // Ten minutes after the refusal is the first read.
        yield* TestClock.adjust("4 minutes");
        assert.isFalse(yield* routing.releaseAllowedHolds);
        assert.equal(yield* Ref.get(reads), 0);

        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* routing.releaseAllowedHolds);
        assert.equal(yield* Ref.get(reads), 1);
        assert.isNull(yield* Ref.get(lifted));

        yield* TestClock.adjust("9 minutes");
        assert.isFalse(yield* routing.releaseAllowedHolds);
        assert.equal(yield* Ref.get(reads), 1);

        yield* TestClock.adjust("1 minute");
        assert.equal(yield* routing.releaseAllowedHolds, freed);
        assert.equal(yield* Ref.get(reads), 2);
        // The lift ends at the reading, so a refusal after it still holds.
        assert.equal(yield* Ref.get(lifted), freed ? "2026-11-03T12:14:00.000Z" : null);
        // A freed account is one routing may send work to again.
        assert.equal((yield* routing.limits()).accounts.has(codexAccount), !freed);
      }).pipe(Effect.provide(layer));
    }),
);

describe("accountsWithRoom", () => {
  const room = (
    needingSignIn: ReadonlyArray<ProviderInstanceId>,
  ): ReadonlyArray<ProviderInstanceId> =>
    accountsWithRoom({
      driver: claude,
      projectId,
      model: "claude-opus-5-5",
      providers: [provider(third), provider(second), provider(primary)],
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(needingSignIn),
      nowMs,
    }).map((account) => account.instanceId);

  it.each([
    ["keeps the saved order when every sign-in is in place", [], [primary, second, third]],
    [
      "puts accounts that must sign in again last, in their order",
      [primary, third],
      [second, primary, third],
    ],
  ] as const)("%s", (_, needingSignIn, expected) => {
    assert.deepEqual(room(needingSignIn), expected);
  });
});

describe("verified funding for automatic admission", () => {
  const antigravity = ProviderDriverKind.make("antigravity");
  const custom = ProviderDriverKind.make("custom-local-agent");
  const weeklyReset = "2026-11-06T00:00:00.000Z";

  it.effect(
    "discovers a project-only model and rechecks devReplay/showcase after a cold registry restart",
    () => {
      const id = ProviderInstanceId.make("devReplay");
      const machine = provider(id, { driver: ProviderDriverKind.make("acpRegistry"), models: [] });
      const native = (slug: string, funded: boolean) => ({
        slug,
        name: slug,
        isDefault: true,
        isCustom: false,
        capabilities: null,
        funding: funded ? ("included" as const) : ("metered" as const),
      });
      const cache = new Map<string, ServerProvider["models"]>();
      const probes: string[] = [];
      let revoked = false;
      const layer = Layer.mergeAll(
        ServerSettings.layerTest({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: { [id]: { driver: "acpRegistry", enabled: true } },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([machine]),
          refreshUsageIfStale: () => Effect.succeed([machine]),
          autoWorkspaceModels: ({ cwd, cachedOnly }) =>
            Effect.sync(() => {
              if (!cwd) return null;
              if (!cachedOnly) {
                probes.push(cwd);
                cache.set(
                  cwd,
                  cwd === "/empty"
                    ? []
                    : [
                        cwd === "/project-a"
                          ? native("showcase", !revoked)
                          : native("other", false),
                      ],
                );
              }
              return cache.get(cwd) ?? null;
            }),
        }),
      );
      return Effect.gen(function* () {
        const accounts = yield* AccountRouting.AccountRouting;
        const registered = new Set([id]);
        const request = { projectId, cwd: "/project-a", registered, seats: [] };
        const shadow = yield* accounts.quotaCandidateContext({ ...request, cachedOnly: true });
        assert.deepEqual(shadow.selections, []);
        assert.equal(shadow.fundingEvidence, "unknown");
        assert.deepEqual(probes, []);
        const first = yield* accounts.quotaCandidateContext(request);
        const selection = { instanceId: id, model: "showcase" };
        assert.deepEqual(first.selections, [selection]);
        assert.equal(first.fundingEvidence, "known");
        const empty = { ...request, cwd: "/empty" };
        const confirmed = yield* accounts.quotaCandidateContext(empty);
        assert.deepEqual(confirmed.selections, []);
        assert.equal(confirmed.fundingEvidence, "known");
        assert.equal(
          (yield* accounts.quotaCandidateContext({ ...empty, cachedOnly: true })).fundingEvidence,
          "known",
        );
        assert.deepEqual(
          (yield* accounts.quotaCandidateContext({ ...request, cwd: "/project-b" })).selections,
          [],
        );
        assert.deepEqual(
          (yield* accounts.quotaCandidateContext({ ...request, cachedOnly: true })).selections,
          [selection],
        );
        assert.deepEqual(probes, ["/project-a", "/empty", "/project-b"]);
        const recheck = verifyInitializedAutoRoute({
          ...request,
          threadId: ThreadId.make("cold-replay"),
          accounts,
          registry: { observeAutoStartAccount: () => Effect.succeed(machine) },
          decision: {
            version: 1,
            driver: machine.driver,
            entitlement: null,
            selection,
            decidedAt: machine.checkedAt,
            workClass: "interactive",
            reason: "only_available",
            alternative: null,
            resetsAt: null,
            observedAt: null,
            inventory: "unknown",
          },
        });
        cache.clear();
        assert.isNull(yield* recheck);
        revoked = true;
        assert.equal((yield* Effect.result(recheck))._tag, "Failure");
        assert.deepEqual(probes, [
          "/project-a",
          "/empty",
          "/project-b",
          "/project-a",
          "/project-a",
        ]);
        assert.deepEqual(machine.models, []);
      }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(layer))));
    },
  );

  it.effect("verifies the resolved model in the launch worktree before selecting the account", () =>
    Effect.gen(function* () {
      const routing = yield* AccountRouting.AccountRouting;
      const request = {
        projectId,
        driver: claude,
        model: auto.model,
        funding: "verified" as const,
      };
      assert.lengthOf(yield* routing.accountsWithRoom(request), 0);
      assert.lengthOf(yield* routing.accountsWithRoom({ ...request, cwd: "/root" }), 0);
      assert.deepEqual(
        (yield* routing.accountsWithRoom({ ...request, cwd: "/worktree" })).map(
          (entry) => entry.instanceId,
        ),
        [primary],
      );
    }).pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest(settings([primary])),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
              }),
              Layer.mock(ProviderMcp.ProviderMcp)({
                discover: () => Effect.succeedNone,
                listLoaded: () => Effect.succeedNone,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(primary, {
                    auth: { status: "authenticated", fundingScope: "workspace" },
                  }),
                ]),
                fundingForWorkspace: ({ cwd, provider, model }) =>
                  Effect.succeed(
                    cwd === "/worktree" && provider.instanceId === primary && model === auto.model
                      ? "included"
                      : "metered",
                  ),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  it.each([
    ...["amazonBedrock", "gcp"].map((authType) => ({
      name: `${authType} with a retained included model`,
      driver: ProviderDriverKind.make("codex"),
      authType,
      modelFunding: "included" as const,
      admits: false,
    })),
    {
      name: "Google OAuth without usage metrics",
      driver: antigravity,
      authType: "oauth-personal",
      funding: "included",
      admits: true,
    },
    {
      name: "Gemini key",
      driver: antigravity,
      authType: "gemini-api-key",
      funding: "metered",
      admits: false,
    },
    {
      name: "Agent Platform",
      driver: antigravity,
      authType: "agent-platform",
      funding: "metered",
      admits: false,
    },
    {
      name: "workspace funding without a destination check",
      driver: custom,
      funding: "included",
      workspaceScoped: true,
      admits: false,
    },
    {
      name: "verified funding in this worktree",
      driver: custom,
      funding: "unknown",
      workspaceScoped: true,
      verified: "included",
      admits: true,
    },
    {
      name: "an included destination workspace on an otherwise metered account",
      driver: custom,
      funding: "metered",
      workspaceScoped: true,
      verified: "included",
      admits: true,
    },
    {
      name: "an included model on an otherwise metered account",
      driver: custom,
      funding: "metered",
      modelFunding: "included",
      admits: true,
    },
    {
      name: "a metered workspace on an otherwise included account",
      driver: custom,
      funding: "included",
      workspaceScoped: true,
      verified: "metered",
      admits: false,
    },
    {
      name: "a retained model with unknown funding in an included workspace",
      driver: custom,
      funding: "unknown",
      workspaceScoped: true,
      verified: "included",
      modelFunding: "unknown",
      admits: false,
    },
    {
      name: "a custom adapter with an included model",
      driver: custom,
      modelFunding: "included",
      admits: true,
    },
    {
      name: "a custom adapter with OAuth and no payer declaration",
      driver: custom,
      authType: "oauth-personal",
      admits: false,
    },
    {
      name: "a known driver with an unidentified payer",
      driver: claude,
      authType: "customEndpoint",
      admits: false,
    },
    {
      name: "a metered model on an included account",
      driver: custom,
      funding: "included",
      modelFunding: "metered",
      admits: false,
    },
    {
      name: "an included account disabled in the project",
      driver: custom,
      funding: "included",
      disabled: true,
      admits: false,
    },
    {
      name: "an included account held after a refusal with no metrics",
      driver: custom,
      funding: "included",
      held: true,
      admits: false,
    },
    {
      name: "an included account whose provider refused ordinary usage without a reset",
      driver: custom,
      funding: "included",
      ordinaryUsageRefused: true,
      admits: false,
    },
  ] as const)("admits $name only with verified funding and room", (row) => {
    const account = provider(primary, {
      driver: row.driver,
      auth: {
        status: "authenticated",
        ...("authType" in row ? { type: row.authType } : {}),
        ...("workspaceScoped" in row ? { fundingScope: "workspace" as const } : {}),
        ...("funding" in row ? { funding: row.funding } : {}),
      },
      models: provider(primary).models.map((model) => ({
        ...model,
        ...("modelFunding" in row ? { funding: row.modelFunding } : {}),
      })),
      ...("ordinaryUsageRefused" in row
        ? {
            usageLimits: {
              checkedAt: provider(primary).checkedAt,
              usageAllowed: false,
              windows: [],
            },
          }
        : {}),
    });
    const context = {
      providers: [account],
      ...("verified" in row ? { workspaceFunding: new Map([[primary, row.verified]]) } : {}),
      settings: {
        ...settings([primary]),
        providerInstances: { [primary]: { driver: row.driver, enabled: true } },
        projectSettingsOverrides:
          "disabled" in row
            ? { [projectId]: { providerInstances: { [primary]: { enabled: false } } } }
            : {},
      },
      nowMs,
      recordedLimits: new Map(
        "held" in row
          ? [[primary, [{ resetAt: weeklyReset, refusedAt: "2026-11-03T11:00:00Z" }]]]
          : [],
      ),
      projectId,
      driver: row.driver,
      model: auto.model,
      mcpSignInsNeeded: signIns(),
      funding: "verified" as const,
    };
    assert.deepEqual(
      accountsWithRoom(context).map(({ instanceId }) => instanceId),
      row.admits ? [primary] : [],
    );
    if ("ordinaryUsageRefused" in row) {
      assert.deepEqual(automaticAccountEligibility(account, context), {
        kind: "usage_limited",
        model: auto.model,
        onCredits: false,
        limitedUntilMs: null,
      });
    }
  });
});

describe("prepaid Codex credits", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const paid = ProviderInstanceId.make("codex_paid");
  const spare = ProviderInstanceId.make("codex_spare");
  const model = "gpt-5.5";
  const weeklyReset = "2026-11-06T00:00:00.000Z";
  const epochSeconds = (iso: string) => Date.parse(iso) / 1000;
  // What Codex's app-server answers for an account: by default the one that was refused child
  // tasks, its weekly window used up and ordinary usage refused, with credits left.
  const codexAccount = (
    instanceId: ProviderInstanceId,
    read: {
      readonly weeklyUsed?: number;
      /** Null: the account has no credits. */
      readonly balance?: string | null;
      readonly creditLimitLeft?: number;
      readonly checkedAt?: string;
    } = {},
  ) =>
    provider(instanceId, {
      driver: codexDriver,
      auth: { status: "authenticated", type: "chatgpt", funding: "included" },
      models: [{ ...provider(primary).models[0]!, slug: model, aliases: [] }],
      usageLimits: codexRateLimitsToLimits({
        checkedAt: read.checkedAt ?? "2026-11-03T11:59:00.000Z",
        read: {
          rateLimits: {
            planType: "plus",
            primary: { usedPercent: 10, windowDurationMins: 300 },
            secondary: {
              usedPercent: read.weeklyUsed ?? 100,
              windowDurationMins: 10_080,
              resetsAt: epochSeconds(weeklyReset),
            },
            ...(read.creditLimitLeft === undefined
              ? {}
              : {
                  individualLimit: {
                    remainingPercent: read.creditLimitLeft,
                    resetsAt: epochSeconds("2026-12-01T00:00:00.000Z"),
                  },
                }),
            credits:
              read.balance === null
                ? { hasCredits: false, unlimited: false }
                : { balance: read.balance ?? "25.00", hasCredits: true, unlimited: false },
          },
          ordinaryUsageAllowed: (read.weeklyUsed ?? 100) < 100,
        },
      }),
    });
  const allowed = ThreadId.make("thread:allowed");
  const delegate = ThreadId.make("thread:allowed-delegate");
  const fork = ThreadId.make("thread:allowed-fork");
  const other = ThreadId.make("thread:other");
  const cap: CodexCreditSpending = { capCredits: 3000 };
  const scopedCap: CodexCreditSpending = { capCredits: 3000, threadIds: [allowed] };
  const instancesFor = (
    optedIn: ReadonlyArray<ProviderInstanceId>,
    allowance: CodexCreditSpending = cap,
  ) =>
    Object.fromEntries(
      [paid, spare].map((id) => [
        id,
        {
          driver: codexDriver,
          ...(optedIn.includes(id) ? { config: { spendCredits: allowance } } : {}),
        },
      ]),
    );
  const settingsFor = (
    optedIn: ReadonlyArray<ProviderInstanceId>,
    allowance: CodexCreditSpending = cap,
  ) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: instancesFor(optedIn, allowance),
    providerInstanceFailoverOrder: [paid, spare],
    failoverLimitedThreads: true,
    autoModeProvider: codexDriver,
    autoModeModels: { codex: { model } },
  });
  /** Both accounts counted from their current balance, with no thread asking. */
  const counted = {
    spent: new Map([
      [paid, 0],
      [spare, 0],
    ]),
    requesters: [],
  };
  const context = (
    providers: ReadonlyArray<ServerProvider>,
    optedIn: ReadonlyArray<ProviderInstanceId>,
    creditAccess: AccountRoutingContext["creditAccess"] = counted,
    allowance: CodexCreditSpending = cap,
  ) => ({
    projectId,
    providers,
    settings: settingsFor(optedIn, allowance),
    recordedLimits: new Map(),
    mcpSignInsNeeded: signIns(),
    nowMs,
    creditAccess,
  });

  it.each([
    { name: "refuses an account at its weekly limit without the opt-in", optedIn: [], read: {} },
    { name: "admits it once spending its credits is on", optedIn: [paid], read: {}, room: true },
    { name: "refuses it when its credits are used up", optedIn: [paid], read: { balance: "0.00" } },
    {
      name: "refuses it at its monthly credit limit",
      optedIn: [paid],
      read: { creditLimitLeft: 0 },
    },
    { name: "refuses it when it has no credits", optedIn: [paid], read: { balance: null } },
    {
      name: "refuses it once the cap is spent",
      optedIn: [paid],
      read: {},
      access: { spent: new Map([[paid, 3000]]), requesters: [] },
    },
    {
      name: "refuses it before any balance is counted against the cap",
      optedIn: [paid],
      read: {},
      access: { spent: new Map(), requesters: [] },
    },
    {
      name: "refuses it to a thread outside the allowed ones",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      access: { ...counted, requesters: [other] },
    },
    {
      name: "refuses it to work no thread asked for when the allowance names threads",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
    },
    {
      name: "admits a delegate of an allowed thread",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      access: { ...counted, requesters: [delegate, allowed] },
      room: true,
    },
  ] as const)("$name", ({ optedIn, read, room, ...credits }) => {
    const input = {
      ...context(
        [codexAccount(paid, read)],
        optedIn,
        "access" in credits ? credits.access : counted,
        "allowance" in credits ? credits.allowance : cap,
      ),
      driver: codexDriver,
      model,
    };
    assert.deepEqual(
      accountsWithRoom({ ...input, funding: "verified" }).map(({ instanceId, onCredits }) => ({
        instanceId,
        onCredits,
      })),
      room === true ? [{ instanceId: paid, onCredits: true }] : [],
    );
  });

  it.each([
    { name: "spending once plan usage is used up", optedIn: [paid], read: {}, use: "spending" },
    {
      name: "standby while the plan has room",
      optedIn: [paid],
      read: { weeklyUsed: 30 },
      use: "standby",
    },
    { name: "not_enabled without the opt-in", optedIn: [], read: {}, use: "not_enabled" },
    {
      name: "out_of_scope for a thread the allowance leaves out",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      access: { ...counted, requesters: [other] },
      use: "out_of_scope",
    },
    {
      name: "cap_reached once the cap is spent",
      optedIn: [paid],
      read: {},
      access: { spent: new Map([[paid, 3000]]), requesters: [] },
      use: "cap_reached",
    },
    {
      name: "used_up with no balance left",
      optedIn: [paid],
      read: { balance: "0" },
      use: "used_up",
    },
    {
      name: "used_up at the monthly credit limit",
      optedIn: [],
      read: { creditLimitLeft: 0 },
      use: "used_up",
    },
    { name: "null without credits", optedIn: [paid], read: { balance: null }, use: null },
  ] as const)("credit use is $name", ({ optedIn, read, use, ...credits }) => {
    assert.equal(
      AccountRouting.creditUse(codexAccount(paid, read), {
        settings: settingsFor(optedIn, "allowance" in credits ? credits.allowance : cap),
        recordedLimits: new Map(),
        nowMs,
        creditAccess: "access" in credits ? credits.access : counted,
      }),
      use,
    );
  });

  it("leaves Claude's extra usage out", () => {
    const extraUsage = provider(primary, {
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 }],
        credits: { balance: "453.69", currency: "USD", unlimited: false },
      },
    });
    assert.isNull(
      AccountRouting.creditUse(extraUsage, {
        settings: settings([primary]),
        recordedLimits: new Map(),
        nowMs,
      }),
    );
  });

  it("sends new work to an account with plan usage left before one on credits", () => {
    const input = context([codexAccount(paid), codexAccount(spare, { weeklyUsed: 30 })], [paid]);
    const named = { instanceId: paid, model };
    assert.deepEqual(
      {
        room: accountsWithRoom({ ...input, driver: codexDriver, model }).map(
          (account) => account.instanceId,
        ),
        named: failoverLimitedLaunch({ ...input, selection: named }),
        thread: routeAutoAccount({
          ...input,
          selection: { ...named, autoAccount: true },
          currentInstanceId: paid,
          started: true,
        }).instanceId,
      },
      {
        room: [spare, paid],
        named: { selection: { ...named, instanceId: spare }, failover: { reason: "usageLimit" } },
        thread: spare,
      },
    );
  });

  it("keeps work with plan usage left off credits for an MCP sign-in", () => {
    const input = {
      ...context([codexAccount(spare, { weeklyUsed: 30 }), codexAccount(paid)], [paid]),
      mcpSignInsNeeded: signIns([spare]),
    };
    const named = { instanceId: spare, model };
    assert.deepEqual(failoverLimitedLaunch({ ...input, selection: named }), {
      selection: named,
      failover: null,
    });
  });

  describe("a started Auto thread leaving its provider", () => {
    const claudeThread: ModelSelection = {
      instanceId: primary,
      model: "claude-opus-5-5",
      autoAccount: true,
    };
    const crossing = (
      providers: ReadonlyArray<ServerProvider>,
      optedIn: ReadonlyArray<ProviderInstanceId>,
    ) => {
      const base = context([provider(primary), ...providers], optedIn);
      return autoRoute({
        ...base,
        selection: claudeThread,
        currentInstanceId: primary,
        started: true,
        settings: {
          ...base.settings,
          providerInstances: { ...base.settings.providerInstances, [primary]: { driver: claude } },
          providerInstanceFailoverOrder: [primary, paid, spare],
          autoModeProvider: claude,
          autoModeModels: {
            [claude]: { model: "claude-opus-5-5" },
            [ProviderDriverKind.make("codex")]: { model },
          },
        },
        recordedLimits: new Map([
          [primary, [{ resetAt: "2026-11-03T20:00:00.000Z", refusedAt: "2026-11-03T11:00:00Z" }]],
        ]),
      });
    };

    it("spends prepaid credits on the other provider only where the user allowed it", () => {
      assert.deepEqual(
        [
          crossing([codexAccount(paid)], [paid]).selection.instanceId,
          crossing([codexAccount(paid)], []).selection.instanceId,
        ],
        [paid, primary],
      );
    });

    it("prefers an account with plan usage left over one on credits", () => {
      assert.equal(
        crossing([codexAccount(paid), codexAccount(spare, { weeklyUsed: 30 })], [paid]).selection
          .instanceId,
        spare,
      );
    });
  });

  describe("plan usage on any provider before prepaid credits", () => {
    const muse = ProviderDriverKind.make("muse");
    const museMain = ProviderInstanceId.make("muse_main");
    const codexThread: ModelSelection = { instanceId: paid, model, autoAccount: true };
    const claudeThread: ModelSelection = {
      instanceId: primary,
      model: "claude-opus-5-5",
      autoAccount: true,
    };
    /** A Codex account on the credits the user allowed, after it a Claude one, then a Muse one. */
    const planFirst = (options: { readonly claudeOut?: boolean; readonly muse?: boolean } = {}) => {
      const museAccount = provider(museMain, {
        driver: muse,
        models: [{ ...provider(primary).models[0]!, slug: "muse-main", aliases: [] }],
      });
      const base = context(
        [codexAccount(paid), provider(primary), ...(options.muse === true ? [museAccount] : [])],
        [paid],
      );
      return {
        ...base,
        settings: {
          ...base.settings,
          providerInstances: {
            ...base.settings.providerInstances,
            [primary]: { driver: claude },
            [museMain]: { driver: muse, enabled: true },
          },
          providerInstanceFailoverOrder: [paid, primary, museMain],
          autoModeModels: {
            [codexDriver]: { model },
            [claude]: { model: "claude-opus-5-5" },
            [muse]: { model: "muse-main" },
          },
        },
        recordedLimits: new Map(
          options.claudeOut === true
            ? [[primary, [{ resetAt: "2026-11-03T20:00:00Z", refusedAt: "2026-11-03T11:00:00Z" }]]]
            : [],
        ),
      };
    };
    const started = (selection: ModelSelection) => ({
      selection,
      currentInstanceId: selection.instanceId,
      started: true,
    });

    it("moves a started Auto thread off its credits to another provider's plan and says why", () => {
      const input = { ...planFirst(), ...started(codexThread) };
      const routed = autoRoute(input);
      assert.deepEqual(
        { selection: routed.selection, move: routed.move },
        {
          selection: claudeThread,
          move: {
            from: paid,
            until: weeklyReset,
            notice:
              "Every Codex account is out of plan usage until 2026-11-06 00:00 UTC. Continued on Claude account claude_primary (claude-opus-5-5).",
          },
        },
      );
      for (const resetAt of ["2026-11-03T20:00:00.000Z", "2026-11-07T12:00:00.000Z"]) {
        const refused = autoRoute({
          ...input,
          recordedLimits: new Map([[paid, [{ resetAt, refusedAt: "2026-11-03T11:00:00Z" }]]]),
        });
        assert.equal(refused.move?.until, resetAt > weeklyReset ? resetAt : weeklyReset);
      }
    });

    it.each([
      [
        "a named launch",
        { instanceId: paid, model },
        { instanceId: primary, model: claudeThread.model },
      ],
      ["an Auto launch", codexThread, claudeThread],
    ] as const)("fails %s over from credits to another provider's plan", (_, selection, to) => {
      assert.deepEqual(failoverLimitedLaunch({ ...planFirst(), selection }), {
        selection: to,
        failover: { reason: "usageLimit", crossProviderFrom: paid },
      });
    });

    it("keeps a thread and a launch on their credits when no other provider has plan usage", () => {
      const input = planFirst({ claudeOut: true });
      const routed = autoRoute({ ...input, ...started(codexThread) });
      assert.deepEqual(
        {
          thread: routed.selection.instanceId,
          move: routed.move,
          launch: failoverLimitedLaunch({ ...input, selection: codexThread }).selection.instanceId,
        },
        { thread: paid, move: null, launch: paid },
      );
    });

    it("takes a later provider's plan usage over an earlier provider's credits", () => {
      const input = planFirst({ claudeOut: true, muse: true });
      assert.deepEqual(autoRoute({ ...input, ...started(claudeThread) }).selection, {
        instanceId: museMain,
        model: "muse-main",
        autoAccount: true,
      });
    });
  });

  const shell = (lineage: {
    readonly parentThreadId: ThreadId | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
  }) => ({ lineage: { ...lineage, rootThreadId: allowed } }) as never;
  const shells = new Map([
    [allowed, shell({ parentThreadId: null, relationshipToParent: null })],
    [delegate, shell({ parentThreadId: allowed, relationshipToParent: "subagent" })],
    [fork, shell({ parentThreadId: allowed, relationshipToParent: "fork" })],
    [other, shell({ parentThreadId: null, relationshipToParent: null })],
  ]);
  /** The routing layer over one account whose balance reading the test moves. */
  const routingLayer = (input: {
    readonly optedIn: ReadonlyArray<ProviderInstanceId>;
    readonly reading: Ref.Ref<ServerProvider>;
    readonly allowance?: CodexCreditSpending;
    readonly held?: Ref.Ref<boolean>;
    readonly database?: Layer.Layer<SqlClient.SqlClient>;
    /** What a full read of the account finds, and how many were made. */
    readonly fresh?: {
      readonly reading: ServerProvider;
      readonly reads: Ref.Ref<number>;
      readonly wait?: Effect.Effect<void>;
    };
    /** The runs underway, and how many times they were looked up. */
    readonly underway?: {
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly reads: Ref.Ref<number>;
    };
  }) =>
    AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          ServerSettings.layerTest({
            providerInstances: instancesFor(input.optedIn, input.allowance),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () =>
              (input.held === undefined ? Effect.succeed(false) : Ref.get(input.held)).pipe(
                Effect.map(
                  (refused) =>
                    new Map(
                      refused
                        ? [[paid, [{ refusedAt: "2026-11-03T11:00:00.000Z", resetAt: null }]]]
                        : [],
                    ),
                ),
              ),
            liftUsageLimitHolds: () =>
              input.held === undefined ? Effect.void : Ref.set(input.held, false),
            getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            getRunsUnderwayOn: (instanceIds) =>
              input.underway === undefined
                ? Effect.succeed([])
                : Ref.update(input.underway.reads, (reads) => reads + 1).pipe(
                    Effect.as(
                      input.underway.runs.filter((run) =>
                        instanceIds.includes(run.providerInstanceId),
                      ),
                    ),
                  ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            autoWorkspaceModels: ({ provider }) => Effect.succeed(provider.models),
            getProviders: Ref.get(input.reading).pipe(Effect.map((reading) => [reading])),
            refreshInstance: () =>
              input.fresh === undefined
                ? Effect.die("No full read was expected.")
                : Ref.update(input.fresh.reads, (reads) => reads + 1).pipe(
                    Effect.andThen(input.fresh.wait ?? Effect.void),
                    Effect.andThen(Ref.set(input.reading, input.fresh.reading)),
                    Effect.as([input.fresh.reading]),
                  ),
            streamChanges: Stream.empty,
          }),
          input.database ?? SqlitePersistence.layerMemory,
        ),
      ),
    );
  const launchOnPaid = (requesterThreadId?: ThreadId) =>
    AccountRouting.AccountRouting.use((routing) =>
      routing.launchLimit({
        projectId,
        selection: { instanceId: paid, model },
        ...(requesterThreadId === undefined ? {} : { requesterThreadId }),
      }),
    );

  it.effect.each([
    {
      name: "refused until its weekly reset without the opt-in",
      optedIn: [],
      read: {},
      expected: { limitedUntil: weeklyReset, credits: "not_enabled" },
    },
    {
      name: "admitted on its prepaid credits with the opt-in",
      optedIn: [paid],
      read: {},
      expected: { credits: "spending" },
    },
    {
      name: "refused to a thread the allowance leaves out",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      requester: other,
      expected: { limitedUntil: weeklyReset, credits: "out_of_scope" },
    },
    {
      name: "admitted to a delegate of an allowed thread",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      requester: delegate,
      expected: { credits: "spending" },
    },
    {
      name: "admitted with plan usage left",
      optedIn: [],
      read: { weeklyUsed: 30, balance: null },
      expected: {},
    },
  ] as const)(
    "a release reports what admission does next: $name",
    ({ optedIn, read, expected, ...credits }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const requesterThreadId = "requester" in credits ? credits.requester : undefined;
        const layer = routingLayer({
          optedIn,
          reading: yield* Ref.make(codexAccount(paid, read)),
          held: yield* Ref.make(true),
          ...("allowance" in credits ? { allowance: credits.allowance } : {}),
        });
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const report = yield* routing.retryAccount(paid, { requesterThreadId });
          const refusal = yield* launchOnPaid(requesterThreadId);
          assert.deepEqual(report, expected);
          assert.equal(refusal?.limitedUntil, report.limitedUntil);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("previews cached credit declines without changing the live spending ledger", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid));
      const layer = routingLayer({
        optedIn: [paid],
        reading,
        allowance: { capCredits: 5 },
      });
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        const sql = yield* SqlClient.SqlClient;
        const ledger = sql`SELECT last_balance, spent_credits FROM prepaid_credit_spend WHERE instance_id = ${paid}`;
        const request = {
          projectId,
          cwd: null,
          registered: new Set([paid]),
          seats: [],
          cachedOnly: true,
        };
        const original = yield* ledger;
        assert.deepEqual(original, [{ last_balance: 25, spent_credits: 0 }]);
        for (const [balance, expected] of [
          ["22", 3],
          ["19", 6],
          [null, undefined],
        ] as const) {
          const provider = codexAccount(paid, { balance });
          yield* Ref.set(reading, provider);
          const preview = yield* routing.quotaCandidateContext(request);
          assert.equal(preview.creditAccess?.spent.get(paid), expected);
          if (expected !== undefined)
            assert.equal(
              AccountRouting.creditUse(provider, preview),
              expected < 5 ? "spending" : "cap_reached",
            );
          assert.deepEqual(yield* ledger, original);
        }
        yield* Ref.set(
          reading,
          codexAccount(paid, { balance: "24", checkedAt: "2026-11-03T11:50:00Z" }),
        );
        assert.isFalse(
          (yield* routing.quotaCandidateContext(request)).creditAccess!.spent.has(paid),
        );
        const replacement = codexAccount(paid, { balance: "22" });
        yield* Ref.set(reading, {
          ...replacement,
          usageLimits: { ...replacement.usageLimits!, accountKey: "different-login" },
        });
        assert.isFalse(
          (yield* routing.quotaCandidateContext(request)).creditAccess!.spent.has(paid),
        );
        yield* Ref.set(reading, codexAccount(paid, { balance: "22" }));
        yield* routing.quotaCandidateContext({ ...request, refreshWorkspaceInstanceId: paid });
        assert.deepEqual(yield* ledger, [{ last_balance: 22, spent_credits: 3 }]);
        yield* sql`DELETE FROM prepaid_credit_spend WHERE instance_id = ${paid}`;
        assert.isFalse(
          (yield* routing.quotaCandidateContext(request)).creditAccess!.spent.has(paid),
        );
        assert.deepEqual(yield* ledger, []);
      }).pipe(Effect.provide(Layer.merge(SqlitePersistence.layerMemory, layer)));
    }),
  );

  it.effect("stops admitting once the balance has fallen by the cap, counting no top-up", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid));
      yield* Effect.gen(function* () {
        // 25 to 22 spends 3; the top-up to 40 spends nothing; 40 to 38 spends the last 2.
        const launches = yield* Effect.forEach(["25.00", "22.00", "40.00", "38.00"], (balance) =>
          Ref.set(reading, codexAccount(paid, { balance })).pipe(
            Effect.andThen(launchOnPaid()),
            Effect.map((limit) => limit?.credits ?? "admitted"),
          ),
        );
        const grant = (yield* AccountRouting.AccountRouting.use((routing) =>
          routing.limits(),
        )).grants.get(paid);
        assert.deepEqual(
          { launches, grant },
          {
            launches: ["admitted", "admitted", "admitted", "cap_reached"],
            grant: { capCredits: 5, spentCredits: 5, remainingCredits: 0 },
          },
        );
      }).pipe(
        Effect.provide(routingLayer({ optedIn: [paid], reading, allowance: { capCredits: 5 } })),
      );
    }),
  );

  it.effect("keeps counting against the cap across a restart", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-credit-spend-"));
    const database = () =>
      SqlitePersistence.layerFromPath(NodePath.join(tempDir, "state.sqlite")).pipe(
        Layer.provide(NodeServices.layer),
      );
    return Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid, { balance: "9880" }));
      const boot = () =>
        routingLayer({ optedIn: [paid], reading, database: Layer.orDie(database()) });
      yield* launchOnPaid().pipe(Effect.provide(boot()));
      yield* Ref.set(reading, codexAccount(paid, { balance: "9500" }));
      yield* launchOnPaid().pipe(Effect.provide(boot()));
      const grant = yield* AccountRouting.AccountRouting.use((routing) => routing.limits()).pipe(
        Effect.map((limits) => limits.grants.get(paid)),
        Effect.provide(boot()),
      );
      assert.deepEqual(grant, { capCredits: 3000, spentCredits: 380, remainingCredits: 2620 });
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  });

  it.effect.each([
    { name: "spends for a delegate of an allowed thread", threadId: delegate, refused: undefined },
    { name: "refuses a fork of an allowed thread", threadId: fork, refused: "out_of_scope" },
  ] as const)("a turn on credits $name", ({ threadId, refused }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const refusal = yield* AccountRouting.AccountRouting.use((routing) =>
        routing.creditRefusal({ threadId, instanceId: paid, model }),
      ).pipe(
        Effect.provide(
          routingLayer({
            optedIn: [paid],
            reading: yield* Ref.make(codexAccount(paid)),
            allowance: scopedCap,
          }),
        ),
      );
      assert.equal(refusal?.credits, refused);
    }),
  );

  it.effect.each([
    {
      name: "reads an account again when its reading is older than two minutes",
      checkedAt: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "reads the plan when a stream advanced only the balance",
      checkedAt: "2026-11-03T11:59:00.000Z",
      planRead: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "reads the balance when only another window was reported",
      checkedAt: "2026-11-03T11:59:00.000Z",
      balanceRead: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "refreshes a retained applicable window even if the account read is recent",
      checkedAt: "2026-11-03T11:59:00.000Z",
      allowanceRead: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "cannot spend against old evidence when refresh returns the same reading",
      checkedAt: "2026-11-03T11:00:00.000Z",
      refreshUnavailable: true,
      expected: { credits: "unverified", reads: 1 },
    },
    ...["apiKey", "amazonBedrock", "chatgpt"].map((authType) => ({
      name: `leaves a pinned metered ${authType} account to its payer despite stale subscription telemetry`,
      checkedAt: "2026-11-03T11:00:00.000Z",
      meteredAuth: authType,
      refreshUnavailable: true,
      expected: { credits: undefined, reads: 0 },
    })),
    {
      name: "judges a recent reading as it stands",
      checkedAt: "2026-11-03T11:59:00.000Z",
      expected: { credits: undefined, reads: 0 },
    },
  ] as const)("a turn that could spend credits $name", (row) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reads = yield* Ref.make(0);
      const { checkedAt, expected } = row;
      const before = codexAccount(paid, { weeklyUsed: 30, checkedAt });
      const mixed = {
        ...before,
        ...("meteredAuth" in row
          ? {
              auth: {
                status: "authenticated" as const,
                funding: "metered" as const,
                type: row.meteredAuth,
              },
            }
          : {}),
        usageLimits: {
          ...before.usageLimits!,
          ...("planRead" in row
            ? { accountReadAt: row.planRead, creditsObservedAt: checkedAt }
            : {}),
          ...("balanceRead" in row ? { creditsObservedAt: row.balanceRead } : {}),
          ...("allowanceRead" in row
            ? {
                windows: before.usageLimits!.windows.map((window) =>
                  window.kind === "weekly" ? { ...window, observedAt: row.allowanceRead } : window,
                ),
              }
            : {}),
        },
      };
      const layer = routingLayer({
        optedIn: [],
        reading: yield* Ref.make<ServerProvider>(mixed),
        fresh: { reading: "refreshUnavailable" in row ? mixed : codexAccount(paid), reads },
      });
      const refusal = yield* AccountRouting.AccountRouting.use((routing) =>
        routing.creditRefusal({ threadId: allowed, instanceId: paid, model }),
      ).pipe(Effect.provide(layer));
      assert.deepEqual({ credits: refusal?.credits, reads: yield* Ref.get(reads) }, expected);
    }),
  );

  it.effect("admits a plan with room as soon as its full read completes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const started = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const reads = yield* Ref.make(0);
      const layer = routingLayer({
        optedIn: [],
        reading: yield* Ref.make(codexAccount(paid, { checkedAt: "2026-11-03T11:00:00.000Z" })),
        fresh: {
          reads,
          wait: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finished))),
          reading: codexAccount(paid, { weeklyUsed: 30, checkedAt: "2026-11-03T12:00:00.001Z" }),
        },
      });
      const admission = yield* AccountRouting.AccountRouting.use((routing) =>
        routing.creditRefusal({ threadId: allowed, instanceId: paid, model }),
      ).pipe(Effect.provide(layer), Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(1);
      yield* Deferred.succeed(finished, undefined);
      assert.isNull(yield* Fiber.join(admission));
      assert.equal(yield* Ref.get(reads), 1);
    }),
  );

  const runUnderway = (threadId: ThreadId, instanceId: ProviderInstanceId): OrchestrationV2Run => ({
    id: RunId.make(`run:${threadId}`),
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${threadId}`),
    rootNodeId: NodeId.make(`node:${threadId}`),
    activeAttemptId: null,
    status: "running",
    requestedAt: DateTime.makeUnsafe(nowMs),
    startedAt: DateTime.makeUnsafe(nowMs),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });

  it.effect.each([
    {
      name: "stops a turn once its spending reaches the cap",
      optedIn: [paid],
      allowance: { capCredits: 5 },
      readings: [{ balance: "25.00" }, { balance: "20.00" }],
      expected: { stopped: ["cap_reached"], reads: 1 },
    },
    {
      name: "keeps a turn whose spending is within the cap",
      optedIn: [paid],
      allowance: { capCredits: 5 },
      readings: [{ balance: "25.00" }, { balance: "22.00" }],
      expected: { stopped: [], reads: 1 },
    },
    {
      name: "stops a turn whose plan ran out while spending credits is off",
      optedIn: [],
      readings: [{ weeklyUsed: 30 }, {}],
      expected: { stopped: ["not_enabled"], reads: 1 },
    },
    {
      name: "stops a turn of a thread the allowance leaves out",
      optedIn: [paid],
      allowance: scopedCap,
      threadId: other,
      readings: [{}, { balance: "24.00" }],
      expected: { stopped: ["out_of_scope"], reads: 1 },
    },
    {
      name: "looks up no runs while the plan has room",
      optedIn: [],
      readings: [{ weeklyUsed: 30 }, { weeklyUsed: 40 }],
      expected: { stopped: [], reads: 0 },
    },
  ] as const)("a turn underway on credits: $name", ({ optedIn, readings, expected, ...input }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid, readings[0]));
      const reads = yield* Ref.make(0);
      const layer = routingLayer({
        optedIn,
        reading,
        ...("allowance" in input ? { allowance: input.allowance } : {}),
        underway: {
          runs: [
            runUnderway("threadId" in input ? input.threadId : allowed, paid),
            runUnderway(delegate, spare),
          ],
          reads,
        },
      });
      const overruns = yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        yield* Ref.set(reading, codexAccount(paid, readings[1]));
        return yield* routing.creditOverruns;
      }).pipe(Effect.provide(layer));
      const actual: { readonly stopped: ReadonlyArray<string>; readonly reads: number } = {
        stopped: overruns.map((overrun) => overrun.refusal.credits),
        reads: yield* Ref.get(reads),
      };
      assert.deepEqual(actual, expected);
    }),
  );
});

describe("MCP sign-ins in the layer", () => {
  const needsSignIn: ProviderMcpServer = {
    name: THREADPAGE,
    status: "needsAuth",
    origin: "config",
    canSignIn: true,
    canSignOut: false,
    removable: false,
  };
  const makeHarness = (
    options: {
      readonly order?: ReadonlyArray<ProviderInstanceId>;
      /** Nothing is loaded until a discovery lists it, as on a machine no client polls. */
      readonly cold?: boolean;
      readonly billingPriority?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const reads = yield* Ref.make<ReadonlyArray<string>>([]);
      const listed = yield* Ref.make<ReadonlySet<ProviderInstanceId>>(new Set());
      const read = (kind: string, instanceId: ProviderInstanceId) =>
        Ref.update(reads, (done) => [...done, `${kind}:${instanceId}`]);
      const servers = (instanceId: ProviderInstanceId): ReadonlyArray<ProviderMcpServer> =>
        instanceId === third ? [needsSignIn] : [];
      const layer = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderMcp.ProviderMcp)({
              discover: (instanceId) =>
                read("discover", instanceId).pipe(
                  Effect.andThen(Ref.update(listed, (done) => new Set([...done, instanceId]))),
                  Effect.as(Option.some(servers(instanceId))),
                ),
              listLoaded: (instanceId) =>
                read("loaded", instanceId).pipe(
                  Effect.andThen(Ref.get(listed)),
                  Effect.map((done) =>
                    options.cold === true && !done.has(instanceId)
                      ? Option.none()
                      : Option.some(servers(instanceId)),
                  ),
                ),
            }),
            ServerSettings.layerTest({
              ...settings(options.order ?? [primary, second, third]),
              failoverLimitedThreads: !options.billingPriority,
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider(
                  primary,
                  options.billingPriority
                    ? {
                        billingKind: "payPerUse",
                        payPerUse: {
                          linkedPlanInstanceId: ProviderInstanceId.make("claude_plan"),
                          grantUsd: 50,
                          meteringStartedAt: "2026-09-01T00:00:00.000Z",
                          unpricedUsage: false,
                          cycleStart: "2026-09-01T00:00:00.000Z",
                          cycleEnd: "2026-12-01T00:00:00.000Z",
                          estimatedRemainingUsd: 48,
                          balanceState: "available",
                          checkedAt: "2026-11-03T11:59:00.000Z",
                          spendUsd: 0,
                          spendSource: "metered",
                        },
                      }
                    : {},
                ),
                provider(second),
                provider(third),
              ]),
            }),
          ),
        ),
      );
      return { reads, layer };
    });
  const harness = makeHarness();

  it.effect.each([false, true])(
    "routes from loaded MCP lists with billing priority %s",
    (billingPriority) =>
      Effect.gen(function* () {
        const { reads, layer } = yield* makeHarness({ billingPriority });
        const routed = yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          return yield* routing.route({
            selection: auto,
            projectId,
            currentInstanceId: third,
            started: true,
          });
        }).pipe(Effect.provide(layer));
        assert.equal(routed.selection.instanceId, billingPriority ? second : primary);
        assert.deepEqual(
          (yield* Ref.get(reads)).filter((read) => !read.startsWith("loaded:")),
          [],
        );
      }),
  );

  it.effect("lists the servers of a launch's accounts, and says it moved for a sign-in", () =>
    Effect.gen(function* () {
      const { reads, layer } = yield* harness;
      const launched = yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        return yield* routing.failoverLaunch({
          selection: { instanceId: third, model: "claude-opus-5-5" },
          projectId,
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(launched, {
        selection: { instanceId: primary, model: "claude-opus-5-5" },
        failover: { reason: "mcpSignIn", mcpServers: [THREADPAGE] },
      });
      assert.deepEqual(
        (yield* Ref.get(reads)).filter((read) => !read.startsWith("discover:")),
        [],
      );
    }),
  );
  it.effect(
    "an Auto launch lists its provider's servers, so its first turn passes a sign-in by",
    () =>
      Effect.gen(function* () {
        // The account that must sign in again is first in the order, and nothing is loaded yet.
        const { reads, layer } = yield* makeHarness({
          order: [third, primary, second],
          cold: true,
        });
        const { launched, routed } = yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const launched = yield* routing.failoverLaunch({ selection: auto, projectId });
          const routed = yield* routing.route({
            selection: auto,
            projectId,
            currentInstanceId: null,
            started: false,
          });
          return { launched, routed };
        }).pipe(Effect.provide(layer));
        assert.deepEqual(launched, { selection: auto, failover: null });
        assert.equal(routed.selection.instanceId, primary);
        assert.includeMembers([...(yield* Ref.get(reads))], [`discover:${third}`]);
      }),
  );

  it.effect("says which servers each account with room must sign in to", () =>
    Effect.gen(function* () {
      const { layer } = yield* harness;
      const accounts = yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        return yield* routing.accountsWithRoom({
          driver: claude,
          projectId,
          model: "claude-opus-5-5",
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        accounts.map((account) => [account.instanceId, account.mcpSignInsNeeded]),
        [
          [primary, []],
          [second, []],
          [third, [THREADPAGE]],
        ],
      );
    }),
  );

  it.effect(
    "skips an account whose usage_limit refusal was recorded silently in SQLite without a visible error item",
    () =>
      Effect.gen(function* () {
        const dbLayer = ProjectionStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const routingLayer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              dbLayer,
              ServerSettings.layerTest(settings([primary, second, third])),
              Layer.mock(ProviderMcp.ProviderMcp)({
                discover: () => Effect.succeedSome([]),
                listLoaded: () => Effect.succeedSome([]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(primary),
                  provider(second),
                  provider(third),
                ]),
              }),
            ),
          ),
        );
        const fullLayer = Layer.mergeAll(dbLayer, routingLayer);
        const result = yield* Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const routing = yield* AccountRouting.AccountRouting;
          const refusedAt = yield* DateTime.now;
          yield* store.recordUsageLimitRefusal({
            providerInstanceId: primary,
            refusedAt,
            resetAt: DateTime.formatIso(DateTime.add(refusedAt, { hours: 2 })),
            code: "usage_limit_reached",
          });
          const withRoom = yield* routing.accountsWithRoom({
            driver: claude,
            projectId,
            model: "claude-opus-5-5",
          });
          const routed = yield* routing.route({
            selection: auto,
            projectId,
            currentInstanceId: null,
            started: false,
          });
          return {
            withRoom: withRoom.map((candidate) => candidate.instanceId),
            routed: routed.selection.instanceId,
          };
        }).pipe(Effect.provide(fullLayer));

        assert.deepEqual(result.withRoom, [second, third]);
        assert.equal(result.routed, second);
      }),
  );
});

describe("soft-drain avoidance and headroom spreading", () => {
  const sessionResetsAt = "2026-11-03T16:00:00.000Z";
  const weeklyResetsAt = "2026-11-08T00:00:00.000Z";

  const withUsage = (
    instanceId: ProviderInstanceId,
    windows: ReadonlyArray<{
      readonly id: string;
      readonly kind: "session" | "weekly";
      readonly usedPercent: number;
      readonly resetsAt?: string;
    }>,
    overrides: Partial<ServerProvider> = {},
  ) =>
    provider(instanceId, {
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: windows.map((window) => ({
          id: window.id,
          kind: window.kind,
          label: window.id,
          usedPercent: window.usedPercent,
          resetsAt:
            window.resetsAt ?? (window.kind === "weekly" ? weeklyResetsAt : sessionResetsAt),
        })),
      },
      ...overrides,
    });

  const session = (usedPercent: number, resetsAt = sessionResetsAt) => ({
    id: "5h",
    kind: "session" as const,
    usedPercent,
    resetsAt,
  });

  const weekly = (usedPercent: number, resetsAt = weeklyResetsAt, id = "seven_day") => ({
    id,
    kind: "weekly" as const,
    usedPercent,
    resetsAt,
  });

  it("avoids soft-draining accounts on new threads even when earlier in saved failover order", () => {
    const providers = [
      withUsage(primary, [session(90), weekly(30)]),
      withUsage(second, [session(20), weekly(93)]),
      withUsage(third, [session(55), weekly(40)]),
    ];
    const base = {
      projectId,
      providers,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({ ...base, driver: claude, model: "claude-opus-5-5" }).map(
        (account) => account.instanceId,
      ),
      [third, primary, second],
    );
    assert.equal(
      routeAutoAccount({
        ...base,
        selection: auto,
        currentInstanceId: null,
        started: false,
      }).instanceId,
      third,
    );
  });

  it("applies model-scoped soft-drain only to the affected model", () => {
    const models = [
      ...provider(primary).models,
      {
        slug: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        isCustom: false,
        capabilities: null,
      },
    ];
    const providers = [
      withUsage(primary, [session(25), weekly(94, weeklyResetsAt, "seven_day_opus")], { models }),
      withUsage(second, [session(45), weekly(45)], { models }),
    ];
    const base = {
      projectId,
      driver: claude,
      providers,
      settings: settings([primary, second]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({ ...base, model: "claude-opus-5-5" }).map((account) => account.instanceId),
      [second, primary],
    );
    assert.deepEqual(
      accountsWithRoom({ ...base, model: "claude-sonnet-5-5" }).map(
        (account) => account.instanceId,
      ),
      [primary, second],
    );
  });

  it("spreads new threads across healthy accounts by remaining headroom, breaking ties by reset then saved order", () => {
    const spreadProviders = [
      withUsage(primary, [session(70), weekly(30)]),
      withUsage(second, [session(40), weekly(35)]),
      withUsage(third, [session(15), weekly(20)]),
    ];
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: spreadProviders,
      }).map((account) => account.instanceId),
      [third, second, primary],
    );
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: spreadProviders,
        selection: auto,
        currentInstanceId: null,
        started: false,
      }).instanceId,
      third,
    );

    // Tied headroom breaks by soonest weekly reset (compareAccountsByHeadroom semantics).
    const resetTieProviders = [
      withUsage(primary, [weekly(40, "2026-11-09T00:00:00.000Z")]),
      withUsage(second, [weekly(40, "2026-11-05T00:00:00.000Z")]),
      withUsage(third, [weekly(40, "2026-11-07T00:00:00.000Z")]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: resetTieProviders,
      }).map((account) => account.instanceId),
      [second, third, primary],
    );

    // Full ties (equal headroom & reset, or missing usage windows) preserve saved failover order.
    const fullTieProviders = [
      withUsage(third, [weekly(40, weeklyResetsAt)]),
      withUsage(second, [weekly(40, weeklyResetsAt)]),
      withUsage(primary, [weekly(40, weeklyResetsAt)]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: fullTieProviders,
      }).map((account) => account.instanceId),
      [primary, second, third],
    );
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: [provider(third), provider(second), provider(primary)],
      }).map((account) => account.instanceId),
      [primary, second, third],
    );
  });

  it("still picks a runnable account when every eligible account is soft-draining", () => {
    const allDraining = [
      withUsage(primary, [session(96)]),
      withUsage(second, [session(90)]),
      withUsage(third, [session(94)]),
    ];
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: allDraining,
      }).map((account) => account.instanceId),
      [second, third, primary],
    );
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: allDraining,
        selection: auto,
        currentInstanceId: null,
        started: false,
      }).instanceId,
      second,
    );

    // Tied soft-draining accounts fall back to saved order.
    const tiedDraining = [
      withUsage(third, [session(92)]),
      withUsage(primary, [session(92)]),
      withUsage(second, [session(92)]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: tiedDraining,
      }).map((account) => account.instanceId),
      [primary, second, third],
    );
  });

  it("keeps an already-started thread sticky on its current account even when soft-draining or lower headroom", () => {
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      selection: { ...auto, instanceId: primary },
      currentInstanceId: primary,
      started: true,
    };

    // Soft-draining current stays put (KV prompt cache preservation).
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: [
          withUsage(primary, [session(95)]),
          withUsage(second, [session(10)]),
          withUsage(third, [session(20)]),
        ],
      }).instanceId,
      primary,
    );

    // Lower-headroom current stays put.
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: [
          withUsage(primary, [session(75)]),
          withUsage(second, [session(10)]),
          withUsage(third, [session(20)]),
        ],
      }).instanceId,
      primary,
    );

    // Hard-limited current moves off to the highest-headroom healthy account, avoiding soft-draining second.
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: [
          withUsage(primary, [session(100)]),
          withUsage(second, [session(93)]),
          withUsage(third, [session(25)]),
        ],
      }).instanceId,
      third,
    );

    // Current needing MCP sign-in moves off to the highest-headroom healthy signed-in account.
    assert.equal(
      routeAutoAccount({
        ...base,
        mcpSignInsNeeded: signIns([primary]),
        providers: [
          withUsage(primary, [session(10)]),
          withUsage(second, [session(93)]),
          withUsage(third, [session(30)]),
        ],
      }).instanceId,
      third,
    );
  });

  it("avoids soft-draining accounts on scheduled runs, then prefers earliest weekly reset, headroom, and saved order", () => {
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      selection: auto,
      currentInstanceId: null,
      started: false,
      scheduled: true,
    };

    // Soft-draining primary resets earliest, but scheduled run avoids it and picks earliest healthy reset (third).
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: [
          withUsage(primary, [weekly(93, "2026-11-04T00:00:00.000Z")]),
          withUsage(second, [weekly(20, "2026-11-08T00:00:00.000Z")]),
          withUsage(third, [weekly(50, "2026-11-06T00:00:00.000Z")]),
        ],
      }).instanceId,
      third,
    );

    // Equal weekly reset breaks ties by remaining headroom.
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: [
          withUsage(primary, [weekly(60, "2026-11-05T00:00:00.000Z")]),
          withUsage(second, [weekly(20, "2026-11-05T00:00:00.000Z")]),
          withUsage(third, [weekly(45, "2026-11-05T00:00:00.000Z")]),
        ],
      }).instanceId,
      second,
    );

    // Equal weekly reset and headroom breaks ties by saved order.
    assert.equal(
      routeAutoAccount({
        ...base,
        providers: [
          withUsage(third, [weekly(40, "2026-11-05T00:00:00.000Z")]),
          withUsage(second, [weekly(40, "2026-11-05T00:00:00.000Z")]),
          withUsage(primary, [weekly(40, "2026-11-05T00:00:00.000Z")]),
        ],
      }).instanceId,
      primary,
    );
  });

  it("preserves plan-usage precedence over prepaid credits and metered/API-key accounts, and MCP sign-in precedence", () => {
    // 1. Subscription plan account (40% used or even 95% soft-draining) beats metered/API-key accounts (no windows / 100% headroom).
    const apiKeyAccount = provider(primary, {
      auth: { status: "authenticated", type: "apiKey" },
    });
    const meteredAccount = provider(second, {
      auth: { status: "authenticated", funding: "metered" },
    });
    const planUsed40 = withUsage(third, [session(40), weekly(40)], {
      auth: { status: "authenticated", funding: "included" },
    });
    const meteredBase = {
      projectId,
      providers: [apiKeyAccount, meteredAccount, planUsed40],
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({ ...meteredBase, driver: claude, model: "claude-opus-5-5" }).map(
        (account) => account.instanceId,
      ),
      [third],
    );
    assert.deepEqual(
      accountsWithRoom({
        ...meteredBase,
        driver: claude,
        model: "claude-opus-5-5",
        funding: "verified",
      }).map((account) => account.instanceId),
      [third],
    );
    assert.equal(
      routeAutoAccount({
        ...meteredBase,
        selection: { ...auto, instanceId: primary },
        currentInstanceId: null,
        started: false,
      }).instanceId,
      third,
    );

    // Even when the subscription plan account is soft-draining (95%), it still beats an API-key account.
    const planSoftDraining = withUsage(third, [session(95), weekly(50)], {
      auth: { status: "authenticated", funding: "included" },
    });
    assert.equal(
      routeAutoAccount({
        ...meteredBase,
        providers: [apiKeyAccount, planSoftDraining],
        selection: { ...auto, instanceId: primary },
        currentInstanceId: null,
        started: false,
      }).instanceId,
      third,
    );

    // 2. Plan usage (even soft-draining at 95%) beats Codex prepaid credits (onCredits === true),
    // and an active thread on credits moves to the highest-headroom healthy plan account.
    const codexDriver = ProviderDriverKind.make("codex");
    const codexPaid = ProviderInstanceId.make("codex_paid_precedence");
    const codexDraining = ProviderInstanceId.make("codex_draining_precedence");
    const codexHealthy = ProviderInstanceId.make("codex_healthy_precedence");
    const codexModel = "gpt-5.5";
    const epochSeconds = (iso: string) => Date.parse(iso) / 1000;
    const makeCodex = (instanceId: ProviderInstanceId, primaryUsed: number, weeklyUsed: number) =>
      provider(instanceId, {
        driver: codexDriver,
        auth: { status: "authenticated", type: "chatgpt", funding: "included" },
        models: [{ ...provider(primary).models[0]!, slug: codexModel, aliases: [] }],
        usageLimits: codexRateLimitsToLimits({
          checkedAt: "2026-11-03T11:59:00.000Z",
          read: {
            rateLimits: {
              planType: "plus",
              primary: {
                usedPercent: primaryUsed,
                windowDurationMins: 300,
                resetsAt: epochSeconds(sessionResetsAt),
              },
              secondary: {
                usedPercent: weeklyUsed,
                windowDurationMins: 10_080,
                resetsAt: epochSeconds(weeklyResetsAt),
              },
              credits: { balance: "25.00", hasCredits: true, unlimited: false },
            },
            ordinaryUsageAllowed: weeklyUsed < 100 && primaryUsed < 100,
          },
        }),
      });
    const codexSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexPaid]: { driver: codexDriver, config: { spendCredits: { capCredits: 3000 } } },
        [codexDraining]: { driver: codexDriver },
        [codexHealthy]: { driver: codexDriver },
      },
      providerInstanceFailoverOrder: [codexPaid, codexDraining, codexHealthy],
      failoverLimitedThreads: true,
      autoModeProvider: codexDriver,
      autoModeModels: { [codexDriver]: { model: codexModel } },
    };
    const codexContext = {
      projectId,
      settings: codexSettings,
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      creditAccess: {
        spent: new Map([[codexPaid, 0]]),
        requesters: [],
      },
    };
    // Plan-usage soft-draining still beats prepaid credits.
    assert.deepEqual(
      accountsWithRoom({
        ...codexContext,
        driver: codexDriver,
        model: codexModel,
        providers: [makeCodex(codexPaid, 10, 100), makeCodex(codexDraining, 95, 50)],
      }).map(({ instanceId, onCredits }) => ({ instanceId, onCredits })),
      [
        { instanceId: codexDraining, onCredits: false },
        { instanceId: codexPaid, onCredits: true },
      ],
    );
    // Active thread on credits moves to the healthy plan account rather than the soft-draining one.
    assert.equal(
      routeAutoAccount({
        ...codexContext,
        providers: [
          makeCodex(codexPaid, 10, 100),
          makeCodex(codexDraining, 95, 50),
          makeCodex(codexHealthy, 20, 30),
        ],
        selection: { instanceId: codexPaid, model: codexModel, autoAccount: true },
        currentInstanceId: codexPaid,
        started: true,
      }).instanceId,
      codexHealthy,
    );

    // 3. Signed-in MCP (even soft-draining at 93%) beats pending MCP sign-in (even at 10% used),
    // and within accounts needing sign-in, healthy/higher-headroom accounts still rank ahead.
    const mcpProviders = [
      withUsage(primary, [session(10)]),
      withUsage(second, [session(93)]),
      withUsage(third, [session(94)]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        projectId,
        driver: claude,
        model: "claude-opus-5-5",
        providers: mcpProviders,
        settings: settings([primary, second, third]),
        recordedLimits: new Map(),
        mcpSignInsNeeded: signIns([primary, third]),
        nowMs,
      }).map((account) => account.instanceId),
      [second, primary, third],
    );
  });

  it("avoids soft-draining targets and picks highest headroom on limit failover while keeping soft-draining pinned launches put", () => {
    const pinned: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    // Pinned account that is merely soft-draining (93% < 100%) stays put.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...base,
        selection: pinned,
        recordedLimits: new Map(),
        providers: [
          withUsage(primary, [session(10)]),
          withUsage(second, [session(20)]),
          withUsage(third, [session(93)]),
        ],
      }),
      { selection: pinned, failover: null },
    );

    // Hard-limited pinned account avoids soft-draining primary and picks healthy second.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...base,
        selection: pinned,
        recordedLimits: new Map(),
        providers: [
          withUsage(primary, [session(92)]),
          withUsage(second, [session(35)]),
          withUsage(third, [session(100)]),
        ],
      }),
      {
        selection: { ...pinned, instanceId: second },
        failover: { reason: "usageLimit" },
      },
    );

    // Hard-limited pinned account picks highest-headroom healthy target over earlier saved order.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...base,
        selection: pinned,
        recordedLimits: new Map(),
        providers: [
          withUsage(primary, [session(65)]),
          withUsage(second, [session(15)]),
          withUsage(third, [session(100)]),
        ],
      }),
      {
        selection: { ...pinned, instanceId: second },
        failover: { reason: "usageLimit" },
      },
    );

    // Cross-provider failover avoids soft-draining accounts on the alternate provider.
    const codexDriver = ProviderDriverKind.make("codex");
    const codexDraining = ProviderInstanceId.make("codex_alt_draining");
    const codexHealthy = ProviderInstanceId.make("codex_alt_healthy");
    const codexModel = "gpt-5.5";
    const codexModels = [{ ...provider(primary).models[0]!, slug: codexModel, aliases: [] }];
    assert.deepEqual(
      failoverLimitedLaunch({
        projectId,
        selection: { instanceId: primary, model: "claude-opus-5-5" },
        mcpSignInsNeeded: signIns(),
        recordedLimits: new Map(),
        nowMs,
        providers: [
          withUsage(primary, [session(100)]),
          withUsage(codexDraining, [session(94)], { driver: codexDriver, models: codexModels }),
          withUsage(codexHealthy, [session(25)], { driver: codexDriver, models: codexModels }),
        ],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [primary]: { driver: claude },
            [codexDraining]: { driver: codexDriver },
            [codexHealthy]: { driver: codexDriver },
          },
          providerInstanceFailoverOrder: [primary, codexDraining, codexHealthy],
          failoverLimitedThreads: true,
          autoModeProvider: claude,
          autoModeModels: { [codexDriver]: { model: codexModel } },
        },
      }),
      {
        selection: { instanceId: codexHealthy, model: codexModel },
        failover: { reason: "usageLimit", crossProviderFrom: primary },
      },
    );
  });

  it("ranks known-healthy accounts ahead of unread accounts and unread ahead of soft-draining", () => {
    const base = {
      projectId,
      driver: claude,
      model: "claude-opus-5-5",
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    // Account with no usage reading does not jump ahead of a known-healthy account (20% used),
    // but still ranks ahead of a known soft-draining account (92% used).
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        providers: [
          provider(primary),
          withUsage(second, [session(20)]),
          withUsage(third, [session(92)]),
        ],
      }).map((account) => account.instanceId),
      [second, primary, third],
    );

    // Expired or non-applicable windows count as unread rather than 100%-headroom known-healthy.
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        providers: [
          withUsage(primary, [
            {
              id: "5h",
              kind: "session",
              usedPercent: 10,
              resetsAt: "2026-11-03T11:00:00.000Z",
            },
          ]),
          withUsage(second, [
            {
              id: "seven_day_fable",
              kind: "weekly",
              usedPercent: 15,
              resetsAt: weeklyResetsAt,
            },
          ]),
          withUsage(third, [session(40)]),
        ],
      }).map((account) => account.instanceId),
      [third, primary, second],
    );

    // When no account has a live usage reading, saved failover order is preserved.
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        providers: [provider(third), provider(primary), provider(second)],
        settings: settings([second, third, primary]),
      }).map((account) => account.instanceId),
      [second, third, primary],
    );

    // Scheduled runs also keep known-healthy > unread > soft-draining.
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        preferEarliestReset: true,
        providers: [
          provider(primary),
          withUsage(second, [weekly(93, "2026-11-04T00:00:00.000Z")]),
          withUsage(third, [weekly(30, "2026-11-08T00:00:00.000Z")]),
        ],
      }).map((account) => account.instanceId),
      [third, primary, second],
    );
  });
});

describe("Auto request complexity routing", () => {
  const effortCaps = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };

  const claudeWithSonnet = provider(primary, {
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["opus", "primary"],
        isCustom: false,
        capabilities: effortCaps,
      },
      {
        slug: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        aliases: ["sonnet"],
        isCustom: false,
        capabilities: effortCaps,
      },
    ],
  });

  const baseCtx = (): AccountRoutingContext & {
    readonly mcpSignInsNeeded: Map<ProviderInstanceId, ReadonlyArray<string>>;
  } => ({
    settings: {
      ...settings([primary]),
      autoModeModels: {
        [claude]: { model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] },
      },
    },
    providers: [claudeWithSonnet],
    recordedLimits: new Map(),
    mcpSignInsNeeded: signIns(),
    nowMs,
  });

  it("keeps started Sonnet thread on Sonnet even when web command carries Opus, and preserves model/effort on server continuations", () => {
    const webPrimarySelection: ModelSelection = {
      instanceId: primary,
      model: "claude-opus-5-5",
      autoAccount: true,
      options: [{ id: "effort", value: "high" }],
    };

    const fresh = routeAutoAccount({
      ...baseCtx(),
      selection: webPrimarySelection,
      projectId,
      currentInstanceId: null,
      started: false,
      requestPrompt: { text: "What is the default port?" },
    });
    assert.deepEqual(fresh, {
      instanceId: primary,
      model: "claude-sonnet-5-5",
      autoAccount: true,
      options: [{ id: "effort", value: "low" }],
    });

    // Web composer sends primary Opus selection, but server previousSelection is Sonnet
    const followupClosing = routeAutoAccount({
      ...baseCtx(),
      selection: webPrimarySelection,
      previousSelection: fresh,
      projectId,
      currentInstanceId: primary,
      started: true,
      requestPrompt: { text: "thanks!" },
    });
    assert.equal(followupClosing.model, "claude-sonnet-5-5");
    assert.deepEqual(followupClosing.options, [{ id: "effort", value: "low" }]);

    // Server continuation / wake preserves Sonnet + low effort (no silent Opus upgrade)
    const serverContinuation = routeAutoAccount({
      ...baseCtx(),
      selection: fresh,
      previousSelection: fresh,
      preservePreviousSelection: true,
      projectId,
      currentInstanceId: primary,
      started: true,
    });
    assert.deepEqual(serverContinuation, fresh);

    // Approval ("go ahead") is standard, so it upgrades to primary + medium (never low effort)
    const approvalTurn = routeAutoAccount({
      ...baseCtx(),
      selection: webPrimarySelection,
      previousSelection: fresh,
      projectId,
      currentInstanceId: primary,
      started: true,
      requestPrompt: { text: "go ahead" },
    });
    assert.equal(approvalTurn.model, "claude-opus-5-5");
    assert.deepEqual(approvalTurn.options, [{ id: "effort", value: "medium" }]);

    // Deep prompt on Sonnet upgrades to Opus + high
    const followupDeep = routeAutoAccount({
      ...baseCtx(),
      selection: webPrimarySelection,
      previousSelection: fresh,
      projectId,
      currentInstanceId: primary,
      started: true,
      requestPrompt: { text: "Investigate why this concurrency race condition happens." },
    });
    assert.equal(followupDeep.model, "claude-opus-5-5");
    assert.deepEqual(followupDeep.options, [{ id: "effort", value: "high" }]);

    // Closing message on started Opus stays on Opus (KV cache safe) and drops effort to low
    const opusFollowupClosing = routeAutoAccount({
      ...baseCtx(),
      selection: webPrimarySelection,
      previousSelection: followupDeep,
      projectId,
      currentInstanceId: primary,
      started: true,
      requestPrompt: { text: "thanks, got it" },
    });
    assert.equal(opusFollowupClosing.model, "claude-opus-5-5");
    assert.deepEqual(opusFollowupClosing.options, [{ id: "effort", value: "low" }]);

    // Server wake on started Opus preserves high effort instead of dropping to medium
    const opusServerWake = routeAutoAccount({
      ...baseCtx(),
      selection: webPrimarySelection,
      previousSelection: followupDeep,
      preservePreviousSelection: true,
      projectId,
      currentInstanceId: primary,
      started: true,
    });
    assert.equal(opusServerWake.model, "claude-opus-5-5");
    assert.deepEqual(opusServerWake.options, [{ id: "effort", value: "high" }]);
  });

  it("preserves legacy behavior when requestPrompt is omitted or selection is non-Auto", () => {
    const legacy = routeAutoAccount({
      ...baseCtx(),
      selection: { instanceId: primary, model: "claude-opus-5-5", autoAccount: true },
      projectId,
      currentInstanceId: null,
      started: false,
    });
    assert.equal(legacy.model, "claude-opus-5-5");
    assert.deepEqual(legacy.options, [{ id: "effort", value: "high" }]);

    const explicit: ModelSelection = {
      instanceId: primary,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    };
    const routedExplicit = routeAutoAccount({
      ...baseCtx(),
      selection: explicit,
      projectId,
      currentInstanceId: null,
      started: false,
      requestPrompt: { text: "git status" },
    });
    assert.strictEqual(routedExplicit, explicit);
  });
});

describe("routeAutoAccountWithDetails declarative capability tier and dissimilarity constraints", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const codexInstance = ProviderInstanceId.make("codex_secondary");

  const multiVendorSetup = (options?: { readonly codexLimited?: boolean }) => {
    const claudeAccount = provider(primary, {
      driver: claude,
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          aliases: ["primary"],
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "ultra", label: "Ultra" },
                ],
              },
            ],
          },
        },
        {
          slug: "claude-sonnet-5-5",
          name: "Claude Sonnet 5.5",
          isDefault: true,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
    });
    const codexAccount = provider(codexInstance, {
      driver: codexDriver,
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "GPT 6.2 Astra",
          aliases: ["primary"],
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "XHigh" },
                ],
              },
            ],
          },
        },
        {
          slug: "gpt-6.2-sol",
          name: "GPT 6.2 Sol",
          isCustom: false,
          capabilities: null,
        },
      ],
      ...(options?.codexLimited
        ? {
            usageLimits: {
              checkedAt: "2026-11-03T11:59:00.000Z",
              usageAllowed: false,
              windows: [],
            },
          }
        : {}),
    });
    const routingSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [primary]: { driver: claude },
        [codexInstance]: { driver: codexDriver },
      },
      providerInstanceFailoverOrder: [primary, codexInstance],
      failoverLimitedThreads: true,
      autoModeProvider: claude,
      autoModeModels: {
        [claude]: { model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] },
        [codexDriver]: {
          model: "gpt-6.2-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
    };
    const selection: ModelSelection = {
      instanceId: primary,
      model: "claude-opus-5-5",
      autoAccount: true,
      options: [{ id: "effort", value: "high" }],
    };
    return {
      settings: routingSettings,
      providers: [claudeAccount, codexAccount],
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      selection,
      projectId,
      currentInstanceId: null,
      started: false,
    };
  };

  it("routes to a dissimilar vendor family when available and degrades with reason when dissimilar quota is exhausted", () => {
    const dissimilar = routeAutoAccountWithDetails({
      ...multiVendorSetup(),
      requestPrompt: { text: "Check types in this file." },
      routingConstraints: {
        capabilityTier: "frontier",
        excludeVendorFamily: "anthropic",
      },
    });
    assert.equal(dissimilar.degradedReason, undefined);
    assert.equal(dissimilar.selection.instanceId, codexInstance);
    assert.equal(dissimilar.selection.model, "gpt-6.2-astra");
    assert.deepEqual(dissimilar.selection.options, [{ id: "reasoningEffort", value: "xhigh" }]);

    const degraded = routeAutoAccountWithDetails({
      ...multiVendorSetup({ codexLimited: true }),
      requestPrompt: { text: "git status" },
      routingConstraints: {
        minTier: "deep",
        excludeVendorFamily: ["anthropic"],
      },
    });
    assert.equal(degraded.degradedReason, "no-dissimilar-provider-available");
    assert.equal(degraded.selection.instanceId, primary);
    assert.equal(degraded.selection.model, "claude-opus-5-5");
    assert.deepEqual(degraded.selection.options, [{ id: "effort", value: "high" }]);

    const launchDissimilar = failoverLimitedLaunch({
      ...multiVendorSetup(),
      requestPrompt: { text: "git status" },
      routingConstraints: {
        capabilityTier: "fast",
        minTier: "deep",
        excludeVendorFamily: "anthropic",
      },
    });
    assert.equal(launchDissimilar.degradedReason, undefined);
    assert.equal(launchDissimilar.selection.instanceId, codexInstance);
    assert.equal(launchDissimilar.selection.model, "gpt-6.2-astra");
  });

  it.effect(
    "honors routingConstraints in failoverLaunch even when failoverLimitedThreads is false and avoids false usage blocks when the excluded vendor is limited",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const setup = multiVendorSetup();
        const claudeLimited = new Map([
          [
            primary,
            [{ resetAt: "2026-11-03T13:00:00.000Z", refusedAt: "2026-11-03T11:59:00.000Z" }],
          ],
        ]);
        const layer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                ...setup.settings,
                failoverLimitedThreads: false,
              }).pipe(Layer.orDie),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(setup.providers),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(claudeLimited),
              }),
              Layer.mock(ProviderMcp.ProviderMcp)({
                listLoaded: () => Effect.succeedNone,
                discover: () => Effect.succeedNone,
              }),
            ),
          ),
        );
        const { routed, blockExcluded, blockDefault } = yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const routed = yield* routing.failoverLaunch({
            selection: setup.selection,
            projectId,
            scheduled: true,
            routingConstraints: {
              minTier: "deep",
              excludeVendorFamily: "anthropic",
            },
          });
          const blockExcluded = yield* routing.scheduledRunBlock({
            selection: setup.selection,
            projectId,
            delegates: [],
            routingConstraints: {
              minTier: "deep",
              excludeVendorFamily: "anthropic",
            },
          });
          const blockDefault = yield* routing.scheduledRunBlock({
            selection: setup.selection,
            projectId,
            delegates: [],
          });
          return { routed, blockExcluded, blockDefault };
        }).pipe(Effect.provide(layer));
        assert.equal(routed.degradedReason, undefined);
        assert.equal(routed.selection.instanceId, codexInstance);
        assert.equal(routed.selection.model, "gpt-6.2-astra");
        assert.isNull(blockExcluded);
        assert.isNotNull(blockDefault);
      }),
  );
});

describe("Operator Quota Firewall (allowBackground: false)", () => {
  const reserved = ProviderInstanceId.make("claude_reserved");
  const reservedSettings = (): ServerSettingsValue => ({
    ...settings([primary, second, reserved]),
    providerInstances: {
      [primary]: { driver: claude, enabled: true },
      [second]: { driver: claude, enabled: true },
      [reserved]: { driver: claude, enabled: true, allowBackground: false },
    },
    autoModeProvider: claude,
    autoModeModels: { [claude]: { model: "claude-opus-5-5" } },
    failoverLimitedThreads: true,
  });

  it("never fails over onto an allowBackground: false instance even when all background accounts are limited", () => {
    const limited = new Map([
      [primary, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]],
      [second, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]],
    ]);
    const providers = [provider(primary), provider(second), provider(reserved)];
    const ctx = {
      projectId,
      providers,
      settings: reservedSettings(),
      recordedLimits: limited,
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    // Failover from limited primary skips reserved even when second is also limited.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...ctx,
        selection: { instanceId: primary, model: "claude-opus-5-5" },
      }),
      { selection: { instanceId: primary, model: "claude-opus-5-5" }, failover: null },
    );

    // Background Auto route from reserved moves to healthy primary, and skips reserved when all background accounts are limited.
    assert.equal(
      routeAutoAccount({
        ...ctx,
        selection: { instanceId: reserved, model: "claude-opus-5-5", autoAccount: true },
        currentInstanceId: reserved,
        started: true,
        recordedLimits: new Map(),
        background: true,
      }).instanceId,
      primary,
    );
    assert.equal(
      failoverLimitedLaunch({
        ...ctx,
        selection: { instanceId: reserved, model: "claude-opus-5-5", autoAccount: true },
        background: true,
      }).selection.instanceId,
      reserved,
    );
    assert.deepEqual(
      accountsWithRoom({ ...ctx, driver: claude, model: "claude-opus-5-5", background: true }).map(
        (account) => account.instanceId,
      ),
      [],
    );
  });

  it("moves a background failover off an allowBackground: false instance when failoverLimitedThreads is off", () => {
    const baseSettings = { ...reservedSettings(), failoverLimitedThreads: false };
    const result = failoverLimitedLaunch({
      projectId,
      selection: { instanceId: reserved, model: "claude-opus-5-5" },
      providers: [provider(primary), provider(reserved)],
      settings: baseSettings,
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      background: true,
    });
    assert.equal(result.selection.instanceId, primary);
    assert.deepEqual(result.failover, { reason: "usageLimit" });
  });

  it("allows interactive chats to select and keep running on an allowBackground: false instance", () => {
    const providers = [provider(primary), provider(reserved)];
    const routed = routeAutoAccount({
      projectId,
      providers,
      settings: reservedSettings(),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      selection: { instanceId: reserved, model: "claude-opus-5-5", autoAccount: true },
      currentInstanceId: reserved,
      started: true,
    });
    assert.equal(routed.instanceId, reserved);
    assert.deepEqual(
      accountsWithRoom({
        projectId,
        driver: claude,
        model: "claude-opus-5-5",
        providers,
        settings: reservedSettings(),
        recordedLimits: new Map(),
        mcpSignInsNeeded: signIns(),
        nowMs,
      }).map((account) => account.instanceId),
      [primary, reserved],
    );
  });

  it.effect(
    "scheduledRunBlock never counts allowBackground: false room for scheduled runs or delegates",
    () =>
      Effect.gen(function* () {
        const limited = new Map([
          [
            primary,
            [{ resetAt: "2026-11-03T18:00:00.000Z", refusedAt: "2026-11-03T11:00:00.000Z" }],
          ],
        ]);
        const layerWithLimits = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(reservedSettings()),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(limited),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider(primary), provider(reserved)]),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          // Pinned scheduled run targeting reserved still blocks when the only background account (primary) is limited.
          const pinnedBlock = yield* routing.scheduledRunBlock({
            selection: { instanceId: reserved, model: "claude-opus-5-5" },
            projectId,
            delegates: [],
          });
          assert.deepEqual(pinnedBlock, {
            driver: claude,
            until: "2026-11-03T18:00:00.000Z",
            accounts: [primary],
          });

          // Delegate check also ignores reserved's room.
          const delegateBlock = yield* routing.scheduledRunBlock({
            selection: null,
            projectId,
            delegates: [claude],
          });
          assert.deepEqual(delegateBlock, {
            driver: claude,
            until: "2026-11-03T18:00:00.000Z",
            accounts: [primary],
          });
        }).pipe(Effect.provide(layerWithLimits));

        // When a healthy background account exists and failover is allowed, scheduledRunBlock is null (dispatch moves onto primary).
        const layerHealthy = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(reservedSettings()),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider(primary), provider(reserved)]),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const unblocked = yield* routing.scheduledRunBlock({
            selection: { instanceId: reserved, model: "claude-opus-5-5" },
            projectId,
            delegates: [],
          });
          assert.equal(unblocked, null);
        }).pipe(Effect.provide(layerHealthy));
      }),
  );
});
