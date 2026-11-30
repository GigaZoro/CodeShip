import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import type { AccountAllowanceSnapshot } from "./AutoQuotaAllowance.ts";

type CrossProviderWorkflowKind = "brainstorm" | "review" | "cross_provider";

interface WorkflowParticipantRequirement {
  readonly driver: ProviderDriverKind;
  readonly remainingTurns: number;
  readonly optional?: boolean | undefined;
}

export interface DeclaredCrossProviderWorkflow {
  readonly workflowId: string;
  readonly ownerThreadId: ThreadId;
  readonly kind: CrossProviderWorkflowKind;
  readonly stage?: string | undefined;
  readonly status: "active" | "completed" | "cancelled";
  readonly requirements: ReadonlyArray<WorkflowParticipantRequirement>;
  readonly activeChildRunIds: ReadonlyArray<RunId>;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface DeclareCrossProviderWorkflowInput {
  readonly workflowId: string;
  readonly ownerThreadId: ThreadId;
  readonly kind: CrossProviderWorkflowKind;
  readonly stage?: string | undefined;
  readonly requirements: ReadonlyArray<WorkflowParticipantRequirement>;
  readonly activeChildRunIds?: ReadonlyArray<RunId> | undefined;
  readonly nowMs: number;
}

export interface UpdateCrossProviderWorkflowStageInput {
  readonly workflowId: string;
  readonly stage?: string | undefined;
  readonly requirements?: ReadonlyArray<WorkflowParticipantRequirement> | undefined;
  readonly remainingByDriver?: ReadonlyMap<ProviderDriverKind, number> | undefined;
  readonly completedDriver?: ProviderDriverKind | undefined;
  readonly completedTurns?: number | undefined;
  readonly activeChildRunIds?: ReadonlyArray<RunId> | undefined;
  readonly nowMs: number;
}

interface CrossProviderProspectivePolicy {
  readonly enabled: boolean;
  /** Minimum distinct providers preserved for one bounded prospective cross-provider workflow. */
  readonly minParticipants?: number | undefined;
  /** Bounded turns softly protected per scarce participant before any workflow is accepted. */
  readonly turnsPerParticipant?: number | undefined;
}

export interface CrossProviderCapacityEvidence {
  /** Locally estimated remaining comparable contributions; null/undefined means unknown capacity. */
  readonly estimatedRemainingTurns: number | null;
}

interface CrossProviderPreservationCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly onCredits: boolean;
  readonly allowance: AccountAllowanceSnapshot;
}

export interface CrossProviderPreservationInput {
  /** Active accepted workflows whose remaining obligations replace prospective allowance. */
  readonly activeWorkflows?: ReadonlyArray<DeclaredCrossProviderWorkflow> | undefined;
  /** Set when the launch belongs to an accepted workflow so it is not steered off its own seats. */
  readonly requestWorkflowId?: string | undefined;
  /** Optional local capacity estimates per provider instance (null = unknown capacity). */
  readonly capacityByInstance?:
    | ReadonlyMap<ProviderInstanceId, CrossProviderCapacityEvidence>
    | undefined;
  /** Soft preservation policy before any workflow is accepted. */
  readonly prospective?: CrossProviderProspectivePolicy | undefined;
}

export interface CrossProviderPreservationDecision<T extends CrossProviderPreservationCandidate> {
  readonly preferred: ReadonlyArray<T>;
  readonly protectedDrivers: ReadonlySet<ProviderDriverKind>;
  readonly protectedInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly mode: "declared_obligations" | "prospective" | "none";
  readonly soleProviderFallback: boolean;
  readonly reason: string;
}

interface AdaptivePanelFeasibility {
  readonly feasible: boolean;
  readonly confirmedDrivers: ReadonlyArray<ProviderDriverKind>;
  readonly uncertainDrivers: ReadonlyArray<ProviderDriverKind>;
  readonly insufficientDrivers: ReadonlyArray<ProviderDriverKind>;
  readonly promisesFutureExecution: boolean;
}

const DEFAULT_PROSPECTIVE_MIN_PARTICIPANTS = 2;
const DEFAULT_PROSPECTIVE_TURNS = 2;

function normalizeTurns(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.ceil(value);
}

function normalizeRequirements(
  requirements: ReadonlyArray<WorkflowParticipantRequirement>,
): Array<WorkflowParticipantRequirement> {
  const byDriver = new Map<ProviderDriverKind, { remainingTurns: number; optional: boolean }>();
  for (const requirement of requirements) {
    const turns = normalizeTurns(requirement.remainingTurns);
    const existing = byDriver.get(requirement.driver);
    if (existing === undefined) {
      byDriver.set(requirement.driver, {
        remainingTurns: turns,
        optional: requirement.optional === true,
      });
    } else {
      existing.remainingTurns += turns;
      existing.optional = existing.optional && requirement.optional === true;
    }
  }
  return [...byDriver.entries()].map(([driver, entry]) => ({
    driver,
    remainingTurns: entry.remainingTurns,
    ...(entry.optional ? { optional: true } : {}),
  }));
}

/**
 * Durable-snapshot-friendly ledger of accepted cross-provider workflow obligations and running children.
 */
export class CrossProviderWorkflowLedger {
  private readonly workflows = new Map<string, DeclaredCrossProviderWorkflow>();
  private readonly childToWorkflow = new Map<RunId, string>();

  /** Registers or updates an accepted workflow, replacing provisional allowance with remaining obligations. */
  declare(input: DeclareCrossProviderWorkflowInput): DeclaredCrossProviderWorkflow {
    const activeChildRunIds = [...new Set(input.activeChildRunIds ?? [])];
    const existing = this.workflows.get(input.workflowId);
    if (existing !== undefined) {
      for (const runId of existing.activeChildRunIds) {
        if (this.childToWorkflow.get(runId) === input.workflowId) {
          this.childToWorkflow.delete(runId);
        }
      }
    }
    const record: DeclaredCrossProviderWorkflow = {
      workflowId: input.workflowId,
      ownerThreadId: input.ownerThreadId,
      kind: input.kind,
      ...(input.stage === undefined ? {} : { stage: input.stage }),
      status: "active",
      requirements: normalizeRequirements(input.requirements),
      activeChildRunIds,
      createdAtMs: existing?.createdAtMs ?? input.nowMs,
      updatedAtMs: input.nowMs,
    };
    this.workflows.set(input.workflowId, record);
    for (const runId of activeChildRunIds) {
      this.childToWorkflow.set(runId, input.workflowId);
    }
    return record;
  }

  /** Rechecks and updates remaining obligations at a workflow stage transition. */
  updateStage(
    input: UpdateCrossProviderWorkflowStageInput,
  ): DeclaredCrossProviderWorkflow | undefined {
    const existing = this.workflows.get(input.workflowId);
    if (existing === undefined || existing.status !== "active") return undefined;

    let nextRequirements: ReadonlyArray<WorkflowParticipantRequirement>;
    if (input.requirements !== undefined) {
      nextRequirements = normalizeRequirements(input.requirements);
    } else if (input.remainingByDriver !== undefined) {
      nextRequirements = existing.requirements.map((requirement) => {
        const updated = input.remainingByDriver!.get(requirement.driver);
        return updated === undefined
          ? requirement
          : { ...requirement, remainingTurns: normalizeTurns(updated) };
      });
    } else if (input.completedDriver !== undefined) {
      const dec = Math.max(1, normalizeTurns(input.completedTurns ?? 1));
      nextRequirements = existing.requirements.map((requirement) =>
        requirement.driver === input.completedDriver
          ? { ...requirement, remainingTurns: Math.max(0, requirement.remainingTurns - dec) }
          : requirement,
      );
    } else {
      nextRequirements = existing.requirements;
    }

    const activeChildRunIds =
      input.activeChildRunIds === undefined
        ? existing.activeChildRunIds
        : [...new Set(input.activeChildRunIds)];
    if (input.activeChildRunIds !== undefined) {
      for (const runId of existing.activeChildRunIds) {
        if (this.childToWorkflow.get(runId) === input.workflowId) {
          this.childToWorkflow.delete(runId);
        }
      }
      for (const runId of activeChildRunIds) {
        this.childToWorkflow.set(runId, input.workflowId);
      }
    }

    const updated: DeclaredCrossProviderWorkflow = {
      ...existing,
      ...(input.stage === undefined ? {} : { stage: input.stage }),
      requirements: nextRequirements,
      activeChildRunIds,
      updatedAtMs: input.nowMs,
    };
    this.workflows.set(input.workflowId, updated);
    return updated;
  }

  /** Attaches a running child run to a workflow so wait timeouts cannot prematurely free it. */
  attachChildRun(workflowId: string, runId: RunId, nowMs: number): boolean {
    const existing = this.workflows.get(workflowId);
    if (existing === undefined || existing.status !== "active") return false;
    if (existing.activeChildRunIds.includes(runId)) return true;
    const updated: DeclaredCrossProviderWorkflow = {
      ...existing,
      activeChildRunIds: [...existing.activeChildRunIds, runId],
      updatedAtMs: nowMs,
    };
    this.workflows.set(workflowId, updated);
    this.childToWorkflow.set(runId, workflowId);
    return true;
  }

  /**
   * Records a wait timeout without freeing any still-running child or its workflow obligation.
   */
  recordWaitTimeout(
    workflowId: string,
    childRunId: RunId,
    nowMs: number,
  ): DeclaredCrossProviderWorkflow | undefined {
    const existing = this.workflows.get(workflowId);
    if (existing === undefined) return undefined;
    if (!existing.activeChildRunIds.includes(childRunId)) {
      this.attachChildRun(workflowId, childRunId, nowMs);
    }
    return this.workflows.get(workflowId);
  }

  /** Reconciles a child run reaching a terminal state; non-terminal states keep ownership pinned. */
  reconcileChildRun(input: {
    readonly runId: RunId;
    readonly status: "running" | "completed" | "failed" | "cancelled";
    readonly driver?: ProviderDriverKind | undefined;
    readonly releaseUnusedOnFailure?: boolean | undefined;
    readonly nowMs: number;
  }): DeclaredCrossProviderWorkflow | undefined {
    const workflowId = this.childToWorkflow.get(input.runId);
    if (workflowId === undefined) return undefined;
    const existing = this.workflows.get(workflowId);
    if (existing === undefined) return undefined;
    if (input.status === "running") {
      return existing;
    }

    this.childToWorkflow.delete(input.runId);
    const nextChildren = existing.activeChildRunIds.filter((id) => id !== input.runId);
    const nextRequirements = existing.requirements.map((requirement) => {
      if (input.driver === undefined || requirement.driver !== input.driver) return requirement;
      if (input.status === "completed") {
        return { ...requirement, remainingTurns: Math.max(0, requirement.remainingTurns - 1) };
      }
      if (input.releaseUnusedOnFailure === true) {
        return { ...requirement, remainingTurns: 0 };
      }
      return requirement;
    });

    const updated: DeclaredCrossProviderWorkflow = {
      ...existing,
      requirements: nextRequirements,
      activeChildRunIds: nextChildren,
      updatedAtMs: input.nowMs,
    };
    this.workflows.set(workflowId, updated);
    return updated;
  }

  /** Releases unused commitments when a workflow completes or is cancelled. */
  release(
    workflowId: string,
    outcome: "completed" | "cancelled",
    nowMs: number,
  ): DeclaredCrossProviderWorkflow | undefined {
    const existing = this.workflows.get(workflowId);
    if (existing === undefined) return undefined;
    for (const runId of existing.activeChildRunIds) {
      if (this.childToWorkflow.get(runId) === workflowId) {
        this.childToWorkflow.delete(runId);
      }
    }
    const released: DeclaredCrossProviderWorkflow = {
      ...existing,
      status: outcome,
      requirements: existing.requirements.map((requirement) => ({
        ...requirement,
        remainingTurns: 0,
      })),
      activeChildRunIds: [],
      updatedAtMs: nowMs,
    };
    this.workflows.set(workflowId, released);
    return released;
  }

  /** Returns active workflows with remaining obligations or running children. */
  activeWorkflows(): ReadonlyArray<DeclaredCrossProviderWorkflow> {
    return [...this.workflows.values()].filter(
      (workflow) =>
        workflow.status === "active" &&
        (workflow.activeChildRunIds.length > 0 ||
          workflow.requirements.some((requirement) => requirement.remainingTurns > 0)),
    );
  }

  /** Serializes active workflows for durable storage across server restarts. */
  snapshot(): ReadonlyArray<DeclaredCrossProviderWorkflow> {
    return this.activeWorkflows().map((workflow) => ({
      ...workflow,
      requirements: workflow.requirements.map((requirement) => ({ ...requirement })),
      activeChildRunIds: [...workflow.activeChildRunIds],
    }));
  }

  /** Durably recovers workflow ownership after restart, releasing entries whose owner/children are gone. */
  reconcileRestart(input: {
    readonly persistedWorkflows: ReadonlyArray<DeclaredCrossProviderWorkflow>;
    readonly liveOwnerThreadIds: ReadonlySet<ThreadId>;
    readonly liveRunIds: ReadonlySet<RunId>;
    readonly nowMs: number;
  }): void {
    this.workflows.clear();
    this.childToWorkflow.clear();
    for (const persisted of input.persistedWorkflows) {
      if (persisted.status !== "active") continue;
      const liveChildren = persisted.activeChildRunIds.filter((runId) =>
        input.liveRunIds.has(runId),
      );
      const ownerLive = input.liveOwnerThreadIds.has(persisted.ownerThreadId);
      if (!ownerLive && liveChildren.length === 0) {
        continue;
      }
      const restored: DeclaredCrossProviderWorkflow = {
        ...persisted,
        requirements: normalizeRequirements(persisted.requirements),
        activeChildRunIds: liveChildren,
        updatedAtMs: input.nowMs,
      };
      this.workflows.set(restored.workflowId, restored);
      for (const runId of liveChildren) {
        this.childToWorkflow.set(runId, restored.workflowId);
      }
    }
  }
}

function estimateDriverCapacity<T extends CrossProviderPreservationCandidate>(
  candidates: ReadonlyArray<T>,
  capacityByInstance?: ReadonlyMap<ProviderInstanceId, CrossProviderCapacityEvidence> | undefined,
): {
  readonly knownTurns: number | null;
  readonly hasUnknown: boolean;
  readonly hasIncluded: boolean;
} {
  let knownSum = 0;
  let hasKnown = false;
  let hasUnknown = false;
  let hasIncluded = false;
  for (const candidate of candidates) {
    if (!candidate.onCredits) hasIncluded = true;
    const explicit = capacityByInstance?.get(candidate.instanceId);
    if (explicit !== undefined) {
      if (explicit.estimatedRemainingTurns === null) {
        hasUnknown = true;
      } else {
        hasKnown = true;
        knownSum += Math.max(0, explicit.estimatedRemainingTurns);
      }
      continue;
    }
    if (
      candidate.allowance.meterStatus === "unknown" ||
      candidate.allowance.meterStatus === "unmetered"
    ) {
      hasUnknown = true;
      continue;
    }
    hasUnknown = true;
  }
  return {
    knownTurns: hasKnown ? knownSum : null,
    hasUnknown,
    hasIncluded,
  };
}

/**
 * Computes soft preservation pressure for flexible Auto launches across any N eligible providers.
 * Active workflow obligations replace provisional allowance; sole usable providers continue real work.
 */
export function computeCrossProviderPreservation<T extends CrossProviderPreservationCandidate>(
  candidates: ReadonlyArray<T>,
  input?: CrossProviderPreservationInput | undefined,
): CrossProviderPreservationDecision<T> {
  if (candidates.length === 0 || input === undefined) {
    return {
      preferred: candidates,
      protectedDrivers: new Set(),
      protectedInstanceIds: new Set(),
      mode: "none",
      soleProviderFallback: false,
      reason: "no_preservation_pressure",
    };
  }

  const byDriver = new Map<ProviderDriverKind, Array<T>>();
  for (const candidate of candidates) {
    const bucket = byDriver.get(candidate.driver);
    if (bucket === undefined) {
      byDriver.set(candidate.driver, [candidate]);
    } else {
      bucket.push(candidate);
    }
  }

  if (byDriver.size <= 1) {
    return {
      preferred: candidates,
      protectedDrivers: new Set(),
      protectedInstanceIds: new Set(),
      mode: "none",
      soleProviderFallback: true,
      reason: "sole_usable_provider_continues",
    };
  }

  const activeWorkflows = (input.activeWorkflows ?? []).filter(
    (workflow) =>
      workflow.status === "active" &&
      (workflow.activeChildRunIds.length > 0 ||
        workflow.requirements.some((requirement) => requirement.remainingTurns > 0)),
  );

  // If the current launch belongs to an active workflow, never steer it away from its own seats.
  const otherActiveWorkflows =
    input.requestWorkflowId === undefined
      ? activeWorkflows
      : activeWorkflows.filter((workflow) => workflow.workflowId !== input.requestWorkflowId);

  // Accepted workflows replace provisional allowance rather than counting both.
  if (activeWorkflows.length > 0) {
    if (otherActiveWorkflows.length === 0) {
      return {
        preferred: candidates,
        protectedDrivers: new Set(),
        protectedInstanceIds: new Set(),
        mode: "declared_obligations",
        soleProviderFallback: false,
        reason: "request_serves_active_workflow",
      };
    }

    const requiredByDriver = new Map<ProviderDriverKind, number>();
    for (const workflow of otherActiveWorkflows) {
      for (const requirement of workflow.requirements) {
        if (requirement.remainingTurns <= 0) continue;
        requiredByDriver.set(
          requirement.driver,
          (requiredByDriver.get(requirement.driver) ?? 0) + requirement.remainingTurns,
        );
      }
    }

    const protectedDrivers = new Set<ProviderDriverKind>();
    const unprotectedDrivers = new Set<ProviderDriverKind>();
    for (const [driver, driverCandidates] of byDriver) {
      const obligation = requiredByDriver.get(driver) ?? 0;
      if (obligation <= 0) {
        unprotectedDrivers.add(driver);
        continue;
      }
      const capacity = estimateDriverCapacity(driverCandidates, input.capacityByInstance);
      // Protect a participant when taking 1 unrelated job would encroach on remaining obligations
      // (or when capacity is unknown while another eligible included peer has no obligation/spare room).
      const spareAfterUnrelated =
        capacity.knownTurns === null ? null : capacity.knownTurns - obligation - 1;
      if (spareAfterUnrelated === null || spareAfterUnrelated < 0) {
        protectedDrivers.add(driver);
      } else {
        unprotectedDrivers.add(driver);
      }
    }

    const preferred = candidates.filter((candidate) => unprotectedDrivers.has(candidate.driver));
    const hasIncludedPeer = preferred.some((candidate) => !candidate.onCredits);
    if (protectedDrivers.size > 0 && preferred.length > 0 && hasIncludedPeer) {
      const protectedInstanceIds = new Set(
        candidates
          .filter((candidate) => protectedDrivers.has(candidate.driver))
          .map((candidate) => candidate.instanceId),
      );
      return {
        preferred,
        protectedDrivers,
        protectedInstanceIds,
        mode: "declared_obligations",
        soleProviderFallback: false,
        reason: "preserved_declared_workflow_obligations",
      };
    }

    return {
      preferred: candidates,
      protectedDrivers: new Set(),
      protectedInstanceIds: new Set(),
      mode: "declared_obligations",
      soleProviderFallback: false,
      reason: "no_unprotected_included_peer_available",
    };
  }

  // Before any workflow is accepted: softly protect one bounded cross-provider workflow.
  if (input.prospective?.enabled !== true) {
    return {
      preferred: candidates,
      protectedDrivers: new Set(),
      protectedInstanceIds: new Set(),
      mode: "none",
      soleProviderFallback: false,
      reason: "prospective_preservation_disabled",
    };
  }

  const minParticipants = Math.max(
    2,
    input.prospective.minParticipants ?? DEFAULT_PROSPECTIVE_MIN_PARTICIPANTS,
  );
  const protectedTurns = Math.max(
    1,
    input.prospective.turnsPerParticipant ?? DEFAULT_PROSPECTIVE_TURNS,
  );

  const includedDrivers = [...byDriver.entries()].filter(([, list]) =>
    list.some((candidate) => !candidate.onCredits),
  );
  if (includedDrivers.length < minParticipants) {
    return {
      preferred: candidates,
      protectedDrivers: new Set(),
      protectedInstanceIds: new Set(),
      mode: "prospective",
      soleProviderFallback: false,
      reason: "fewer_than_min_included_participants",
    };
  }

  const scarceDrivers = new Set<ProviderDriverKind>();
  const knownRoomyDrivers = new Set<ProviderDriverKind>();
  for (const [driver, driverCandidates] of includedDrivers) {
    const capacity = estimateDriverCapacity(driverCandidates, input.capacityByInstance);
    if (capacity.knownTurns !== null) {
      if (capacity.knownTurns <= protectedTurns) {
        scarceDrivers.add(driver);
      } else {
        knownRoomyDrivers.add(driver);
      }
    }
  }

  // Only steer away when at least one scarce participant exists and another included peer has proven room.
  const preferred = candidates.filter(
    (candidate) => !candidate.onCredits && knownRoomyDrivers.has(candidate.driver),
  );

  if (scarceDrivers.size > 0 && preferred.length > 0) {
    const protectedInstanceIds = new Set(
      candidates
        .filter((candidate) => scarceDrivers.has(candidate.driver))
        .map((candidate) => candidate.instanceId),
    );
    return {
      preferred,
      protectedDrivers: scarceDrivers,
      protectedInstanceIds,
      mode: "prospective",
      soleProviderFallback: false,
      reason: "steered_away_from_scarce_prospective_participant",
    };
  }

  return {
    preferred: candidates,
    protectedDrivers: new Set(),
    protectedInstanceIds: new Set(),
    mode: "prospective",
    soleProviderFallback: false,
    reason: "prospective_peers_balanced_or_uncertain",
  };
}

/**
 * Evaluates adaptive panel feasibility: unknown capacity never promises future execution
 * and never forces rejection of an adaptive panel.
 */
export function evaluateAdaptivePanelFeasibility<
  T extends CrossProviderPreservationCandidate,
>(input: {
  readonly candidates: ReadonlyArray<T>;
  readonly requirements: ReadonlyArray<WorkflowParticipantRequirement>;
  readonly capacityByInstance?:
    | ReadonlyMap<ProviderInstanceId, CrossProviderCapacityEvidence>
    | undefined;
}): AdaptivePanelFeasibility {
  const byDriver = new Map<ProviderDriverKind, Array<T>>();
  for (const candidate of input.candidates) {
    const bucket = byDriver.get(candidate.driver);
    if (bucket === undefined) {
      byDriver.set(candidate.driver, [candidate]);
    } else {
      bucket.push(candidate);
    }
  }

  const confirmedDrivers: Array<ProviderDriverKind> = [];
  const uncertainDrivers: Array<ProviderDriverKind> = [];
  const insufficientDrivers: Array<ProviderDriverKind> = [];

  for (const requirement of input.requirements) {
    const driverCandidates = byDriver.get(requirement.driver) ?? [];
    if (driverCandidates.length === 0) {
      if (requirement.optional !== true) {
        insufficientDrivers.push(requirement.driver);
      }
      continue;
    }
    const capacity = estimateDriverCapacity(driverCandidates, input.capacityByInstance);
    if (capacity.knownTurns === null) {
      uncertainDrivers.push(requirement.driver);
    } else if (capacity.knownTurns >= normalizeTurns(requirement.remainingTurns)) {
      confirmedDrivers.push(requirement.driver);
    } else if (requirement.optional !== true) {
      insufficientDrivers.push(requirement.driver);
    }
  }

  return {
    feasible: insufficientDrivers.length === 0,
    confirmedDrivers,
    uncertainDrivers,
    insufficientDrivers,
    promisesFutureExecution: insufficientDrivers.length === 0 && uncertainDrivers.length === 0,
  };
}
