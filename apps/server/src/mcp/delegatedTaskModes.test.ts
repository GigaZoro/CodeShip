import { describe, expect, it } from "@effect/vitest";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import {
  delegateTaskInputProblem,
  requireOfferedOptions,
  reviewRecordNote,
  reviewRoundLimitFailure,
  reviewRoundText,
  withRoleEffort,
} from "./delegatedTaskModes.ts";

const effort = (...ids: ReadonlyArray<string>): ProviderOptionDescriptor => ({
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select",
  options: ids.map((id) => ({ id, label: id })),
});

const selectOption = (id: string, ...values: ReadonlyArray<string>): ProviderOptionDescriptor => ({
  id,
  label: id,
  type: "select",
  options: values.map((value) => ({ id: value, label: value })),
});

describe("requireOfferedOptions", () => {
  const thoughtDescriptors = [selectOption("thought_level", "low", "medium", "high")];

  it.effect("translates valid inherited thinking_level and drops unrunnable inherited values", () =>
    Effect.gen(function* () {
      const valid = yield* requireOfferedOptions(
        {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thinking_level", value: "high" }],
        },
        thoughtDescriptors,
        new Set(["thinking_level"]),
      );
      expect(valid).toEqual([{ id: "thought_level", value: "high" }]);

      // Inherited thinking_level=xhigh is unrunnable on a model offering only low/medium/high, so it drops cleanly.
      const dropped = yield* requireOfferedOptions(
        {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thinking_level", value: "xhigh" }],
        },
        thoughtDescriptors,
        new Set(["thinking_level"]),
      );
      expect(dropped).toEqual([]);

      // Reverse direction: inherited unrunnable thought_level drops against an older thinking_level runtime.
      const reverseDropped = yield* requireOfferedOptions(
        {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "xhigh" }],
        },
        [selectOption("thinking_level", "low", "high")],
        new Set(["thought_level"]),
      );
      expect(reverseDropped).toEqual([]);
    }),
  );

  it.effect(
    "keeps explicit thought_level strict even when colliding with inherited thinking_level or after ultracode expansion",
    () =>
      Effect.gen(function* () {
        // Inherited unrunnable thinking_level drops while explicit valid thought_level stays.
        const explicitValid = yield* requireOfferedOptions(
          {
            instanceId: "antigravity",
            model: "gemini-4-neon",
            options: [
              { id: "thinking_level", value: "xhigh" },
              { id: "thought_level", value: "high" },
            ],
          },
          thoughtDescriptors,
          new Set(["thinking_level"]),
        );
        expect(explicitValid).toEqual([{ id: "thought_level", value: "high" }]);

        // Explicit unrunnable thought_level must still fail (never treated as inherited).
        const explicitBad = yield* Effect.flip(
          requireOfferedOptions(
            {
              instanceId: "antigravity",
              model: "gemini-4-neon",
              options: [
                { id: "thinking_level", value: "xhigh" },
                { id: "thought_level", value: "xhigh" },
              ],
            },
            thoughtDescriptors,
            new Set(["thinking_level"]),
          ),
        );
        expect(explicitBad.code).toBe("invalid_request");

        // Inherited unrunnable thinking_level still drops even when an earlier effort=ultracode expands to two options.
        const afterUltracode = yield* requireOfferedOptions(
          {
            instanceId: "antigravity",
            model: "gemini-4-neon",
            options: [
              { id: "effort", value: "ultracode" },
              { id: "thinking_level", value: "xhigh" },
            ],
          },
          [
            selectOption("effort", "high", "xhigh"),
            { id: "ultracode", label: "Ultracode", type: "boolean" },
            ...thoughtDescriptors,
          ],
          new Set(["effort", "thinking_level"]),
        );
        expect(afterUltracode).toEqual([
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ]);
      }),
  );
});

describe("withRoleEffort", () => {
  const descriptors = [effort("low", "medium", "high", "xhigh", "ultra")];
  const coordinator = [{ id: "reasoningEffort", value: "ultra" }];

  it.each([
    ["research", "low"],
    ["test", "low"],
    ["implementation", "medium"],
    ["general", "medium"],
    ["review", "high"],
  ] as const)("replaces the coordinator's top effort for %s", (role, expected) => {
    expect(withRoleEffort({ role, descriptors, options: coordinator })).toEqual([
      { id: "reasoningEffort", value: expected },
    ]);
  });

  it("fills an effort when the child inherited none, and defaults an unset role to general", () => {
    expect(withRoleEffort({ role: undefined, descriptors, options: undefined })).toEqual([
      { id: "reasoningEffort", value: "medium" },
    ]);
  });

  it("falls to the nearest effort the model offers", () => {
    expect(
      withRoleEffort({ role: "research", descriptors: [effort("medium", "high")], options: [] }),
    ).toEqual([{ id: "reasoningEffort", value: "medium" }]);
  });

  it("keeps other options and leaves a model without an effort control alone", () => {
    const other = [{ id: "fastMode", value: true }];
    expect(withRoleEffort({ role: "research", descriptors, options: other })).toEqual([
      ...other,
      { id: "reasoningEffort", value: "low" },
    ]);
    expect(withRoleEffort({ role: "research", descriptors: [], options: other })).toEqual(other);
    expect(withRoleEffort({ role: "research", descriptors: undefined, options: undefined })).toBe(
      undefined,
    );
  });
});

describe("reviewRecordNote", () => {
  const head = "c".repeat(40);
  // A Windows checkout path: JSON escaping would double each backslash, so the
  // reviewer would be shown a path that is not the checkout's.
  const path = "C:\\work\\review candidate";

  it("shows a shared review's checkout path verbatim", () => {
    const note = reviewRecordNote({ head, path });
    expect(note).toContain(`in checkout \`${path}\``);
    expect(note).not.toContain("C:\\\\work");
  });

  it("shows a pinned worktree review's requested checkout path verbatim", () => {
    const note = reviewRecordNote({ head, path, pinnedWorktree: true });
    expect(note).toContain(`requested HEAD of \`${path}\``);
    expect(note).not.toContain("C:\\\\work");
  });
});

describe("reviewRoundText", () => {
  // A next round starts a new child thread, and briefs that only said "the findings are fixed"
  // left the new reviewer unable to check them.
  it("tells the parent to restate the findings in the next round's delegate_task", () => {
    const text = reviewRoundText({ part: 1, round: 2 });
    expect(text).toMatch(
      /^Review round 2 of 3 in this chat\. A next round is a new `delegate_task`/,
    );
    expect(text).toContain("restate the findings in its task");
  });

  it("names the work item on admission and refusal", () => {
    const workKey = "AB#23462";
    expect(reviewRoundText({ part: 1, round: 1 }, workKey)).toContain("round 1 of 3 for AB#23462");
    expect(
      reviewRoundLimitFailure({ part: 1, rounds: 3, workKey, rebaseRefusal: "not_approved" })
        .message,
    ).toContain("AB#23462 already ran 3 review rounds");
  });

  it("leaves no next round after the last one", () => {
    const text = reviewRoundText({ part: 2, round: 3 });
    expect(text).toMatch(/^Review round 3 of 3 in this chat \(part 2\)\. The last one:/);
    expect(text).not.toContain("next round");
  });

  it("calls the review after an approved last round the one rebase review, with no round after it", () => {
    const text = reviewRoundText({ part: 1, round: 4 });
    expect(text).toMatch(/^Rebase review in this chat: the one review after round 3 approved/);
    expect(text).not.toContain("of 3");
    expect(text).not.toContain("next round");
  });
});

describe("reviewRoundLimitFailure", () => {
  // Quoting rule 8's "stop ... and report why" first made agents whose change was already split
  // announce a retry and end the turn instead of retrying.
  it("tells an already split change to retry in this turn before quoting the stop rule", () => {
    const { message } = reviewRoundLimitFailure({
      part: 1,
      rounds: 3,
      rebaseRefusal: "not_approved",
    });
    const retry = message.indexOf(
      "retry in this turn, before you reply: call `delegate_task` again with `newReviewPart`",
    );
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThan(message.indexOf("review rule 8"));
  });

  const approvedHead = "3".repeat(40);

  it("says why a fourth review is not the approved commit rebased, and how to pin one", () => {
    const { code, message } = reviewRoundLimitFailure(
      { part: 2, rounds: 3, rebaseRefusal: "unverified", approvedHead },
      "it still contains the approved commit.",
    );
    expect(code).toBe("review_round_limit");
    expect(message).toMatch(
      new RegExp(
        `^Review round 4 refused: round 3 of part 2 of this change approved ${approvedHead}, .* this review is not one: it still contains the approved commit\\.`,
      ),
    );
    expect(message).toContain("`worktreeCommit`");
    expect(message).toContain("`newReviewPart`");
  });

  it("refuses a second rebase review with the rule that allows one", () => {
    const { message } = reviewRoundLimitFailure({
      part: 1,
      rounds: 4,
      rebaseRefusal: "used",
      approvedHead,
    });
    expect(message).toMatch(/^Review refused: this chat already started the one rebase review/);
    expect(message).toContain(approvedHead);
    expect(message).toContain("A second rebase review in that slot");
  });
});

describe("delegateTaskInputProblem", () => {
  const head = "b71e9d0b71e9d0b71e9d0b71e9d0b71e9d0b71e9";
  const reviewTarget = { path: "/repo", head };
  const task = (extra: Partial<OrchestratorMcpDelegateTaskInput>) =>
    ({ task: "Review.", role: "review", ...extra }) as OrchestratorMcpDelegateTaskInput;

  it.each([
    [
      "worktreeCommit without a worktree",
      task({ worktreeCommit: head }),
      false,
      'worktreeCommit requires isolation "worktree".',
    ],
    [
      "both pins",
      task({ isolation: "worktree", worktreeCommit: head, reviewTarget }),
      false,
      "Pass either worktreeCommit or reviewTarget.",
    ],
    [
      "a relative reviewTarget path",
      task({ reviewTarget: { path: "repo", head } }),
      false,
      "reviewTarget.path must be an absolute checkout path.",
    ],
    [
      "a reviewTarget on a linked environment",
      task({ reviewTarget }),
      true,
      "reviewTarget requires a review on this machine with shared or worktree isolation.",
    ],
    [
      "a reviewTarget under assignment isolation",
      task({ reviewTarget, isolation: { type: "assignment", handle: "assignment-1" } }),
      false,
      "reviewTarget requires a review on this machine with shared or worktree isolation.",
    ],
    [
      "a reviewTarget on a command",
      task({ task: "/compact", reviewTarget }),
      false,
      "A command cannot be asked for a result. Ask for it in a message.",
    ],
    [
      "auto with a model",
      task({ auto: true, target: { model: "gpt-6.1-sol" } }),
      false,
      "Pass auto:true or a target provider or model, not both.",
    ],
  ] as const)("refuses %s", (_, input, remote, problem) => {
    expect(delegateTaskInputProblem(input, remote)).toBe(problem);
  });

  it.each([
    ["a worktree at a commit", task({ isolation: "worktree", worktreeCommit: head }), false],
    ["a pinned review on this machine", task({ reviewTarget }), false],
    ["a task on a linked environment", task({}), true],
    ["auto with options only", task({ auto: true, target: { options: [] } }), false],
  ] as const)("accepts %s", (_, input, remote) => {
    expect(delegateTaskInputProblem(input, remote)).toBeNull();
  });
});
