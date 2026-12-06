import {
  ProviderDriverKind,
  ProviderInstanceId,
  type AutoRouteDecision,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTraitsTriggerDisplay,
  describeAutoRoute,
  getDescriptorStringValue,
  threadAutoRouteDecision,
} from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { currentValue: undefined, defaultValue: undefined, value: null, label: "Thinking" },
    { currentValue: undefined, defaultValue: "high", value: "high", label: "High" },
    { currentValue: "low", defaultValue: undefined, value: "low", label: "Low" },
    { currentValue: "max", defaultValue: "high", value: "max", label: "Max" },
    { id: "effort", currentValue: undefined, defaultValue: undefined, value: null, label: "" },
  ])("labels Pi thinking without inventing a selection: $label ($value)", (input) => {
    const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
      id: input.id ?? "thinking",
      label: "Thinking",
      type: "select",
      options: ["low", "high", "max"].map((id) => ({
        id,
        label: id[0]!.toUpperCase() + id.slice(1),
        ...(id === input.defaultValue ? { isDefault: true } : {}),
      })),
      ...(input.currentValue ? { currentValue: input.currentValue } : {}),
    };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [descriptor],
        primarySelectDescriptorId: descriptor.id,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(input.label);
    expect(getDescriptorStringValue(descriptor)).toBe(input.value);
  });
});

it("describes the selected route and the reset relative to the decision after its account disappears", () => {
  const decision: AutoRouteDecision = {
    version: 1,
    driver: ProviderDriverKind.make("custom-provider"),
    selection: {
      instanceId: ProviderInstanceId.make("gone"),
      model: "native-model",
      options: [{ id: "effort", value: "xhigh" }],
    },
    entitlement: null,
    decidedAt: "2026-11-18T10:00:00.000Z",
    workClass: "interactive",
    reason: "upcoming_reset",
    alternative: null,
    resetsAt: "2026-11-18T10:20:00.000Z",
    observedAt: "2026-11-18T09:59:00.000Z",
    inventory: "partial",
  };
  const runs = [{ id: "owner", autoRoute: decision }, { id: "continuation" }];
  expect(threadAutoRouteDecision({ thread: { autoRouteOwnerRunId: "owner" }, runs })).toBe(
    decision,
  );
  expect(threadAutoRouteDecision({ thread: {}, runs })).toBeUndefined();
  const description = describeAutoRoute(decision, []);
  expect(description).toContain("custom-provider · native-model · xhigh");
  expect(description).toContain("Uses allowance before it resets");
  expect(description).toContain("20m after selection");
  expect(description).toContain("Partial quota reading");
  const privateOption = describeAutoRoute(
    {
      ...decision,
      driver: ProviderDriverKind.make("external"),
      alternative: decision.driver,
      effort: "Native deep",
      poolScope: "shared",
      poolMinutes: 300,
      onCredits: true,
      selection: { ...decision.selection, options: [{ id: "prompt", value: "private prompt" }] },
    },
    [],
  );
  expect(privateOption).toContain("Native deep");
  expect(privateOption).toContain("Shared allowance (5h 0m)");
  expect(privateOption).toContain("Uses authorized credits");
  expect(privateOption).not.toContain("private");
  expect(description).toContain("Reading was 1m old at selection");
  expect(
    describeAutoRoute(
      {
        ...decision,
        alternative: ProviderDriverKind.make("codex"),
        alternativeResetsAt: "2026-11-18T11:00:00.000Z",
      },
      [],
    ),
  ).toContain("Also considered Codex, which resets 1h 0m after selection");
  const unknown = describeAutoRoute(
    {
      ...decision,
      reason: "provider_rotation",
      comparisonUnavailable: true,
      resetsAt: null,
      observedAt: null,
      inventory: "unknown",
    },
    [],
  );
  expect(unknown).toContain("Rotates because available usage cannot yet be compared");
  expect(unknown).toContain("Quota unknown");
  expect(unknown).not.toContain("Reset");
});
