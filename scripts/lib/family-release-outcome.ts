// @effect-diagnostics nodeBuiltinImport:off - assertion helper of a plain Node proof script.
import * as NodeAssert from "node:assert/strict";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { redactSensitiveText } from "@t3tools/shared/redaction";
import * as Struct from "effect/Struct";

type RunStatus = OrchestrationV2Run["status"];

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

/** The parts of a thread projection that say how its last run ended. */
interface EndedChat {
  readonly thread: { readonly id: string };
  readonly runs: ReadonlyArray<{ readonly id: string; readonly status: RunStatus }>;
  readonly turnItems: ReadonlyArray<
    | {
        readonly type: "error";
        readonly runId: string | null;
        readonly failure: { readonly message: string; readonly detail?: string | undefined };
      }
    | { readonly type: Exclude<OrchestrationV2TurnItem["type"], "error"> }
  >;
}

/** Checks how the last run of a chat ended. A failure names the chat and gives the run's own errors. */
export const assertLastRun = (chat: EndedChat, status: RunStatus, phase: string) => {
  const run = chat.runs.at(-1);
  const errors = chat.turnItems.flatMap((item) =>
    item.type === "error" && item.runId === run?.id
      ? [[item.failure.message, item.failure.detail].filter(Boolean).join(" ")]
      : [],
  );
  NodeAssert.equal(
    run?.status,
    status,
    `While ${phase}, the last run of ${chat.thread.id} ended ${run?.status}, not ${status}: ${errors.join("; ") || "it recorded no error"}`,
  );
};

/**
 * The warnings and errors of a server log. An entry ends before the first line that is neither
 * indented nor a closing bracket: the server prints its pairing banner without a timestamp, so the
 * banner and its QR code would otherwise count as details of the warning above them.
 */
export const serverProblems = (log: string) =>
  redactSensitiveText(
    Array.from(
      log.matchAll(/^\[[\d:.]+\] (?:WARN|ERROR|FATAL) .*(?:\r?\n(?:[ \t]|[\]})]).*)*/gm),
      ([entry]) => entry,
    ).join("\n"),
  );
