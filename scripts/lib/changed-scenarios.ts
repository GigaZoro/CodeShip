/** Picks the web scenarios a change can break, for `check:changed` to run on the real app. */
import { extractScenarioReferences, sourceLiteralCounts } from "./scenario-labels.ts";
import { scenarioTarget } from "./scenario-target.ts";

const SCENARIO = /^scripts\/scenarios\/.+\.e2e\.ts$/;
// A shared label selects scenarios that may never open the changed page, so that guess is bounded.
const LABEL_SCENARIO_LIMIT = 10;
const WEB_UI_SOURCE =
  /^(?:apps\/web|packages\/(?:client-runtime|shared))\/src\/(?!.*\/locales\/).+\.tsx?$/;
const TEST_SOURCE = /\.(?:test|spec|bench)\.tsx?$/;

/** A file whose text can put a label on the web app's screen. */
export const isWebUiSource = (file: string) => WEB_UI_SOURCE.test(file) && !TEST_SOURCE.test(file);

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
 * The scenarios to run: every web scenario the change adds or edits, then those naming a label the
 * change adds to the UI. A locator is strict, so a second control with the same name stops the
 * scenario although no label it names is gone. `left` holds the ones past the limit.
 */
export function changedWebScenarios(input: {
  readonly changed: ReadonlyArray<string>;
  /** Each changed UI file's text at the base; a file missing here is new. */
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

  const added = addedLiterals(input.changed.filter(isWebUiSource), input.before, input.after);
  if (![...added.values()].some((count) => count > 0)) return { run, left: [] };
  const isAdded = (label: { readonly text: string; readonly exact: boolean }) => {
    if (label.exact) return (added.get(label.text) ?? 0) > 0;
    const needle = label.text.toLowerCase();
    let total = 0;
    for (const [literal, count] of added) {
      if (literal.toLowerCase().includes(needle)) total += count;
    }
    return total > 0;
  };
  const named: Array<ChangedScenario> = [];
  for (const file of [...input.after.keys()].filter(isWebScenario).toSorted()) {
    if (edited.includes(file)) continue;
    const label = extractScenarioReferences(file, input.after.get(file) ?? "").labels.find(isAdded);
    if (label === undefined) continue;
    named.push({ file, reason: `names "${label.text}", which the change adds to the UI` });
  }
  const room = Math.max(0, LABEL_SCENARIO_LIMIT - run.length);
  return {
    run: [...run, ...named.slice(0, room)],
    left: named.slice(room).map(({ file }) => file),
  };
}
