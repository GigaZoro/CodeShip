import { assert, describe, it } from "@effect/vitest";

import { findStandingCopies, type ListedCommit } from "./landingHistory.ts";

/** A commit that puts one piece of work on main, or takes it off again. */
interface Step {
  readonly commit: ListedCommit;
  readonly piece: "landed" | "older" | "newer";
  readonly adds: boolean;
  /** The step this one reverts, and the id its message gives for it. */
  readonly undoes?: Step;
  readonly names?: string;
}

const commitWith = (sha: string, message: string, parent?: ListedCommit): ListedCommit => ({
  sha,
  tree: "",
  parents: parent === undefined ? [] : [parent.sha],
  author: "",
  message,
});
const revertTitle = (title: string) => {
  const undone = /^Revert "(?!Revert ")(.*)"$/.exec(title)?.[1];
  return undone === undefined ? `Revert "${title}"` : `Reapply "${undone}"`;
};
const titleOf = ({ commit }: Step) => commit.message.split("\n", 1)[0]!;

const BRANCH_ID = "b".repeat(40);
const UNKNOWN_ID = "f".repeat(40);
const LENGTH = 5;

/** Every history of up to `length` commits that land, revert and reapply commits of one title. */
function* histories(
  title: string,
  length = LENGTH,
  steps: ReadonlyArray<Step> = [],
): Generator<ReadonlyArray<Step>> {
  // Main added and reverted this commit before the branch began, so the listed history lacks both.
  const added: Step = { commit: commitWith("1".repeat(40), title), piece: "older", adds: true };
  const removed: Step = {
    commit: commitWith("2".repeat(40), revertTitle(title), added.commit),
    piece: "older",
    adds: false,
  };
  yield steps;
  if (length === 0) return;
  const all = [added, removed, ...steps];
  const holds = (piece: Step["piece"]) => all.findLast((s) => s.piece === piece)?.adds === true;
  const next = (message: string, step: Omit<Step, "commit">) => {
    const sha = (all.length + 1).toString(16).padStart(40, "0");
    const commit = commitWith(sha, message, all.at(-1)!.commit);
    return histories(title, length - 1, [...steps, { ...step, commit }]);
  };

  if (!holds("landed")) yield* next(title, { piece: "landed", adds: true });
  if (!steps.some(({ piece }) => piece === "newer"))
    yield* next(title, { piece: "newer", adds: true });
  for (const undoes of all) {
    const { piece } = undoes;
    if (holds(piece) !== undoes.adds) continue;
    const step = { piece, adds: !undoes.adds, undoes };
    // A squash drops the id, and a commit picked from another branch keeps one main never got.
    yield* next(revertTitle(titleOf(undoes)), step);
    const isLanding = piece === "landed" && undoes.undoes === undefined;
    for (const names of [undoes.commit.sha, UNKNOWN_ID, ...(isLanding ? [BRANCH_ID] : [])])
      yield* next(`${revertTitle(titleOf(undoes))}\n\nThis reverts commit ${names}.`, {
        ...step,
        names,
      });
  }
}

const isStanding = (title: string, steps: ReadonlyArray<Step>) => {
  const commit = commitWith(BRANCH_ID, title);
  const landings = steps.filter(({ piece, undoes }) => piece === "landed" && undoes === undefined);
  return (
    findStandingCopies(
      steps.map((step) => step.commit),
      landings.map((step) => ({ commit, copy: step.commit })),
    ).length > 0
  );
};
const isOnMain = (steps: ReadonlyArray<Step>) =>
  steps.findLast(({ piece }) => piece === "landed")?.adds === true;
const describeSteps = (steps: ReadonlyArray<Step>) =>
  steps.map(({ commit, piece }) => `${piece}: ${commit.message}`).join("\n---\n");

describe.each(["bump deps", 'Revert "bump deps"'])("findStandingCopies of %s", (title) => {
  it("never calls work landed that main took back, however the reverts are worded", () => {
    let landed = 0;
    for (const steps of histories(title)) {
      if (!isStanding(title, steps)) continue;
      landed++;
      if (!isOnMain(steps)) assert.fail(describeSteps(steps));
    }
    assert.isAbove(landed, 1_000);
  });

  it("answers exactly when every revert gives the id of the newest commit it undoes", () => {
    let checked = 0;
    for (const steps of histories(title)) {
      const isExact = steps.every(({ piece, undoes, names }, at) => {
        if (undoes === undefined) return true;
        const newest = steps.slice(0, at).findLast((step) => step.piece === piece);
        return newest === undoes && names === undoes.commit.sha;
      });
      if (!isExact) continue;
      checked++;
      if (isStanding(title, steps) !== isOnMain(steps)) assert.fail(describeSteps(steps));
    }
    assert.isAbove(checked, 50);
  });
});
