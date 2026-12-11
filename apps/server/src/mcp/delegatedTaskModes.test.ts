import { describe, expect, it } from "@effect/vitest";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import * as Effect from "effect/Effect";

import { requireOfferedOptions, reviewRecordNote, withRoleEffort } from "./delegatedTaskModes.ts";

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
