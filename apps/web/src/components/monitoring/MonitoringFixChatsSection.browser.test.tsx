import { RegistryContext } from "@effect/atom-react";
import { findingShareSeries, type MonitoringGroupEntry } from "@t3tools/client-runtime/monitoring";
import {
  ThreadId,
  WS_METHODS,
  type MonitoringFixChatInput,
  type MonitoringFixChatRecord,
  type MonitoringSetFixChatDismissedInput,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import "../../index.css";
import { MonitoringFixChatsSection } from "./MonitoringFixChatsSection";
import { MonitoringSparkline } from "./MonitoringSparkline";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

/** The app keeps a list it has loaded, so without this a test shows the one of an earlier test. */
const forgetFixChats = () =>
  appAtomRegistry.refresh(
    serverEnvironment.monitoringListFixChats({ environmentId: ENVIRONMENT_ID, input: {} }),
  );

it("loads fix chats only when opened, shows deleted status, and round-trips Not a fix and Undo", async () => {
  let listCalls = 0;
  let records: MonitoringFixChatRecord[] = [
    {
      threadId: ThreadId.make("monitoring-fix:open-1"),
      code: "slow_command",
      startedAt: "2026-11-20T10:00:00.000Z",
      scope: {
        view: {
          since: "2026-11-13T00:00:00.000Z",
          until: "2026-11-20T00:00:00.000Z",
          projectId: PROJECT_ID,
        },
      },
      environmentId: ENVIRONMENT_ID,
      analyzerVersion: 8,
      dismissedAt: null,
      snapshot: {
        hitChats: 14,
        scopeChats: 30,
        wastedMs: 3 * 60 * 60 * 1_000,
      },
      status: "running",
      settledAt: null,
      projectId: PROJECT_ID,
    },
    {
      threadId: ThreadId.make("monitoring-fix:deleted-2"),
      code: "run_failures",
      startedAt: "2026-11-19T10:00:00.000Z",
      scope: null,
      environmentId: ENVIRONMENT_ID,
      analyzerVersion: null,
      dismissedAt: null,
      snapshot: null,
      status: "deleted",
      settledAt: null,
      projectId: null,
    },
  ];

  const dismissCalls: MonitoringSetFixChatDismissedInput[] = [];
  const dismissReply = Promise.withResolvers<void>();

  using _env = installFakeEnvironment([], { monitoring: true });
  using _list = answerRpc(WS_METHODS.monitoringListFixChats, () => {
    listCalls += 1;
    return Effect.succeed({ fixChats: records });
  });
  using _dismiss = answerRpc(WS_METHODS.monitoringSetFixChatDismissed, (payload) => {
    const input = payload as MonitoringSetFixChatDismissedInput;
    dismissCalls.push(input);
    const dismissedAt = input.dismissed ? "2026-11-20T12:00:00.000Z" : null;
    records = records.map((record) =>
      record.threadId === input.threadId ? { ...record, dismissedAt } : record,
    );
    return Effect.promise(() => dismissReply.promise).pipe(
      Effect.as({ threadId: input.threadId, dismissedAt }),
    );
  });
  forgetFixChats();

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <MonitoringFixChatsSection projectTitleOfKey={() => "CodeShip"} />
    </RegistryContext.Provider>,
  );

  // Collapsed by default: no RPC fires before the user expands it.
  const trigger = screen.getByRole("button", { name: "Fix chats" });
  await expect.element(trigger).toBeVisible();
  expect(listCalls).toBe(0);

  await trigger.click();
  await expect.element(screen.getByRole("button", { name: "Fix chats (2)" })).toBeVisible();
  expect(listCalls).toBeGreaterThanOrEqual(1);

  await expect.element(screen.getByText("Slow commands")).toBeVisible();
  await expect.element(screen.getByText("Running")).toBeVisible();
  await expect.element(screen.getByText(/14 chats, 3h lost, 7 days, CodeShip/)).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open chat" })).toBeVisible();

  // Deleted fix chat stays listed as "Chat deleted" with no Open chat link.
  await expect.element(screen.getByText("Runs failed")).toBeVisible();
  await expect.element(screen.getByText("Chat deleted")).toBeVisible();
  expect(screen.getByRole("link", { name: "Open chat" }).elements()).toHaveLength(1);

  // Dismiss ("Not a fix") updates the count and shows Undo; Undo restores it.
  const notAFix = screen.getByRole("button", { name: "Not a fix" }).first();
  (await notAFix.findElement()).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(notAFix, { timeout: 2_000 }).toHaveAttribute("aria-disabled", "true");
  await expect.element(notAFix, { timeout: 2_000 }).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(dismissCalls).toHaveLength(1);
  dismissReply.resolve();
  await expect.element(screen.getByRole("button", { name: "Fix chats (1)" })).toBeVisible();
  const undo = screen.getByRole("button", { name: "Undo" });
  await expect.element(undo).toBeVisible();

  await undo.click();
  await expect.element(screen.getByRole("button", { name: "Fix chats (2)" })).toBeVisible();
});

it("renders honest verdicts for settled fix chats and lets Fix again link the previous fix chat", async () => {
  const previousId = ThreadId.make("monitoring-fix:settled-back");
  const startedPayloads: MonitoringFixChatInput[] = [];
  const startReply = Promise.withResolvers<{ readonly threadId: ThreadId }>();
  const records: MonitoringFixChatRecord[] = [
    {
      threadId: previousId,
      code: "slow_command",
      startedAt: "2026-11-10T10:00:00.000Z",
      scope: {
        view: {
          since: "2026-11-03T00:00:00.000Z",
          until: "2026-11-10T00:00:00.000Z",
          projectId: PROJECT_ID,
        },
      },
      environmentId: ENVIRONMENT_ID,
      analyzerVersion: 7,
      dismissedAt: null,
      snapshot: { hitChats: 20, scopeChats: 200, wastedMs: 60_000 },
      status: "settled",
      settledAt: "2026-11-12T00:00:00.000Z",
      projectId: PROJECT_ID,
    },
  ];

  using _env = installFakeEnvironment([], { monitoring: true });
  using _list = answerRpc(WS_METHODS.monitoringListFixChats, () =>
    Effect.succeed({ fixChats: records }),
  );
  using _outcome = answerRpc(WS_METHODS.monitoringFixOutcome, () =>
    Effect.succeed({
      status: "ready",
      code: "slow_command",
      fixMoment: "2026-11-12T00:00:00.000Z",
      multiEnvironment: false,
      baseline: {
        chats: 1_120,
        chatsHit: 112,
        days: 28,
        since: "2026-10-06T00:00:00.000Z",
        until: "2026-11-03T00:00:00.000Z",
      },
      baselineTooEarly: false,
      baselineHistoryDays: 28,
      after: {
        chats: 400,
        chatsHit: 64,
        days: 14,
        since: "2026-11-12T00:00:00.000Z",
        until: "2026-11-26T00:00:00.000Z",
      },
      afterBuckets: [
        {
          since: "2026-11-12T00:00:00.000Z",
          until: "2026-11-19T00:00:00.000Z",
          chats: 200,
          chatsHit: 30,
        },
        {
          since: "2026-11-19T00:00:00.000Z",
          until: "2026-11-26T00:00:00.000Z",
          chats: 200,
          chatsHit: 34,
        },
      ],
      integrity: { unanalyzed: 0, reopened: 0, deleted: 0 },
      analyzerVersionChanged: true,
      scopeFilters: {},
    }),
  );
  using _start = answerRpc(WS_METHODS.monitoringStartFixChat, (payload) => {
    startedPayloads.push(payload as MonitoringFixChatInput);
    return Effect.promise(() => startReply.promise);
  });
  forgetFixChats();

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <MonitoringFixChatsSection projectTitleOfKey={() => "CodeShip"} />
    </RegistryContext.Provider>,
  );

  await screen.getByRole("button", { name: "Fix chats" }).click();
  await expect.element(screen.getByText(/Back since/)).toBeVisible();
  await expect
    .element(screen.getByText("Monitoring counts differently since this fix."))
    .toBeVisible();

  (await screen.getByRole("button", { name: "Fix again" }).findElement()).focus();
  await userEvent.keyboard("{Enter}");
  const starting = screen.getByRole("button", { name: "Starting chat…" });
  await expect.element(starting, { timeout: 2_000 }).toBeVisible();
  await expect.element(starting, { timeout: 2_000 }).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  startReply.resolve({ threadId: ThreadId.make("monitoring-fix:retry-2") });
  await expect.poll(() => startedPayloads.length).toBe(1);
  expect(startedPayloads[0]?.previousFixThreadId).toBe(previousId);
});

it("renders a static share-of-chats-hit sparkline with fix ticks and Rare for low-volume codes", async () => {
  const zeroTime = {
    agentMs: 0,
    commandMs: 0,
    toolMs: 0,
    approvalMs: 0,
    queuedMs: 0,
    usageLimitMs: 0,
    delegateWaitMs: 0,
    userResponseMs: 0,
    idleMs: 0,
    settleTailMs: 0,
  };
  const zeroTokens = {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  const makeGroup = (day: string, chats: number, slowHits: number): MonitoringGroupEntry => ({
    environmentId: ENVIRONMENT_ID,
    group: {
      day,
      projectId: PROJECT_ID,
      kind: "interactive",
      model: "claude",
      lifetimesMs: Array.from({ length: chats }, () => 1_000),
      activesMs: Array.from({ length: chats }, () => 500),
      time: zeroTime,
      tokens: zeroTokens,
      costUsd: 0,
      unpricedTurns: 0,
      runs: chats,
      failedRuns: 0,
      userPrompts: chats,
      helpers: 0,
      findings:
        slowHits > 0
          ? [
              {
                code: "slow_command",
                severity: "high",
                chats: slowHits,
                occurrences: slowHits,
                wastedMs: 60_000,
              },
            ]
          : [],
      phases: [],
    },
  });
  const entries = [
    makeGroup("2026-11-01", 10, 3),
    makeGroup("2026-11-02", 10, 4),
    makeGroup("2026-11-03", 10, 2),
  ];
  const activeSparkline = findingShareSeries(entries, "slow_command", {
    fixDates: ["2026-11-02"],
  });
  const rareSparkline = findingShareSeries(entries, "reopened");

  await using screen = await render(
    <div>
      <MonitoringSparkline sparkline={activeSparkline} />
      <MonitoringSparkline sparkline={rareSparkline} />
    </div>,
    { router: false },
  );

  await expect
    .element(screen.getByRole("img", { name: "Share of chats hit, 7-day rolling, by day settled" }))
    .toBeVisible();
  await expect.element(screen.getByText("by day settled")).toBeVisible();
  await expect.element(screen.getByText("Rare")).toBeVisible();
});
