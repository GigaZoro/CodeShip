/** Picks the web scenarios a change can break, for `check:changed` to run on the real app. */
import { readScenarioReferences, sourceLiteralCounts } from "./scenario-labels.ts";
import { isScenarioSteps, scenarioSteps } from "./scenario-steps.ts";
import { scenarioTarget } from "./scenario-target.ts";

const SCENARIO = /^scripts\/scenarios\/.+\.e2e\.ts$/;
// A shared label or step selects scenarios the change may not touch, so that guess is bounded. The
// scenarios a change edits always run, and count toward it.
const SCENARIO_LIMIT = 10;
const WEB_UI_SOURCE =
  /^(?:apps\/web|packages\/(?:client-runtime|shared))\/src\/(?!.*\/locales\/).+\.tsx?$/;
const TEST_SOURCE = /\.(?:test|spec|bench)\.tsx?$/;

/** A file whose text can put a label on the web app's screen. */
const isWebUiSource = (file: string) => WEB_UI_SOURCE.test(file) && !TEST_SOURCE.test(file);

/** A changed file whose text at the base decides which scenarios run. */
export const isComparedForScenarios = (file: string) =>
  isWebUiSource(file) || isScenarioSteps(file);

interface ChangedScenario {
  readonly file: string;
  readonly reason: string;
}

/** How many more times each literal occurs in the changed UI files than it did before. */
function addedLiterals(
  files: ReadonlyArray<string>,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): ReadonlyMap<string, number> {
  const added = new Map<string, number>();
  for (const file of files) {
    for (const [texts, sign] of [
      [before, -1],
      [after, 1],
    ] as const) {
      for (const [literal, count] of sourceLiteralCounts(file, texts.get(file) ?? "")) {
        added.set(literal, (added.get(literal) ?? 0) + sign * count);
      }
    }
  }
  return added;
}

/**
 * The scenarios to run: every web scenario the change adds or edits, then those that take a shared
 * step it edits or name a label it adds to the UI. A locator is strict, so a second control with
 * the same name stops the scenario although no label it names is gone. `left` holds the ones past
 * the limit.
 */
export function changedWebScenarios(input: {
  readonly changed: ReadonlyArray<string>;
  /** Each `isComparedForScenarios` file's text at the base; a file missing here is new. */
  readonly before: ReadonlyMap<string, string>;
  /** The checked files' texts; a changed file missing here is deleted. */
  readonly after: ReadonlyMap<string, string>;
}): { readonly run: ReadonlyArray<ChangedScenario>; readonly left: ReadonlyArray<string> } {
  const isWebScenario = (file: string) => {
    const text = input.after.get(file);
    return SCENARIO.test(file) && text !== undefined && scenarioTarget(text) === "web";
  };
  const edited = [...new Set(input.changed.filter(isWebScenario))].toSorted();
  const run = edited.map((file) => ({ file, reason: "changed" }));

  const steps = scenarioSteps(input.after);
  const stepsBefore = scenarioSteps(input.before);
  const editedSteps = new Set(
    input.changed
      .filter(isScenarioSteps)
      .flatMap((file) =>
        [...steps.declaredIn(file).values()].filter(
          ({ name, text }) => stepsBefore.declaredIn(file).get(name)?.text !== text,
        ),
      ),
  );
  const added = addedLiterals(input.changed.filter(isWebUiSource), input.before, input.after);
  if (editedSteps.size === 0 && ![...added.values()].some((count) => count > 0)) {
    return { run, left: [] };
  }
  const isAdded = (label: { readonly text: string; readonly exact: boolean }) => {
    if (label.exact) return (added.get(label.text) ?? 0) > 0;
    const needle = label.text.toLowerCase();
    let total = 0;
    for (const [literal, count] of added) {
      if (literal.toLowerCase().includes(needle)) total += count;
    }
    return total > 0;
  };

  const causes: Array<{ file: string; reason: string; exact: boolean }> = [];
  const sharing = new Map<string, Set<string>>();
  const suspect = (file: string, reason: string, exact: boolean) => {
    causes.push({ file, reason, exact });
    sharing.set(reason, (sharing.get(reason) ?? new Set()).add(file));
  };
  for (const file of input.after.keys()) {
    if (!isWebScenario(file) || edited.includes(file)) continue;
    const taken = steps.takenBy(file);
    for (const step of taken) {
      if (!editedSteps.has(step)) continue;
      suspect(file, `uses ${step.name} of ${step.file}, which the change edits`, true);
    }
    for (const node of [steps.sourceOf(file), ...taken.map((step) => step.node)]) {
      for (const { text, exact } of readScenarioReferences(node).labels.filter(isAdded)) {
        suspect(file, `names "${text}", which the change adds to the UI`, exact);
      }
    }
  }
  // A cause many scenarios share, or a label that only has to match part of the text, says the
  // least about which of them the change can break.
  const share = (reason: string) => sharing.get(reason)?.size ?? 0;
  const reasons = new Map<string, string>();
  for (const { file, reason } of causes.toSorted(
    (left, right) =>
      Number(right.exact) - Number(left.exact) ||
      share(left.reason) - share(right.reason) ||
      left.file.localeCompare(right.file, "en"),
  )) {
    if (!reasons.has(file)) reasons.set(file, reason);
  }
  const suspects = [...reasons].map(([file, reason]) => ({ file, reason }));
  const room = Math.max(0, SCENARIO_LIMIT - run.length);
  return {
    run: [...run, ...suspects.slice(0, room)],
    left: suspects.slice(room).map(({ file }) => file),
  };
}
