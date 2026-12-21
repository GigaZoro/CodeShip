import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { providerInstanceEntriesFor } from "../../providerInstances";
import { resolveComposerProviderAvailability } from "../chat/useComposerProviderModel";
import {
  resolveDefaultModelSettingsPresentation,
  newThreadModelLabel,
  newThreadModelOverride,
} from "./ProjectDefaultsSettings.logic";

const claudeId = ProviderInstanceId.make("claudeAgent");
const high = [{ id: "effort", value: "high" }];
const savedClaude = createModelSelection(claudeId, "claude-opus-4-8", high);
function provider(input: {
  instanceId: string;
  driver: string;
  enabled?: boolean;
  availability?: ServerProvider["availability"];
  models: ReadonlyArray<string>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

const claudeAndCodex = [
  provider({ instanceId: "codex", driver: "codex", models: ["gpt-5.6"] }),
  provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: ["claude-opus-4-8"] }),
];

function present(
  providers: ReadonlyArray<ServerProvider>,
  overrides: Partial<UnifiedSettings> = {},
) {
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultModelSelection: savedClaude,
    ...overrides,
  };
  return resolveDefaultModelSettingsPresentation({
    entries: providerInstanceEntriesFor(providers, settings, null),
    providers,
    settings,
    projectId: null,
  });
}

const claudeOff: Partial<UnifiedSettings> = {
  providerInstances: {
    [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: false },
  },
};

describe("resolveDefaultModelSettingsPresentation", () => {
  it("previews the live fallback until reset and respects opting out or keeping the last model", () => {
    const fallbackSelection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6");
    const checkedAt = "2026-01-01T10:00:00Z";
    const resetsAt = "2026-01-01T12:00:00Z";
    const providers = claudeAndCodex.map((item): ServerProvider =>
      item.instanceId === claudeId
        ? {
            ...item,
            usageLimits: {
              checkedAt,
              windows: [
                { id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 100, resetsAt },
              ],
            },
          }
        : item,
    );
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultModelSelection: savedClaude,
      fallbackModelSelection: fallbackSelection,
      newThreadsUseLastModel: false,
    };
    const input = {
      settings,
      providers,
      projectId: null,
      defaultSelection: savedClaude,
      lastPicked: savedClaude,
      modelSelectionByProvider: { [claudeId]: savedClaude },
      supportsQuotaAwareAuto: true,
      now: Date.parse(checkedAt),
    };
    expect(newThreadModelOverride(input)).toMatchObject({
      reason: "fallback",
      selection: fallbackSelection,
    });
    expect(newThreadModelOverride({ ...input, now: Date.parse(resetsAt) })).toBeNull();
    expect(
      newThreadModelOverride({
        ...input,
        settings: { ...settings, fallbackModelSelection: null },
      }),
    ).toBeNull();
    expect(
      newThreadModelOverride({
        ...input,
        settings: { ...settings, newThreadsUseLastModel: true },
      }),
    ).toMatchObject({ reason: "lastPicked", selection: savedClaude });
    const autoFallback = { ...fallbackSelection, quotaAwareAuto: true };
    expect(
      newThreadModelOverride({
        ...input,
        settings: { ...settings, fallbackModelSelection: autoFallback },
      }),
    ).toMatchObject({ reason: "fallback", selection: autoFallback });
    expect(
      newThreadModelOverride({
        ...input,
        supportsQuotaAwareAuto: false,
        settings: { ...settings, fallbackModelSelection: autoFallback },
      }),
    ).toBeNull();
  });

  it("keeps the saved model and explains why when its provider cannot run", () => {
    const withoutClaude = claudeAndCodex.filter((entry) => entry.instanceId !== claudeId);
    const claudeUnavailable = claudeAndCodex.map((entry) =>
      entry.instanceId === claudeId ? { ...entry, availability: "unavailable" as const } : entry,
    );
    // Settings turn Claude off before the server snapshot reflects it.
    expect(present(claudeAndCodex, claudeOff)).toEqual({
      selection: savedClaude,
      providerNote: "Claude is turned off.",
    });
    expect(present(claudeUnavailable)).toEqual({
      selection: savedClaude,
      providerNote: "Claude is unavailable.",
    });
    expect(present(withoutClaude)).toEqual({
      selection: savedClaude,
      providerNote: "This provider is not available on this environment.",
    });
  });

  it("leaves effort editable when the saved provider can run", () => {
    expect(present(claudeAndCodex)).toEqual({ selection: savedClaude, providerNote: null });
  });

  it("still follows a hidden model on the same provider", () => {
    const row = present(
      [
        provider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: ["claude-sonnet-5", "claude-opus-4-8"],
        }),
      ],
      {
        providerModelPreferences: {
          [claudeId]: { hiddenModels: ["claude-opus-4-8"], modelOrder: [] },
        },
      },
    );
    expect(row.providerNote).toBeNull();
    expect(row.selection).toMatchObject({ instanceId: claudeId, model: "claude-sonnet-5" });
  });

  it("never warns about a missing or disabled placeholder account on an Auto default", () => {
    const placeholderAuto = {
      instanceId: ProviderInstanceId.make("auto"),
      model: "auto",
      quotaAwareAuto: true,
    };
    expect(present(claudeAndCodex, { defaultModelSelection: placeholderAuto })).toEqual({
      selection: placeholderAuto,
      providerNote: null,
    });
    const disabledPlaceholderAuto = {
      instanceId: claudeId,
      model: "claude-opus-4-8",
      quotaAwareAuto: true,
    };
    expect(
      present(claudeAndCodex, { ...claudeOff, defaultModelSelection: disabledPlaceholderAuto }),
    ).toEqual({
      selection: disabledPlaceholderAuto,
      providerNote: null,
    });
  });
});

describe("new thread settings on another machine", () => {
  const codexOnly = claudeAndCodex.filter((entry) => entry.instanceId !== claudeId);
  const entries = providerInstanceEntriesFor(codexOnly, DEFAULT_UNIFIED_SETTINGS, null);
  const codex = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6");
  const settings = { ...DEFAULT_UNIFIED_SETTINGS, newThreadsUseLastModel: true };
  const input = {
    settings,
    defaultSelection: codex,
    lastPicked: savedClaude,
    modelSelectionByProvider: { [claudeId]: savedClaude },
    providers: codexOnly,
    projectId: null,
    supportsQuotaAwareAuto: true,
    now: Date.parse("2026-01-01T10:00:00Z"),
  };

  it("previews the composer's local choice when the last provider is absent or disabled", () => {
    for (const candidate of [
      input,
      { ...input, providers: claudeAndCodex, settings: { ...settings, ...claudeOff } },
    ]) {
      expect(newThreadModelOverride(candidate)).toMatchObject({
        reason: "substitute",
        selection: codex,
      });
    }
    expect(newThreadModelOverride({ ...input, providers: [] })).toMatchObject({
      reason: "unavailable",
      selection: null,
    });
  });

  it("uses the draft's remembered model on the available provider ahead of its default", () => {
    const remembered = createModelSelection(codex.instanceId, "gpt-5.4");
    const providers = [
      provider({ instanceId: "codex", driver: "codex", models: ["gpt-5.6", "gpt-5.4"] }),
    ];
    expect(
      newThreadModelOverride({
        ...input,
        providers,
        modelSelectionByProvider: {
          ...input.modelSelectionByProvider,
          [codex.instanceId]: remembered,
        },
      }),
    ).toMatchObject({ reason: "substitute", selection: remembered });
  });

  it("does not name a cached account or one with the same instance id and a different model", () => {
    const other = provider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      models: ["claude-sonnet-5"],
    });
    const wrongCatalog = providerInstanceEntriesFor([other], settings, null);
    const preview = newThreadModelOverride({ ...input, providers: [other] });
    expect(preview?.reason).not.toBe("lastPicked");
    expect(preview?.selection?.instanceId).toBe(claudeId);
    expect(newThreadModelLabel(savedClaude, entries)).toBe(savedClaude.model);
    expect(newThreadModelLabel(savedClaude, wrongCatalog)).toBe(savedClaude.model);
    expect(newThreadModelLabel(codex, entries)).toBe("Codex · gpt-5.6");
  });

  it("keeps Auto independent of the placeholder provider and checks Auto support", () => {
    const auto = { ...savedClaude, quotaAwareAuto: true };
    expect(
      newThreadModelOverride({
        ...input,
        lastPicked: auto,
        modelSelectionByProvider: { [claudeId]: auto },
      }),
    ).toMatchObject({
      reason: "lastPicked",
      selection: auto,
    });
    expect(
      newThreadModelOverride({
        ...input,
        supportsQuotaAwareAuto: false,
        lastPicked: auto,
        modelSelectionByProvider: { [claudeId]: auto },
      }),
    ).toMatchObject({
      reason: "unavailable",
      selection: null,
    });
    expect(
      newThreadModelOverride({
        ...input,
        providers: claudeAndCodex,
        supportsQuotaAwareAuto: false,
        lastPicked: auto,
        modelSelectionByProvider: { [claudeId]: auto },
      }),
    ).toMatchObject({
      reason: "unavailable",
      selection: null,
    });
    expect(
      resolveComposerProviderAvailability({
        threadStarted: false,
        quotaAwareAutoSelection: auto,
        supportsQuotaAwareAuto: false,
        selectedProviderEntry: entries[0],
      }),
    ).toEqual({ freshAuto: auto, noProviderAvailable: true });
    expect(
      resolveComposerProviderAvailability({
        threadStarted: false,
        quotaAwareAutoSelection: auto,
        supportsQuotaAwareAuto: true,
        selectedProviderEntry: undefined,
      }),
    ).toEqual({ freshAuto: auto, noProviderAvailable: false });
    expect(
      resolveComposerProviderAvailability({
        threadStarted: true,
        quotaAwareAutoSelection: auto,
        supportsQuotaAwareAuto: false,
        selectedProviderEntry: entries[0],
      }),
    ).toEqual({ freshAuto: null, noProviderAvailable: false });
    expect(
      resolveComposerProviderAvailability({
        threadStarted: false,
        multipleModelSelections: [codex],
        quotaAwareAutoSelection: auto,
        supportsQuotaAwareAuto: false,
        selectedProviderEntry: undefined,
      }),
    ).toEqual({ freshAuto: null, noProviderAvailable: false });
  });
});
