import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { describe, expect, it } from "vite-plus/test";

import { withRoleEffort } from "./delegatedTaskModes.ts";

const effort = (...ids: ReadonlyArray<string>): ProviderOptionDescriptor => ({
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select",
  options: ids.map((id) => ({ id, label: id })),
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
