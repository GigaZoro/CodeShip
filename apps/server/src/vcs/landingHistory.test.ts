import { assert, describe, it } from "@effect/vitest";

import { findStandingCopies, type ListedCommit } from "./landingHistory.ts";

/** A commit on main or on a side branch, and the steps before it. */
interface Step {
  readonly commit: ListedCommit;
  readonly kind: "land" | "revert" | "merge";
  readonly before: ReadonlySet<Step>;
}

const BRANCH_ID = "b".repeat(40);
const UNKNOWN_ID = "f".repeat(40);

const revertTitle = (title: string) => {
  const undone = /^Revert "(?!Revert ")(.*)"$/.exec(title)?.[1];
  return undone === undefined ? `Revert "${title}"` : `Reapply "${undone}"`;
};
/** The ways main's history names what a commit took out. A forge's squash buries them in its body. */
const wordings = ({ commit: { sha, message }, kind }: Step) => {
  const title = revertTitle(message.split("\n", 1)[0]!);
  return [
    `Undo it\n\nThis reverts commit ${sha}.`,
    ...(kind === "merge"
      ? []
      : [
          `${title} (#12)`,
          `Tidy up (#12)\n\n* ${title}\n\nThis reverts commit ${UNKNOWN_ID}.\n\n* Add a file`,
        ]),
    ...(kind === "land" ? [`Undo it\n\nThis reverts commit ${BRANCH_ID}.`] : []),
  ];
};

/** Every history of up to `length` commits that land, revert and merge one piece of work. */
function* histories(
  title: string,
  length = 5,
  steps: ReadonlyArray<Step> = [],
  main?: Step,
  side?: Step,
): Generator<{ steps: ReadonlyArray<Step>; main: Step }> {
  if (main !== undefined) yield { steps, main };
  if (length === 0) return;
  const step = (kind: Step["kind"], message: string, ...parents: ReadonlyArray<Step>): Step => ({
    commit: {
      sha: (steps.length + 1).toString(16).padStart(40, "0"),
      tree: "",
      author: "",
      message,
      parents: parents.map(({ commit }) => commit.sha),
    },
    kind,
    before: new Set(parents.flatMap((parent) => [parent, ...parent.before])),
  });
  const nextOn = (tip: Step | undefined) => [
    step("land", title, ...(tip === undefined ? [] : [tip])),
    ...(tip === undefined ? [] : [tip, ...tip.before]).flatMap((undone) =>
      wordings(undone).map((message) => step("revert", message, tip!)),
    ),
  ];
  for (const next of nextOn(main))
    yield* histories(title, length - 1, [...steps, next], next, side);
  if (main === undefined) return;
  for (const next of nextOn(side ?? main))
    yield* histories(title, length - 1, [...steps, next], main, next);
  if (side === undefined) return;
  const merge = step("merge", "Merge branch 'side'", main, side);
  yield* histories(title, length - 1, [...steps, merge], merge);
}

describe.each(["bump deps", 'Revert "bump deps"', 'Revert "Reapply "bump deps""'])(
  "findStandingCopies of %s",
  (title) => {
    it("finds a landing exactly when every revert in main's history came before it", () => {
      const seen = { standing: 0, reverted: 0 };
      for (const { steps, main } of histories(title)) {
        const onMain = steps.filter((step) => step === main || main.before.has(step));
        const commit = { ...main.commit, sha: BRANCH_ID, message: title };
        const landings = onMain.filter(({ kind }) => kind === "land");
        const reverts = onMain.filter(({ kind }) => kind === "revert");

        const other = {
          ...main.commit,
          sha: "c".repeat(40),
          parents: [main.commit.sha],
          message: "Add a file",
        };
        const otherReverted = {
          ...other,
          sha: "d".repeat(40),
          parents: [other.sha],
          message: `Revert "Add a file"\n\nThis reverts commit ${other.sha}.`,
        };
        // Every revert may as well be one the branch made itself, which must not excuse it.
        const own = { ...commit, sha: UNKNOWN_ID };
        const found = findStandingCopies(
          [...onMain.map((step) => step.commit), other, otherReverted],
          [
            ...landings.map((step) => ({ commit, copy: step.commit })),
            ...reverts.map((step) => ({ commit: own, copy: step.commit })),
          ],
        ).filter((it) => it.commit === commit);
        const expected = landings.filter(({ before }) => reverts.every((it) => before.has(it)));

        seen[expected.length > 0 ? "standing" : "reverted"]++;
        if (found.map(({ copy }) => copy.sha).join() !== expected.map((it) => it.commit.sha).join())
          assert.fail(
            onMain.map((it) => `${it.commit.parents.join()}: ${it.commit.message}`).join("\n---\n"),
          );
      }
      assert.isAbove(seen.standing, 1_000);
      assert.isAbove(seen.reverted, 1_000);
    });
  },
);
