import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export class MonitoringError extends Schema.TaggedError<MonitoringError>()("MonitoringError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Who started the chat: a person, a scheduled task, another agent, or a delegating chat. */
export const MonitoringThreadKind = Schema.Literals([
  "interactive",
  "scheduled",
  "agent",
  "delegated",
]);
export type MonitoringThreadKind = typeof MonitoringThreadKind.Type;

/**
 * Where a chat's lifetime went, from creation to settling. Every millisecond counts in exactly one
 * bucket, so the buckets add up to `lifetimeMs`.
 */
export const MonitoringTimeBuckets = Schema.Struct({
  /** A run was active and the model itself was working. */
  agentMs: NonNegativeInt,
  /** A run was active and a shell command was running. */
  commandMs: NonNegativeInt,
  /** A run was active and another tool (MCP, search, file read) was running. */
  toolMs: NonNegativeInt,
  /** A run was active and waited on an approval or a question to the user. */
  approvalMs: NonNegativeInt,
  /** A run was requested and waited to start. */
  queuedMs: NonNegativeInt,
  /** No run was active because a usage limit stopped the chat. */
  usageLimitMs: NonNegativeInt,
  /** No run was active while the chat's delegates, commands or background tasks ran. */
  delegateWaitMs: NonNegativeInt,
  /** No run was active until the user sent the next prompt. */
  userResponseMs: NonNegativeInt,
  /** No run was active for another reason, such as a timer or a scheduled wake. */
  idleMs: NonNegativeInt,
  /** After the last run ended, until the chat was settled. */
  settleTailMs: NonNegativeInt,
});
export type MonitoringTimeBuckets = typeof MonitoringTimeBuckets.Type;

/** The step of a process a shell command belongs to, read from the command line. */
export const MonitoringCommandPhase = Schema.Literals([
  "install",
  "build",
  "typecheck",
  "lint",
  "format",
  "test",
  "git",
  "ship",
  "inspect",
  "run",
  "other",
]);
export type MonitoringCommandPhase = typeof MonitoringCommandPhase.Type;

export const MonitoringPhaseStats = Schema.Struct({
  phase: MonitoringCommandPhase,
  count: NonNegativeInt,
  failed: NonNegativeInt,
  durationMs: NonNegativeInt,
});
export type MonitoringPhaseStats = typeof MonitoringPhaseStats.Type;

export const MonitoringFindingCode = Schema.Literals([
  "usage_limit",
  "run_failures",
  "retries",
  "steering_restarts",
  "user_interrupts",
  "long_queue",
  "slow_command",
  "repeated_command",
  "failing_commands",
  "approval_wait",
  "delegate_wait",
  "low_cache_reuse",
  "context_compacted",
  "context_pressure",
  "many_prompts",
  "reopened",
]);
export type MonitoringFindingCode = typeof MonitoringFindingCode.Type;

export const MonitoringFindingSeverity = Schema.Literals(["high", "medium", "low"]);
export type MonitoringFindingSeverity = typeof MonitoringFindingSeverity.Type;

/** A weak point in one chat's process. Clients word it from `code`; `detail` is data, such as a command. */
export const MonitoringFinding = Schema.Struct({
  code: MonitoringFindingCode,
  severity: MonitoringFindingSeverity,
  /** Time the weak point cost: waiting, failed work, or repeats beyond the first. */
  wastedMs: NonNegativeInt,
  count: NonNegativeInt,
  detail: Schema.NullOr(Schema.String),
});
export type MonitoringFinding = typeof MonitoringFinding.Type;

export const MonitoringTokenTotals = Schema.Struct({
  inputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type MonitoringTokenTotals = typeof MonitoringTokenTotals.Type;

/** One settled chat, analyzed when it settled. */
export const MonitoringThreadSummary = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  kind: MonitoringThreadKind,
  providerInstanceId: ProviderInstanceId,
  /** The model of the chat's own runs, latest first. */
  models: Schema.Array(Schema.String),
  /** Models its subagents and delegates ran on. */
  helperModels: Schema.Array(Schema.String),
  createdAt: IsoDateTime,
  settledAt: IsoDateTime,
  lifetimeMs: NonNegativeInt,
  /** Time a run of the chat itself was active, overlaps counted once. */
  activeMs: NonNegativeInt,
  time: MonitoringTimeBuckets,
  runs: Schema.Struct({
    total: NonNegativeInt,
    completed: NonNegativeInt,
    failed: NonNegativeInt,
    interrupted: NonNegativeInt,
    cancelled: NonNegativeInt,
    /** Runs started by a prompt the user wrote. */
    userPrompts: NonNegativeInt,
    /** Runs the app or another agent started: wakes, continuations, scheduled prompts. */
    automatic: NonNegativeInt,
    retries: NonNegativeInt,
    steeringRestarts: NonNegativeInt,
    providerRecoveries: NonNegativeInt,
  }),
  /** Errors by failure class: usage_limit, provider_error, transport_error and so on. */
  errors: Schema.Record(Schema.String, NonNegativeInt),
  tokens: MonitoringTokenTotals,
  /** Estimated API-equivalent cost of the chat's own turns, at Usage's model prices. */
  costUsd: Schema.Number,
  /** Turns with no token counts or no known price; their cost is left out. */
  unpricedTurns: NonNegativeInt,
  /** Highest share of the context window a turn used, 0 to 1, when the provider reports it. */
  peakContextRatio: Schema.NullOr(Schema.Number),
  compactions: NonNegativeInt,
  handoffs: NonNegativeInt,
  helpers: Schema.Struct({
    /** The provider's own subagents. */
    subagents: NonNegativeInt,
    /** delegate_task children, here or in a linked environment. */
    delegates: NonNegativeInt,
    /** t3_command_run commands. */
    commands: NonNegativeInt,
    workflows: NonNegativeInt,
    failed: NonNegativeInt,
  }),
  deniedToolCalls: Schema.optionalKey(NonNegativeInt),
  commands: Schema.Struct({
    count: NonNegativeInt,
    failed: NonNegativeInt,
    durationMs: NonNegativeInt,
  }),
  phases: ForwardCompatibleArray(MonitoringPhaseStats),
  filesChanged: NonNegativeInt,
  /** Times the chat was reopened after it had settled. */
  reopens: NonNegativeInt,
  findings: ForwardCompatibleArray(MonitoringFinding),
});
export type MonitoringThreadSummary = typeof MonitoringThreadSummary.Type;

export const MonitoringLaneKind = Schema.Literals([
  "chat",
  "subagent",
  "delegate",
  "command",
  "workflow",
]);
export type MonitoringLaneKind = typeof MonitoringLaneKind.Type;

export const MonitoringSegmentStatus = Schema.Literals([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "running",
]);
export type MonitoringSegmentStatus = typeof MonitoringSegmentStatus.Type;

export const MonitoringSegment = Schema.Struct({
  startedAt: IsoDateTime,
  completedAt: IsoDateTime,
  status: MonitoringSegmentStatus,
  /** The run a chat-lane segment belongs to. */
  runId: Schema.NullOr(RunId),
});
export type MonitoringSegment = typeof MonitoringSegment.Type;

/** One row of the timeline: the chat's own runs, or one helper. */
export const MonitoringLane = Schema.Struct({
  id: Schema.String,
  kind: MonitoringLaneKind,
  label: Schema.String,
  model: Schema.NullOr(Schema.String),
  /** The helper's own chat, when it has one here. */
  childThreadId: Schema.NullOr(ThreadId),
  tokens: Schema.NullOr(NonNegativeInt),
  /** The lane's longest segments in start order; a lane with very many keeps only some. */
  segments: Schema.Array(MonitoringSegment),
  /** Shorter segments left out of `segments`. */
  omittedSegments: NonNegativeInt,
});
export type MonitoringLane = typeof MonitoringLane.Type;

export const MonitoringMarkerKind = Schema.Literals([
  "user_prompt",
  "automatic_prompt",
  "usage_limit",
  "failure",
  "interrupt",
  "compaction",
  "handoff",
  "steering_restart",
  "retry",
]);
export type MonitoringMarkerKind = typeof MonitoringMarkerKind.Type;

export const MonitoringMarker = Schema.Struct({
  at: IsoDateTime,
  kind: MonitoringMarkerKind,
  detail: Schema.NullOr(Schema.String),
});
export type MonitoringMarker = typeof MonitoringMarker.Type;

/** `helpers` is the app's wake after the chat's helpers finished. */
export const MonitoringPromptSource = Schema.Literals([
  "user",
  "automatic",
  "scheduled",
  "agent",
  "helpers",
]);
export type MonitoringPromptSource = typeof MonitoringPromptSource.Type;

/** One run of the chat and the prompt that started it. */
export const MonitoringRunStep = Schema.Struct({
  runId: RunId,
  source: MonitoringPromptSource,
  /** The start of the prompt, or the titles of the helpers whose end woke the chat; shortened. */
  prompt: Schema.String,
  model: Schema.NullOr(Schema.String),
  status: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  queuedMs: NonNegativeInt,
  durationMs: NonNegativeInt,
  outputTokens: NonNegativeInt,
  costUsd: Schema.NullOr(Schema.Number),
  commands: NonNegativeInt,
  failedCommands: NonNegativeInt,
  deniedToolCalls: Schema.optionalKey(NonNegativeInt),
  filesChanged: NonNegativeInt,
});
export type MonitoringRunStep = typeof MonitoringRunStep.Type;

export const MonitoringCommandRecord = Schema.Struct({
  /** The command line, shortened. */
  command: Schema.String,
  phase: MonitoringCommandPhase,
  startedAt: IsoDateTime,
  durationMs: NonNegativeInt,
  exitCode: Schema.NullOr(Schema.Int),
  failed: Schema.Boolean,
});
export type MonitoringCommandRecord = typeof MonitoringCommandRecord.Type;

/** Runs of the same command line, so a step repeated many times stands out. */
export const MonitoringCommandGroup = Schema.Struct({
  command: Schema.String,
  phase: MonitoringCommandPhase,
  count: NonNegativeInt,
  failed: NonNegativeInt,
  durationMs: NonNegativeInt,
});
export type MonitoringCommandGroup = typeof MonitoringCommandGroup.Type;

/**
 * A very long chat keeps only part of its lanes, markers and steps so the detail stays small; the
 * `omitted` counts say how many were left out.
 */
export const MonitoringThreadDetail = Schema.Struct({
  summary: MonitoringThreadSummary,
  lanes: Schema.Array(MonitoringLane),
  markers: ForwardCompatibleArray(MonitoringMarker),
  steps: Schema.Array(MonitoringRunStep),
  omitted: Schema.Struct({
    lanes: NonNegativeInt,
    markers: NonNegativeInt,
    steps: NonNegativeInt,
  }),
  /** The slowest commands, slowest first. */
  slowestCommands: Schema.Array(MonitoringCommandRecord),
  /** Command lines run more than once, most total time first. */
  repeatedCommands: Schema.Array(MonitoringCommandGroup),
});
export type MonitoringThreadDetail = typeof MonitoringThreadDetail.Type;

/** The most days one overview can ask about. */
const MONITORING_MAX_DAYS = 366;

const MONITORING_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** A day on the viewer's clock: its `YYYY-MM-DD` name and the instant it starts. */
export const MonitoringDay = Schema.Struct({
  day: TrimmedNonEmptyString.check(Schema.isPattern(MONITORING_DAY_PATTERN)),
  since: IsoDateTime,
});
export type MonitoringDay = typeof MonitoringDay.Type;

/**
 * Chats settled from the first day's start until `until`, each counted on the last day that had
 * started by then. The viewer's clock draws the days, so every environment counts a chat on the
 * same day, whatever time zone data its own machine has.
 */
export const MonitoringOverviewInput = Schema.Struct({
  days: Schema.NonEmptyArray(MonitoringDay).check(Schema.isMaxLength(MONITORING_MAX_DAYS)),
  until: IsoDateTime,
});
export type MonitoringOverviewInput = typeof MonitoringOverviewInput.Type;

/** One finding code within a group: the chats it hit, how often, and the time it cost. */
export const MonitoringFindingTotal = Schema.Struct({
  code: MonitoringFindingCode,
  /** The highest severity it had in any of the chats. */
  severity: MonitoringFindingSeverity,
  chats: NonNegativeInt,
  occurrences: NonNegativeInt,
  wastedMs: NonNegativeInt,
});
export type MonitoringFindingTotal = typeof MonitoringFindingTotal.Type;

/**
 * The chats that settled on one day, in one project, of one kind, on one main model, summed. Each
 * chat counts in exactly one group, so groups add up across filters and environments, and the
 * per-chat times keep medians exact.
 */
export const MonitoringGroup = Schema.Struct({
  /** The name of the requested day the chats settled on. */
  day: Schema.String,
  projectId: ProjectId,
  kind: MonitoringThreadKind,
  /** The chats' own latest model; empty for chats that ran none. */
  model: Schema.String,
  /** One entry per chat, so their length is the group's chat count. */
  lifetimesMs: Schema.Array(NonNegativeInt),
  activesMs: Schema.Array(NonNegativeInt),
  time: MonitoringTimeBuckets,
  tokens: MonitoringTokenTotals,
  costUsd: Schema.Number,
  unpricedTurns: NonNegativeInt,
  runs: NonNegativeInt,
  failedRuns: NonNegativeInt,
  userPrompts: NonNegativeInt,
  /** Subagents, delegates, commands and workflows. */
  helpers: NonNegativeInt,
  findings: ForwardCompatibleArray(MonitoringFindingTotal),
  phases: ForwardCompatibleArray(MonitoringPhaseStats),
});
export type MonitoringGroup = typeof MonitoringGroup.Type;

/** The settled chats of one project in the window that no group holds yet. */
export const MonitoringUnanalyzed = Schema.Struct({
  projectId: ProjectId,
  /** Still waiting for their first analysis. */
  pending: NonNegativeInt,
  /** Their analysis failed; they are analyzed again later. */
  failed: NonNegativeInt,
});
export type MonitoringUnanalyzed = typeof MonitoringUnanalyzed.Type;

export const MonitoringOverviewResult = Schema.Struct({
  serverEpoch: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(NonNegativeInt),
  /** Every analyzed chat in the window, grouped. */
  groups: Schema.Array(MonitoringGroup),
  /** One entry per project that has such chats; kind and model are known only after analysis. */
  unanalyzed: Schema.Array(MonitoringUnanalyzed),
});
export type MonitoringOverviewResult = typeof MonitoringOverviewResult.Type;

export const MonitoringChatSort = Schema.Literals([
  "settledAt",
  "lifetimeMs",
  "activeMs",
  "costUsd",
  "findings",
  "failures",
]);
export type MonitoringChatSort = typeof MonitoringChatSort.Type;

const MONITORING_CHATS_PAGE_LIMIT = 500;

/** One page of the analyzed chats of the window that match, in the requested order. */
export const MonitoringChatsInput = Schema.Struct({
  since: IsoDateTime,
  until: Schema.optional(IsoDateTime),
  projectId: Schema.optional(ProjectId),
  kind: Schema.optional(MonitoringThreadKind),
  /** A main model; empty for chats that ran none. */
  model: Schema.optional(Schema.String),
  findingCode: Schema.optional(MonitoringFindingCode),
  sort: MonitoringChatSort,
  direction: Schema.Literals(["asc", "desc"]),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MONITORING_CHATS_PAGE_LIMIT })),
  /** How many matching chats come before the page. */
  offset: NonNegativeInt,
});
export type MonitoringChatsInput = typeof MonitoringChatsInput.Type;

export const MonitoringListedChat = Schema.Struct({
  summary: MonitoringThreadSummary,
  /**
   * The key the environment sorted by, as a number: epoch milliseconds for `settledAt`. A merge
   * across environments compares these, since a client of another version can count the same
   * summary differently.
   */
  sortValue: Schema.Finite,
});
export type MonitoringListedChat = typeof MonitoringListedChat.Type;

export const MonitoringChatsResult = Schema.Struct({
  serverEpoch: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(NonNegativeInt),
  chats: Schema.Array(MonitoringListedChat),
  /** Every chat that matches, on every page. */
  total: NonNegativeInt,
});
export type MonitoringChatsResult = typeof MonitoringChatsResult.Type;

export const MonitoringThreadInput = Schema.Struct({
  threadId: ThreadId,
  withRevision: Schema.optionalKey(Schema.Boolean),
});
export type MonitoringThreadInput = typeof MonitoringThreadInput.Type;

/** `null` when the chat is not settled, not a listed chat, or gone. */
export const MonitoringThreadAnswer = Schema.Struct({
  serverEpoch: Schema.optionalKey(Schema.String),
  revision: NonNegativeInt,
  detail: Schema.NullOr(MonitoringThreadDetail),
});
export type MonitoringThreadAnswer = typeof MonitoringThreadAnswer.Type;

// Older clients receive the original detail or null unless they opt in to revision tracking.
export const MonitoringThreadResult = Schema.Union([
  MonitoringThreadAnswer,
  MonitoringThreadDetail,
  Schema.Null,
]);
export type MonitoringThreadResult = typeof MonitoringThreadResult.Type;

/** Sent when the set of analyzed chats changes: a chat settled, reopened, or was analyzed again. */
export const MonitoringChange = Schema.Struct({
  serverEpoch: Schema.optionalKey(Schema.String),
  revision: NonNegativeInt,
  sinceRevision: Schema.optionalKey(NonNegativeInt),
  threadIds: Schema.optionalKey(Schema.Array(ThreadId)),
});
export type MonitoringChange = typeof MonitoringChange.Type;

/** A fix chat reads at most this many of the chats a weak point hit, most time lost first. */
export const MONITORING_FIX_CHAT_MAX_CHATS = 20;

/** The most fix-chat history rows returned per environment. */
export const MONITORING_FIX_CHATS_LIMIT = 50;

/** The period and filters whose matching chats the overview button draws evidence from. */
export const MonitoringFixChatView = Schema.Struct({
  since: IsoDateTime,
  until: IsoDateTime,
  projectId: Schema.optional(ProjectId),
  kind: Schema.optional(MonitoringThreadKind),
  model: Schema.optional(Schema.String),
});
export type MonitoringFixChatView = typeof MonitoringFixChatView.Type;

/** The scope recorded when a fix chat started: either the filtered view or explicit chats. */
export const MonitoringFixChatScope = Schema.Union([
  Schema.Struct({ view: MonitoringFixChatView }),
  Schema.Struct({ threadIds: Schema.Array(ThreadId) }),
]);
export type MonitoringFixChatScope = typeof MonitoringFixChatScope.Type;

/**
 * Display-only snapshot of what the user saw when starting a fix chat. Verdicts never read it;
 * they always recompute both windows from current analyses.
 */
export const MonitoringFixChatSnapshot = Schema.Struct({
  hitChats: NonNegativeInt,
  scopeChats: Schema.NullOr(NonNegativeInt),
  wastedMs: NonNegativeInt,
});
export type MonitoringFixChatSnapshot = typeof MonitoringFixChatSnapshot.Type;

/** Live status of a fix chat, joined from the thread shell on read and never stored. */
export const MonitoringFixChatLiveStatus = Schema.Literals([
  "running",
  "waiting_on_you",
  "settled",
  "deleted",
]);
export type MonitoringFixChatLiveStatus = typeof MonitoringFixChatLiveStatus.Type;

/** One persisted fix chat record joined with its live thread status. */
export const MonitoringFixChatRecord = Schema.Struct({
  threadId: ThreadId,
  code: MonitoringFindingCode,
  startedAt: IsoDateTime,
  scope: Schema.NullOr(MonitoringFixChatScope),
  environmentId: Schema.String,
  /** ANALYZER_VERSION when started; null for backfilled pre-ledger rows. */
  analyzerVersion: Schema.NullOr(NonNegativeInt),
  dismissedAt: Schema.NullOr(IsoDateTime),
  /** Display-only snapshot of what the user saw when starting the chat; verdicts never read it. */
  snapshot: Schema.NullOr(MonitoringFixChatSnapshot),
  /** Live status read from the thread shell; never stored in monitoring_fix_chats. */
  status: MonitoringFixChatLiveStatus,
  /** Live settle timestamp read from the thread shell when settled; never stored. */
  settledAt: Schema.NullOr(IsoDateTime),
  /** Live project id from the thread shell, or null when deleted. */
  projectId: Schema.NullOr(ProjectId),
});
export type MonitoringFixChatRecord = typeof MonitoringFixChatRecord.Type;

export const MonitoringListFixChatsInput = Schema.Struct({
  code: Schema.optional(MonitoringFindingCode),
});
export type MonitoringListFixChatsInput = typeof MonitoringListFixChatsInput.Type;

export const MonitoringListFixChatsResult = Schema.Struct({
  fixChats: Schema.Array(MonitoringFixChatRecord),
});
export type MonitoringListFixChatsResult = typeof MonitoringListFixChatsResult.Type;

export const MonitoringSetFixChatDismissedInput = Schema.Struct({
  threadId: ThreadId,
  dismissed: Schema.Boolean,
});
export type MonitoringSetFixChatDismissedInput = typeof MonitoringSetFixChatDismissedInput.Type;

export const MonitoringSetFixChatDismissedResult = Schema.Struct({
  threadId: ThreadId,
  dismissedAt: Schema.NullOr(IsoDateTime),
});
export type MonitoringSetFixChatDismissedResult = typeof MonitoringSetFixChatDismissedResult.Type;

/** Counts for one window (baseline or after) of a fix chat's outcome, recomputed on every read. */
export const MonitoringFixOutcomeWindow = Schema.Struct({
  chats: NonNegativeInt,
  chatsHit: NonNegativeInt,
  days: Schema.Number,
  since: IsoDateTime,
  until: IsoDateTime,
});
export type MonitoringFixOutcomeWindow = typeof MonitoringFixOutcomeWindow.Type;

/** Integrity counts of in-scope chats across the fix outcome's windows. */
export const MonitoringFixOutcomeIntegrity = Schema.Struct({
  /** Settled listed in-scope chats missing a current analysis. */
  unanalyzed: NonNegativeInt,
  /** In-scope chats that were reopened after settling. */
  reopened: NonNegativeInt,
  /** Deleted in-scope chats in the windows. */
  deleted: NonNegativeInt,
});
export type MonitoringFixOutcomeIntegrity = typeof MonitoringFixOutcomeIntegrity.Type;

/** One consecutive sub-window after a fix, used to detect regressions ("Back"). */
export const MonitoringFixOutcomeBucket = Schema.Struct({
  since: IsoDateTime,
  until: IsoDateTime,
  chats: NonNegativeInt,
  chatsHit: NonNegativeInt,
});
export type MonitoringFixOutcomeBucket = typeof MonitoringFixOutcomeBucket.Type;

export const MonitoringFixOutcomeStatus = Schema.Literals([
  "ready",
  "not_settled",
  "too_early",
  "held_unanalyzed",
  "not_found",
]);
export type MonitoringFixOutcomeStatus = typeof MonitoringFixOutcomeStatus.Type;

export const MonitoringFixOutcomeInput = Schema.Union([
  Schema.Struct({ threadId: ThreadId }),
  Schema.Struct({
    code: MonitoringFindingCode,
    baselineSince: IsoDateTime,
    baselineUntil: IsoDateTime,
    afterSince: IsoDateTime,
    afterUntil: IsoDateTime,
    kind: Schema.optional(MonitoringThreadKind),
    model: Schema.optional(Schema.String),
  }),
]);
export type MonitoringFixOutcomeInput = typeof MonitoringFixOutcomeInput.Type;

export const MonitoringFixOutcomeResult = Schema.Struct({
  status: MonitoringFixOutcomeStatus,
  code: Schema.NullOr(MonitoringFindingCode),
  fixMoment: Schema.NullOr(IsoDateTime),
  multiEnvironment: Schema.Boolean,
  baseline: Schema.NullOr(MonitoringFixOutcomeWindow),
  baselineTooEarly: Schema.Boolean,
  baselineHistoryDays: Schema.Number,
  after: Schema.NullOr(MonitoringFixOutcomeWindow),
  afterBuckets: Schema.Array(MonitoringFixOutcomeBucket),
  integrity: MonitoringFixOutcomeIntegrity,
  analyzerVersionChanged: Schema.Boolean,
  scopeFilters: Schema.NullOr(
    Schema.Struct({
      kind: Schema.optional(MonitoringThreadKind),
      model: Schema.optional(Schema.String),
    }),
  ),
});
export type MonitoringFixOutcomeResult = typeof MonitoringFixOutcomeResult.Type;

export const IncidentFixPlatform = Schema.Literals(["linux", "darwin", "windows"]);
export type IncidentFixPlatform = typeof IncidentFixPlatform.Type;

export const IncidentFixEntryPoint = Schema.Literals([
  "monitoring",
  "starter",
  "manual",
  "chat_doctor",
  "peer",
]);
export type IncidentFixEntryPoint = typeof IncidentFixEntryPoint.Type;

/** Whole-commit revert authorization details (same platform, 45m+ landing refusal, no fix queued). */
export const IncidentFixRevertRequest = Schema.Struct({
  culpritSha: TrimmedNonEmptyString.check(Schema.isPattern(/^[0-9a-f]{7,40}$/i)),
  culpritPlatform: IncidentFixPlatform,
  verdictAt: IsoDateTime,
  landingRefused: Schema.Boolean,
  fixQueued: Schema.Boolean,
});
export type IncidentFixRevertRequest = typeof IncidentFixRevertRequest.Type;

export const IncidentFixRequest = Schema.Struct({
  incidentId: PositiveInt,
  environmentId: EnvironmentId.check(Schema.isMaxLength(200)),
  disposition: Schema.Literals(["code", "tracking"]),
  lastSeenAt: Schema.optional(IsoDateTime),
  reproduced: Schema.optional(Schema.Boolean),
  /** When set, the fix worker may start only on a host matching this OS platform. */
  platform: Schema.optional(IncidentFixPlatform),
  entryPoint: Schema.optional(IncidentFixEntryPoint),
  /** Optional whole-commit revert request through land-main's approval path (capped at 2/day). */
  revert: Schema.optional(IncidentFixRevertRequest),
});
export type IncidentFixRequest = typeof IncidentFixRequest.Type;

export const IncidentOccurrence = Schema.Struct({
  incidentFix: IncidentFixRequest,
  ownerLabel: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  projectId: ProjectId.check(Schema.isMaxLength(200)),
  threadId: ThreadId.check(Schema.isMaxLength(200)),
  code: MonitoringFindingCode,
  receiptId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  observedAt: IsoDateTime,
});
export type IncidentOccurrence = typeof IncidentOccurrence.Type;

export const IncidentFixOutcome = Schema.Struct({
  incidentId: PositiveInt,
  threadId: ThreadId.check(Schema.isMaxLength(200)),
  outcome: Schema.Literals(["fixed", "failed", "abandoned"]),
  /** Durable fencing revision from the claim; mismatched revisions are rejected as stale. */
  fencingRevision: Schema.optional(PositiveInt),
});
export type IncidentFixOutcome = typeof IncidentFixOutcome.Type;

const INCIDENT_FIX_THREAD_ID_PATTERN = /^incident-fix:(\d+):\d+$/;
export const incidentFixThreadId = (incidentId: number, ordinal: number): ThreadId =>
  ThreadId.make(`incident-fix:${incidentId}:${ordinal}`);
/** The incident a fix worker's chat belongs to; undefined for any other chat. */
export const incidentOfFixThread = (threadId: string): number | undefined => {
  const incidentId = INCIDENT_FIX_THREAD_ID_PATTERN.exec(threadId)?.[1];
  return incidentId === undefined ? undefined : Number(incidentId);
};

/**
 * Starts a chat that traces one weak point to its root cause and fixes it. The chats are this
 * environment's; the server reads their analyses, so the chat sees what Monitoring saw.
 */
const fixChatFields = {
  /** A retry with this id opens the fix chat that the first attempt started. */
  commandId: CommandId,
  incidentFix: Schema.optional(IncidentFixRequest),
  /** Where the user asked; absent means web. */
  creationSource: Schema.optional(Schema.Literals(["web", "mobile"])),
  code: MonitoringFindingCode,
  /**
   * The project that lost the most time to the weak point, over every chat that shows it, not
   * only the ones sent. The chat starts in No project when it no longer exists.
   */
  projectId: ProjectId,
  /** When retrying a weak point that came back, links the previous fix chat in the first message. */
  previousFixThreadId: Schema.optional(ThreadId),
};
export const MonitoringFixChatInput = Schema.Union([
  Schema.Struct({
    ...fixChatFields,
    threadIds: Schema.Array(ThreadId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MONITORING_FIX_CHAT_MAX_CHATS),
    ),
  }),
  Schema.Struct({ ...fixChatFields, view: MonitoringFixChatView }),
]);
export type MonitoringFixChatInput = typeof MonitoringFixChatInput.Type;

export const MonitoringFixChatResult = Schema.Struct({ threadId: ThreadId });
export type MonitoringFixChatResult = typeof MonitoringFixChatResult.Type;

export const MonitoringFixChatFailure = Schema.Literals([
  /** None of the chats has a current analysis with this weak point. */
  "no-chats",
  /** There is no runnable provider selection on this machine. */
  "no-model",
  /** The chat could not be created or its first message was not accepted. */
  "launch-failed",
]);
export type MonitoringFixChatFailure = typeof MonitoringFixChatFailure.Type;

export class MonitoringFixChatError extends Schema.TaggedError<MonitoringFixChatError>()(
  "MonitoringFixChatError",
  {
    reason: MonitoringFixChatFailure,
    detail: Schema.String,
    quotaAwareAutoUnsupported: Schema.optionalKey(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
