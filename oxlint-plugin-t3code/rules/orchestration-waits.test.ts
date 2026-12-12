import { assert, describe } from "@effect/vitest";
import { createOxlintRuleHarness } from "../test/utils.ts";

const filename = "apps/server/src/orchestration-v2/Fixture.ts";
const timeoutRule = "t3code/no-wall-clock-timeout-in-orchestration";
const catchRule = "t3code/no-interrupt-swallowing-catch-cause";
const timeouts = createOxlintRuleHarness(timeoutRule, { filename });
const catches = createOxlintRuleHarness(catchRule, { filename });
const existing = createOxlintRuleHarness(timeoutRule, {
  filename,
  ruleOptions: [{ grandfathered: { [filename]: 1 } }],
});
const imports = 'import * as E from "effect/Effect"; import * as C from "effect/Cause";';

describe("orchestration wait guards", () => {
  timeouts.invalid(
    "detects all wall-clock timeout variants through import aliases",
    `
    ${imports}
    import { timeoutOption as limit } from "effect/Effect";
    import { Effect as Fx } from "effect";
    E.timeout("1 second");
    limit("2 seconds");
    Fx["timeoutOrElse"]({});
  `,
    (output) => assert.include(output, "3 calls"),
  );
  timeouts.valid(
    "allows awake deadlines and unrelated methods",
    `
    import { timeoutAwakeOrElse } from "@t3tools/shared/AwakeTime";
    timeoutAwakeOrElse({});
    client.timeout(100);
  `,
  );
  catches.invalid(
    "detects both calling conventions and an ignored interrupt check",
    `
    ${imports}
    E.catchCause(() => E.void);
    E.catchCause(task, (cause) => C.hasInterruptsOnly(cause) ? E.void : E.failCause(cause));
  `,
    (output) => assert.include(output, "2 calls"),
  );
  catches.valid(
    "allows filters and rethrowing the original interruption",
    `
    ${imports}
    E.catchCauseIf((cause) => !C.hasInterruptsOnly(cause), () => E.void);
    E.catchCause((cause) => C.hasInterruptsOnly(cause) ? E.failCause(cause) : E.void);
    E.catchCause(E.failCause);
  `,
  );
  existing.valid("allows the current debt", `${imports} E.timeout("1 second");`);
  existing.invalid(
    "fails when the file gains a call",
    `
    ${imports} E.timeout("1 second"); E.timeoutOption("1 second");
  `,
    (output) => assert.include(output, "allows 1"),
  );
  existing.invalid("makes an improvement permanent", "export const done = true;", (output) =>
    assert.include(output, "Lower the baseline"),
  );
  createOxlintRuleHarness(timeoutRule, {
    filename: "apps/server/src/orchestration-v2/Fixture.test.ts",
  }).valid("allows a virtual clock in tests", `${imports} E.timeout("1 second");`);
});
