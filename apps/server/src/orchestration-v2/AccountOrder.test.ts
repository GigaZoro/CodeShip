import { assert, describe, it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  ACCOUNT_ORDER_CASES,
  ACCOUNT_ORDER_DRIVER,
  ACCOUNT_ORDER_MODEL,
  ACCOUNT_ORDER_NOW,
  orderedAccount,
  payPerUseAccount,
  weeklyAccount,
} from "@t3tools/shared/testing/accountOrder";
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
const onSignedOut: ModelSelection = { ...onLimited, instanceId: signedOut.instanceId };
const limitedCodex: ServerProvider = {
  ...weeklyAccount("codex", 0, 100),
  driver: codex,
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
};
const onCodex: ModelSelection = { instanceId: limitedCodex.instanceId, model: "gpt-5.4" };

const settingsFor = (providers: ReadonlyArray<ServerProvider>) => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: Object.fromEntries(
    providers.map(({ instanceId, driver }) => [instanceId, { driver }]),
  ),
  providerInstanceFailoverOrder: providers.map(({ instanceId }) => instanceId),
  failoverLimitedThreads: true,
});

const contextFor = (providers: ReadonlyArray<ServerProvider>) => ({
  settings: settingsFor(providers),
  providers,
  recordedLimits: new Map(),
  mcpSignInsNeeded: new Map<ProviderInstanceId, ReadonlyArray<string>>(),
  nowMs: ACCOUNT_ORDER_NOW,
  projectId,
});

const search = (providers: ReadonlyArray<ServerProvider>) => ({
  ...contextFor(providers),
  driver: ACCOUNT_ORDER_DRIVER,
  model: ACCOUNT_ORDER_MODEL,
});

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

const signedOutThread: ProjectionStore.ProjectionSignedOutCandidate = {
  id: threadId,
  projectId,
  providerInstanceId: signedOut.instanceId,
  modelSelection: onSignedOut,
  archivedAt: null,
  settledOverride: null,
  snoozedUntil: null,
  latestRunId: runId,
  latestRunProviderInstanceId: signedOut.instanceId,
  latestRunCompletedAt: stoppedAt,
  latestRunUserMessageId: MessageId.make("message:account-order"),
  workDone: false,
  authRefreshFailovers: 0,
  message: { text: "Go on", context: { version: 1, records: [] }, attachments: [] },
};

const recheck = (reach: AccountRouting.LimitReach) => ({
  threadLimited: true,
  staysOnAccount: false,
  runtimeMode: undefined,
  reach,
});

const launch = (
  accounts: ReadonlyArray<ServerProvider>,
  overrides: Partial<Parameters<typeof AccountRouting.failoverLimitedLaunch>[0]> = {},
) =>
  AccountRouting.failoverLimitedLaunch({
    ...contextFor([limited, ...accounts]),
    selection: onLimited,
    ...overrides,
  }).selection;

const recover = (
  accounts: ReadonlyArray<ServerProvider>,
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
) => {
  const context = contextFor([limited, ...accounts]);
  const command = limitFailoverCommand({
    ...context,
    settings: { ...context.settings, redeemUsageResets: false },
    thread: { ...limitedThread, ...overrides },
  });
  return command?.type === "message.dispatch" ? command.modelSelection : undefined;
};

type Path = readonly [
  name: string,
  target: (accounts: ReadonlyArray<ServerProvider>) => ModelSelection | undefined,
];

/** Every way work reaches an account that nobody named. */
const PATHS: ReadonlyArray<Path> = [
  ["a launch that names a limited account", (accounts) => launch(accounts)],
  [
    "a scheduled launch that names a limited account",
    (accounts) => launch(accounts, { scheduled: true }),
  ],
  [
    "a launch whose provider is at its limit",
    (accounts) => {
      const context = contextFor([limitedCodex, limited, ...accounts]);
      return AccountRouting.failoverLimitedLaunch({
        ...context,
        settings: { ...context.settings, fallbackModelSelection: onLimited },
        selection: onCodex,
      }).selection;
    },
  ],
  [
    "a message to a limited chat on a fixed account",
    (accounts) => launch(accounts, { recheck: recheck({ kind: "any_provider" }) }),
  ],
  [
    "a message to a limited delegate",
    (accounts) => launch(accounts, { recheck: recheck({ kind: "own_provider" }) }),
  ],
  [
    "a message to a limited scheduled run",
    (accounts) =>
      launch(accounts, {
        scheduled: true,
        recheck: recheck({ kind: "saved_fallbacks", selections: [] }),
      }),
  ],
  ["usage-limit recovery of a chat on a fixed account", (accounts) => recover(accounts)],
  [
    "usage-limit recovery of an Auto chat",
    (accounts) => recover(accounts, { modelSelection: { ...onLimited, quotaAwareAuto: true } }),
  ],
  [
    "usage-limit recovery of a scheduled run",
    (accounts) => recover(accounts, { scheduledFallbacks: { workDone: false, selections: [] } }),
  ],
  [
    "a saved fallback whose own account is at its limit",
    (accounts) =>
      AccountRouting.scheduledFallbackFailoverTarget(
        {
          ...contextFor([limitedCodex, limited, ...accounts]),
          selection: onCodex,
          fallbackModelSelections: [onLimited],
        },
        undefined,
      ),
  ],
  [
    "a message to a started Auto chat",
    (accounts) => {
      const route = AccountRouting.startedAutoRoute({
        ...contextFor([limited, ...accounts]),
        selection: { ...onLimited, quotaAwareAuto: true },
      });
      return route.kind === "same_provider" ? route.selection : undefined;
    },
  ],
  [
    "a chat whose account signed out",
    (accounts) => {
      const command = signedOutFailoverCommand({
        ...contextFor([signedOut, ...accounts]),
        thread: signedOutThread,
      });
      return command?.type === "message.dispatch" ? command.modelSelection : undefined;
    },
  ],
];

describe("the order in which work reaches the accounts of one provider", () => {
  describe.each(ACCOUNT_ORDER_CASES)("$name", ({ accounts, expected }) => {
    it.effect("a delegate that names only the provider", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(ACCOUNT_ORDER_NOW);
        const providers = [limited, ...accounts];
        const layer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest(settingsFor(providers)),
              Layer.mock(ProviderMcp.ProviderMcp)({
                discover: () => Effect.succeedSome([]),
                listLoaded: () => Effect.succeedSome([]),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                getRunsUnderwayOn: () => Effect.succeed([]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
            ),
          ),
        );
        const ranked = yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          return yield* routing.accountsWithRoom({
            driver: ACCOUNT_ORDER_DRIVER,
            projectId,
            model: ACCOUNT_ORDER_MODEL,
          });
        }).pipe(Effect.provide(layer));

        assert.deepEqual(
          ranked.map(({ instanceId }) => String(instanceId)),
          [...expected],
        );
      }),
    );

    it.each(PATHS)("%s", (_name, target) => {
      assert.equal(target(accounts)?.instanceId, expected[0]);
    });
  });

  it("keeps an account that needs an MCP sign-in behind a signed-in one whose week ends later", () => {
    const sooner = weeklyAccount("sooner", 60, 30);
    const later = weeklyAccount("later", 61, 144);

    const ranked = AccountRouting.accountsWithRoom({
      ...search([sooner, later]),
      mcpSignInsNeeded: new Map([[sooner.instanceId, ["linear"]]]),
    });

    assert.deepEqual(
      ranked.map(({ instanceId }) => instanceId),
      [later.instanceId, sooner.instanceId],
    );
  });

  it("sends a burst of launches to the next account once the first has no room for more", () => {
    const providers = [weeklyAccount("later", 61, 144), weeklyAccount("sooner", 60, 30)];
    const activeRuns = new Map<ProviderInstanceId, number>();

    for (let started = 0; started < 14; started += 1) {
      const first = AccountRouting.accountsWithRoom({ ...search(providers), activeRuns })[0]!;
      activeRuns.set(first.instanceId, (activeRuns.get(first.instanceId) ?? 0) + 1);
    }

    assert.deepEqual(Object.fromEntries(activeRuns), { sooner: 10, later: 4 });
  });

  it("never moves a chat to a pay-per-use account", () => {
    const paid = payPerUseAccount("api", "available");

    const targets = PATHS.map(([name, target]) => [name, target([paid])?.instanceId]);

    assert.deepEqual(
      targets.filter(([, instanceId]) => instanceId === paid.instanceId),
      [],
    );
  });
});
