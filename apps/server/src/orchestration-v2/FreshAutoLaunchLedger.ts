import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import type { AutoRoutingDegradationReason } from "./AutoComplexityRouting.ts";
import type { CredibleRecoveryOpportunity } from "./AutoQuotaAllowance.ts";
import {
  createFreshAutoRotationState,
  selectFreshAutoCandidate,
  type FreshAutoEligibleCandidate,
  type FreshAutoEvaluation,
  type FreshAutoRotationState,
  type FreshAutoSelectionInput,
} from "./FreshAutoSelector.ts";

const DEFAULT_STALE_ADMITTED_LAUNCH_MS = 5 * 60 * 1000;

export type FreshAutoLaunchStatus = "admitted" | "accepted" | "settled" | "released";

export type FreshAutoReconcileOutcome =
  | "accepted"
  | "uncertain_acceptance"
  | "failed_start"
  | "cancelled"
  | "superseded_failover"
  | "settled";

export interface FreshAutoLaunchRecord {
  readonly launchId: string;
  readonly selection: ModelSelection;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly candidate?: FreshAutoEligibleCandidate | undefined;
  readonly evaluation?: FreshAutoEvaluation | undefined;
  readonly degradedReason?: AutoRoutingDegradationReason | undefined;
  readonly admittedAtMs: number;
  updatedAtMs: number;
  status: FreshAutoLaunchStatus;
  threadId?: ThreadId | undefined;
  runId?: RunId | undefined;
  uncertainAcceptance: boolean;
  usageReconciled: boolean;
  charged: boolean;
}

export type FreshAutoAdmitResult =
  | {
      readonly status: "selected";
      readonly selection: ModelSelection;
      readonly candidate?: FreshAutoEligibleCandidate | undefined;
      readonly evaluation?: FreshAutoEvaluation | undefined;
      readonly degradedReason?: AutoRoutingDegradationReason | undefined;
      readonly launchId: string;
      readonly reused: boolean;
    }
  | {
      readonly status: "no_eligible";
      readonly evaluation: FreshAutoEvaluation;
      readonly recovery: CredibleRecoveryOpportunity | null;
    };

export interface FreshAutoReconcileInput {
  readonly launchId?: string | undefined;
  readonly runId?: RunId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly outcome: FreshAutoReconcileOutcome;
  readonly nowMs?: number | undefined;
  /** Optional metadata for adopting an active Auto run after server restart. */
  readonly adopted?:
    | {
        readonly driver: ProviderDriverKind;
        readonly selection: ModelSelection;
        readonly isNativeSubagent?: boolean | undefined;
      }
    | undefined;
}

export interface FreshAutoAttachRunInput {
  readonly launchId: string;
  readonly threadId?: ThreadId | undefined;
  readonly runId?: RunId | undefined;
  readonly nowMs?: number | undefined;
}

export interface FreshAutoRestartRun {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly selection: ModelSelection;
  readonly isNativeSubagent?: boolean | undefined;
}

export interface FreshAutoLedgerSnapshot {
  readonly records: ReadonlyArray<Readonly<FreshAutoLaunchRecord>>;
  readonly providerStarts: ReadonlyMap<ProviderDriverKind, number>;
  readonly accountStarts: ReadonlyMap<ProviderInstanceId, number>;
  readonly lastDriver: ProviderDriverKind | null;
}

function latestProviderUsageReadMs(provider: ServerProvider): number {
  const limits = provider.usageLimits;
  if (limits === undefined) return -Infinity;
  const timestamps: Array<string | undefined> = [
    limits.checkedAt,
    ...limits.windows.map((window) => window.observedAt),
  ];
  let latest = -Infinity;
  for (const raw of timestamps) {
    if (raw === undefined) continue;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > latest) {
      latest = parsed;
    }
  }
  return latest;
}

/**
 * Destination-server ledger binding each logical fresh Auto launch to one route until acceptance, release, or restart reconciliation.
 */
export class FreshAutoLaunchLedger {
  private readonly rotation: FreshAutoRotationState = createFreshAutoRotationState();
  private readonly records = new Map<string, FreshAutoLaunchRecord>();
  private readonly byRunId = new Map<RunId, string>();
  private readonly byThreadId = new Map<ThreadId, string>();
  private readonly staleAdmittedMs: number;
  private syntheticSequence = 0;

  constructor(options?: { readonly staleAdmittedMs?: number | undefined }) {
    this.staleAdmittedMs = options?.staleAdmittedMs ?? DEFAULT_STALE_ADMITTED_LAUNCH_MS;
  }

  /** Returns the currently bound (non-released) record for a launchId, if any. */
  getBound(launchId: string): Readonly<FreshAutoLaunchRecord> | undefined {
    const existing = this.records.get(launchId);
    if (existing === undefined || existing.status === "released") return undefined;
    return existing;
  }

  /** Looks up a record by launchId, runId, or threadId. */
  findRecord(lookup: {
    readonly launchId?: string | undefined;
    readonly runId?: RunId | undefined;
    readonly threadId?: ThreadId | undefined;
  }): Readonly<FreshAutoLaunchRecord> | undefined {
    return this.resolveRecord(lookup);
  }

  /** Reconciles late usage readings against active admitted/accepted launches. */
  reconcileUsageReadings(providers: ReadonlyArray<ServerProvider>): number {
    const readMsByInstance = new Map<ProviderInstanceId, number>();
    for (const provider of providers) {
      readMsByInstance.set(provider.instanceId, latestProviderUsageReadMs(provider));
    }
    let reconciled = 0;
    for (const record of this.records.values()) {
      if (record.usageReconciled) continue;
      if (record.status !== "admitted" && record.status !== "accepted") continue;
      const latestReadMs = readMsByInstance.get(record.instanceId) ?? -Infinity;
      if (latestReadMs > record.admittedAtMs) {
        record.usageReconciled = true;
        reconciled += 1;
      }
    }
    return reconciled;
  }

  /** Releases stale unaccepted admitted reservations past the stale timeout. */
  pruneStaleAdmitted(nowMs: number): number {
    let pruned = 0;
    for (const record of this.records.values()) {
      if (
        record.status === "admitted" &&
        !record.uncertainAcceptance &&
        nowMs - record.updatedAtMs >= this.staleAdmittedMs
      ) {
        this.releaseRecord(record, nowMs);
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Admits a logical fresh Auto launch and binds its route.
   * Reuses an existing non-released binding for the same launchId without double-charging.
   */
  admit(
    input: FreshAutoSelectionInput,
    options?: { readonly launchId?: string | undefined },
  ): FreshAutoAdmitResult {
    this.pruneStaleAdmitted(input.nowMs);
    this.reconcileUsageReadings(input.providers);

    const launchId = options?.launchId;
    if (launchId !== undefined) {
      const bound = this.records.get(launchId);
      if (bound !== undefined && bound.status !== "released") {
        return {
          status: "selected",
          selection: bound.selection,
          ...(bound.candidate === undefined ? {} : { candidate: bound.candidate }),
          ...(bound.evaluation === undefined ? {} : { evaluation: bound.evaluation }),
          ...(bound.degradedReason === undefined ? {} : { degradedReason: bound.degradedReason }),
          launchId: bound.launchId,
          reused: true,
        };
      }
    }

    const picked = selectFreshAutoCandidate(input, this.rotation, { recordSelection: true });
    if (picked.status === "no_eligible") {
      return picked;
    }

    const resolvedLaunchId = launchId ?? `fresh-auto:${input.nowMs}:${++this.syntheticSequence}`;
    const record: FreshAutoLaunchRecord = {
      launchId: resolvedLaunchId,
      selection: picked.selection,
      driver: picked.candidate.driver,
      instanceId: picked.candidate.instanceId,
      model: picked.selection.model,
      candidate: picked.candidate,
      evaluation: picked.evaluation,
      ...(picked.degradedReason === undefined ? {} : { degradedReason: picked.degradedReason }),
      admittedAtMs: input.nowMs,
      updatedAtMs: input.nowMs,
      status: "admitted",
      uncertainAcceptance: false,
      usageReconciled: false,
      charged: true,
    };
    this.records.set(resolvedLaunchId, record);

    return {
      status: "selected",
      selection: picked.selection,
      candidate: picked.candidate,
      evaluation: picked.evaluation,
      ...(picked.degradedReason === undefined ? {} : { degradedReason: picked.degradedReason }),
      launchId: resolvedLaunchId,
      reused: false,
    };
  }

  /** Associates a committed threadId and/or runId with an already-bound launch without re-charging. */
  attachRun(input: FreshAutoAttachRunInput): boolean {
    const record = this.records.get(input.launchId);
    if (record === undefined || record.status === "released") return false;
    if (input.threadId !== undefined) {
      record.threadId = input.threadId;
      this.byThreadId.set(input.threadId, record.launchId);
    }
    if (input.runId !== undefined) {
      record.runId = input.runId;
      this.byRunId.set(input.runId, record.launchId);
    }
    if (input.nowMs !== undefined) {
      record.updatedAtMs = input.nowMs;
    }
    return true;
  }

  /** Reconciles a launch lifecycle transition idempotently. */
  reconcile(input: FreshAutoReconcileInput): Readonly<FreshAutoLaunchRecord> | undefined {
    let record = this.resolveRecord(input);
    const nowMs = input.nowMs ?? record?.updatedAtMs ?? 0;

    if (record === undefined) {
      if (
        input.outcome === "accepted" &&
        input.adopted !== undefined &&
        input.adopted.selection.autoAccount === true &&
        input.adopted.isNativeSubagent !== true &&
        input.runId !== undefined
      ) {
        const adoptedId = input.launchId ?? `adopted:${input.runId}`;
        const adoptedRecord: FreshAutoLaunchRecord = {
          launchId: adoptedId,
          selection: input.adopted.selection,
          driver: input.adopted.driver,
          instanceId: input.adopted.selection.instanceId,
          model: input.adopted.selection.model,
          admittedAtMs: nowMs,
          updatedAtMs: nowMs,
          status: "accepted",
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          runId: input.runId,
          uncertainAcceptance: false,
          usageReconciled: false,
          charged: true,
        };
        this.incrementCharge(adoptedRecord.driver, adoptedRecord.instanceId);
        this.records.set(adoptedId, adoptedRecord);
        this.byRunId.set(input.runId, adoptedId);
        if (input.threadId !== undefined) {
          this.byThreadId.set(input.threadId, adoptedId);
        }
        return adoptedRecord;
      }
      return undefined;
    }

    if (input.threadId !== undefined && record.threadId === undefined) {
      record.threadId = input.threadId;
      this.byThreadId.set(input.threadId, record.launchId);
    }
    if (input.runId !== undefined && record.runId === undefined) {
      record.runId = input.runId;
      this.byRunId.set(input.runId, record.launchId);
    }

    switch (input.outcome) {
      case "accepted": {
        if (record.status === "admitted") {
          record.status = "accepted";
          record.uncertainAcceptance = false;
          record.updatedAtMs = nowMs;
        }
        break;
      }
      case "uncertain_acceptance": {
        if (record.status === "admitted") {
          // Keep the bound owner pinned so retries return to it once instead of double-charging or migrating.
          record.uncertainAcceptance = true;
          record.updatedAtMs = nowMs;
        }
        break;
      }
      case "failed_start":
      case "cancelled":
      case "superseded_failover": {
        if (record.status === "admitted" && !record.uncertainAcceptance) {
          this.releaseRecord(record, nowMs);
        } else if (record.status === "accepted") {
          record.status = "settled";
          record.updatedAtMs = nowMs;
        }
        break;
      }
      case "settled": {
        if (record.status === "admitted" || record.status === "accepted") {
          record.status = "settled";
          record.uncertainAcceptance = false;
          record.updatedAtMs = nowMs;
        }
        break;
      }
    }

    return record;
  }

  /**
   * Reconciles ledger state after server restart:
   * - Releases stale unaccepted admitted reservations from before restart.
   * - Idempotently registers active top-level/distinct Auto runs as accepted without double-charging.
   * - Never counts native subagents as separate logical launches.
   */
  reconcileRestart(
    activeRuns: ReadonlyArray<FreshAutoRestartRun>,
    nowMs: number,
  ): { readonly releasedStale: number; readonly hydratedRuns: number } {
    const activeRunIds = new Set(activeRuns.map((run) => run.runId));
    let releasedStale = 0;
    for (const record of this.records.values()) {
      if (
        record.status === "admitted" &&
        !record.uncertainAcceptance &&
        (record.runId === undefined || !activeRunIds.has(record.runId))
      ) {
        this.releaseRecord(record, nowMs);
        releasedStale += 1;
      }
    }

    let hydratedRuns = 0;
    for (const active of activeRuns) {
      if (active.selection.autoAccount !== true) continue;
      if (active.isNativeSubagent === true) continue;
      const existingByRun = this.byRunId.get(active.runId);
      if (existingByRun !== undefined) {
        const existing = this.records.get(existingByRun);
        if (existing !== undefined && existing.status !== "released") {
          if (existing.status === "admitted") {
            existing.status = "accepted";
            existing.uncertainAcceptance = false;
            existing.updatedAtMs = nowMs;
          }
          continue;
        }
      }
      const adoptedId = `adopted:${active.runId}`;
      const existingAdopted = this.records.get(adoptedId);
      if (existingAdopted !== undefined && existingAdopted.status !== "released") {
        continue;
      }
      const adoptedRecord: FreshAutoLaunchRecord = {
        launchId: adoptedId,
        selection: active.selection,
        driver: active.driver,
        instanceId: active.selection.instanceId,
        model: active.selection.model,
        admittedAtMs: nowMs,
        updatedAtMs: nowMs,
        status: "accepted",
        threadId: active.threadId,
        runId: active.runId,
        uncertainAcceptance: false,
        usageReconciled: false,
        charged: true,
      };
      this.incrementCharge(adoptedRecord.driver, adoptedRecord.instanceId);
      this.records.set(adoptedId, adoptedRecord);
      this.byRunId.set(active.runId, adoptedId);
      this.byThreadId.set(active.threadId, adoptedId);
      hydratedRuns += 1;
    }

    return { releasedStale, hydratedRuns };
  }

  snapshot(): FreshAutoLedgerSnapshot {
    return {
      records: [...this.records.values()].map((record) => ({ ...record })),
      providerStarts: new Map(this.rotation.providerStarts),
      accountStarts: new Map(this.rotation.accountStarts),
      lastDriver: this.rotation.lastDriver,
    };
  }

  private resolveRecord(lookup: {
    readonly launchId?: string | undefined;
    readonly runId?: RunId | undefined;
    readonly threadId?: ThreadId | undefined;
  }): FreshAutoLaunchRecord | undefined {
    if (lookup.launchId !== undefined) {
      const direct = this.records.get(lookup.launchId);
      if (direct !== undefined) return direct;
    }
    if (lookup.runId !== undefined) {
      const id = this.byRunId.get(lookup.runId);
      if (id !== undefined) {
        const found = this.records.get(id);
        if (found !== undefined) return found;
      }
    }
    if (lookup.threadId !== undefined) {
      const id = this.byThreadId.get(lookup.threadId);
      if (id !== undefined) {
        const found = this.records.get(id);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }

  private incrementCharge(driver: ProviderDriverKind, instanceId: ProviderInstanceId): void {
    this.rotation.providerStarts.set(driver, (this.rotation.providerStarts.get(driver) ?? 0) + 1);
    this.rotation.accountStarts.set(
      instanceId,
      (this.rotation.accountStarts.get(instanceId) ?? 0) + 1,
    );
    this.rotation.lastDriver = driver;
  }

  private releaseRecord(record: FreshAutoLaunchRecord, nowMs: number): void {
    if (record.status === "released") return;
    record.status = "released";
    record.uncertainAcceptance = false;
    record.updatedAtMs = nowMs;
    if (record.charged) {
      record.charged = false;
      const nextDriver = Math.max(0, (this.rotation.providerStarts.get(record.driver) ?? 0) - 1);
      if (nextDriver === 0) {
        this.rotation.providerStarts.delete(record.driver);
      } else {
        this.rotation.providerStarts.set(record.driver, nextDriver);
      }
      const nextAccount = Math.max(
        0,
        (this.rotation.accountStarts.get(record.instanceId) ?? 0) - 1,
      );
      if (nextAccount === 0) {
        this.rotation.accountStarts.delete(record.instanceId);
      } else {
        this.rotation.accountStarts.set(record.instanceId, nextAccount);
      }
    }
  }
}
