import {
  ProviderDriverKind,
  ProviderInstanceId,
  type AutoRouteDecision,
  type ProviderOptionDescriptor,
  type ServerProvider,
} from "@t3tools/contracts";
import { getFormattingLocale } from "@t3tools/shared/i18n";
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
  const decidedMs = Date.parse(decision.decidedAt);
  const description = describeAutoRoute(decision, [], decidedMs);
  expect(description).toContain("custom-provider · native-model · xhigh");
  expect(description).toContain("Uses allowance before it resets");
  expect(description).toContain("20m after selection");
  // Nobody has read the new week, so the reason must not claim that it has room.
  expect(describeAutoRoute({ ...decision, reason: "available_capacity" }, [], decidedMs)).toContain(
    "Checks an account whose weekly allowance has reset",
  );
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
    decidedMs,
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
      decidedMs,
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
    decidedMs,
  );
  expect(unknown).toContain("Rotates because available usage cannot yet be compared");
  expect(unknown).toContain("Quota unknown");
  expect(unknown).not.toContain("Reset");
});

describe("describeAutoRoute after the decision", () => {
  const instanceId = ProviderInstanceId.make("codex_asd");
  const decision: AutoRouteDecision = {
    version: 1,
    driver: ProviderDriverKind.make("codex"),
    selection: { instanceId, model: "gpt-6.3-astra" },
    entitlement: null,
    decidedAt: "2026-12-16T09:12:04.000Z",
    workClass: "interactive",
    reason: "provider_rotation",
    comparisonUnavailable: true,
    effort: "Extra High",
    alternative: null,
    resetsAt: null,
    observedAt: "2026-12-16T09:10:36.000Z",
    inventory: "measured",
  };
  const now = Date.parse("2026-12-16T22:54:30.000Z");
  const codex = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
    instanceId,
    driver: decision.driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-16T22:15:00.000Z",
    models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3-Astra", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
  const usedUp = codex({
    usageLimits: {
      checkedAt: "2026-12-16T22:15:00.000Z",
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 100,
          windowDurationMins: 10_080,
          resetsAt: "2026-12-21T12:00:00.000Z",
        },
      ],
    },
  });

  it("says when Auto chose the route it explains", () => {
    const description = describeAutoRoute(decision, [codex()], now);

    expect(description).toContain("Auto chose Codex · GPT-6.3-Astra · Extra High (13h 42m ago)");
    expect(description).toContain("Rotates because available usage cannot yet be compared");
    expect(description).not.toContain("routed again");
  });

  it("dates a decision made under a minute ago as just now", () => {
    expect(
      describeAutoRoute(decision, [codex()], Date.parse(decision.decidedAt) + 59_000),
    ).toContain("Auto chose Codex · GPT-6.3-Astra · Extra High (just now)");
  });

  it("says the next message is routed again once the chosen account is out of usage", () => {
    const until = new Intl.DateTimeFormat(getFormattingLocale(), {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(Date.parse("2026-12-21T12:00:00.000Z"));

    const description = describeAutoRoute(decision, [usedUp], now);

    expect(description).toContain(`This Codex account is out of usage until ${until};`);
    expect(description).toContain("the next message will be routed again");
    expect(description).not.toContain("Rotates");
  });

  it("says the next message is routed again once the chosen account is turned off", () => {
    expect(describeAutoRoute(decision, [codex({ enabled: false })], now)).toContain(
      "This Codex account is turned off; the next message will be routed again",
    );
  });

  it("keeps a route that runs on authorized credits when its plan usage is used up", () => {
    expect(describeAutoRoute({ ...decision, onCredits: true }, [usedUp], now)).not.toContain(
      "routed again",
    );
  });
});
