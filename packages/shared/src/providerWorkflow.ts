import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  AnyCompatibleWorkflowParticipantTarget,
  NamedWorkflowParticipantTarget,
  ProviderWorkflowRequirements,
  WorkflowParticipantFallback,
  WorkflowParticipantRequirement,
  WorkflowParticipantTarget,
  WorkflowStageRequirement,
} from "@t3tools/contracts/providerWorkflow";

/**
 * Caller-supplied candidate in an active provider roster.
 * Callers pass whatever drivers, instances, models, and efforts are currently configured
 * and runnable — nothing here assumes a fixed provider set or seat count.
 */
export interface WorkflowRosterCandidate {
  readonly driver: ProviderDriverKind;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly available?: boolean | undefined;
}

export interface BrainstormSeatRequest {
  readonly id?: string | undefined;
  /** Explicit driver for a named seat, or omitted for an interchangeable seat. */
  readonly driver?: ProviderDriverKind | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** Whether this seat may be dropped if unavailable (defaults to true for adaptive panels). */
  readonly allowDropParticipant?: boolean | undefined;
  /** Whether this seat may share a provider with another seat if needed. */
  readonly allowSameProviderFallback?: boolean | undefined;
  readonly fallbackTargets?: ReadonlyArray<WorkflowParticipantTarget> | undefined;
}

export interface BrainstormWorkflowInput {
  /** Caller-supplied seats (e.g. Neon, Opus, Astra at their highest supported efforts, or a named pair). */
  readonly seats: ReadonlyArray<BrainstormSeatRequest>;
  /** Include a cross-provider critique stage (default true when at least 2 seats can participate). */
  readonly includeCritiqueStage?: boolean | undefined;
  /**
   * Synthesis only counts as a remaining run obligation when it actually requires a separate run.
   * When false or omitted, synthesis is inline (separateRun: false) and consumes zero extra capacity.
   */
  readonly separateSynthesisRun?: boolean | undefined;
  /** Optional explicit synthesis target when separateSynthesisRun is true. */
  readonly synthesisTarget?: WorkflowParticipantTarget | undefined;
  /**
   * Minimum participants required per active stage.
   * Defaults to 1 when seats are adaptive (allowDropParticipant: true), or seats.length when strict.
   */
  readonly minParticipants?: number | undefined;
  readonly completedStageIds?: ReadonlyArray<string> | undefined;
}

export interface IndependentReviewWorkflowInput {
  /** Driver(s) that authored the work and should not review it unless fallback permits. */
  readonly authorDrivers: ReadonlyArray<ProviderDriverKind>;
  /** Optional explicit reviewer target; when omitted, any compatible distinct driver is requested. */
  readonly reviewerTarget?: WorkflowParticipantTarget | undefined;
  readonly allowSameProviderFallback?: boolean | undefined;
  readonly allowDropParticipant?: boolean | undefined;
  readonly fallbackTargets?: ReadonlyArray<WorkflowParticipantTarget> | undefined;
  /** Optional number of independent reviewers (default 1). */
  readonly reviewerCount?: number | undefined;
  readonly completedStageIds?: ReadonlyArray<string> | undefined;
}

export interface RemainingWorkflowObligations {
  readonly remainingStages: ReadonlyArray<WorkflowStageRequirement>;
  /** Every participant slot in remaining stages that actually requires a separate run. */
  readonly separateRunParticipants: ReadonlyArray<{
    readonly stageId: string;
    readonly stageKind: WorkflowStageRequirement["kind"];
    readonly participant: WorkflowParticipantRequirement;
  }>;
  /** Named drivers that are strictly required (cannot be dropped and have no alternate-driver fallback). */
  readonly strictNamedDrivers: ReadonlyArray<ProviderDriverKind>;
  /** All drivers referenced by remaining separate-run primary or fallback named targets. */
  readonly referencedNamedDrivers: ReadonlyArray<ProviderDriverKind>;
  /** Total separate runs requested at full capacity across remaining stages. */
  readonly totalSeparateRuns: number;
  /** Minimum separate runs required across remaining stages after permitted drops. */
  readonly minSeparateRuns: number;
}

export interface AssignedWorkflowParticipant {
  readonly participantId: string;
  readonly role: WorkflowParticipantRequirement["role"];
  readonly candidate: WorkflowRosterCandidate;
  readonly usedFallback: boolean;
  readonly sameProviderFallback: boolean;
}

export interface StageRosterEvaluation {
  readonly stageId: string;
  readonly stageKind: WorkflowStageRequirement["kind"];
  readonly satisfied: boolean;
  readonly degraded: boolean;
  readonly assigned: ReadonlyArray<AssignedWorkflowParticipant>;
  readonly droppedParticipantIds: ReadonlyArray<string>;
  readonly unsatisfiedParticipantIds: ReadonlyArray<string>;
}

export interface WorkflowRosterEvaluation {
  readonly feasible: boolean;
  readonly degraded: boolean;
  readonly stages: ReadonlyArray<StageRosterEvaluation>;
  readonly distinctDriversUsed: ReadonlyArray<ProviderDriverKind>;
}

const isSeparateRun = (participant: WorkflowParticipantRequirement): boolean =>
  participant.separateRun !== false;

const targetMatchesCandidate = (
  target: WorkflowParticipantTarget,
  candidate: WorkflowRosterCandidate,
): boolean => {
  if (candidate.available === false) return false;
  if (target.kind === "named") {
    if (candidate.driver !== target.driver) return false;
    if (target.instanceId !== undefined && candidate.instanceId !== target.instanceId) return false;
    if (
      target.model !== undefined &&
      candidate.model !== undefined &&
      candidate.model !== target.model
    ) {
      return false;
    }
    if (
      target.effort !== undefined &&
      candidate.effort !== undefined &&
      candidate.effort !== target.effort
    ) {
      return false;
    }
    return true;
  }
  if (
    target.allowedDrivers !== undefined &&
    target.allowedDrivers.length > 0 &&
    !target.allowedDrivers.includes(candidate.driver)
  ) {
    return false;
  }
  if (target.excludedDrivers !== undefined && target.excludedDrivers.includes(candidate.driver)) {
    return false;
  }
  if (
    target.excludedInstanceIds !== undefined &&
    candidate.instanceId !== undefined &&
    target.excludedInstanceIds.includes(candidate.instanceId)
  ) {
    return false;
  }
  if (
    target.model !== undefined &&
    candidate.model !== undefined &&
    candidate.model !== target.model
  ) {
    return false;
  }
  if (
    target.effort !== undefined &&
    candidate.effort !== undefined &&
    candidate.effort !== target.effort
  ) {
    return false;
  }
  return true;
};

const makeTargetForSeat = (seat: BrainstormSeatRequest): WorkflowParticipantTarget => {
  if (seat.driver !== undefined) {
    const named: NamedWorkflowParticipantTarget = {
      kind: "named",
      driver: seat.driver,
      ...(seat.instanceId !== undefined ? { instanceId: seat.instanceId } : {}),
      ...(seat.model !== undefined ? { model: seat.model } : {}),
      ...(seat.effort !== undefined ? { effort: seat.effort } : {}),
    };
    return named;
  }
  const anyTarget: AnyCompatibleWorkflowParticipantTarget = {
    kind: "any_compatible",
    ...(seat.model !== undefined ? { model: seat.model } : {}),
    ...(seat.effort !== undefined ? { effort: seat.effort } : {}),
  };
  return anyTarget;
};

/**
 * Bridge existing scheduled-task `delegates: ReadonlyArray<ProviderDriverKind>`
 * (and optional coordinator driver) into declarative workflow requirements.
 */
export function workflowFromScheduledDelegates(input: {
  readonly delegates: ReadonlyArray<ProviderDriverKind>;
  readonly coordinatorDriver?: ProviderDriverKind | null | undefined;
  readonly allowDropParticipant?: boolean | undefined;
}): ProviderWorkflowRequirements {
  const uniqueDelegates = [...new Set(input.delegates)];
  const allowDrop = input.allowDropParticipant === true;
  const stages: Array<WorkflowStageRequirement> = [];

  if (input.coordinatorDriver !== undefined && input.coordinatorDriver !== null) {
    stages.push({
      id: "coordinator",
      kind: "coordinator",
      participants: [
        {
          id: "coordinator-1",
          role: "coordinator",
          target: { kind: "named", driver: input.coordinatorDriver },
          fallback: {
            allowDropParticipant: false,
            allowSameProviderFallback: true,
          },
          separateRun: true,
        },
      ],
      minParticipants: 1,
      distinctProviders: false,
    });
  }

  if (uniqueDelegates.length > 0) {
    stages.push({
      id: "delegates",
      kind: "delegate",
      participants: uniqueDelegates.map((driver, index) => ({
        id: `delegate-${index + 1}-${driver}`,
        role: "delegate" as const,
        target: { kind: "named" as const, driver },
        fallback: {
          allowDropParticipant: allowDrop,
          allowSameProviderFallback: false,
        },
        separateRun: true,
      })),
      minParticipants: allowDrop ? Math.min(1, uniqueDelegates.length) : uniqueDelegates.length,
      distinctProviders: true,
    });
  }

  return {
    version: 1,
    workflowKind: "scheduled-delegates",
    stages,
  };
}

/**
 * Build declarative brainstorm workflow requirements from the caller's actual roster choices.
 * Supports adaptive N-seat panels (e.g. Neon + Opus + Astra adapting 3 -> 2 -> 1), strict
 * explicitly named pairs (e.g. Claude + Codex), and inline vs separate synthesis.
 */
export function brainstormWorkflowRequirements(
  input: BrainstormWorkflowInput,
): ProviderWorkflowRequirements {
  const seats = input.seats;
  const allStrict = seats.length > 0 && seats.every((seat) => seat.allowDropParticipant === false);
  const minParticipants =
    input.minParticipants ?? (seats.length === 0 ? 0 : allStrict ? seats.length : 1);

  const makeParticipants = (
    stagePrefix: string,
    role: "ideator" | "critic",
  ): Array<WorkflowParticipantRequirement> =>
    seats.map((seat, index) => {
      const allowDrop = seat.allowDropParticipant ?? !allStrict;
      const fallback: WorkflowParticipantFallback = {
        allowDropParticipant: allowDrop,
        allowSameProviderFallback: seat.allowSameProviderFallback ?? false,
        ...(seat.fallbackTargets !== undefined && seat.fallbackTargets.length > 0
          ? { fallbackTargets: seat.fallbackTargets }
          : {}),
      };
      return {
        id: seat.id ? `${stagePrefix}-${seat.id}` : `${stagePrefix}-seat-${index + 1}`,
        role,
        target: makeTargetForSeat(seat),
        fallback,
        separateRun: true,
      };
    });

  const stages: Array<WorkflowStageRequirement> = [
    {
      id: "ideas",
      kind: "ideas",
      participants: makeParticipants("ideas", "ideator"),
      minParticipants: Math.min(minParticipants, seats.length),
      distinctProviders: seats.length > 1,
    },
  ];

  const includeCritique = input.includeCritiqueStage ?? seats.length > 1;
  if (includeCritique && seats.length > 0) {
    stages.push({
      id: "critique",
      kind: "critique",
      participants: makeParticipants("critique", "critic"),
      // Single-provider adaptive brainstorm can skip/drop extra critique seats down to minParticipants
      minParticipants: Math.min(minParticipants, seats.length),
      distinctProviders: seats.length > 1,
    });
  }

  const separateSynthesis = input.separateSynthesisRun === true;
  stages.push({
    id: "synthesis",
    kind: "synthesis",
    participants: [
      {
        id: "synthesis-1",
        role: "synthesizer",
        target: input.synthesisTarget ?? { kind: "any_compatible" },
        fallback: {
          allowDropParticipant: false,
          allowSameProviderFallback: true,
        },
        separateRun: separateSynthesis,
      },
    ],
    minParticipants: separateSynthesis ? 1 : 0,
    distinctProviders: false,
  });

  const distinctNamedDrivers = new Set(
    seats
      .map((seat) => seat.driver)
      .filter((driver): driver is ProviderDriverKind => driver !== undefined),
  );

  return {
    version: 1,
    workflowKind: "brainstorm",
    stages,
    ...(input.completedStageIds !== undefined && input.completedStageIds.length > 0
      ? { completedStageIds: input.completedStageIds }
      : {}),
    ...(distinctNamedDrivers.size > 0
      ? { desiredDistinctProviders: distinctNamedDrivers.size }
      : seats.length > 0
        ? { desiredDistinctProviders: seats.length }
        : {}),
  };
}

/**
 * Build declarative independent-review workflow requirements for arbitrary provider rosters.
 */
export function independentReviewWorkflowRequirements(
  input: IndependentReviewWorkflowInput,
): ProviderWorkflowRequirements {
  const reviewerCount = Math.max(1, input.reviewerCount ?? 1);
  const allowSameProviderFallback = input.allowSameProviderFallback ?? false;
  const allowDropParticipant = input.allowDropParticipant ?? false;
  const authorDrivers = [...new Set(input.authorDrivers)];

  const primaryTarget: WorkflowParticipantTarget =
    input.reviewerTarget ??
    ({
      kind: "any_compatible",
      ...(authorDrivers.length > 0 ? { excludedDrivers: authorDrivers } : {}),
    } satisfies AnyCompatibleWorkflowParticipantTarget);

  const fallbackTargets: Array<WorkflowParticipantTarget> = [
    ...(input.fallbackTargets ?? []),
    ...(allowSameProviderFallback && input.reviewerTarget === undefined
      ? [{ kind: "any_compatible" as const }]
      : []),
  ];

  const participants: Array<WorkflowParticipantRequirement> = Array.from(
    { length: reviewerCount },
    (_, index) => ({
      id: `reviewer-${index + 1}`,
      role: "reviewer" as const,
      target: primaryTarget,
      fallback: {
        allowDropParticipant,
        allowSameProviderFallback,
        ...(fallbackTargets.length > 0 ? { fallbackTargets } : {}),
      },
      separateRun: true,
    }),
  );

  return {
    version: 1,
    workflowKind: "independent-review",
    stages: [
      {
        id: "review",
        kind: "review",
        participants,
        minParticipants: allowDropParticipant ? Math.min(1, reviewerCount) : reviewerCount,
        distinctProviders: true,
        ...(authorDrivers.length > 0 ? { distinctFromDrivers: authorDrivers } : {}),
      },
    ],
    ...(input.completedStageIds !== undefined && input.completedStageIds.length > 0
      ? { completedStageIds: input.completedStageIds }
      : {}),
    desiredDistinctProviders: reviewerCount,
  };
}

/**
 * Compute remaining run obligations after excluding completed stages and inline
 * (separateRun: false) participants such as inline synthesis.
 */
export function remainingWorkflowObligations(
  workflow: ProviderWorkflowRequirements,
): RemainingWorkflowObligations {
  const completed = new Set(workflow.completedStageIds ?? []);
  const remainingStages = workflow.stages.filter((stage) => !completed.has(stage.id));

  const separateRunParticipants: Array<{
    readonly stageId: string;
    readonly stageKind: WorkflowStageRequirement["kind"];
    readonly participant: WorkflowParticipantRequirement;
  }> = [];
  const strictNamedDrivers = new Set<ProviderDriverKind>();
  const referencedNamedDrivers = new Set<ProviderDriverKind>();
  let minSeparateRuns = 0;

  for (const stage of remainingStages) {
    const activeParticipants = stage.participants.filter(isSeparateRun);
    if (activeParticipants.length === 0) continue;

    minSeparateRuns += Math.min(stage.minParticipants, activeParticipants.length);

    for (const participant of activeParticipants) {
      separateRunParticipants.push({
        stageId: stage.id,
        stageKind: stage.kind,
        participant,
      });

      if (participant.target.kind === "named") {
        const targetDriver = participant.target.driver;
        referencedNamedDrivers.add(targetDriver);
        const hasAlternateDriverFallback = (participant.fallback.fallbackTargets ?? []).some(
          (fallback) =>
            fallback.kind === "any_compatible" ||
            (fallback.kind === "named" && fallback.driver !== targetDriver),
        );
        if (!participant.fallback.allowDropParticipant && !hasAlternateDriverFallback) {
          strictNamedDrivers.add(targetDriver);
        }
      }

      for (const fallback of participant.fallback.fallbackTargets ?? []) {
        if (fallback.kind === "named") {
          referencedNamedDrivers.add(fallback.driver);
        }
      }
    }
  }

  return {
    remainingStages,
    separateRunParticipants,
    strictNamedDrivers: [...strictNamedDrivers],
    referencedNamedDrivers: [...referencedNamedDrivers],
    totalSeparateRuns: separateRunParticipants.length,
    minSeparateRuns,
  };
}

/**
 * Evaluate whether a caller-supplied roster can satisfy all remaining workflow stages,
 * respecting named targets, interchangeable targets, distinct-provider constraints,
 * explicit fallbacks, and permitted participant drops.
 */
export function evaluateWorkflowAgainstRoster(
  workflow: ProviderWorkflowRequirements,
  roster: ReadonlyArray<WorkflowRosterCandidate>,
): WorkflowRosterEvaluation {
  const obligations = remainingWorkflowObligations(workflow);
  const stageEvaluations: Array<StageRosterEvaluation> = [];
  const distinctDriversUsed = new Set<ProviderDriverKind>();
  let overallFeasible = true;
  let overallDegraded = false;

  for (const stage of obligations.remainingStages) {
    const activeParticipants = stage.participants.filter(isSeparateRun);
    if (activeParticipants.length === 0) {
      stageEvaluations.push({
        stageId: stage.id,
        stageKind: stage.kind,
        satisfied: true,
        degraded: false,
        assigned: [],
        droppedParticipantIds: [],
        unsatisfiedParticipantIds: [],
      });
      continue;
    }

    const forbiddenDrivers = new Set<ProviderDriverKind>(stage.distinctFromDrivers ?? []);
    const stageUsedDrivers = new Set<ProviderDriverKind>();
    const assigned: Array<AssignedWorkflowParticipant> = [];
    const droppedParticipantIds: Array<string> = [];
    const unsatisfiedParticipantIds: Array<string> = [];
    let stageDegraded = false;

    const findMatch = (
      target: WorkflowParticipantTarget,
      enforceDistinct: boolean,
    ): WorkflowRosterCandidate | null => {
      for (const candidate of roster) {
        if (!targetMatchesCandidate(target, candidate)) continue;
        if (enforceDistinct) {
          if (forbiddenDrivers.has(candidate.driver)) continue;
          if (stage.distinctProviders && stageUsedDrivers.has(candidate.driver)) continue;
        }
        return candidate;
      }
      return null;
    };

    for (const participant of activeParticipants) {
      let chosen: WorkflowRosterCandidate | null = findMatch(participant.target, true);
      let usedFallback = false;
      let sameProviderFallback = false;

      if (chosen === null && participant.fallback.fallbackTargets) {
        for (const fallbackTarget of participant.fallback.fallbackTargets) {
          const match = findMatch(fallbackTarget, true);
          if (match !== null) {
            chosen = match;
            usedFallback = true;
            break;
          }
        }
      }

      if (chosen === null && participant.fallback.allowSameProviderFallback) {
        const relaxedPrimary = findMatch(participant.target, false);
        if (relaxedPrimary !== null) {
          chosen = relaxedPrimary;
          usedFallback = true;
          sameProviderFallback = true;
        } else if (participant.fallback.fallbackTargets) {
          for (const fallbackTarget of participant.fallback.fallbackTargets) {
            const relaxedFallback = findMatch(fallbackTarget, false);
            if (relaxedFallback !== null) {
              chosen = relaxedFallback;
              usedFallback = true;
              sameProviderFallback = true;
              break;
            }
          }
        }
      }

      if (chosen !== null) {
        stageUsedDrivers.add(chosen.driver);
        distinctDriversUsed.add(chosen.driver);
        if (usedFallback) stageDegraded = true;
        assigned.push({
          participantId: participant.id,
          role: participant.role,
          candidate: chosen,
          usedFallback,
          sameProviderFallback,
        });
      } else if (participant.fallback.allowDropParticipant) {
        droppedParticipantIds.push(participant.id);
        stageDegraded = true;
      } else {
        unsatisfiedParticipantIds.push(participant.id);
      }
    }

    const stageSatisfied =
      unsatisfiedParticipantIds.length === 0 && assigned.length >= stage.minParticipants;
    if (!stageSatisfied) overallFeasible = false;
    if (stageDegraded) overallDegraded = true;

    stageEvaluations.push({
      stageId: stage.id,
      stageKind: stage.kind,
      satisfied: stageSatisfied,
      degraded: stageDegraded,
      assigned,
      droppedParticipantIds,
      unsatisfiedParticipantIds,
    });
  }

  return {
    feasible: overallFeasible,
    degraded: overallDegraded,
    stages: stageEvaluations,
    distinctDriversUsed: [...distinctDriversUsed],
  };
}
