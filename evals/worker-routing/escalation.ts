import type { AutoCapabilityTier } from "@t3tools/contracts/modelSelection";
import {
  CAPABILITY_TIERS,
  cleanSlateHandoff,
  nextCapabilityTier,
  resolveEffectiveCapabilityTier,
  withRiskFloor,
} from "@t3tools/shared/autoTierRouting";
import type { RequestAttempt } from "./accounting.ts";
import type { CaseCategory } from "./cases.ts";

export const TIERS = CAPABILITY_TIERS;
export type Tier = AutoCapabilityTier;
export { cleanSlateHandoff };
interface TierTarget {
  readonly model: string;
  readonly effort: string;
}
export type TierTargets = Readonly<Partial<Record<Tier, TierTarget>>> &
  Readonly<Record<"standard" | "deep" | "frontier", TierTarget>>;

const ATTEMPTS_PER_TIER = 2;
const MAX_ESCALATION_RATE = 0.25;
const MIN_REDUCTION = 0.35;

/** Start tier from production AutoTierRouting: risk-floor work starts deep, ordinary starts standard. */
export function startTier(brief: string): Tier {
  return resolveEffectiveCapabilityTier(withRiskFloor(undefined, brief), "standard");
}

export type ChainAction =
  | { readonly done: true }
  | { readonly done: false; readonly tier: Tier; readonly handoff: boolean };

function nextActionForStartTier(
  initialTier: Tier,
  attempts: readonly { readonly tier: Tier; readonly passed: boolean }[],
): ChainAction {
  const last = attempts.at(-1);
  if (last === undefined) return { done: false, tier: initialTier, handoff: false };
  if (last.passed) return { done: true };
  if (attempts.filter(({ tier }) => tier === last.tier).length < ATTEMPTS_PER_TIER) {
    return { done: false, tier: last.tier, handoff: true };
  }
  const next = nextCapabilityTier(last.tier);
  return next === undefined ? { done: true } : { done: false, tier: next, handoff: true };
}

/** Next step of a chain given the graded attempts so far; the objective check is the grader. */
export function nextAction(
  brief: string,
  attempts: readonly { readonly tier: Tier; readonly passed: boolean }[],
): ChainAction {
  return nextActionForStartTier(startTier(brief), attempts);
}

export function parseTierFlags(flags: readonly string[] | undefined): TierTargets {
  const targets: Partial<Record<Tier, TierTarget>> = {};
  for (const flag of flags ?? []) {
    const equals = flag.indexOf("=");
    const colon = flag.lastIndexOf(":");
    const tier = flag.slice(0, equals) as Tier;
    if (equals < 1 || colon <= equals + 1 || colon === flag.length - 1 || !TIERS.includes(tier)) {
      throw new Error(`--tier needs <${TIERS.join("|")}>=<model>:<effort>, got "${flag}".`);
    }
    if (targets[tier] !== undefined) throw new Error(`--tier ${tier} was given twice.`);
    targets[tier] = { model: flag.slice(equals + 1, colon), effort: flag.slice(colon + 1) };
  }
  for (const tier of ["standard", "deep", "frontier"] as const) {
    if (targets[tier] === undefined) throw new Error(`The escalation arm needs --tier ${tier}.`);
  }
  return targets as TierTargets;
}

/**
 * Tokens spent on scarce models, or null when any attempt's model or tokens are not fully observed.
 * Unknown stays unknown: a guess would hide the very spend the comparison measures.
 */
export function scarceTokens(
  accounting: {
    readonly attempts: readonly RequestAttempt[];
    readonly resources: { readonly tokenCoverage: string };
  },
  scarceModels: ReadonlySet<string>,
) {
  if (accounting.resources.tokenCoverage !== "complete") return null;
  let total = 0;
  for (const attempt of accounting.attempts) {
    const usage = attempt.usage;
    if (attempt.usageIncludedInAttemptId !== undefined) return null;
    if (usage === undefined) return null;
    const own = usage.localCommand ? 0 : (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    const other = usage.otherUsage
      ? usage.otherUsage.inputTokens + usage.otherUsage.outputTokens
      : 0;
    if (other > 0) return null;
    if (own === 0) continue;
    if (usage.models?.length !== 1) return null;
    if (scarceModels.has(usage.models[0]!)) total += own;
  }
  return total;
}

export interface AttemptRecord {
  readonly caseId: string;
  readonly category: CaseCategory;
  readonly sample: number;
  /** Position in an escalation chain; baseline requests have a single record. */
  readonly step: number;
  readonly tier: Tier | null;
  readonly startTier?: Tier;
  /** False when the trial failed transport or route validation; excluded as missing across both arms. */
  readonly valid?: boolean;
  readonly verified: boolean;
  readonly scarceTokens: number | null;
}

interface TaskOutcome {
  readonly key: string;
  readonly caseId: string;
  readonly category: CaseCategory;
  readonly passed: boolean;
  readonly scarceTokens: number | null;
  readonly escalated: boolean;
}

function initialTierOf(record: AttemptRecord): Tier {
  return record.startTier ?? (record.category === "risk-floor" ? "deep" : "standard");
}

/**
 * A chain is an outcome only once every attempt was valid and it ended: it passed, or the
 * escalation ran out of tiers. An invalid or incomplete run leaves its task out, so coverage
 * counts it missing instead of failed.
 */
function chainEnded(ordered: readonly AttemptRecord[]): boolean {
  const first = ordered[0]!;
  const last = ordered.at(-1)!;
  if (ordered.some(({ valid }) => valid === false)) return false;
  if (!ordered.every(({ step }, index) => step === index + 1)) return false;
  if (last.verified || last.tier === null) return true;
  const attempts = ordered.flatMap(({ tier, verified }) =>
    tier === null ? [] : [{ tier, passed: verified }],
  );
  return (
    attempts.length === ordered.length &&
    nextActionForStartTier(initialTierOf(first), attempts).done
  );
}

function tasksOf(records: readonly AttemptRecord[]): TaskOutcome[] {
  const byTask = new Map<string, AttemptRecord[]>();
  for (const record of records) {
    const key = `${record.caseId}/${record.sample}`;
    byTask.set(key, [...(byTask.get(key) ?? []), record]);
  }
  return [...byTask].flatMap(([key, chain]) => {
    const ordered = [...chain].sort((left, right) => left.step - right.step);
    if (!chainEnded(ordered)) return [];
    const first = ordered[0]!;
    const initialTier = initialTierOf(first);
    return {
      key,
      caseId: first.caseId,
      category: first.category,
      passed: ordered.at(-1)!.verified,
      scarceTokens: ordered.some(({ scarceTokens }) => scarceTokens === null)
        ? null
        : ordered.reduce((sum, { scarceTokens }) => sum + scarceTokens!, 0),
      escalated: ordered.some(({ tier }) => tier !== null && tier !== initialTier),
    };
  });
}

function group(tasks: readonly TaskOutcome[]) {
  const passed = tasks.filter((task) => task.passed).length;
  const known = tasks.every((task) => task.scarceTokens !== null);
  const scarce = known ? tasks.reduce((sum, task) => sum + task.scarceTokens!, 0) : null;
  return {
    tasks: tasks.length,
    passed,
    scarceTokens: scarce,
    scarceTokensPerPassed: scarce === null || passed === 0 ? null : scarce / passed,
    escalationRate:
      tasks.length === 0 ? null : tasks.filter((task) => task.escalated).length / tasks.length,
  };
}

/** A case passes when fewer than half of its samples fail, the repo's rule for model variance. */
function riskFloorCasesPassed(tasks: readonly TaskOutcome[]): string[] {
  const cases = new Map<string, TaskOutcome[]>();
  for (const task of tasks.filter(({ category }) => category === "risk-floor")) {
    cases.set(task.caseId, [...(cases.get(task.caseId) ?? []), task]);
  }
  return [...cases]
    .filter(([, samples]) => samples.filter(({ passed }) => !passed).length * 2 < samples.length)
    .map(([caseId]) => caseId)
    .toSorted();
}

export function summarizeArmTasks(records: readonly AttemptRecord[]) {
  const tasks = tasksOf(records);
  const categories = ["ordinary", "multi-file", "risk-floor"] as const;
  return {
    overall: group(tasks),
    byCategory: Object.fromEntries(
      categories.map((category) => [
        category,
        group(tasks.filter((task) => task.category === category)),
      ]),
    ) as Record<CaseCategory, ReturnType<typeof group>>,
    riskFloorCasesPassed: riskFloorCasesPassed(tasks),
  };
}

type ArmSummary = ReturnType<typeof summarizeArmTasks>;

/** The run's selected cases and samples, from its manifest. */
export interface ExpectedTasks {
  readonly cases: readonly string[];
  readonly samples: number;
}

/**
 * Both arms are compared on the expected tasks only. A task either arm lacks is counted in
 * `missingTasks`, and any missing task fails acceptance, so an unfinished run never passes.
 */
export function routingReport(
  candidate: readonly AttemptRecord[],
  baseline: readonly AttemptRecord[],
  expected: ExpectedTasks,
) {
  const expectedKeys = new Set(
    expected.cases.flatMap((caseId) =>
      Array.from({ length: expected.samples }, (_, index) => `${caseId}/${index + 1}`),
    ),
  );
  const keysOf = (records: readonly AttemptRecord[]) =>
    new Set(tasksOf(records).map(({ key }) => key));
  const candidateKeys = keysOf(candidate);
  const baselineKeys = keysOf(baseline);
  const missingTasks = [...expectedKeys].filter(
    (key) => !candidateKeys.has(key) || !baselineKeys.has(key),
  ).length;
  const only = (records: readonly AttemptRecord[]) =>
    records.filter(({ caseId, sample }) => expectedKeys.has(`${caseId}/${sample}`));
  const escalation = summarizeArmTasks(only(candidate));
  const fixedFrontier = summarizeArmTasks(only(baseline));
  return {
    escalation,
    fixedFrontier,
    acceptance: acceptance(escalation, fixedFrontier, { missingTasks }),
  };
}

export function acceptance(
  candidate: ArmSummary,
  baseline: ArmSummary,
  coverage: { readonly missingTasks: number },
) {
  const candidateTokens = candidate.overall.scarceTokensPerPassed;
  const baselineTokens = baseline.overall.scarceTokensPerPassed;
  const reductionPct =
    candidateTokens === null || baselineTokens === null || baselineTokens === 0
      ? null
      : 1 - candidateTokens / baselineTokens;
  const escalationRate = candidate.overall.escalationRate;
  const reductionOk = reductionPct !== null && reductionPct >= MIN_REDUCTION;
  const complete = coverage.missingTasks === 0;
  const candidatePassed = new Set(candidate.riskFloorCasesPassed);
  const riskFloorNoRegression =
    candidate.byCategory["risk-floor"].tasks > 0 &&
    baseline.riskFloorCasesPassed.every((caseId) => candidatePassed.has(caseId));
  const escalationRateOk = escalationRate !== null && escalationRate <= MAX_ESCALATION_RATE;
  return {
    missingTasks: coverage.missingTasks,
    reductionPct,
    reductionOk,
    riskFloorNoRegression,
    escalationRateOk,
    passed: complete && reductionOk && riskFloorNoRegression && escalationRateOk,
  };
}
