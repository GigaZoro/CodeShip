import { describe, expect, it } from "vite-plus/test";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  acceptedOptionSelections,
  applyClaudePromptEffortPrefix,
  buildExplicitProviderOptionSelectionsFromDescriptors,
  buildProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  draftModelPickMatchesThread,
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  getProviderOptionStatedValue,
  readCustomModelEntries,
  modelPicksEqual,
  modelsBySlug,
  resolveSelectableModel,
  modelSelectionsEqual,
  pickModelSelection,
  withImplicitFastModeDefault,
  withLegacyOptionSelections,
  withLegacyThinkingLevelOption,
  offeredOptionSelections,
  pinnedModelSelection,
  withModelSelectionOptions,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("descriptor helpers", () => {
  it("builds dispatch options only from explicit selections", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [{ id: "fastMode", value: true }],
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, undefined)).toBe(
      undefined,
    );
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, [
        { id: "fastMode", value: true },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("reads the old Ultracode effort level as xhigh with the Ultracode toggle on", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "high", label: "High", isDefault: true },
            { id: "xhigh", label: "Extra High" },
          ],
        },
        { id: "ultracode", label: "Ultracode", type: "boolean" },
      ],
    });
    const selections = [{ id: "effort", value: "ultracode" }];

    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({ caps, selections }),
        selections,
      ),
    ).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
    expect(
      getProviderOptionDescriptors({
        caps,
        selections: [...selections, { id: "ultracode", value: false }],
      }).find(({ id }) => id === "ultracode")?.currentValue,
    ).toBe(false);
    expect(
      getProviderOptionDescriptors({
        caps,
        selections: [...selections, { id: "ultracode", value: "false" }],
      }).find(({ id }) => id === "ultracode")?.currentValue,
    ).toBeUndefined();
  });

  it("compares complete model selections independent of option ordering", () => {
    const left = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const reordered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(modelSelectionsEqual(left, reordered)).toBe(true);
    expect(
      modelSelectionsEqual(left, {
        ...reordered,
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "medium" },
        ],
      }),
    ).toBe(false);
    expect(modelSelectionsEqual(left, { ...reordered, model: "gpt-5.5" })).toBe(false);
    // Auto is not part of the run, but it is part of the pick.
    const quotaAware = { ...left, quotaAwareAuto: true };
    expect(modelSelectionsEqual(left, quotaAware)).toBe(true);
    expect(modelPicksEqual(left, quotaAware)).toBe(false);
    expect(pinnedModelSelection(quotaAware)).toEqual(left);
    expect(withModelSelectionOptions(quotaAware, reordered.options)).toEqual({
      ...reordered,
      quotaAwareAuto: true,
    });
  });

  it("matches an Auto draft pick to whichever model and account Auto put the thread on", () => {
    const pick = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4");
    const thread = {
      ...pick,
      instanceId: ProviderInstanceId.make("codex_personal"),
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    };
    expect(draftModelPickMatchesThread(pick, thread)).toBe(false);
    const quotaAware = { ...pick, quotaAwareAuto: true };
    expect(draftModelPickMatchesThread(quotaAware, { ...thread, quotaAwareAuto: true })).toBe(true);
    expect(draftModelPickMatchesThread(quotaAware, pick)).toBe(false);
  });

  it("keeps the options when the current model is picked again", () => {
    const codex = ProviderInstanceId.make("codex");
    const current = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(pickModelSelection(current, codex, "gpt-5.4")).toBe(current);
    expect(pickModelSelection(current, codex, "gpt-5.5")).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
    expect(pickModelSelection(current, ProviderInstanceId.make("codex_work"), "gpt-5.4")).toEqual({
      instanceId: "codex_work",
      model: "gpt-5.4",
    });
    expect(pickModelSelection(null, codex, "gpt-5.4")).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });
});

describe("offeredOptionSelections", () => {
  it.each([
    {
      name: "keeps the values the model offers",
      saved: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "fastMode", value: true },
      ],
      kept: [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "fastMode", value: true },
      ],
    },
    {
      name: "drops a level the model no longer offers",
      saved: [{ id: "reasoningEffort", value: "ultra" }],
      kept: [],
    },
    {
      name: "drops a value of the wrong type",
      saved: [{ id: "fastMode", value: "true" }],
      kept: [],
    },
    {
      name: "drops an option the model lacks",
      saved: [{ id: "serviceTier", value: "fast" }],
      kept: [],
    },
    {
      name: "keeps the first value the model offers of an option saved twice",
      saved: [
        { id: "reasoningEffort", value: "ultra" },
        { id: "reasoningEffort", value: "high" },
        { id: "reasoningEffort", value: "xhigh" },
      ],
      kept: [{ id: "reasoningEffort", value: "high" }],
    },
  ])("$name", ({ saved, kept }) => {
    expect(offeredOptionSelections(codexCaps.optionDescriptors, saved)).toEqual(kept);
  });

  it("keeps none while the model's options are unknown", () => {
    expect(offeredOptionSelections(undefined, [{ id: "reasoningEffort", value: "xhigh" }])).toEqual(
      [],
    );
  });

  it("turns the legacy ultracode effort into its toggle", () => {
    expect(
      offeredOptionSelections(
        [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [{ id: "xhigh", label: "Extra High" }],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
        [{ id: "effort", value: "ultracode" }],
      ),
    ).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
  });

  it("maps legacy Antigravity thinking_level selections to thought_level when advertised", () => {
    const descriptors = [
      {
        id: "thought_level",
        label: "Thinking Level",
        type: "select" as const,
        options: [
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
        ],
      },
    ];
    expect(
      offeredOptionSelections(descriptors, [{ id: "thinking_level", value: "xhigh" }]),
    ).toEqual([{ id: "thought_level", value: "xhigh" }]);
    const resolvedDescriptors = getProviderOptionDescriptors({
      caps: createModelCapabilities({ optionDescriptors: descriptors }),
      selections: [{ id: "thinking_level", value: "high" }],
    });
    expect(resolvedDescriptors[0]?.currentValue).toBe("high");
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(resolvedDescriptors, [
        { id: "thinking_level", value: "high" },
      ]),
    ).toEqual([{ id: "thought_level", value: "high" }]);
    expect(
      withLegacyOptionSelections(descriptors, [{ id: "thinking_level", value: "high" }]),
    ).toEqual([{ id: "thought_level", value: "high" }]);
    // Reverse mapping for older runtimes advertising thinking_level.
    expect(
      withLegacyThinkingLevelOption(
        [{ id: "thinking_level" }],
        [{ id: "thought_level", value: "high" }],
      ),
    ).toEqual([{ id: "thinking_level", value: "high" }]);
    // Duplicate collision leaves both intact so pre-send validation rejects it.
    const collision = [
      { id: "thinking_level", value: "low" },
      { id: "thought_level", value: "high" },
    ];
    expect(withLegacyThinkingLevelOption(descriptors, collision)).toEqual(collision);
  });
});

describe("acceptedOptionSelections", () => {
  it("keeps the first of each option while the model's options are unknown", () => {
    expect(
      acceptedOptionSelections(undefined, [
        { id: "reasoningEffort", value: "xhigh" },
        { id: "serviceTier", value: "fast" },
        { id: "reasoningEffort", value: "high" },
      ]),
    ).toEqual([
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "fast" },
    ]);
  });

  it("checks them against the model's options once known", () => {
    expect(
      acceptedOptionSelections(codexCaps.optionDescriptors, [
        { id: "serviceTier", value: "fast" },
        { id: "fastMode", value: true },
        { id: "fastMode", value: false },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("is undefined without saved options", () => {
    expect(acceptedOptionSelections(codexCaps.optionDescriptors, undefined)).toBeUndefined();
  });
});

describe("applyClaudePromptEffortPrefix", () => {
  it("keeps slash commands intact when ultrathink is selected", () => {
    expect(applyClaudePromptEffortPrefix("/compact", "ultrathink")).toBe("/compact");
    expect(applyClaudePromptEffortPrefix(" /compact keep recent errors ", "ultrathink")).toBe(
      "/compact keep recent errors",
    );
    expect(applyClaudePromptEffortPrefix(" /review src/model.ts ", "ultrathink")).toBe(
      "/review src/model.ts",
    );
    expect(applyClaudePromptEffortPrefix("/security-review", "ultrathink")).toBe(
      "/security-review",
    );
    expect(applyClaudePromptEffortPrefix("/plugin:skill run", "ultrathink")).toBe(
      "/plugin:skill run",
    );
    expect(applyClaudePromptEffortPrefix("/deploy.prod to staging", "ultrathink")).toBe(
      "/deploy.prod to staging",
    );
  });

  it("still adds the ultrathink prefix to ordinary prompts", () => {
    expect(applyClaudePromptEffortPrefix("Investigate this failure", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate this failure",
    );
    expect(applyClaudePromptEffortPrefix("/home/theo/app.ts crashed on load", "ultrathink")).toBe(
      "Ultrathink:\n/home/theo/app.ts crashed on load",
    );
  });
});

describe("readCustomModelEntries", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
        currentValue: "high",
      },
    ],
  };

  it("resolves bare slugs and entries, trimming and deduplicating on slug", () => {
    expect(
      readCustomModelEntries([
        " bare ",
        { slug: "named", name: " Named ", capabilities },
        "bare",
        { slug: "named", name: "Second" },
        "",
        { name: "no slug" },
        42,
      ]),
    ).toEqual([
      { slug: "bare", name: "bare", capabilities: null },
      { slug: "named", name: "Named", capabilities },
    ]);
  });

  it("drops unparseable capabilities but keeps the entry", () => {
    expect(
      readCustomModelEntries([{ slug: "x", capabilities: { optionDescriptors: "nope" } }]),
    ).toEqual([{ slug: "x", name: "x", capabilities: null }]);
    expect(readCustomModelEntries("not a list")).toEqual([]);
  });
});

describe("provider-reported option display", () => {
  const selection = createModelSelection(ProviderInstanceId.make("opencode"), "ling");
  const reported = { ...selection, options: [{ id: "variant", value: "default" }] };
  const descriptor = {
    id: "variant",
    label: "Reasoning",
    type: "select" as const,
    options: [
      { id: "none", label: "None" },
      { id: "thinking", label: "Thinking" },
    ],
  };

  it("shows explicit reports without adding a choice or a dispatch option", () => {
    expect(getProviderOptionCurrentLabel(descriptor, selection, reported)).toBe("Default");
    expect(
      getProviderOptionCurrentLabel(descriptor, selection, {
        ...reported,
        options: [{ id: "variant", value: "thinking" }],
      }),
    ).toBe("Thinking");
    expect(
      getProviderOptionCurrentLabel(
        { ...descriptor, currentValue: "none" },
        { ...selection, options: [{ id: "variant", value: "none" }] },
        reported,
      ),
    ).toBe("None");
    expect(descriptor.options.map((option) => option.id)).toEqual(["none", "thinking"]);
    expect(buildProviderOptionSelectionsFromDescriptors([descriptor])).toBeUndefined();
    expect(getProviderOptionCurrentLabel(descriptor, selection)).toBe("Unknown");
    const effortDescriptor = { ...descriptor, id: "effort", currentValue: "default" };
    expect(getProviderOptionCurrentLabel(effortDescriptor, selection)).toBeUndefined();
    expect(
      getProviderOptionCurrentLabel(effortDescriptor, selection, {
        ...reported,
        model: "other",
        options: [{ id: "effort", value: "default" }],
      }),
    ).toBeUndefined();
    expect(
      getProviderOptionCurrentLabel(effortDescriptor, selection, {
        ...reported,
        options: [{ id: "effort", value: "default" }],
      }),
    ).toBe("Default");
    expect(
      getProviderOptionCurrentLabel({ ...descriptor, currentValue: "thinking" }, selection),
    ).toBe("Unknown");
  });

  it("shows the catalog's Default choice while no variant is chosen", () => {
    const withDefault = {
      ...descriptor,
      options: [{ id: DEFAULT_VARIANT_CHOICE_ID, label: "Default" }, ...descriptor.options],
      currentValue: DEFAULT_VARIANT_CHOICE_ID,
    };
    expect(getProviderOptionCurrentValue(withDefault, selection)).toBe(DEFAULT_VARIANT_CHOICE_ID);
    expect(getProviderOptionCurrentLabel(withDefault, selection)).toBe("Default");
    expect(
      getProviderOptionCurrentLabel(withDefault, selection, {
        ...reported,
        options: [{ id: "variant", value: "thinking" }],
      }),
    ).toBe("Thinking");
  });

  it.each([
    { ...selection, model: "other" },
    { ...selection, instanceId: ProviderInstanceId.make("other") },
    { ...selection, options: [{ id: "variant", value: "none" }] },
  ])("ignores reports after changing the model, instance, or option: %j", (selected) => {
    expect(getProviderOptionCurrentLabel(descriptor, selected, reported)).toBe("Unknown");
  });

  it("does not let stale reported thought_level shadow an explicit legacy thinking_level selection", () => {
    const agSelection = createModelSelection(
      ProviderInstanceId.make("antigravity"),
      "gemini-4-neon",
      [{ id: "thinking_level", value: "high" }],
    );
    const staleReported = {
      ...agSelection,
      options: [{ id: "thought_level", value: "low" }],
    };
    const thoughtDescriptor = {
      id: "thought_level",
      label: "Thinking Level",
      type: "select" as const,
      currentValue: "high",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    };
    expect(getProviderOptionCurrentValue(thoughtDescriptor, agSelection, staleReported)).toBe(
      "high",
    );
    expect(getProviderOptionStatedValue("thought_level", agSelection, staleReported)).toBe("high");
    expect(getProviderOptionCurrentLabel(thoughtDescriptor, agSelection, staleReported)).toBe(
      "High",
    );
    expect(
      getProviderOptionCurrentValue(
        { ...thoughtDescriptor, currentValue: undefined },
        createModelSelection(ProviderInstanceId.make("antigravity"), "gemini-4-neon"),
        { ...agSelection, options: [{ id: "thinking_level", value: "medium" }] },
      ),
    ).toBe("medium");
  });
});

describe("withImplicitFastModeDefault", () => {
  // regression: #2981 a remembered Fast mode choice must survive the implicit default on new chats
  it("injects fastMode false only when the model exposes fastMode and no selection exists", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean", currentValue: true }],
    });

    expect(withImplicitFastModeDefault(caps, undefined)).toEqual([
      { id: "fastMode", value: false },
    ]);
    expect(withImplicitFastModeDefault(caps, [{ id: "fastMode", value: true }])).toEqual([
      { id: "fastMode", value: true },
    ]);
  });
});

describe("modelsBySlug", () => {
  it("finds the first model of a name listed twice, as a search of the list does", () => {
    const listed = [
      { slug: "opus", name: "first" },
      { slug: "opus", name: "second" },
    ];
    expect(modelsBySlug(listed).get("opus")).toBe(listed.find(({ slug }) => slug === "opus"));
  });
});

describe("resolveSelectableModel", () => {
  const claude = ProviderDriverKind.make("claudeAgent");

  it.each([
    { what: "its own slug before another model's name", value: "opus", slug: "opus" },
    { what: "a name before an earlier model's alias", value: "Newest", slug: "opus" },
    { what: "the first model of a name listed twice", value: "TWIN", slug: "sonnet" },
    { what: "an alias", value: " Fast ", slug: "haiku" },
    { what: "nothing it does not list", value: "gone", slug: null },
  ])("finds a model by $what", ({ value, slug }) => {
    expect(
      resolveSelectableModel(claude, value, [
        { slug: "haiku", name: "opus", aliases: ["newest", "fast"] },
        { slug: "opus", name: "Newest" },
        { slug: "sonnet", name: "Twin" },
        { slug: "sonnet-2", name: "Twin", aliases: ["fast"] },
      ]),
    ).toBe(slug);
  });

  it("does not read a list again for each model it does not have", () => {
    let reads = 0;
    const listed = Array.from({ length: 50 }, (_, index) => ({
      slug: `sonnet-${index}`,
      get name() {
        reads += 1;
        return this.slug;
      },
    }));
    for (let index = 0; index < 50; index += 1)
      expect(resolveSelectableModel(claude, `opus-${index}`, listed)).toBeNull();
    expect(reads).toBe(listed.length);
  });
});
