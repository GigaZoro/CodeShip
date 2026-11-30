import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";

import {
  computeCrossProviderPreservation,
  CrossProviderWorkflowLedger,
  evaluateAdaptivePanelFeasibility,
  type CrossProviderCapacityEvidence,
  type CrossProviderPreservationInput,
} from "./CrossProviderReservation.ts";
import {
  createFreshAutoRotationState,
  selectFreshAutoCandidate,
  type FreshAutoSelectionInput,
  type FreshAutoSelectionResult,
} from "./FreshAutoSelector.ts";

const MINUTE = 60_000;
const NOW_ISO = "2026-11-30T10:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const isoAfter = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + ms));

const PROJECT_ID = ProjectId.make("project:cross-provider-preservation");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CURSOR = ProviderDriverKind.make("cursor");

function makeProvider(
  instanceId: string,
  driver: ProviderDriverKind,
  modelSlug: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", funding: "included" },
    checkedAt: isoAfter(-MINUTE),
    models: [
      {
        slug: modelSlug,
        name: modelSlug,
        aliases: [],
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeSettings(providers: ReadonlyArray<ServerProvider>): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    failoverLimitedThreads: false,
    providerInstances: Object.fromEntries(
      providers.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, enabled: true },
      ]),
    ),
    providerInstanceFailoverOrder: providers.map((provider) => provider.instanceId),
  };
}

function makeFreshInput(
  providers: ReadonlyArray<ServerProvider>,
  preservation?: CrossProviderPreservationInput,
): FreshAutoSelectionInput {
  return {
    projectId: PROJECT_ID,
    settings: makeSettings(providers),
    providers,
    recordedLimits: new Map(),
    mcpSignInsNeeded: new Map(),
    nowMs: NOW_MS,
    ...(preservation === undefined ? {} : { preservation }),
  };
}

function expectSelected(
  result: FreshAutoSelectionResult,
): Extract<FreshAutoSelectionResult, { readonly status: "selected" }> {
  assert.strictEqual(result.status, "selected");
  if (result.status !== "selected") {
    throw new Error("Expected selected fresh Auto candidate");
  }
  return result;
}

function makeCapacityMap(
  entries: ReadonlyArray<readonly [string, number | null]>,
): ReadonlyMap<ProviderInstanceId, CrossProviderCapacityEvidence> {
  return new Map(
    entries.map(([id, turns]) => [ProviderInstanceId.make(id), { estimatedRemainingTurns: turns }]),
  );
}

describe("CrossProviderReservation", () => {
  it("steers flexible work away from a scarce participant prospectively while an included peer has room", () => {
    const opus = makeProvider("claude-main", CLAUDE, "claude-opus-5-5");
    const astra = makeProvider("codex-main", CODEX, "gpt-5.4");
    const neon = makeProvider("antigravity-main", ANTIGRAVITY, "gemini-4-neon");
    const providers = [opus, astra, neon];
    const rotation = createFreshAutoRotationState();

    const capacity = makeCapacityMap([
      ["claude-main", 2],
      ["codex-main", 2],
      ["antigravity-main", 10],
    ]);

    const pickedDrivers: Array<ProviderDriverKind> = [];
    for (let i = 0; i < 4; i += 1) {
      const result = expectSelected(
        selectFreshAutoCandidate(
          makeFreshInput(providers, {
            prospective: { enabled: true, turnsPerParticipant: 2 },
            capacityByInstance: capacity,
          }),
          rotation,
        ),
      );
      pickedDrivers.push(result.candidate.driver);
      assert.strictEqual(result.preservation?.mode, "prospective");
      assert.isTrue(result.preservation?.protectedDrivers.has(CLAUDE));
      assert.isTrue(result.preservation?.protectedDrivers.has(CODEX));
    }

    assert.deepStrictEqual(pickedDrivers, [ANTIGRAVITY, ANTIGRAVITY, ANTIGRAVITY, ANTIGRAVITY]);
  });

  it("lets a sole usable provider continue real work without stalling", () => {
    const opus = makeProvider("claude-main", CLAUDE, "claude-opus-5-5");
    const rotation = createFreshAutoRotationState();

    const result = expectSelected(
      selectFreshAutoCandidate(
        makeFreshInput([opus], {
          prospective: { enabled: true, turnsPerParticipant: 2 },
          capacityByInstance: makeCapacityMap([["claude-main", 1]]),
        }),
        rotation,
      ),
    );
    assert.strictEqual(result.candidate.driver, CLAUDE);
    assert.strictEqual(result.preservation?.soleProviderFallback, true);
  });

  it("replaces provisional allowance with declared obligations instead of double-counting", () => {
    const opus = makeProvider("claude-main", CLAUDE, "claude-opus-5-5");
    const astra = makeProvider("codex-main", CODEX, "gpt-5.4");
    const neon = makeProvider("antigravity-main", ANTIGRAVITY, "gemini-4-neon");
    const ledger = new CrossProviderWorkflowLedger();

    // Active workflow only needs 1 turn from Opus; Opus has 2 turns left.
    // Under double-counting (provisional 2 + declared 1 = 3), Opus would look scarce,
    // but replacing provisional allowance leaves 2 - 1 - 1 = 0 spare turns, so Opus is usable.
    ledger.declare({
      workflowId: "wf-review-1",
      kind: "review",
      ownerThreadId: ThreadId.make("thread-owner-1"),
      stage: "round-1",
      requirements: [{ driver: CLAUDE, remainingTurns: 1 }],
      nowMs: NOW_MS,
    });

    const capacity = makeCapacityMap([
      ["claude-main", 2],
      ["codex-main", 2],
      ["antigravity-main", 10],
    ]);

    const result = expectSelected(
      selectFreshAutoCandidate(
        makeFreshInput([opus, astra, neon], {
          activeWorkflows: ledger.activeWorkflows(),
          prospective: { enabled: true, turnsPerParticipant: 2 },
          capacityByInstance: capacity,
        }),
        createFreshAutoRotationState(),
      ),
    );
    assert.strictEqual(result.preservation?.mode, "declared_obligations");
    assert.isFalse(result.preservation?.protectedDrivers.has(CLAUDE));
    assert.isFalse(result.preservation?.protectedDrivers.has(CODEX));
  });

  it("sends unrelated work to healthy Neon when Opus and Astra each have 2 turns needed for an active 2-round panel", () => {
    const opus = makeProvider("claude-main", CLAUDE, "claude-opus-5-5");
    const astra = makeProvider("codex-main", CODEX, "gpt-5.4");
    const neon = makeProvider("antigravity-main", ANTIGRAVITY, "gemini-4-neon");
    const providers = [opus, astra, neon];
    const ledger = new CrossProviderWorkflowLedger();

    ledger.declare({
      workflowId: "panel-2-round",
      kind: "brainstorm",
      ownerThreadId: ThreadId.make("thread-panel"),
      stage: "round-1",
      requirements: [
        { driver: CLAUDE, remainingTurns: 2 },
        { driver: CODEX, remainingTurns: 2 },
      ],
      nowMs: NOW_MS,
    });

    const capacity = makeCapacityMap([
      ["claude-main", 2],
      ["codex-main", 2],
      ["antigravity-main", 12],
    ]);

    // Unrelated work goes to Neon.
    const unrelatedRotation = createFreshAutoRotationState();
    for (let i = 0; i < 3; i += 1) {
      const unrelated = expectSelected(
        selectFreshAutoCandidate(
          makeFreshInput(providers, {
            activeWorkflows: ledger.activeWorkflows(),
            capacityByInstance: capacity,
          }),
          unrelatedRotation,
        ),
      );
      assert.strictEqual(unrelated.candidate.driver, ANTIGRAVITY);
    }

    // The panel itself is not steered away from its own seats.
    const panelLaunch = expectSelected(
      selectFreshAutoCandidate(
        makeFreshInput(providers, {
          activeWorkflows: ledger.activeWorkflows(),
          requestWorkflowId: "panel-2-round",
          capacityByInstance: capacity,
        }),
        createFreshAutoRotationState(),
      ),
    );
    assert.strictEqual(panelLaunch.candidate.driver, CLAUDE);
    assert.strictEqual(panelLaunch.preservation?.reason, "request_serves_active_workflow");
  });

  it("rechecks at each stage, releases unused commitments on completion or cancellation, recovers after restart, and keeps still-running children pinned across wait timeouts", () => {
    const ledger = new CrossProviderWorkflowLedger();
    const owner = ThreadId.make("thread-brainstorm");
    const childOpus = RunId.make("run-opus-r1");
    const childAstra = RunId.make("run-astra-r1");

    ledger.declare({
      workflowId: "wf-stage",
      kind: "brainstorm",
      ownerThreadId: owner,
      stage: "round-1",
      requirements: [
        { driver: CLAUDE, remainingTurns: 2 },
        { driver: CODEX, remainingTurns: 2 },
      ],
      nowMs: NOW_MS,
    });
    assert.isTrue(ledger.attachChildRun("wf-stage", childOpus, NOW_MS + 100));
    assert.isTrue(ledger.attachChildRun("wf-stage", childAstra, NOW_MS + 100));

    // A wait timeout alone cannot free a still-running child.
    const afterTimeout = ledger.recordWaitTimeout("wf-stage", childOpus, NOW_MS + 200);
    assert.isDefined(afterTimeout);
    assert.isTrue(afterTimeout?.activeChildRunIds.includes(childOpus));
    assert.strictEqual(ledger.activeWorkflows().length, 1);

    // Non-terminal reconciliation keeps ownership pinned.
    ledger.reconcileChildRun({
      runId: childOpus,
      status: "running",
      driver: CLAUDE,
      nowMs: NOW_MS + 300,
    });
    assert.strictEqual(ledger.activeWorkflows()[0]?.requirements[0]?.remainingTurns, 2);

    // Durable restart recovery preserves live owners and live children, dropping dead workflows.
    ledger.declare({
      workflowId: "wf-dead",
      kind: "review",
      ownerThreadId: ThreadId.make("thread-gone"),
      stage: "review",
      requirements: [{ driver: CURSOR, remainingTurns: 1 }],
      nowMs: NOW_MS + 350,
    });
    const persisted = ledger.snapshot();
    const recovered = new CrossProviderWorkflowLedger();
    recovered.reconcileRestart({
      persistedWorkflows: persisted,
      liveOwnerThreadIds: new Set([owner]),
      liveRunIds: new Set([childOpus]),
      nowMs: NOW_MS + 400,
    });
    assert.strictEqual(recovered.activeWorkflows().length, 1);
    assert.strictEqual(recovered.activeWorkflows()[0]?.workflowId, "wf-stage");
    assert.deepStrictEqual(recovered.activeWorkflows()[0]?.activeChildRunIds, [childOpus]);

    // Stage recheck narrows remaining obligations after round 1.
    recovered.updateStage({
      workflowId: "wf-stage",
      stage: "round-2",
      requirements: [
        { driver: CLAUDE, remainingTurns: 1 },
        { driver: CODEX, remainingTurns: 1 },
      ],
      activeChildRunIds: [],
      nowMs: NOW_MS + 500,
    });
    assert.strictEqual(recovered.activeWorkflows()[0]?.stage, "round-2");
    assert.strictEqual(recovered.activeWorkflows()[0]?.requirements[0]?.remainingTurns, 1);

    // Cancellation releases all unused commitments immediately.
    const cancelled = recovered.release("wf-stage", "cancelled", NOW_MS + 600);
    assert.strictEqual(cancelled?.status, "cancelled");
    assert.strictEqual(recovered.activeWorkflows().length, 0);
  });

  it("replays the same workload with and without a pending panel, including external consumption and round-1 failure", () => {
    const opus = makeProvider("claude-main", CLAUDE, "claude-opus-5-5");
    const astra = makeProvider("codex-main", CODEX, "gpt-5.4");
    const neon = makeProvider("antigravity-main", ANTIGRAVITY, "gemini-4-neon");
    const providers = [opus, astra, neon];

    function replay(withPendingPanel: boolean) {
      const remaining = new Map<string, number>([
        ["claude-main", 2],
        ["codex-main", 2],
        ["antigravity-main", 8],
      ]);
      const ledger = new CrossProviderWorkflowLedger();
      if (withPendingPanel) {
        ledger.declare({
          workflowId: "pending-panel",
          kind: "brainstorm",
          ownerThreadId: ThreadId.make("thread-replay"),
          stage: "round-1",
          requirements: [
            { driver: CLAUDE, remainingTurns: 2 },
            { driver: CODEX, remainingTurns: 2 },
          ],
          nowMs: NOW_MS,
        });
      }
      const rotation = createFreshAutoRotationState();
      for (let i = 0; i < 3; i += 1) {
        const cap = makeCapacityMap([...remaining.entries()]);
        const pick = expectSelected(
          selectFreshAutoCandidate(
            makeFreshInput(
              providers,
              withPendingPanel
                ? { activeWorkflows: ledger.activeWorkflows(), capacityByInstance: cap }
                : undefined,
            ),
            rotation,
          ),
        );
        remaining.set(
          pick.candidate.instanceId,
          (remaining.get(pick.candidate.instanceId) ?? 0) - 1,
        );
      }
      return remaining;
    }

    const withoutPanel = replay(false);
    const withPanel = replay(true);
    // Without preservation, rotation eats into Opus and Astra before the panel runs.
    assert.strictEqual(withoutPanel.get("claude-main"), 1);
    assert.strictEqual(withoutPanel.get("codex-main"), 1);
    // With preservation, Opus and Astra keep both turns for the panel while Neon absorbs unrelated work.
    assert.strictEqual(withPanel.get("claude-main"), 2);
    assert.strictEqual(withPanel.get("codex-main"), 2);
    assert.strictEqual(withPanel.get("antigravity-main"), 5);

    // External consumption + round-1 failure releasing unused obligations on the failed participant.
    const failureLedger = new CrossProviderWorkflowLedger();
    const runOpus = RunId.make("run-fail-opus");
    failureLedger.declare({
      workflowId: "wf-fail-r1",
      kind: "brainstorm",
      ownerThreadId: ThreadId.make("thread-fail"),
      stage: "round-1",
      requirements: [
        { driver: CLAUDE, remainingTurns: 2 },
        { driver: CODEX, remainingTurns: 2 },
      ],
      nowMs: NOW_MS,
    });
    failureLedger.attachChildRun("wf-fail-r1", runOpus, NOW_MS + 10);
    failureLedger.reconcileChildRun({
      runId: runOpus,
      status: "failed",
      driver: CLAUDE,
      releaseUnusedOnFailure: true,
      nowMs: NOW_MS + 20,
    });

    // External consumption leaves Opus at 1, Astra at 2, Neon at 6; only Astra remains protected now.
    const afterFailure = expectSelected(
      selectFreshAutoCandidate(
        makeFreshInput(providers, {
          activeWorkflows: failureLedger.activeWorkflows(),
          capacityByInstance: makeCapacityMap([
            ["claude-main", 1],
            ["codex-main", 2],
            ["antigravity-main", 6],
          ]),
        }),
        createFreshAutoRotationState(),
      ),
    );
    assert.isFalse(afterFailure.preservation?.protectedDrivers.has(CLAUDE));
    assert.isTrue(afterFailure.preservation?.protectedDrivers.has(CODEX));
  });

  it("never promises future execution or forces rejection of an adaptive panel when capacity is unknown", () => {
    const neon = makeProvider("antigravity-main", ANTIGRAVITY, "gemini-4-neon");
    const cursor = makeProvider("cursor-main", CURSOR, "cursor-composer");

    const feasibility = evaluateAdaptivePanelFeasibility({
      candidates: [
        {
          instanceId: neon.instanceId,
          driver: ANTIGRAVITY,
          onCredits: false,
          allowance: { meterStatus: "unknown" } as never,
        },
        {
          instanceId: cursor.instanceId,
          driver: CURSOR,
          onCredits: false,
          allowance: { meterStatus: "unmetered" } as never,
        },
      ],
      requirements: [
        { driver: ANTIGRAVITY, remainingTurns: 2 },
        { driver: CURSOR, remainingTurns: 2 },
      ],
    });

    assert.isTrue(feasibility.feasible);
    assert.isFalse(feasibility.promisesFutureExecution);
    assert.deepStrictEqual(feasibility.uncertainDrivers, [ANTIGRAVITY, CURSOR]);
    assert.deepStrictEqual(feasibility.insufficientDrivers, []);
  });

  it("handles non-Claude/Codex pairs and four eligible drivers generically without driver-name branching", () => {
    const neon = makeProvider("antigravity-main", ANTIGRAVITY, "gemini-4-neon");
    const cursor = makeProvider("cursor-main", CURSOR, "cursor-composer");
    const opus = makeProvider("claude-main", CLAUDE, "claude-opus-5-5");
    const astra = makeProvider("codex-main", CODEX, "gpt-5.4");

    // 1. Non-Claude/Codex pair (Antigravity + Cursor) in prospective preservation.
    const pairPick = expectSelected(
      selectFreshAutoCandidate(
        makeFreshInput([neon, cursor], {
          prospective: { enabled: true, turnsPerParticipant: 2 },
          capacityByInstance: makeCapacityMap([
            ["antigravity-main", 1],
            ["cursor-main", 9],
          ]),
        }),
        createFreshAutoRotationState(),
      ),
    );
    assert.strictEqual(pairPick.candidate.driver, CURSOR);
    assert.isTrue(pairPick.preservation?.protectedDrivers.has(ANTIGRAVITY));

    // 2. Four eligible drivers with a 3-driver workflow preserving Claude, Codex, and Cursor -> unrelated work goes to Antigravity.
    const ledger = new CrossProviderWorkflowLedger();
    ledger.declare({
      workflowId: "wf-4-driver",
      kind: "cross_provider",
      ownerThreadId: ThreadId.make("thread-4-driver"),
      stage: "round-1",
      requirements: [
        { driver: CLAUDE, remainingTurns: 2 },
        { driver: CODEX, remainingTurns: 2 },
        { driver: CURSOR, remainingTurns: 2 },
      ],
      nowMs: NOW_MS,
    });

    const fourPick = expectSelected(
      selectFreshAutoCandidate(
        makeFreshInput([opus, astra, neon, cursor], {
          activeWorkflows: ledger.activeWorkflows(),
          capacityByInstance: makeCapacityMap([
            ["claude-main", 2],
            ["codex-main", 2],
            ["cursor-main", 2],
            ["antigravity-main", 10],
          ]),
        }),
        createFreshAutoRotationState(),
      ),
    );
    assert.strictEqual(fourPick.candidate.driver, ANTIGRAVITY);
    assert.strictEqual(fourPick.preservation?.protectedDrivers.size, 3);

    // Direct pure check: computeCrossProviderPreservation handles empty candidates safely.
    const empty = computeCrossProviderPreservation([], { prospective: { enabled: true } });
    assert.deepStrictEqual(empty.preferred, []);
    assert.strictEqual(empty.mode, "none");
  });
});
