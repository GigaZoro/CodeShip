import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import {
  brainstormWorkflowRequirements,
  evaluateWorkflowAgainstRoster,
  independentReviewWorkflowRequirements,
  remainingWorkflowObligations,
  workflowFromScheduledDelegates,
  type WorkflowRosterCandidate,
} from "./providerWorkflow.ts";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const OPENCODE = ProviderDriverKind.make("opencode");
const CUSTOM_FOURTH = ProviderDriverKind.make("acme-frontier");

describe("providerWorkflow requirements and roster evaluation", () => {
  it("models an adaptive 3-seat Neon/Opus/Astra brainstorm that gracefully adapts 3 -> 2 -> 1 without hard-coded pairs", () => {
    const workflow = brainstormWorkflowRequirements({
      seats: [
        {
          id: "neon",
          driver: ANTIGRAVITY,
          model: "gemini-4-neon",
          effort: "xhigh",
          allowDropParticipant: true,
        },
        {
          id: "opus",
          driver: CLAUDE,
          model: "claude-opus-5-5",
          effort: "max",
          allowDropParticipant: true,
        },
        {
          id: "astra",
          driver: CODEX,
          model: "gpt-6.2-astra",
          effort: "xhigh",
          allowDropParticipant: true,
        },
      ],
      includeCritiqueStage: true,
      separateSynthesisRun: false,
    });

    // Inline synthesis must NOT count as a separate run obligation
    const obligations = remainingWorkflowObligations(workflow);
    expect(obligations.totalSeparateRuns).toBe(6); // 3 ideas + 3 critique; 0 for inline synthesis
    expect(obligations.minSeparateRuns).toBe(2); // 1 idea + 1 critique on single-provider adaptation
    expect(obligations.strictNamedDrivers).toEqual([]); // all seats adaptive

    const fullRoster: ReadonlyArray<WorkflowRosterCandidate> = [
      { driver: ANTIGRAVITY, model: "gemini-4-neon", effort: "xhigh", available: true },
      { driver: CLAUDE, model: "claude-opus-5-5", effort: "max", available: true },
      { driver: CODEX, model: "gpt-6.2-astra", effort: "xhigh", available: true },
    ];
    const fullEval = evaluateWorkflowAgainstRoster(workflow, fullRoster);
    expect(fullEval.feasible).toBe(true);
    expect(fullEval.degraded).toBe(false);
    expect(fullEval.distinctDriversUsed).toEqual([ANTIGRAVITY, CLAUDE, CODEX]);

    // Drop to 2 providers (Opus unavailable)
    const twoRoster = fullRoster.map((c) => (c.driver === CLAUDE ? { ...c, available: false } : c));
    const twoEval = evaluateWorkflowAgainstRoster(workflow, twoRoster);
    expect(twoEval.feasible).toBe(true);
    expect(twoEval.degraded).toBe(true);
    expect(twoEval.distinctDriversUsed).toEqual([ANTIGRAVITY, CODEX]);

    // Adapt all the way to 1 provider (only Neon available)
    const oneRoster = fullRoster.map((c) =>
      c.driver === ANTIGRAVITY ? c : { ...c, available: false },
    );
    const oneEval = evaluateWorkflowAgainstRoster(workflow, oneRoster);
    expect(oneEval.feasible).toBe(true);
    expect(oneEval.degraded).toBe(true);
    expect(oneEval.distinctDriversUsed).toEqual([ANTIGRAVITY]);

    // Zero providers available -> infeasible
    const emptyEval = evaluateWorkflowAgainstRoster(workflow, []);
    expect(emptyEval.feasible).toBe(false);
  });

  it("honors an explicitly named strict Claude-Codex pair and rejects single-provider degradation", () => {
    const workflow = brainstormWorkflowRequirements({
      seats: [
        { id: "claude", driver: CLAUDE, model: "claude-opus-5-5", allowDropParticipant: false },
        { id: "codex", driver: CODEX, model: "gpt-6.2-astra", allowDropParticipant: false },
      ],
      includeCritiqueStage: true,
      separateSynthesisRun: false,
    });

    const obligations = remainingWorkflowObligations(workflow);
    expect(obligations.strictNamedDrivers).toEqual([CLAUDE, CODEX]);

    // Both available -> feasible without degradation
    const bothEval = evaluateWorkflowAgainstRoster(workflow, [
      { driver: CLAUDE, model: "claude-opus-5-5" },
      { driver: CODEX, model: "gpt-6.2-astra" },
    ]);
    expect(bothEval.feasible).toBe(true);
    expect(bothEval.degraded).toBe(false);

    // Even if Neon + a 4th custom provider are available, an explicitly named Claude-Codex pair is NOT satisfied without Codex
    const missingCodexEval = evaluateWorkflowAgainstRoster(workflow, [
      { driver: CLAUDE, model: "claude-opus-5-5" },
      { driver: ANTIGRAVITY, model: "gemini-4-neon" },
      { driver: CUSTOM_FOURTH, model: "acme-1" },
    ]);
    expect(missingCodexEval.feasible).toBe(false);
  });

  it("counts synthesis only when it actually requires a separate run and drops completed stages", () => {
    const inlineWorkflow = brainstormWorkflowRequirements({
      seats: [{ driver: CLAUDE }, { driver: CODEX }],
      includeCritiqueStage: false,
      separateSynthesisRun: false,
    });
    const separateWorkflow = brainstormWorkflowRequirements({
      seats: [{ driver: CLAUDE }, { driver: CODEX }],
      includeCritiqueStage: false,
      separateSynthesisRun: true,
      synthesisTarget: { kind: "named", driver: ANTIGRAVITY },
    });

    expect(remainingWorkflowObligations(inlineWorkflow).totalSeparateRuns).toBe(2);
    expect(remainingWorkflowObligations(separateWorkflow).totalSeparateRuns).toBe(3);
    expect(remainingWorkflowObligations(separateWorkflow).strictNamedDrivers).toEqual([
      ANTIGRAVITY,
    ]);

    // Once ideas completes, only the separate synthesis run remains
    const afterIdeas = remainingWorkflowObligations({
      ...separateWorkflow,
      completedStageIds: ["ideas"],
    });
    expect(afterIdeas.totalSeparateRuns).toBe(1);
    expect(afterIdeas.remainingStages.map((s) => s.id)).toEqual(["synthesis"]);
  });

  it("distinguishes differently scoped independent-review requests across arbitrary provider rosters", () => {
    // 1. Interchangeable distinct reviewer: accepts an arbitrary 4th driver supplied by the caller
    const genericReview = independentReviewWorkflowRequirements({
      authorDrivers: [CLAUDE],
      allowSameProviderFallback: false,
    });
    const genericEval = evaluateWorkflowAgainstRoster(genericReview, [
      { driver: CLAUDE },
      { driver: CUSTOM_FOURTH, instanceId: ProviderInstanceId.make("acme_1") },
    ]);
    expect(genericEval.feasible).toBe(true);
    expect(genericEval.degraded).toBe(false);
    expect(genericEval.distinctDriversUsed).toEqual([CUSTOM_FOURTH]);

    // When only the author driver is available and same-provider fallback is disallowed -> infeasible
    const blockedEval = evaluateWorkflowAgainstRoster(genericReview, [{ driver: CLAUDE }]);
    expect(blockedEval.feasible).toBe(false);

    // 2. Independent review permitting same-provider fallback degrades honestly to the author driver
    const fallbackReview = independentReviewWorkflowRequirements({
      authorDrivers: [CLAUDE],
      allowSameProviderFallback: true,
    });
    const degradedEval = evaluateWorkflowAgainstRoster(fallbackReview, [{ driver: CLAUDE }]);
    expect(degradedEval.feasible).toBe(true);
    expect(degradedEval.degraded).toBe(true);
    expect(degradedEval.stages[0]?.assigned[0]?.sameProviderFallback).toBe(true);

    // 3. Explicitly named reviewer with dynamic fallback to an alternate driver
    const namedWithFallback = independentReviewWorkflowRequirements({
      authorDrivers: [CODEX],
      reviewerTarget: { kind: "named", driver: CLAUDE, effort: "max" },
      fallbackTargets: [{ kind: "named", driver: OPENCODE }],
      allowSameProviderFallback: false,
    });
    const fallbackUsedEval = evaluateWorkflowAgainstRoster(namedWithFallback, [
      { driver: CODEX },
      { driver: OPENCODE },
    ]);
    expect(fallbackUsedEval.feasible).toBe(true);
    expect(fallbackUsedEval.degraded).toBe(true);
    expect(fallbackUsedEval.distinctDriversUsed).toEqual([OPENCODE]);

    // 4. Multi-reviewer (2 distinct reviewers) with arbitrary 4-provider roster
    const twoReviewerRequest = independentReviewWorkflowRequirements({
      authorDrivers: [ANTIGRAVITY],
      reviewerCount: 2,
      allowSameProviderFallback: false,
    });
    const twoReviewerEval = evaluateWorkflowAgainstRoster(twoReviewerRequest, [
      { driver: ANTIGRAVITY },
      { driver: OPENCODE },
      { driver: CUSTOM_FOURTH },
    ]);
    expect(twoReviewerEval.feasible).toBe(true);
    expect(twoReviewerEval.distinctDriversUsed).toEqual([OPENCODE, CUSTOM_FOURTH]);
  });

  it("bridges existing scheduled delegate-provider requirements into declarative workflow requirements", () => {
    const strictScheduled = workflowFromScheduledDelegates({
      coordinatorDriver: CLAUDE,
      delegates: [CODEX, CUSTOM_FOURTH, CODEX],
    });
    const strictObligations = remainingWorkflowObligations(strictScheduled);
    expect(strictObligations.strictNamedDrivers).toEqual([CLAUDE, CODEX, CUSTOM_FOURTH]);
    expect(strictObligations.totalSeparateRuns).toBe(3);

    const adaptiveScheduled = workflowFromScheduledDelegates({
      delegates: [CLAUDE, CODEX],
      allowDropParticipant: true,
    });
    expect(remainingWorkflowObligations(adaptiveScheduled).strictNamedDrivers).toEqual([]);
    expect(evaluateWorkflowAgainstRoster(adaptiveScheduled, [{ driver: CODEX }]).feasible).toBe(
      true,
    );
  });
});
