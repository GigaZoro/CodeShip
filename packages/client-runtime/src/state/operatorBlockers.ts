import type {
  EnvironmentId,
  ManualStep,
  ProviderInstanceId,
  ProviderUsageHold,
} from "@t3tools/contracts";

import {
  byDetectedUrgency,
  detectedManualStepKey,
  manualStepClassName,
  type DetectedManualStepEntry,
  type ManualStepsView,
  type MemoryStarvationEntry,
} from "./manualSteps.ts";

/**
 * Every kind that may join the Needs you box's System group. A state that only degrades work
 * (a sign-in about to expire, a failing pull request check, a failed scheduled run) is not here:
 * it would bring back the noise AB#7516 removed from the rail.
 */
export const OPERATOR_BLOCKER_KINDS = [
  "provider-sign-in",
  "mcp-sign-in",
  "memory-starved",
  "usage-hold",
  "manual-step",
] as const;
export type OperatorBlockerKind = (typeof OPERATOR_BLOCKER_KINDS)[number];

/** Rows the box shows before "and N more". */
export const MAX_VISIBLE_OPERATOR_BLOCKERS = 3;

/** An account CodeShip skips after a usage refusal, with the name the user knows it by. */
export interface OperatorUsageHold {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly instanceId: ProviderInstanceId;
  readonly accountName: string;
  readonly hold: ProviderUsageHold;
}

export type OperatorBlocker =
  | {
      readonly kind: "provider-sign-in" | "mcp-sign-in";
      readonly key: string;
      readonly entry: DetectedManualStepEntry;
    }
  | {
      /** Memory has refused every scheduled run on the machine for an hour. */
      readonly kind: "memory-starved";
      readonly key: string;
      readonly starvation: MemoryStarvationEntry;
    }
  | {
      readonly kind: "usage-hold";
      readonly key: string;
      readonly hold: OperatorUsageHold;
    }
  | {
      readonly kind: "manual-step";
      readonly key: string;
      /** A class of steps that share a root cause counts once, as on the Manual steps page. */
      readonly steps: ReadonlyArray<ManualStep>;
      /** The most urgent of the steps, which the row names and links to. */
      readonly lead: ManualStep;
      /** Where the steps wait, the lead's machine first. */
      readonly machines: ReadonlyArray<string>;
      readonly label: string;
    };

/** Threads waiting on the user, already in the Needs you order (AB#7844). */
export type NeedsYouEntry<Thread> =
  | { readonly type: "thread"; readonly thread: Thread }
  | { readonly type: "blocker"; readonly blocker: OperatorBlocker };

type SignInBlocker = Extract<OperatorBlocker, { kind: "provider-sign-in" | "mcp-sign-in" }>;
type UsageHoldBlocker = Extract<OperatorBlocker, { kind: "usage-hold" }>;

/** One action that resolves every member together; a member is one the user may act on. */
type OperatorBatch =
  | {
      readonly kind: "provider-sign-in" | "mcp-sign-in";
      readonly members: ReadonlyArray<SignInBlocker>;
    }
  | { readonly kind: "usage-hold"; readonly members: ReadonlyArray<UsageHoldBlocker> };

export interface OperatorBlockerSelection<Thread> {
  /** Threads first, whatever blocks: an approval waits on the user's answer, a blocker on a fix. */
  readonly entries: ReadonlyArray<NeedsYouEntry<Thread>>;
  readonly blockers: ReadonlyArray<OperatorBlocker>;
  readonly visible: ReadonlyArray<OperatorBlocker>;
  readonly hidden: number;
  /**
   * Kinds with two or more blockers that one action can resolve together. An API-credit check can
   * issue a billable request, so it is never part of a batch; a hold the user may not retry is not
   * either, so a batch never offers what its members' own buttons would refuse.
   */
  readonly batches: ReadonlyArray<OperatorBatch>;
}

type ManualStepBlocker = Extract<OperatorBlocker, { kind: "manual-step" }>;

/** Money decisions first, then steps a chat waits for, then the most recently updated. */
const byStepUrgency = (left: ManualStep, right: ManualStep) =>
  Number(right.kind === "needs-you") - Number(left.kind === "needs-you") ||
  Number(right.chat !== undefined) - Number(left.chat !== undefined) ||
  right.updatedAt.localeCompare(left.updatedAt);

const isSignIn =
  (kind: SignInBlocker["kind"]) =>
  (blocker: OperatorBlocker): blocker is SignInBlocker =>
    blocker.kind === kind;

function detectedBlockers(view: Extract<ManualStepsView, { status: "listed" }>) {
  const entries = view.groups.flatMap((group) => group.detected).sort(byDetectedUrgency);
  return entries.flatMap((entry): OperatorBlocker[] => {
    // An expiring login still works, a signed-out account may never have been used, and the
    // app cap is a usage hold that the holds list already carries.
    if (entry.step.kind !== "login-expired" && entry.step.kind !== "mcp-needs-auth") return [];
    return [
      {
        kind: entry.step.kind === "mcp-needs-auth" ? "mcp-sign-in" : "provider-sign-in",
        key: `${entry.step.kind}:${detectedManualStepKey(entry)}`,
        entry,
      },
    ];
  });
}

function manualStepBlockers(
  view: Extract<ManualStepsView, { status: "listed" }>,
): ReadonlyArray<ManualStepBlocker> {
  const classes = view.classes.flatMap((entry): ManualStepBlocker[] => {
    const [lead] = [...entry.steps].sort(byStepUrgency);
    if (lead === undefined) return [];
    return [
      {
        kind: "manual-step",
        key: `manual-class:${entry.classKey}`,
        steps: entry.steps,
        lead,
        machines: [...new Set([lead.machine, ...entry.machines])],
        label: manualStepClassName(entry.classKey),
      },
    ];
  });
  const steps = view.groups.flatMap((group) =>
    group.steps.map((step): ManualStepBlocker => ({
      kind: "manual-step",
      key: `manual-step:${step.threadId}`,
      steps: [step],
      lead: step,
      machines: [step.machine],
      label: step.title,
    })),
  );
  return [...classes, ...steps].sort(
    (left, right) => byStepUrgency(left.lead, right.lead) || left.key.localeCompare(right.key),
  );
}

/**
 * Manual steps rank last, so the most urgent one moves up to the last row the box shows: held
 * accounts on every machine must not hide them all. It moves in the full list, so "and N more"
 * adds rows below it and never moves it.
 */
function keepStepInView(ranked: ReadonlyArray<OperatorBlocker>): ReadonlyArray<OperatorBlocker> {
  const lastRow = MAX_VISIBLE_OPERATOR_BLOCKERS - 1;
  const index = ranked.findIndex((blocker) => blocker.kind === "manual-step");
  const step = ranked[index];
  if (step === undefined || index <= lastRow) return ranked;
  return [...ranked.slice(0, lastRow), step, ...ranked.slice(lastRow).filter((it) => it !== step)];
}

/**
 * What stops agents until the user acts: an expired provider sign-in, an MCP sign-in, a machine
 * whose memory refuses every scheduled run, an account held after a usage refusal, and the manual
 * steps. They read the Manual steps page's list and the Usage page's holds, so the two stay in
 * agreement.
 */
export function selectOperatorBlockers<Thread>(input: {
  readonly threads: ReadonlyArray<Thread>;
  readonly manualSteps: ManualStepsView | null;
  readonly memoryStarvations: ReadonlyArray<MemoryStarvationEntry>;
  readonly usageHolds: ReadonlyArray<OperatorUsageHold>;
  /** The check behind a hold's own retry button, whose permission is per machine. */
  readonly canRetryHold: (hold: OperatorUsageHold) => boolean;
}): OperatorBlockerSelection<Thread> {
  const listed = input.manualSteps?.status === "listed" ? input.manualSteps : null;
  const detected = listed === null ? [] : detectedBlockers(listed);
  const holds = [...input.usageHolds]
    .sort(
      (left, right) =>
        left.machine.localeCompare(right.machine) ||
        left.accountName.localeCompare(right.accountName) ||
        left.instanceId.localeCompare(right.instanceId),
    )
    .map((hold): OperatorBlocker => ({
      kind: "usage-hold",
      key: `usage-hold:${hold.environmentId}:${hold.instanceId}`,
      hold,
    }));
  const starved = [...input.memoryStarvations]
    .sort((left, right) => left.machine.localeCompare(right.machine))
    .map((starvation): OperatorBlocker => ({
      kind: "memory-starved",
      key: `memory-starved:${starvation.environmentId}`,
      starvation,
    }));
  const blockers = keepStepInView([
    ...detected.filter((blocker) => blocker.kind === "provider-sign-in"),
    ...detected.filter((blocker) => blocker.kind === "mcp-sign-in"),
    ...starved,
    ...holds,
    ...(listed === null ? [] : manualStepBlockers(listed)),
  ]);
  const candidates = [
    { kind: "provider-sign-in", members: blockers.filter(isSignIn("provider-sign-in")) },
    { kind: "mcp-sign-in", members: blockers.filter(isSignIn("mcp-sign-in")) },
    {
      kind: "usage-hold",
      members: blockers.filter(
        (blocker): blocker is UsageHoldBlocker =>
          blocker.kind === "usage-hold" &&
          blocker.hold.hold.apiCredit !== true &&
          blocker.hold.hold.chargeStopped !== true &&
          input.canRetryHold(blocker.hold),
      ),
    },
  ] satisfies ReadonlyArray<OperatorBatch>;
  const batches: ReadonlyArray<OperatorBatch> = candidates.filter(
    (batch) => batch.members.length >= 2,
  );
  return {
    entries: [
      ...input.threads.map((thread): NeedsYouEntry<Thread> => ({ type: "thread", thread })),
      ...blockers.map((blocker): NeedsYouEntry<Thread> => ({ type: "blocker", blocker })),
    ],
    blockers,
    visible: blockers.slice(0, MAX_VISIBLE_OPERATOR_BLOCKERS),
    hidden: Math.max(0, blockers.length - MAX_VISIBLE_OPERATOR_BLOCKERS),
    batches,
  };
}
