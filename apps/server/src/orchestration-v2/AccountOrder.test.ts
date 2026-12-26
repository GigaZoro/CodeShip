import { assert, describe, it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderMcpServer } from "@t3tools/contracts/providerMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  ACCOUNT_ORDER_CASES,
  ACCOUNT_ORDER_DRIVER,
  ACCOUNT_ORDER_MODEL,
  ACCOUNT_ORDER_NOW,
  type AccountOrderCase,
  accountOrderSettings,
  creditedAccount,
  lapsedAccount,
  meteredAccount,
  orderedAccount,
  payPerUseAccount,
  weeklyAccount,
} from "@t3tools/shared/testing/accountOrder";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountRouting from "./AccountRouting.ts";
import { limitFailoverCommand } from "./LimitRecoveryDecision.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { signedOutFailoverCommand } from "./UsageLimitRecoveryWorker.ts";

const projectId = ProjectId.make("project:account-order");
const threadId = ThreadId.make("thread:account-order");
const runId = RunId.make("run:account-order");
const codex = ProviderDriverKind.make("codex");
const stoppedAt = DateTime.makeUnsafe(ACCOUNT_ORDER_NOW - 1_000);

/** The account every moving chat runs on: at its limit for the next four days. */
const limited = weeklyAccount("limited", 0, 100);
const onLimited: ModelSelection = { instanceId: limited.instanceId, model: ACCOUNT_ORDER_MODEL };
const signedOut = orderedAccount("signedOut", {
  status: "error",
  auth: { status: "unauthenticated" },
});
/** Its provider still reports it signed in, but its login has ended. */
const lapsed = lapsedAccount("ownLapsed");
const spentApi = payPerUseAccount("spentApi", "exhausted");
const limitedCodex: ServerProvider = {
  ...weeklyAccount("codex", 0, 100),
  driver: codex,
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
};
const onCodex: ModelSelection = { instanceId: limitedCodex.instanceId, model: "gpt-5.4" };
const signedOutCodex: ServerProvider = {
  ...limitedCodex,
  status: "error",
  auth: { status: "unauthenticated" },
};

/** The accounts a path picks from, and what it knows about them. */
interface Scene extends Pick<AccountOrderCase, "accounts" | "interactiveOnly"> {
  /** Accounts whose MCP server needs a person to sign in again. */
  readonly signInsNeeded?: ReadonlyArray<string>;
}

const contextFor = (scene: Scene, others: ReadonlyArray<ServerProvider> = [limited]) => {
  const providers = [...others, ...scene.accounts];
  return {
    settings: accountOrderSettings(providers, scene.interactiveOnly),
    providers,
    recordedLimits: new Map(),
    mcpSignInsNeeded: new Map(
      (scene.signInsNeeded ?? []).map((id) => [ProviderInstanceId.make(id), ["linear"]]),
    ),
    nowMs: ACCOUNT_ORDER_NOW,
    projectId,
  };
};

const search = (scene: Scene, others: ReadonlyArray<ServerProvider> = []) => ({
  ...contextFor(scene, others),
  background: true,
  driver: ACCOUNT_ORDER_DRIVER,
  model: ACCOUNT_ORDER_MODEL,
});

const linearSignIn: ProviderMcpServer = {
  name: "linear",
  status: "needsAuth",
  origin: "config",
  canSignIn: true,
  canSignOut: false,
  removable: false,
};

/** Asks the routing service, which lists the accounts' MCP servers and running turns itself. */
const askRouting = Effect.fnUntraced(function* <A>(
  scene: Scene,
  others: ReadonlyArray<ServerProvider>,
  ask: (routing: AccountRouting.AccountRouting["Service"]) => Effect.Effect<A>,
  fallbackModelSelection: ModelSelection | null = null,
) {
  yield* TestClock.setTime(ACCOUNT_ORDER_NOW);
  const { providers, settings } = contextFor(scene, others);
  const servers = (instanceId: ProviderInstanceId) =>
    Effect.succeedSome(scene.signInsNeeded?.includes(instanceId) ? [linearSignIn] : []);
  const layer = AccountRouting.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ ...settings, fallbackModelSelection }),
        Layer.mock(ProviderMcp.ProviderMcp)({ discover: servers, listLoaded: servers }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          getRunsUnderwayOn: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
      ),
    ),
  );
  return yield* Effect.gen(function* () {
    return yield* ask(yield* AccountRouting.AccountRouting);
  }).pipe(Effect.provide(layer));
});

const idsOf = (accounts: ReadonlyArray<{ readonly instanceId: ProviderInstanceId }>) =>
  accounts.map(({ instanceId }) => String(instanceId));

const limitedThread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
  id: threadId,
  projectId,
  providerInstanceId: limited.instanceId,
  latestRunProviderInstanceId: limited.instanceId,
  latestRunModel: ACCOUNT_ORDER_MODEL,
  modelSelection: onLimited,
  status: "failed",
  lastErrorClass: "usage_limit",
  latestRunId: runId,
  usageLimitResetAt: limited.usageLimits?.windows[0]?.resetsAt ?? null,
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
  latestRunCompletedAt: stoppedAt,
  updatedAt: stoppedAt,
  limitRecovery: null,
  snoozedUntil: null,
};

const signedOutThread = (
  account: ServerProvider,
): ProjectionStore.ProjectionSignedOutCandidate => ({
  id: threadId,
  projectId,
  providerInstanceId: account.instanceId,
  modelSelection: { ...onLimited, instanceId: account.instanceId },
  archivedAt: null,
  settledOverride: null,
  snoozedUntil: null,
  latestRunId: runId,
  latestRunProviderInstanceId: account.instanceId,
  latestRunCompletedAt: stoppedAt,
  latestRunUserMessageId: MessageId.make("message:account-order"),
  workDone: false,
  authRefreshFailovers: 0,
  message: { text: "Go on", context: { version: 1, records: [] }, attachments: [] },
});

const recheck = (reach: AccountRouting.LimitReach) => ({
  threadLimited: true,
  staysOnAccount: false,
  runtimeMode: undefined,
  reach,
});

const launch = (
  scene: Scene,
  overrides: Partial<Parameters<typeof AccountRouting.failoverLimitedLaunch>[0]> = {},
) =>
  AccountRouting.failoverLimitedLaunch({
    ...contextFor(scene),
    selection: onLimited,
    ...overrides,
  }).selection;

/** A launch on a Codex account that cannot run, whose saved fallback is a limited Claude account. */
const launchFromCodex = (scene: Scene, account: ServerProvider) => {
  const context = contextFor(scene, [account, limited]);
  return AccountRouting.failoverLimitedLaunch({
    ...context,
    settings: { ...context.settings, fallbackModelSelection: onLimited },
    selection: onCodex,
  }).selection;
};

const recover = (
  scene: Scene,
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
) => {
  const context = contextFor(scene);
  const command = limitFailoverCommand({
    ...context,
    settings: { ...context.settings, redeemUsageResets: false },
    thread: { ...limitedThread, ...overrides },
  });
  return command?.type === "message.dispatch" ? command.modelSelection : undefined;
};

/** A launch on an account of the scene's provider that can no longer sign in. */
const launchFrom = (scene: Scene, account: ServerProvider) =>
  AccountRouting.failoverLimitedLaunch({
    ...contextFor(scene, [account]),
    scheduled: true,
    selection: { ...onLimited, instanceId: account.instanceId },
  }).selection;

/** Where a chat goes after its account's login failed its latest run. */
const leaveSignedOut = (scene: Scene, account: ServerProvider) => {
  const command = signedOutFailoverCommand({
    ...contextFor(scene, [account]),
    thread: signedOutThread(account),
  });
  return command?.type === "message.dispatch" ? command.modelSelection : undefined;
};

/** The accounts a delegate that names only the provider of `parent` may take, best first. */
const delegate = (scene: Scene, parent: string, others: ReadonlyArray<ServerProvider> = []) =>
  AccountRouting.delegateAccounts({
    ...search(scene, others),
    parentInstanceId: ProviderInstanceId.make(parent),
  });

const STARTED_AUTO = "a message to a started Auto chat";

type Path = readonly [name: string, target: (scene: Scene) => ModelSelection | undefined];

/** Every way work reaches an account that nobody named. */
const PATHS: ReadonlyArray<Path> = [
  ["a launch that names a limited account", (scene) => launch(scene)],
  [
    "a scheduled launch that names a limited account",
    (scene) => launch(scene, { scheduled: true }),
  ],
  ["a launch whose provider is at its limit", (scene) => launchFromCodex(scene, limitedCodex)],
  [
    "a launch on a signed-out account whose fallback is at its limit",
    (scene) => launchFromCodex(scene, signedOutCodex),
  ],
  [
    "a new chat whose default account and fallback are at their limits",
    (scene) => {
      const { providers, settings } = contextFor(scene, [limitedCodex, limited]);
      const { selection, fallback } = resolveNewThreadModelSelection({
        defaultSelection: onCodex,
        fallbackSelection: onLimited,
        providers,
        settings,
        projectId,
        now: ACCOUNT_ORDER_NOW,
        background: true,
      });
      return fallback === null ? undefined : (selection ?? undefined);
    },
  ],
  [
    "a launch that names an API account whose credit is spent",
    (scene) =>
      AccountRouting.routeAccount({
        ...contextFor(scene, [spentApi]),
        selection: { ...onLimited, instanceId: spentApi.instanceId },
        currentInstanceId: null,
      }),
  ],
  [
    "a delegate that names only the provider of a limited parent",
    (scene) => delegate(scene, "limited", [limited])[0],
  ],
  [
    "a delegate that names only the provider of a parent whose login has ended",
    (scene) => delegate(scene, "ownLapsed", [lapsed])[0],
  ],
  ["a scheduled launch that names a signed-out account", (scene) => launchFrom(scene, signedOut)],
  [
    "a scheduled launch that names an account whose login has ended",
    (scene) => launchFrom(scene, lapsed),
  ],
  [
    "a message to a limited chat on a fixed account",
    (scene) => launch(scene, { recheck: recheck({ kind: "any_provider" }) }),
  ],
  [
    "a message to a limited delegate",
    (scene) => launch(scene, { recheck: recheck({ kind: "own_provider" }) }),
  ],
  [
    "a message to a limited scheduled run",
    (scene) =>
      launch(scene, {
        scheduled: true,
        recheck: recheck({ kind: "saved_fallbacks", selections: [] }),
      }),
  ],
  ["usage-limit recovery of a chat on a fixed account", (scene) => recover(scene)],
  [
    "usage-limit recovery of an Auto chat",
    (scene) => recover(scene, { modelSelection: { ...onLimited, quotaAwareAuto: true } }),
  ],
  [
    "usage-limit recovery of a scheduled run",
    (scene) => recover(scene, { scheduledFallbacks: { workDone: false, selections: [] } }),
  ],
  [
    "a saved fallback whose own account is at its limit",
    (scene) =>
      AccountRouting.scheduledFallbackFailoverTarget(
        {
          ...contextFor(scene, [limitedCodex, limited]),
          selection: onCodex,
          fallbackModelSelections: [onLimited],
        },
        undefined,
      ),
  ],
  [
    STARTED_AUTO,
    (scene) => {
      const route = AccountRouting.startedAutoRoute({
        ...contextFor(scene),
        selection: { ...onLimited, quotaAwareAuto: true },
      });
      return route.kind === "same_provider" ? route.selection : undefined;
    },
  ],
  ["a chat whose account signed out", (scene) => leaveSignedOut(scene, signedOut)],
  ["a chat whose account's login has ended", (scene) => leaveSignedOut(scene, lapsed)],
];

describe("the order in which work reaches the accounts of one provider", () => {
  describe.each(ACCOUNT_ORDER_CASES)("$name", (testCase) => {
    it.effect("the order the routing service returns", () =>
      Effect.gen(function* () {
        const ranked = yield* askRouting(testCase, [limited], (routing) =>
          routing.accountsWithRoom({
            driver: ACCOUNT_ORDER_DRIVER,
            projectId,
            model: ACCOUNT_ORDER_MODEL,
            background: true,
          }),
        );

        assert.deepEqual(idsOf(ranked), [...testCase.expected]);
      }),
    );

    it.each(PATHS)("%s", (_name, target) => {
      assert.equal(target(testCase)?.instanceId, testCase.expected[0]);
    });
  });

  it("keeps an account that needs an MCP sign-in behind a signed-in one whose week ends later", () => {
    const ranked = AccountRouting.accountsWithRoom(
      search({
        accounts: [weeklyAccount("sooner", 60, 30), weeklyAccount("later", 61, 144)],
        signInsNeeded: ["sooner"],
      }),
    );

    assert.deepEqual(idsOf(ranked), ["later", "sooner"]);
  });

  // A started Auto chat has Auto choose again instead: its order counts an API-credit grant as
  // included usage and weighs other providers too.
  it.each(PATHS)(
    "%s spends plan usage that needs an MCP sign-in before API credit",
    (name, target) => {
      const picked = target({
        accounts: [creditedAccount("credited"), weeklyAccount("plan", 60, 144)],
        signInsNeeded: ["plan"],
      });

      assert.equal(picked?.instanceId, name === STARTED_AUTO ? undefined : "plan");
    },
  );

  it.each([
    ["stays on plan usage rather than spend API credit", creditedAccount("other"), "named"],
    ["moves to plan usage that needs no sign-in", weeklyAccount("other", 60, 144), "other"],
  ])("a launch that names an account needing an MCP sign-in %s", (_name, other, expected) => {
    const selection = { ...onLimited, instanceId: ProviderInstanceId.make("named") };

    const routed = launch(
      { accounts: [weeklyAccount("named", 60, 30), other], signInsNeeded: ["named"] },
      { selection },
    );

    assert.equal(routed.instanceId, expected);
  });

  it("a launch whose API-credit account needs an MCP sign-in goes to plan usage that needs one too", () => {
    const routed = launch(
      {
        accounts: [
          creditedAccount("named"),
          creditedAccount("signedIn"),
          weeklyAccount("plan", 60, 144),
        ],
        signInsNeeded: ["named", "plan"],
      },
      { selection: { ...onLimited, instanceId: ProviderInstanceId.make("named") } },
    );

    assert.equal(routed.instanceId, "plan");
  });

  it.effect("reads the MCP sign-ins of the provider a signed-out launch falls back to", () =>
    Effect.gen(function* () {
      const { selection } = yield* askRouting(
        {
          accounts: [weeklyAccount("sooner", 60, 30), weeklyAccount("later", 61, 144)],
          signInsNeeded: ["sooner"],
        },
        [signedOutCodex, limited],
        (routing) => routing.failoverLaunch({ selection: onCodex, projectId }),
        onLimited,
      );

      assert.equal(selection.instanceId, "later");
    }),
  );

  it.each([
    ["signed out", signedOut],
    ["reached the end of its login", lapsed],
  ])("keeps a queued message on its account with room after the account %s", (_name, account) => {
    const selection = { ...onLimited, instanceId: account.instanceId };

    const route = AccountRouting.failoverLimitedLaunch({
      ...contextFor({ accounts: [weeklyAccount("other", 60, 30)] }, [account]),
      selection,
      recheck: { ...recheck({ kind: "any_provider" }), threadLimited: false },
    });

    assert.deepEqual(route.selection, selection);
  });

  it("sends a burst of launches to the next account once the first has no room for more", () => {
    const accounts = [weeklyAccount("later", 61, 144), weeklyAccount("sooner", 60, 30)];
    const activeRuns = new Map<ProviderInstanceId, number>();

    for (let started = 0; started < 14; started += 1) {
      const first = AccountRouting.accountsWithRoom({ ...search({ accounts }), activeRuns })[0]!;
      activeRuns.set(first.instanceId, (activeRuns.get(first.instanceId) ?? 0) + 1);
    }

    assert.deepEqual(Object.fromEntries(activeRuns), { sooner: 10, later: 4 });
  });

  it.each([
    ["pay-per-use", payPerUseAccount("api", "available")],
    ["metered", meteredAccount("api")],
  ])("never moves a chat to a %s account", (_name, paid) => {
    const targets = PATHS.map(([name, target]) => [name, target({ accounts: [paid] })?.instanceId]);

    assert.deepEqual(
      targets.filter(([, instanceId]) => instanceId === paid.instanceId),
      [],
    );
  });
});

describe("routeAccount", () => {
  const named = payPerUseAccount("api", "available");
  const route = (
    scene: Scene,
    overrides: Partial<Parameters<typeof AccountRouting.routeAccount>[0]> = {},
  ) =>
    AccountRouting.routeAccount({
      ...contextFor(scene, [named]),
      selection: { ...onLimited, instanceId: named.instanceId },
      currentInstanceId: ProviderInstanceId.make("current"),
      ...overrides,
    }).instanceId;

  it.each([
    ["is near its limit", weeklyAccount("sibling", 7, 30), new Map<ProviderInstanceId, number>()],
    [
      "has its room taken by running turns",
      weeklyAccount("sibling", 12, 30),
      new Map([[ProviderInstanceId.make("sibling"), 2]]),
    ],
  ])(
    "keeps a healthy account kept for chats a person sends when the only sibling %s",
    (_name, sibling, activeRuns) => {
      const current = weeklyAccount("current", 70, 144, { sessionResetsInHours: 1 });

      const routed = route(
        { accounts: [current, sibling], interactiveOnly: ["current"] },
        { activeRuns },
      );

      assert.equal(routed, "current");
    },
  );

  it("does not leave an account for one that only has more room", () => {
    const routed = route({
      accounts: [weeklyAccount("current", 40, 144), weeklyAccount("roomier", 90, 144)],
    });

    assert.equal(routed, "current");
  });

  it("leaves a named API account while any plan's capacity ends before its credit", () => {
    const routed = route(
      {
        accounts: [
          weeklyAccount("later", 61, 144),
          weeklyAccount("shortSession", 61, 150, { sessionResetsInHours: 2 }),
        ],
      },
      { currentInstanceId: null },
    );

    assert.equal(routed, "later");
  });
});

describe("the account of a delegate that names only its parent's provider", () => {
  const cases: ReadonlyArray<[name: string, scene: Scene, expected: string]> = [
    [
      "stays on a parent that can run, although another week ends sooner",
      { accounts: [weeklyAccount("parent", 60, 144), weeklyAccount("sooner", 60, 30)] },
      "parent",
    ],
    [
      "stays on a metered parent that can run",
      { accounts: [meteredAccount("parent"), weeklyAccount("plan", 60, 30)] },
      "parent",
    ],
    [
      "leaves API credit for plan usage",
      { accounts: [creditedAccount("parent"), weeklyAccount("plan", 60, 144)] },
      "plan",
    ],
    [
      "leaves an account that needs an MCP sign-in for one that does not",
      {
        accounts: [weeklyAccount("parent", 60, 30), weeklyAccount("signedIn", 60, 144)],
        signInsNeeded: ["parent"],
      },
      "signedIn",
    ],
    [
      "does not spend API credit to avoid an MCP sign-in",
      {
        accounts: [weeklyAccount("parent", 60, 30), creditedAccount("credited")],
        signInsNeeded: ["parent"],
      },
      "parent",
    ],
    [
      "leaves a parent at its limit",
      { accounts: [weeklyAccount("parent", 0, 144), weeklyAccount("other", 60, 30)] },
      "other",
    ],
    [
      "leaves a parent whose login has ended",
      { accounts: [lapsedAccount("parent"), weeklyAccount("other", 60, 144)] },
      "other",
    ],
    [
      "leaves a parent kept for chats a person sends",
      {
        accounts: [weeklyAccount("parent", 60, 30), weeklyAccount("other", 60, 144)],
        interactiveOnly: ["parent"],
      },
      "other",
    ],
  ];

  it.effect.each(cases)("%s", ([, scene, expected]) =>
    Effect.gen(function* () {
      const accounts = yield* askRouting(scene, [], (routing) =>
        routing.accountsWithRoom({
          driver: ACCOUNT_ORDER_DRIVER,
          projectId,
          model: ACCOUNT_ORDER_MODEL,
          background: true,
          parentInstanceId: ProviderInstanceId.make("parent"),
        }),
      );

      assert.equal(accounts[0]?.instanceId, expected);
    }),
  );
});
