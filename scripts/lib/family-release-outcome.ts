// @effect-diagnostics nodeBuiltinImport:off - assertion helper of a plain Node proof script.
import * as NodeAssert from "node:assert/strict";
import * as Struct from "effect/Struct";

/** What a cleanup pass leaves of each scenario's release request. */
const OUTCOMES = {
  parent: "released",
  child: "released",
  concurrent: "released",
  "delivered-delegate": "released",
  "new-fork-after-release": "released",
  "new-side-chat-after-release": "released",
  "deleted-empty-side-chat": "released",
  "deleted-used-side-chat": "queued",
  singleton: "released",
  interrupted: "released",
  "new-run": "withdrawn",
  "new-member": "queued",
  unrelated: "queued",
  failed: "released",
  "failed-reopened": "queued",
  ignored: "queued",
  undelivered: "queued",
} as const;

export type FamilyReleaseScenario = keyof typeof OUTCOMES;
export const familyReleaseScenarios = Struct.keys(OUTCOMES);

/** The workspace row of a queued request, and what it becomes. */
export const releaseRows = <Row extends object>(queued: Row) => ({
  queued,
  withdrawn: { ...queued, stage: null, body: null },
  released: { ...queued, state: "released", stage: "released" },
});

/** Checks the checkout of `scenario` after cleanup, and returns whether it was released. */
export const assertReleaseOutcome = (input: {
  readonly scenario: FamilyReleaseScenario;
  readonly queued: object;
  readonly actual: {
    readonly row: object;
    readonly directory: boolean;
    readonly registered: boolean;
  };
  readonly reason: string | undefined;
}) => {
  const outcome = OUTCOMES[input.scenario];
  const kept = outcome !== "released";
  NodeAssert.deepEqual(
    input.actual,
    { row: releaseRows(input.queued)[outcome], directory: kept, registered: kept },
    // Never an explicit undefined: Node then throws ERR_INVALID_ARG_TYPE and hides the difference.
    `Scenario ${input.scenario} should end ${outcome}: ${input.reason ?? "cleanup reported no entry for its checkout"}`,
  );
  return !kept;
};
