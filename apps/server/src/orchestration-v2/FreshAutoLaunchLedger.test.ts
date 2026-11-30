import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountRouting from "./AccountRouting.ts";
import { FreshAutoLaunchLedger } from "./FreshAutoLaunchLedger.ts";
import type { FreshAutoSelectionInput } from "./FreshAutoSelector.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const projectId = ProjectId.make("project-ab7421");
const claudeA = ProviderInstanceId.make("claude_a");
const claudeB = ProviderInstanceId.make("claude_b");
const codexA = ProviderInstanceId.make("codex_a");
const antigravityA = ProviderInstanceId.make("antigravity_a");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const antigravityDriver = ProviderDriverKind.make("antigravity");

const NOW_MS = Date.parse("2026-11-30T12:00:00.000Z");

function makeProvider(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly limited?: boolean;
  readonly checkedAt?: string;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    displayName: input.instanceId,
    status: "ready",
    enabled: true,
    installed: true,
    version: "1.0.0",
    checkedAt: input.checkedAt ?? "2026-11-30T11:55:00.000Z",
    auth: { status: "authenticated", funding: "included" },
    models: [
      {
        slug: input.model,
        name: input.model,
        aliases: [],
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: input.checkedAt ?? "2026-11-30T11:55:00.000Z",
      usageAllowed: input.limited !== true,
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: input.limited === true ? 100 : 10,
          resetsAt: "2026-12-07T00:00:00.000Z",
          observedAt: input.checkedAt ?? "2026-11-30T11:55:00.000Z",
        },
      ],
    },
  };
}

function makeSelectionInput(
  providers: ReadonlyArray<ServerProvider>,
  nowMs = NOW_MS,
): FreshAutoSelectionInput {
  return {
    projectId,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        providers.map((provider) => [
          provider.instanceId,
          { driver: provider.driver, enabled: true },
        ]),
      ),
      providerInstanceFailoverOrder: providers.map((provider) => provider.instanceId),
    },
    providers,
    recordedLimits: new Map(),
    mcpSignInsNeeded: new Map(),
    nowMs,
  };
}

describe("FreshAutoLaunchLedger (AB#7421)", () => {
  it("spreads burst concurrent launches evenly across providers and accounts without waiting on provider acceptance", () => {
    const ledger = new FreshAutoLaunchLedger();
    const providers = [
      makeProvider({ instanceId: claudeA, driver: claudeDriver, model: "claude-opus-4-6" }),
      makeProvider({ instanceId: claudeB, driver: claudeDriver, model: "claude-opus-4-6" }),
      makeProvider({ instanceId: codexA, driver: codexDriver, model: "gpt-5.4" }),
      makeProvider({ instanceId: antigravityA, driver: antigravityDriver, model: "gemini-4-neon" }),
    ];
    const input = makeSelectionInput(providers);

    const picks = Array.from({ length: 6 }, (_, index) =>
      ledger.admit(input, { launchId: `burst-${index + 1}` }),
    );
    assert.isTrue(picks.every((pick) => pick.status === "selected" && !pick.reused));
    const drivers = picks.map((pick) =>
      pick.status === "selected" ? pick.candidate?.driver : null,
    );
    const countsByDriver = new Map<string, number>();
    for (const driver of drivers) {
      countsByDriver.set(driver!, (countsByDriver.get(driver!) ?? 0) + 1);
    }
    assert.equal(countsByDriver.get(claudeDriver), 2);
    assert.equal(countsByDriver.get(codexDriver), 2);
    assert.equal(countsByDriver.get(antigravityDriver), 2);

    // Within claudeAgent, both accounts receive 1 launch each.
    const claudeInstances = picks
      .filter((pick) => pick.status === "selected" && pick.candidate?.driver === claudeDriver)
      .map((pick) => (pick.status === "selected" ? pick.selection.instanceId : null));
    assert.deepEqual(new Set(claudeInstances), new Set([claudeA, claudeB]));
  });

  it("reuses bound route for duplicate launchId without double-charging", () => {
    const ledger = new FreshAutoLaunchLedger();
    const providers = [
      makeProvider({ instanceId: claudeA, driver: claudeDriver, model: "claude-opus-4-6" }),
      makeProvider({ instanceId: codexA, driver: codexDriver, model: "gpt-5.4" }),
    ];
    const input = makeSelectionInput(providers);

    const first = ledger.admit(input, { launchId: "cmd-dup-1" });
    const dup = ledger.admit(input, { launchId: "cmd-dup-1" });
    assert.equal(first.status, "selected");
    assert.equal(dup.status, "selected");
    if (first.status === "selected" && dup.status === "selected") {
      assert.isFalse(first.reused);
      assert.isTrue(dup.reused);
      assert.deepEqual(dup.selection, first.selection);
    }

    const snap = ledger.snapshot();
    assert.equal(snap.providerStarts.get(claudeDriver), 1);
    assert.equal(snap.accountStarts.get(claudeA), 1);
    assert.equal(snap.providerStarts.get(codexDriver), undefined);
  });

  it("releases charge exactly once on failed_start, cancelled, and superseded_failover before acceptance", () => {
    const ledger = new FreshAutoLaunchLedger();
    const providers = [
      makeProvider({ instanceId: claudeA, driver: claudeDriver, model: "claude-opus-4-6" }),
      makeProvider({ instanceId: codexA, driver: codexDriver, model: "gpt-5.4" }),
    ];
    const input = makeSelectionInput(providers);

    const first = ledger.admit(input, { launchId: "cmd-fail-1" });
    assert.equal(first.status, "selected");
    if (first.status !== "selected") return;
    assert.equal(first.selection.instanceId, claudeA);

    const runId = RunId.make("run-fail-1");
    const threadId = ThreadId.make("thread-fail-1");
    assert.isTrue(
      ledger.attachRun({ launchId: "cmd-fail-1", runId, threadId, nowMs: NOW_MS + 10 }),
    );

    // Reconcile failed_start twice (idempotent, never underflows).
    ledger.reconcile({ runId, outcome: "failed_start", nowMs: NOW_MS + 20 });
    ledger.reconcile({ runId, outcome: "failed_start", nowMs: NOW_MS + 30 });

    const snap = ledger.snapshot();
    assert.equal(snap.providerStarts.get(claudeDriver), undefined);
    assert.equal(snap.accountStarts.get(claudeA), undefined);
    assert.equal(ledger.getBound("cmd-fail-1"), undefined);

    // Cancelled launch also releases cleanly.
    const second = ledger.admit(input, { launchId: "cmd-cancel-1" });
    assert.equal(second.status, "selected");
    ledger.reconcile({ launchId: "cmd-cancel-1", outcome: "cancelled", nowMs: NOW_MS + 40 });
    assert.equal(ledger.snapshot().providerStarts.size, 0);

    // Superseded pre-send failover releases old reservation so replacement bears only 1 charge.
    const third = ledger.admit(input, { launchId: "cmd-presend-1" });
    assert.equal(third.status, "selected");
    ledger.reconcile({
      launchId: "cmd-presend-1",
      outcome: "superseded_failover",
      nowMs: NOW_MS + 50,
    });
    assert.equal(ledger.snapshot().providerStarts.size, 0);
  });

  it("keeps bound owner pinned on uncertain provider acceptance so retries return to that owner once", () => {
    const ledger = new FreshAutoLaunchLedger();
    const providers = [
      makeProvider({ instanceId: claudeA, driver: claudeDriver, model: "claude-opus-4-6" }),
      makeProvider({ instanceId: codexA, driver: codexDriver, model: "gpt-5.4" }),
    ];
    const input = makeSelectionInput(providers);

    const first = ledger.admit(input, { launchId: "cmd-uncertain-1" });
    assert.equal(first.status, "selected");
    if (first.status !== "selected") return;
    const runId = RunId.make("run-uncertain-1");
    ledger.attachRun({ launchId: "cmd-uncertain-1", runId, nowMs: NOW_MS + 10 });

    // Provider acceptance is uncertain (not a confirmed pre-send refusal).
    ledger.reconcile({ runId, outcome: "uncertain_acceptance", nowMs: NOW_MS + 20 });

    // A subsequent failed_start or stale prune MUST NOT drop the pinned uncertain binding.
    ledger.reconcile({ runId, outcome: "failed_start", nowMs: NOW_MS + 30 });
    assert.equal(ledger.pruneStaleAdmitted(NOW_MS + 60 * 60 * 1000), 0);

    // Retry with same launchId returns to the SAME bound owner once, without double-charging.
    const retry = ledger.admit(input, { launchId: "cmd-uncertain-1" });
    assert.equal(retry.status, "selected");
    if (retry.status === "selected") {
      assert.isTrue(retry.reused);
      assert.deepEqual(retry.selection, first.selection);
    }
    assert.equal(ledger.snapshot().providerStarts.get(claudeDriver), 1);
  });

  it("reconciles late usage readings without double-penalizing, while live usage limits immediately redirect fresh siblings", () => {
    const ledger = new FreshAutoLaunchLedger();
    const initialProviders = [
      makeProvider({
        instanceId: claudeA,
        driver: claudeDriver,
        model: "claude-opus-4-6",
        checkedAt: "2026-11-30T11:55:00.000Z",
      }),
      makeProvider({
        instanceId: codexA,
        driver: codexDriver,
        model: "gpt-5.4",
        checkedAt: "2026-11-30T11:55:00.000Z",
      }),
    ];
    const first = ledger.admit(makeSelectionInput(initialProviders, NOW_MS), {
      launchId: "cmd-late-1",
    });
    assert.equal(first.status, "selected");
    if (first.status !== "selected") return;
    assert.equal(first.selection.instanceId, claudeA);
    assert.isFalse(ledger.findRecord({ launchId: "cmd-late-1" })?.usageReconciled);

    // Late usage reading arrives after admission with room still available: reconciles once without double charge.
    const laterReadingProviders = [
      makeProvider({
        instanceId: claudeA,
        driver: claudeDriver,
        model: "claude-opus-4-6",
        checkedAt: "2026-11-30T12:01:00.000Z",
      }),
      makeProvider({
        instanceId: codexA,
        driver: codexDriver,
        model: "gpt-5.4",
        checkedAt: "2026-11-30T12:01:00.000Z",
      }),
    ];
    assert.equal(ledger.reconcileUsageReadings(laterReadingProviders), 1);
    assert.isTrue(ledger.findRecord({ launchId: "cmd-late-1" })?.usageReconciled);
    assert.equal(ledger.snapshot().providerStarts.get(claudeDriver), 1);

    // Usage change marks claudeA limited: fresh sibling immediately redirects to codexA.
    const claudeLimitedProviders = [
      makeProvider({
        instanceId: claudeA,
        driver: claudeDriver,
        model: "claude-opus-4-6",
        limited: true,
        checkedAt: "2026-11-30T12:02:00.000Z",
      }),
      makeProvider({
        instanceId: codexA,
        driver: codexDriver,
        model: "gpt-5.4",
        checkedAt: "2026-11-30T12:02:00.000Z",
      }),
    ];
    const sibling1 = ledger.admit(makeSelectionInput(claudeLimitedProviders, NOW_MS + 120_000), {
      launchId: "cmd-sibling-1",
    });
    const sibling2 = ledger.admit(makeSelectionInput(claudeLimitedProviders, NOW_MS + 120_000), {
      launchId: "cmd-sibling-2",
    });
    assert.equal(sibling1.status, "selected");
    assert.equal(sibling2.status, "selected");
    if (sibling1.status === "selected" && sibling2.status === "selected") {
      assert.equal(sibling1.selection.instanceId, codexA);
      assert.equal(sibling2.selection.instanceId, codexA);
    }
  });

  it("reconciles server restart by clearing stale unaccepted reservations and hydrating active runs idempotently without counting native subagents", () => {
    const ledger = new FreshAutoLaunchLedger();
    const providers = [
      makeProvider({ instanceId: claudeA, driver: claudeDriver, model: "claude-opus-4-6" }),
      makeProvider({ instanceId: codexA, driver: codexDriver, model: "gpt-5.4" }),
    ];
    const input = makeSelectionInput(providers, NOW_MS);

    // Stale unaccepted reservation left before restart.
    ledger.admit(input, { launchId: "stale-pre-restart" });

    const activeRunId = RunId.make("run-live-1");
    const activeThreadId = ThreadId.make("thread-live-1");
    const nativeSubagentRunId = RunId.make("run-native-child-1");
    const nativeSubagentThreadId = ThreadId.make("thread-native-child-1");

    const firstPass = ledger.reconcileRestart(
      [
        {
          runId: activeRunId,
          threadId: activeThreadId,
          driver: codexDriver,
          selection: { instanceId: codexA, model: "gpt-5.4", autoAccount: true },
          isNativeSubagent: false,
        },
        {
          runId: nativeSubagentRunId,
          threadId: nativeSubagentThreadId,
          driver: codexDriver,
          selection: { instanceId: codexA, model: "gpt-5.4", autoAccount: true },
          isNativeSubagent: true,
        },
      ],
      NOW_MS + 5_000,
    );
    assert.equal(firstPass.releasedStale, 1);
    assert.equal(firstPass.hydratedRuns, 1);

    // Calling reconcileRestart again is idempotent (no double-charge).
    const secondPass = ledger.reconcileRestart(
      [
        {
          runId: activeRunId,
          threadId: activeThreadId,
          driver: codexDriver,
          selection: { instanceId: codexA, model: "gpt-5.4", autoAccount: true },
          isNativeSubagent: false,
        },
      ],
      NOW_MS + 6_000,
    );
    assert.equal(secondPass.releasedStale, 0);
    assert.equal(secondPass.hydratedRuns, 0);

    const snap = ledger.snapshot();
    assert.equal(snap.providerStarts.get(claudeDriver), undefined);
    assert.equal(snap.providerStarts.get(codexDriver), 1);
    assert.equal(snap.accountStarts.get(codexA), 1);
  });

  it("prunes abandoned unaccepted reservations after staleAdmittedMs", () => {
    const ledger = new FreshAutoLaunchLedger({ staleAdmittedMs: 1_000 });
    const providers = [
      makeProvider({ instanceId: claudeA, driver: claudeDriver, model: "claude-opus-4-6" }),
    ];
    ledger.admit(makeSelectionInput(providers, NOW_MS), { launchId: "abandoned-1" });
    assert.equal(ledger.snapshot().providerStarts.get(claudeDriver), 1);

    assert.equal(ledger.pruneStaleAdmitted(NOW_MS + 500), 0);
    assert.equal(ledger.pruneStaleAdmitted(NOW_MS + 1_000), 1);
    assert.equal(ledger.snapshot().providerStarts.get(claudeDriver), undefined);
  });

  it.effect(
    "live AccountRouting layer serializes concurrent duplicate launchId calls and spreads concurrent distinct burst launches",
    () =>
      Effect.gen(function* () {
        const providers = [
          makeProvider({ instanceId: claudeA, driver: claudeDriver, model: "claude-opus-4-6" }),
          makeProvider({ instanceId: codexA, driver: codexDriver, model: "gpt-5.4" }),
        ];
        const deps = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeA]: { driver: claudeDriver },
              [codexA]: { driver: codexDriver },
            },
            providerInstanceFailoverOrder: [claudeA, codexA],
            defaultModelSelection: {
              instanceId: claudeA,
              model: "claude-opus-4-6",
              quotaAwareAuto: true,
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        );
        const routingLayer = AccountRouting.layer.pipe(Layer.provide(deps));

        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;

          // Concurrent duplicate requests with the same launchId bind once and return the same route.
          const [dup1, dup2, dup3] = yield* Effect.all(
            [
              routing.selectFreshAuto!({
                projectId,
                launchId: "concurrent-dup",
                discoverMcpSignIns: false,
              }),
              routing.selectFreshAuto!({
                projectId,
                launchId: "concurrent-dup",
                discoverMcpSignIns: false,
              }),
              routing.selectFreshAuto!({
                projectId,
                launchId: "concurrent-dup",
                discoverMcpSignIns: false,
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(dup1.status, "selected");
          assert.equal(dup2.status, "selected");
          assert.equal(dup3.status, "selected");
          if (
            dup1.status === "selected" &&
            dup2.status === "selected" &&
            dup3.status === "selected"
          ) {
            assert.deepEqual(dup2.selection, dup1.selection);
            assert.deepEqual(dup3.selection, dup1.selection);
          }

          // A distinct sibling launch immediately picks the other provider.
          const sibling = yield* routing.selectFreshAuto!({
            projectId,
            launchId: "concurrent-sibling",
            discoverMcpSignIns: false,
          });
          assert.equal(sibling.status, "selected");
          if (dup1.status === "selected" && sibling.status === "selected") {
            assert.notEqual(sibling.selection.instanceId, dup1.selection.instanceId);
          }

          // Reconciling a failed start releases its charge so the next launch reuses that provider.
          yield* routing.reconcileAutoLaunch!({
            launchId: "concurrent-sibling",
            outcome: "failed_start",
          });
          const afterRelease = yield* routing.selectFreshAuto!({
            projectId,
            launchId: "after-release",
            discoverMcpSignIns: false,
          });
          assert.equal(afterRelease.status, "selected");
          if (sibling.status === "selected" && afterRelease.status === "selected") {
            assert.equal(afterRelease.selection.instanceId, sibling.selection.instanceId);
          }

          // Started Auto run retains autoAccount:true (and clears quotaAwareAuto) so AB#7314
          // authorized recovery (AccountRouting.route) can still move it when its bound account
          // hits a usage limit after start.
          assert.isTrue(afterRelease.status === "selected");
          if (afterRelease.status === "selected") {
            assert.equal(afterRelease.selection.autoAccount, true);
            assert.equal(afterRelease.selection.quotaAwareAuto, undefined);
          }
        }).pipe(Effect.provide(routingLayer));
      }),
  );

  it.effect(
    "preserves AB#7314 started-run authorized recovery after a bound Auto run hits a usage limit",
    () =>
      Effect.gen(function* () {
        let claudeLimited = false;
        const providers = () => [
          makeProvider({
            instanceId: claudeA,
            driver: claudeDriver,
            model: "claude-opus-4-6",
            limited: claudeLimited,
          }),
          makeProvider({
            instanceId: codexA,
            driver: codexDriver,
            model: "gpt-5.4",
          }),
        ];
        const deps = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers()),
          }),
          ServerSettings.layerTest({
            failoverLimitedThreads: true,
            autoModeProvider: claudeDriver,
            providerInstances: {
              [claudeA]: { driver: claudeDriver },
              [codexA]: { driver: codexDriver },
            },
            providerInstanceFailoverOrder: [claudeA, codexA],
            defaultModelSelection: {
              instanceId: claudeA,
              model: "claude-opus-4-6",
              quotaAwareAuto: true,
            },
            autoModeModels: {
              [claudeDriver]: { model: "claude-opus-4-6" },
              [codexDriver]: { model: "gpt-5.4" },
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        );
        const routingLayer = AccountRouting.layer.pipe(Layer.provide(deps));

        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const bound = yield* routing.selectFreshAuto!({
            projectId,
            launchId: "launch-for-7314",
            discoverMcpSignIns: false,
          });
          assert.equal(bound.status, "selected");
          if (bound.status !== "selected") return;
          assert.equal(bound.selection.instanceId, claudeA);

          const runId = RunId.make("run-7314");
          const threadId = ThreadId.make("thread-7314");
          yield* routing.attachAutoLaunchRun!({ launchId: "launch-for-7314", runId, threadId });
          yield* routing.reconcileAutoLaunch!({ runId, threadId, outcome: "accepted" });

          // Now the bound account becomes usage-limited after the run started; authorized recovery moves it.
          claudeLimited = true;
          const recovered = yield* routing.route({
            selection: bound.selection,
            projectId,
            currentInstanceId: claudeA,
            started: true,
            requesterThreadId: threadId,
          });
          assert.equal(recovered.selection.instanceId, codexA);
          assert.isNotNull(recovered.move);
        }).pipe(Effect.provide(routingLayer));
      }),
  );
});
