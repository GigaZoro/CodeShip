import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * Target constraint for one participant slot in a workflow stage.
 * - "named": requires a specific provider driver (and optionally instance, model, and effort).
 * - "any_compatible": accepts any eligible provider/account from the caller-supplied roster
 *   (optionally filtered by driver allow/exclude lists, model, or effort).
 */
export const NamedWorkflowParticipantTarget = Schema.Struct({
  kind: Schema.Literal("named"),
  driver: ProviderDriverKind,
  instanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(TrimmedNonEmptyString),
  effort: Schema.optional(TrimmedNonEmptyString),
});
export type NamedWorkflowParticipantTarget = typeof NamedWorkflowParticipantTarget.Type;

export const AnyCompatibleWorkflowParticipantTarget = Schema.Struct({
  kind: Schema.Literal("any_compatible"),
  allowedDrivers: Schema.optional(Schema.Array(ProviderDriverKind)),
  excludedDrivers: Schema.optional(Schema.Array(ProviderDriverKind)),
  excludedInstanceIds: Schema.optional(Schema.Array(ProviderInstanceId)),
  model: Schema.optional(TrimmedNonEmptyString),
  effort: Schema.optional(TrimmedNonEmptyString),
});
export type AnyCompatibleWorkflowParticipantTarget =
  typeof AnyCompatibleWorkflowParticipantTarget.Type;

export const WorkflowParticipantTarget = Schema.Union([
  NamedWorkflowParticipantTarget,
  AnyCompatibleWorkflowParticipantTarget,
]);
export type WorkflowParticipantTarget = typeof WorkflowParticipantTarget.Type;

/**
 * Permitted fallback behavior when a participant slot cannot be filled on its primary target.
 * No provider pair or fixed seat count is hard-coded here; callers declare what may degrade.
 */
export const WorkflowParticipantFallback = Schema.Struct({
  /** Whether this participant may be dropped when no eligible route is available. */
  allowDropParticipant: Schema.Boolean,
  /**
   * Whether a slot that normally prefers a distinct provider (e.g. independent review or
   * multi-provider brainstorm) may fall back to the same provider driver as another participant.
   */
  allowSameProviderFallback: Schema.Boolean,
  /** Ordered explicit fallback targets if the primary target is unavailable. */
  fallbackTargets: Schema.optional(Schema.Array(WorkflowParticipantTarget)),
});
export type WorkflowParticipantFallback = typeof WorkflowParticipantFallback.Type;

export const WorkflowParticipantRole = Schema.Literals([
  "coordinator",
  "ideator",
  "critic",
  "reviewer",
  "author",
  "synthesizer",
  "delegate",
  "participant",
]);
export type WorkflowParticipantRole = typeof WorkflowParticipantRole.Type;

export const WorkflowParticipantRequirement = Schema.Struct({
  id: TrimmedNonEmptyString,
  role: WorkflowParticipantRole,
  target: WorkflowParticipantTarget,
  fallback: WorkflowParticipantFallback,
  /**
   * Whether this participant actually requires its own separate model run / capacity slot.
   * Defaults to true; set false for inline synthesis performed inside an existing coordinator turn.
   */
  separateRun: Schema.optional(Schema.Boolean),
});
export type WorkflowParticipantRequirement = typeof WorkflowParticipantRequirement.Type;

export const WorkflowStageKind = Schema.Literals([
  "coordinator",
  "ideas",
  "critique",
  "review",
  "synthesis",
  "delegate",
  "custom",
]);
export type WorkflowStageKind = typeof WorkflowStageKind.Type;

export const WorkflowStageRequirement = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: WorkflowStageKind,
  participants: Schema.Array(WorkflowParticipantRequirement),
  /** Minimum filled separate-run participants required for this stage to proceed. */
  minParticipants: NonNegativeInt,
  /**
   * Whether filled participants within this stage should use distinct provider drivers
   * (or distinct from `distinctFromDrivers`) unless fallback allows same-provider reuse.
   */
  distinctProviders: Schema.Boolean,
  /**
   * Optional provider drivers this stage must stay distinct from (e.g. author driver in an
   * independent review) unless a participant permits `allowSameProviderFallback`.
   */
  distinctFromDrivers: Schema.optional(Schema.Array(ProviderDriverKind)),
});
export type WorkflowStageRequirement = typeof WorkflowStageRequirement.Type;

export const ProviderWorkflowKind = Schema.Literals([
  "brainstorm",
  "independent-review",
  "scheduled-delegates",
  "custom",
]);
export type ProviderWorkflowKind = typeof ProviderWorkflowKind.Type;

/**
 * Declarative representation of a provider workflow's rounds, participant requirements,
 * and permitted fallbacks. Independent of any hard-coded Auto coordinator defaults.
 */
export const ProviderWorkflowRequirements = Schema.Struct({
  version: Schema.Literal(1),
  workflowKind: ProviderWorkflowKind,
  stages: Schema.Array(WorkflowStageRequirement),
  /** Stage IDs that have already completed and therefore no longer reserve capacity. */
  completedStageIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Optional minimum distinct providers desired across the workflow when not degrading. */
  desiredDistinctProviders: Schema.optional(PositiveInt),
});
export type ProviderWorkflowRequirements = typeof ProviderWorkflowRequirements.Type;
