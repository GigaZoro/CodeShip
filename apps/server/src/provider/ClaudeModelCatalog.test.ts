import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { resolveQuotaAwareAutoProfile } from "@t3tools/shared/serverSettings";
import { assert, describe, it } from "@effect/vitest";

import { compileClaudeModelSelection } from "../claudeModelOptions.ts";
import { resolveProviderCatalog, type ModelManifestData } from "./ModelManifest.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  capClaudeCatalogEffort,
  claudeReportedModels,
  type ClaudeModelCatalog,
  formatClaudeVersionUpgradeMessage,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogContextWindowTokens,
  resolveClaudeCatalogEffort,
  resolveClaudeModelCatalog,
  resolveClaudeModelsForVersion,
  resolveClaudeModelSlug,
  resolveClaudeUpdateRequiredModels,
  scopeClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
  withClaudeCodeModelRoutes,
} from "./ClaudeModelCatalog.ts";

const manifest = (): ModelManifestData => ({
  version: 1,
  currentModels: {},
  providers: {
    claudeAgent: {
      profiles: {
        synthetic: {
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Reasoning",
                type: "select",
                options: [{ id: "extreme", label: "Extreme", isDefault: true }],
              },
              {
                id: "contextWindow",
                label: "Context Window",
                type: "select",
                options: [
                  { id: "large", label: "Large", isDefault: true },
                  { id: "small", label: "Small" },
                ],
              },
            ],
          },
          adapter: {
            claudeCode: {
              effortMap: { extreme: "high" },
              modelSuffixes: { contextWindow: { large: "[large]" } },
            },
          },
        },
      },
      models: [
        {
          slug: "claude-synthetic-next",
          name: "Claude Synthetic Next",
          aliases: ["synthetic"],
          status: "current",
          profile: "synthetic",
          adapter: { claudeCode: { minVersion: "3.2.0" } },
        },
      ],
    },
  },
});

const CLAUDE = ProviderDriverKind.make("claudeAgent");

const catalogFromManifest = (data: ModelManifestData) =>
  resolveClaudeModelCatalog(resolveProviderCatalog(data, CLAUDE) ?? undefined);

describe("Claude model catalog", () => {
  it("resolves capacity from selected options and fixed catalog windows without guessing custom models", () => {
    const source = manifest();
    const profile = source.providers!.claudeAgent!.profiles.synthetic!;
    const catalog = catalogFromManifest({
      ...source,
      providers: {
        claudeAgent: {
          ...source.providers!.claudeAgent!,
          profiles: {
            fixed: {
              capabilities: { optionDescriptors: [] },
              adapter: { claudeCode: { fixedContextWindowTokens: 64_000 } },
            },
            synthetic: {
              ...profile,
              adapter: { claudeCode: { contextWindowTokens: { large: 1_000_000, small: 32_000 } } },
            },
          },
          models: [
            ...source.providers!.claudeAgent!.models,
            {
              slug: "fixed",
              name: "Fixed",
              status: "current",
              profile: "fixed",
            },
          ],
        },
      },
    });
    const selection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "synthetic" };
    assert.equal(resolveClaudeCatalogContextWindowTokens(catalog, selection), 1_000_000);
    assert.equal(
      resolveClaudeCatalogContextWindowTokens(catalog, {
        ...selection,
        options: [{ id: "contextWindow", value: "small" }],
      }),
      32_000,
    );
    assert.equal(
      resolveClaudeCatalogContextWindowTokens(catalog, { ...selection, model: "fixed" }),
      64_000,
    );
    assert.isUndefined(
      resolveClaudeCatalogContextWindowTokens(catalog, { ...selection, model: "custom" }),
    );
  });

  it("filters models at runtime-version boundaries and derives the upgrade message", () => {
    const catalog = catalogFromManifest(manifest());
    assert.deepStrictEqual(resolveClaudeModelsForVersion(catalog, "3.1.9"), []);
    assert.deepStrictEqual(
      resolveClaudeModelsForVersion(catalog, "3.2.0").map((model) => model.slug),
      ["claude-synthetic-next"],
    );
    assert.deepStrictEqual(resolveClaudeUpdateRequiredModels(catalog, "3.1.9"), [
      { slug: "claude-synthetic-next", name: "Claude Synthetic Next", minVersion: "3.2.0" },
    ]);
    assert.deepStrictEqual(resolveClaudeUpdateRequiredModels(catalog, "3.2.0"), []);
    assert.strictEqual(
      formatClaudeVersionUpgradeMessage(catalog, "3.1.9"),
      "Claude Code v3.1.9 is too old for Claude Synthetic Next. Upgrade to v3.2.0 or newer to access it.",
    );
    // A Homebrew cask that still ships 3.1.9 cannot deliver the upgrade the check asked for.
    const probed = {
      version: "3.1.9",
      message: formatClaudeVersionUpgradeMessage(catalog, "3.1.9"),
      versionAdvisory: { latestVersion: "3.1.9", updateCommand: "brew upgrade --cask claude-code" },
    };
    assert.strictEqual(
      scopeClaudeUpgradeMessageToChannel(catalog, probed).message,
      "Claude Code v3.1.9 is too old for Claude Synthetic Next, which needs v3.2.0 or newer, but the claude-code Homebrew cask only has v3.1.9. Switch to the claude-code@latest cask: brew uninstall --cask claude-code && brew install --cask claude-code@latest",
    );
    assert.strictEqual(
      scopeClaudeUpgradeMessageToChannel(catalog, {
        ...probed,
        versionAdvisory: { latestVersion: "3.1.9", updateCommand: null },
      }).message,
      "Claude Code v3.1.9 is too old for Claude Synthetic Next, which needs v3.2.0 or newer, but the newest version this install can update to is v3.1.9. Install Claude Code another way or wait for a newer release.",
    );
    assert.strictEqual(
      scopeClaudeUpgradeMessageToChannel(catalog, {
        ...probed,
        versionAdvisory: { ...probed.versionAdvisory, latestVersion: "3.2.0" },
      }).message,
      probed.message,
    );
    // Claude Code before 2.1.321 does not know claude-fable-5-2 and runs it with a 200K window.
    assert.notInclude(
      resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, "2.1.320").map(
        (model) => model.slug,
      ),
      "claude-fable-5-2",
    );
  });

  it("resolves aliases and declarative adapter mappings", () => {
    const base = manifest();
    const input: ModelManifestData = {
      ...base,
      providers: {
        ...base.providers,
        claudeAgent: {
          ...base.providers!.claudeAgent!,
          models: [
            {
              slug: "claude-synthetic-collision",
              name: "Claude Synthetic Collision",
              aliases: ["claude-synthetic-next"],
              status: "current",
            },
            ...base.providers!.claudeAgent!.models,
          ],
        },
      },
    };
    const catalog = catalogFromManifest(input);
    assert.strictEqual(resolveClaudeModelSlug(catalog, "synthetic"), "claude-synthetic-next");
    assert.strictEqual(
      resolveClaudeModelSlug(catalog, "claude-synthetic-next"),
      "claude-synthetic-next",
    );
    assert.strictEqual(normalizeClaudeCatalogEffort(catalog, "extreme", "synthetic"), "high");
    assert.strictEqual(
      resolveClaudeCatalogApiModelId(catalog, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "synthetic",
      }),
      "claude-synthetic-next[large]",
    );
  });

  it("appends custom models with their own descriptors and keeps bare slugs opaque", () => {
    const catalog = scopeClaudeModelCatalog(catalogFromManifest(manifest()), [
      "synthetic",
      {
        slug: "claude-custom-tuned",
        name: "Tuned",
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "gentle", label: "Gentle", isDefault: true },
                { id: "brutal", label: "Brutal" },
                { id: "ultracode", label: "Ultracode" },
              ],
            },
          ],
        },
      },
    ]);

    assert.strictEqual(resolveClaudeModelSlug(catalog, "synthetic"), "synthetic");
    assert.isUndefined(resolveClaudeCatalogEffort(catalog, "synthetic", "extreme"));
    assert.strictEqual(resolveClaudeCatalogEffort(catalog, "synthetic", "max"), "max");
    assert.strictEqual(normalizeClaudeCatalogEffort(catalog, "max", "synthetic"), "max");

    assert.strictEqual(
      resolveClaudeCatalogEffort(catalog, "claude-custom-tuned", "brutal"),
      "brutal",
    );
    assert.strictEqual(
      resolveClaudeCatalogEffort(catalog, "claude-custom-tuned", "bogus"),
      "gentle",
    );
    assert.deepStrictEqual(
      getClaudeCatalogModelCapabilities(catalog, "claude-custom-tuned").optionDescriptors?.map(
        ({ id, type }) => `${id}:${type}`,
      ),
      ["effort:select", "ultracode:boolean"],
    );
    assert.strictEqual(
      normalizeClaudeCatalogEffort(catalog, "brutal", "claude-custom-tuned"),
      "brutal",
    );
    assert.strictEqual(
      resolveClaudeCatalogApiModelId(catalog, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-custom-tuned",
        options: [{ id: "effort", value: "brutal" }],
      }),
      "claude-custom-tuned",
    );
    assert.deepStrictEqual(
      resolveClaudeModelsForVersion(catalog, "3.2.0").map((model) => model.slug),
      ["claude-synthetic-next", "claude-custom-tuned"],
    );
  });

  it.each([
    "claude-opus-9-10",
    "us.anthropic.claude-opus-9-10-20260101-v1:0[1m]",
    "claude-opus-9-10@20260101",
  ])("offers Auto the release Claude Code resolves opus to (%s)", (resolvedModel) => {
    const previous = "claude-opus-9-9";
    const latest = "claude-opus-9-10";
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const base: ClaudeModelCatalog = {
      models: [
        {
          model: {
            slug: previous,
            name: "Opus 9.9",
            aliases: ["opus", "opus-9.9"],
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  type: "select",
                  label: "Reasoning",
                  options: [{ id: "xhigh", label: "Extra High" }],
                },
              ],
            },
          },
          runtime: {},
          compatibility: {},
        },
      ],
    };
    const report = {
      value: "opus",
      resolvedModel,
      displayName: "Opus 9.10",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["xhigh" as const],
    };
    const catalog = withClaudeCodeModelRoutes(base, [report, { ...report, value: "opus[1m]" }]);
    const models = resolveClaudeModelsForVersion(catalog, "3.2.0");
    assert.strictEqual(
      resolveQuotaAwareAutoProfile({ driver: CLAUDE, instanceId, models })?.model,
      latest,
    );
    assert.deepStrictEqual(
      models.map((model) => model.slug),
      [previous, latest],
    );
    assert.strictEqual(resolveClaudeModelSlug(catalog, "opus"), latest);
    assert.strictEqual(resolveClaudeModelSlug(catalog, "opus-9.9"), previous);
    const compiled = compileClaudeModelSelection({ instanceId, model: latest }, catalog);
    assert.strictEqual(compiled.apiModelId, "opus");
    assert.isUndefined(compiled.effort);
    assert.strictEqual(
      resolveClaudeCatalogApiModelId(catalog, { instanceId, model: previous }),
      previous,
    );
    assert.strictEqual(resolveClaudeModelSlug(base, "opus"), previous);
    assert.deepStrictEqual(
      claudeReportedModels(catalog, [], [report, { ...report, value: resolvedModel }], "3.2.0"),
      [],
    );
  });

  it("ignores custom, mismatched and malformed family aliases", () => {
    const base = BUNDLED_CLAUDE_MODEL_CATALOG;
    const report = { value: "opus", resolvedModel: "claude-opus-9-10" };
    assert.strictEqual(withClaudeCodeModelRoutes(base, [report], ["opus"]), base);
    assert.strictEqual(
      withClaudeCodeModelRoutes(base, [
        { ...report, resolvedModel: "claude-sonnet-9-10" },
        { ...report, resolvedModel: "claude-opus-9-10-extra" },
        { ...report, value: "opus[invalid]" },
      ]),
      base,
    );
  });

  it.each([
    "us.anthropic.claude-opus-9-10-v1",
    "us.anthropic.claude-opus-9-10-20260101-v1:0",
    "claude-opus-9-10@20260101",
  ])("offers Auto a release reported only under a backend id (%s)", (value) => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const reports = [value, `${value}[1m]`].map((id) => ({
      value: id,
      resolvedModel: id,
      displayName: "Opus",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["xhigh" as const],
    }));
    const catalog = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, reports);
    const models = resolveClaudeModelsForVersion(catalog, "9.9.9");
    assert.strictEqual(
      resolveQuotaAwareAutoProfile({ driver: CLAUDE, instanceId, models })?.model,
      "claude-opus-9-10",
    );
    assert.deepStrictEqual(
      models.filter(({ slug }) => slug.includes("opus-9")).map(({ slug, name }) => [slug, name]),
      [["claude-opus-9-10", "Claude Opus 9.10"]],
    );
    assert.strictEqual(
      resolveClaudeCatalogApiModelId(catalog, { instanceId, model: "claude-opus-9-10" }),
      value,
    );
    assert.strictEqual(resolveClaudeModelSlug(catalog, value), "claude-opus-9-10");
    assert.strictEqual(
      resolveClaudeModelSlug(catalog, "opus"),
      resolveClaudeModelSlug(BUNDLED_CLAUDE_MODEL_CATALOG, "opus"),
    );
    assert.deepStrictEqual(claudeReportedModels(catalog, [], reports, "9.9.9"), []);
  });

  it("lists a release once when an alias and a backend id both report it", () => {
    const backendId = "us.anthropic.claude-opus-9-10-v1";
    const alias = { value: "opus", resolvedModel: backendId };
    const direct = { value: backendId, resolvedModel: backendId };
    for (const reports of [
      [alias, direct],
      [direct, alias],
    ]) {
      const catalog = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, reports);
      assert.lengthOf(
        catalog.models.filter(({ model }) => model.slug === "claude-opus-9-10"),
        1,
      );
      assert.strictEqual(resolveClaudeModelSlug(catalog, "opus"), "claude-opus-9-10");
      assert.strictEqual(resolveClaudeModelSlug(catalog, backendId), "claude-opus-9-10");
    }
  });

  it("lists a release the user added by hand as built in, with the options they gave it", () => {
    const report = { value: "opus", resolvedModel: "claude-opus-9-10" };
    const release = (custom: Parameters<typeof withClaudeCodeModelRoutes>[2]) =>
      withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [report], custom).models.find(
        ({ model }) => model.slug === "claude-opus-9-10",
      )?.model;
    assert.isFalse(release(["claude-opus-9-10"])?.isCustom);
    const effort = {
      id: "effort",
      label: "Mine",
      type: "select" as const,
      options: [{ id: "high", label: "High" }],
    };
    const tuned = release([
      { slug: "claude-opus-9-10", name: "Mine", capabilities: { optionDescriptors: [effort] } },
    ]);
    assert.isFalse(tuned?.isCustom);
    assert.deepStrictEqual(
      tuned?.capabilities?.optionDescriptors?.find(({ id }) => id === "effort"),
      effort,
    );
  });

  it("keeps the backend route of a built-in model the user also added as a custom model", () => {
    const apiModel = (
      customModels: Parameters<typeof scopeClaudeModelCatalog>[1],
      report: { value: string; resolvedModel: string },
      model: string,
    ) =>
      resolveClaudeCatalogApiModelId(
        withClaudeCodeModelRoutes(
          scopeClaudeModelCatalog(BUNDLED_CLAUDE_MODEL_CATALOG, customModels),
          [report],
          customModels,
        ),
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model,
          options: [{ id: "contextWindow", value: "200k" }],
        },
      );
    const opus46 = "us.anthropic.claude-opus-4-6-v1";
    assert.strictEqual(
      apiModel([opus46], { value: opus46, resolvedModel: opus46 }, "claude-opus-4-6"),
      opus46,
    );
    assert.strictEqual(
      apiModel(
        ["opus"],
        { value: "opus", resolvedModel: "global.anthropic.claude-opus-5-5" },
        "claude-opus-5-5",
      ),
      "opus",
    );
    const custom = "us.anthropic.claude-opus-3-9-v1";
    assert.strictEqual(
      apiModel(
        [{ slug: "claude-opus-3-9", name: "Old", capabilities: { optionDescriptors: [] } }],
        { value: custom, resolvedModel: custom },
        "claude-opus-3-9",
      ),
      custom,
    );
  });

  describe("routes between a reported release and its launch", () => {
    const latest = "claude-opus-9-10";
    const us = "us.anthropic.claude-opus-9-10-v1";
    const eu = "eu.anthropic.claude-opus-9-10-v1";
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const row = (value: string, resolvedModel = value) => ({
      value,
      resolvedModel,
      displayName: "Opus",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["xhigh" as const],
    });
    const effort = {
      id: "effort",
      label: "Mine",
      type: "select" as const,
      options: [{ id: "xhigh", label: "Mine" }],
    };
    const tuned = { slug: latest, name: "Mine", capabilities: { optionDescriptors: [effort] } };
    type Custom = Parameters<typeof scopeClaudeModelCatalog>[1];
    // The status check reads the unscoped catalog; a turn launches from the scoped one.
    const listed = (rows: ReadonlyArray<ReturnType<typeof row>>, custom: Custom = []) => {
      const catalog = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, rows, custom);
      return [
        ...resolveClaudeModelsForVersion(catalog, "9.9.9"),
        ...claudeReportedModels(catalog, custom, rows, "9.9.9"),
      ];
    };
    const launch = (
      model: string,
      rows: ReadonlyArray<ReturnType<typeof row>>,
      custom: Custom = [],
    ) =>
      resolveClaudeCatalogApiModelId(
        withClaudeCodeModelRoutes(
          scopeClaudeModelCatalog(BUNDLED_CLAUDE_MODEL_CATALOG, custom),
          rows,
          custom,
        ),
        { instanceId, model },
      );
    const auto = (rows: ReadonlyArray<ReturnType<typeof row>>, custom: Custom = []) =>
      resolveQuotaAwareAutoProfile({ driver: CLAUDE, instanceId, models: listed(rows, custom) })
        ?.model;

    it("launches a release the user gave options to by the exact id reported", () => {
      const rows = [row("opus[1m]", `${us}[1m]`)];
      assert.strictEqual(auto(rows, [tuned]), latest);
      assert.strictEqual(launch(latest, rows, [tuned]), "opus[1m]");
      assert.strictEqual(launch("opus", rows, [tuned]), "opus[1m]");
      const catalog = withClaudeCodeModelRoutes(
        scopeClaudeModelCatalog(BUNDLED_CLAUDE_MODEL_CATALOG, [tuned]),
        rows,
        [tuned],
      );
      assert.lengthOf(
        catalog.models.filter(({ model }) => model.slug === latest),
        1,
      );
    });

    it.each([
      [[row(us), row(eu)]],
      [[row(eu), row(us)]],
      [[row("opus", us), row(us), row(eu)]],
      [[row("opus", eu), row(us), row(eu)]],
    ])("keeps every region a release is served from selectable (%#)", (rows) => {
      const models = listed(rows);
      const catalog = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, rows);
      assert.strictEqual(auto(rows), latest);
      for (const pin of [us, eu]) {
        const slug = resolveSelectableModel(CLAUDE, pin, models);
        assert.isNotNull(slug);
        const sent = resolveClaudeCatalogApiModelId(catalog, { instanceId, model: slug! });
        assert.strictEqual(sent === "opus" ? rows[0]!.resolvedModel : sent, pin);
      }
      assert.lengthOf(
        models.filter(({ slug }) => slug.includes("opus-9")),
        2,
      );
    });

    it("keeps a second region of a model the manifest lists selectable, unless the CLI is too old", () => {
      const model = "claude-opus-4-6";
      const [first, second] = ["us", "eu"].map((region) => `${region}.anthropic.${model}-v1`);
      const rows = [row(first!), row(second!)];
      const models = listed(rows);
      assert.strictEqual(resolveSelectableModel(CLAUDE, first, models), model);
      assert.strictEqual(resolveSelectableModel(CLAUDE, second, models), second);
      const gated: ClaudeModelCatalog = {
        models: BUNDLED_CLAUDE_MODEL_CATALOG.models.map((entry) =>
          entry.model.slug === model ? { ...entry, compatibility: { minVersion: "9.0.0" } } : entry,
        ),
      };
      const routed = withClaudeCodeModelRoutes(gated, rows);
      assert.deepStrictEqual(claudeReportedModels(routed, [], rows, "8.0.0"), []);
    });

    it("gives a family alias one owner, the plain report, in either order", () => {
      const older = row("opus[1m]", "claude-opus-9-9");
      const newer = row("opus", latest);
      for (const rows of [
        [older, newer],
        [newer, older],
      ]) {
        const catalog = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, rows);
        assert.deepStrictEqual(
          catalog.models
            .filter(({ model }) => model.aliases?.includes("opus"))
            .map(({ model }) => model.slug),
          [latest],
        );
        assert.strictEqual(launch("opus", rows), "opus");
        assert.strictEqual(launch("claude-opus-9-9", rows), "opus[1m]");
        assert.strictEqual(auto(rows), latest);
      }
      const known = resolveClaudeModelSlug(BUNDLED_CLAUDE_MODEL_CATALOG, "opus");
      const split = [row("opus[1m]", latest), row("opus", known)];
      assert.strictEqual(
        resolveClaudeModelSlug(
          withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, split),
          "opus",
        ),
        known,
      );
    });

    it("offers Auto a release reported by its own id that the user also added by hand", () => {
      for (const custom of [[latest], [tuned]]) {
        assert.strictEqual(auto([row(latest)], custom), latest);
        assert.strictEqual(launch(latest, [row(latest)], custom), latest);
      }
      assert.strictEqual(auto([row(us)], [us]), latest);
    });

    it("keeps a release picked by its 1M id selectable when only that id is reported", () => {
      const rows = [row(`${latest}[1m]`)];
      assert.strictEqual(resolveSelectableModel(CLAUDE, `${latest}[1m]`, listed(rows)), latest);
      assert.strictEqual(launch(latest, rows), `${latest}[1m]`);
    });

    it("names a release by its 1M id once, whichever row launches it", () => {
      const rows = [row("opus", us), row(`${latest}[1m]`), row(`${latest}[1m]`)];
      const models = listed(rows);
      assert.strictEqual(resolveSelectableModel(CLAUDE, `${latest}[1m]`, models), latest);
      assert.deepStrictEqual(models.find(({ slug }) => slug === latest)?.aliases, [
        "opus",
        `${latest}[1m]`,
      ]);
    });

    it("launches the listed release when the user gave options to its dated id", () => {
      const dated = `${latest}-20260101`;
      const custom = [{ ...tuned, slug: dated }];
      const rows = [row(`${dated}[1m]`)];
      assert.strictEqual(auto(rows, custom), latest);
      assert.strictEqual(launch(latest, rows, custom), `${dated}[1m]`);
    });

    it.each([
      `${latest}@`,
      `${latest}@junk`,
      `${latest}-v`,
      "us.claude-opus-9-10",
      `${latest}-1234`,
    ])("does not read a release from the malformed id %s", (value) => {
      assert.strictEqual(
        withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [row(value)]),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      );
    });
  });

  it("cannot reintroduce a version-gated model through a dated backend ID", () => {
    const gated = {
      value: "us.anthropic.claude-opus-9-10-20260101-v1:0",
      displayName: "Opus",
      description: "",
    };
    const catalog: ClaudeModelCatalog = {
      models: [
        {
          model: { slug: "claude-opus-9-10", name: "Opus", isCustom: false, capabilities: null },
          compatibility: { minVersion: "3.2.0" },
          runtime: {},
        },
      ],
    };
    const routed = withClaudeCodeModelRoutes(catalog, [gated]);
    assert.deepStrictEqual(resolveClaudeModelsForVersion(routed, "3.1.0"), []);
    assert.deepStrictEqual(claudeReportedModels(routed, [], [gated], "3.1.0"), []);
  });

  // Rows Claude Code 2.1.310 reports from initialization for each configuration.
  it("sends the model id Claude Code reports when it serves a catalog model under another id", () => {
    const apiModel = (
      catalog: ClaudeModelCatalog,
      model: string,
      options?: ModelSelection["options"],
    ) =>
      resolveClaudeCatalogApiModelId(catalog, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model,
        ...(options ? { options } : {}),
      });

    // Bedrock with ANTHROPIC_DEFAULT_*_MODEL and an availableModels allowlist of their ids.
    const configuredBedrock = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
      { value: "default", resolvedModel: "global.anthropic.claude-opus-5-5" },
      { value: "sonnet", resolvedModel: "global.anthropic.claude-sonnet-5-5[1m]" },
      { value: "opus", resolvedModel: "global.anthropic.claude-opus-5-5" },
      { value: "haiku", resolvedModel: "global.anthropic.claude-haiku-5-5" },
    ]);
    assert.strictEqual(apiModel(configuredBedrock, "claude-haiku-5-5"), "haiku");
    assert.strictEqual(apiModel(configuredBedrock, "haiku-5.5"), "haiku");
    assert.strictEqual(apiModel(configuredBedrock, "claude-sonnet-5-5"), "sonnet");
    assert.strictEqual(apiModel(configuredBedrock, "claude-opus-5-5"), "opus");
    assert.strictEqual(apiModel(configuredBedrock, "claude-opus-5"), "claude-opus-5");

    // Bedrock with no model settings: Claude Code's `haiku` is Haiku 4.5 there.
    const defaultBedrock = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
      {
        value: "us.anthropic.claude-opus-4-6-v1",
        resolvedModel: "us.anthropic.claude-opus-4-6-v1",
      },
      {
        value: "us.anthropic.claude-opus-4-6-v1[1m]",
        resolvedModel: "us.anthropic.claude-opus-4-6-v1[1m]",
      },
      { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    ]);
    assert.strictEqual(
      apiModel(defaultBedrock, "claude-opus-4-6", [{ id: "contextWindow", value: "1m" }]),
      "us.anthropic.claude-opus-4-6-v1[1m]",
    );
    assert.strictEqual(
      apiModel(defaultBedrock, "claude-opus-4-6", [{ id: "contextWindow", value: "200k" }]),
      "us.anthropic.claude-opus-4-6-v1",
    );
    assert.strictEqual(apiModel(defaultBedrock, "claude-haiku-4-5"), "haiku");
    assert.strictEqual(apiModel(defaultBedrock, "claude-haiku-5-5"), "claude-haiku-5-5");

    // First-party ids already are what Claude Code runs, even when an alias points elsewhere.
    const firstParty = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
      { value: "default", resolvedModel: "claude-opus-5-5" },
      { value: "opus", resolvedModel: "claude-opus-5-5" },
      { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1[1m]" },
      { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
    ]);
    assert.strictEqual(firstParty, BUNDLED_CLAUDE_MODEL_CATALOG);
  });

  it("marks effort options that would run above the cap without changing ids or defaults", () => {
    const effortModel = (slug: string) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select" as const,
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
              { id: "ultracode", label: "Ultracode" },
              { id: "ultrathink", label: "Ultrathink" },
            ],
          },
        ],
      },
    });
    const models = [effortModel("claude-plain"), effortModel("claude-remapped")];
    const catalog: ClaudeModelCatalog = {
      models: [
        {
          model: models[0]!,
          runtime: { effortMap: { ultracode: "xhigh", ultrathink: null } },
          compatibility: {},
        },
        {
          model: models[1]!,
          runtime: { effortMap: { max: "high", xhigh: "max", ultrathink: null } },
          compatibility: {},
        },
      ],
    };
    const options = (cap: "high" | "xhigh") =>
      capClaudeCatalogEffort(catalog, models, [{ maxEffortLevel: cap }]).map((model) => {
        const effort = model.capabilities?.optionDescriptors?.[0];
        return effort?.type === "select" ? effort.options : undefined;
      });

    assert.deepStrictEqual(options("high"), [
      [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
        { id: "xhigh", label: "Extra High (capped to High)" },
        { id: "max", label: "Max (capped to High)" },
        { id: "ultracode", label: "Ultracode (capped to High)" },
        { id: "ultrathink", label: "Ultrathink" },
      ],
      [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
        { id: "xhigh", label: "Extra High (capped to High)" },
        { id: "max", label: "Max" },
        { id: "ultracode", label: "Ultracode" },
        { id: "ultrathink", label: "Ultrathink" },
      ],
    ]);
    // An effortMap that sends Extra High as max stays unmarked under an xhigh cap: the CLI runs
    // it at xhigh, which is what the label says.
    assert.deepStrictEqual(
      options("xhigh").map((model) => model?.map((option) => option.label)),
      [
        ["Medium", "High", "Extra High", "Max (capped to Extra High)", "Ultracode", "Ultrathink"],
        ["Medium", "High", "Extra High", "Max", "Ultracode", "Ultrathink"],
      ],
    );

    // A per-model cap applies without a top-level one and leaves other models uncapped.
    assert.deepStrictEqual(
      capClaudeCatalogEffort(catalog, models, [
        { modelMaxEffortLevels: new Map([["claude-plain", "high"]]) },
      ]).map((model) => {
        const effort = model.capabilities?.optionDescriptors?.[0];
        return effort?.type === "select" ? effort.options.map((option) => option.label) : [];
      }),
      [
        [
          "Medium",
          "High",
          "Extra High (capped to High)",
          "Max (capped to High)",
          "Ultracode (capped to High)",
          "Ultrathink",
        ],
        ["Medium", "High", "Extra High", "Max", "Ultracode", "Ultrathink"],
      ],
    );

    // Without an Extra High option (Opus 4.6), the CLI clamps an xhigh cap down to High.
    const noXhigh = {
      slug: "claude-no-xhigh",
      name: "claude-no-xhigh",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select" as const,
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "max", label: "Max" },
            ],
          },
        ],
      },
    };
    const [capped] = capClaudeCatalogEffort(
      { models: [] },
      [noXhigh],
      [{ maxEffortLevel: "xhigh" }],
    );
    const cappedEffort = capped?.capabilities?.optionDescriptors?.[0];
    assert.deepStrictEqual(
      cappedEffort?.type === "select" ? cappedEffort.options.map((option) => option.label) : [],
      ["Low", "Medium", "High", "Max (capped to High)"],
    );
  });

  it("leaves custom model effort labels alone under a cap", () => {
    const custom = {
      slug: "claude-custom-copy",
      name: "Copy",
      isCustom: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select" as const,
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "max", label: "Max (capped to High)" },
            ],
          },
        ],
      },
    };

    assert.deepStrictEqual(
      capClaudeCatalogEffort({ models: [] }, [custom], [{ maxEffortLevel: "high" }]),
      [custom],
    );
  });

  it("resolves maxEffortLevel per settings source and per model key like Claude Code", () => {
    const opus = {
      slug: "claude-opus-5-5",
      name: "Opus 5.5",
      isCustom: false,
      aliases: ["opus", "opus-5.5", "claude-opus-5.5"],
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select" as const,
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "max", label: "Max" },
            ],
          },
        ],
      },
    };
    const catalog: ClaudeModelCatalog = {
      models: [
        { model: opus, runtime: {}, compatibility: {} },
        {
          model: {
            slug: "claude-opus-5",
            name: "Opus 5",
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
          runtime: {},
          compatibility: {},
        },
      ],
    };
    const maxLabel = (sources: Parameters<typeof capClaudeCatalogEffort>[2]) => {
      const effort = capClaudeCatalogEffort(catalog, [opus], sources)[0]?.capabilities
        ?.optionDescriptors?.[0];
      return effort?.type === "select" ? effort.options.at(-1)?.label : undefined;
    };
    const perModel = (entries: Record<string, "low" | "medium" | "high" | "max">) => ({
      modelMaxEffortLevels: new Map(Object.entries(entries)),
    });

    // Claude Code matches family aliases and [1m] spellings case-insensitively.
    assert.strictEqual(maxLabel([perModel({ Opus: "medium" })]), "Max (capped to Medium)");
    assert.strictEqual(
      maxLabel([perModel({ "claude-opus-5-5[1M]": "medium" })]),
      "Max (capped to Medium)",
    );
    assert.strictEqual(maxLabel([perModel({ " OPUS[1m] ": "medium" })]), "Max (capped to Medium)");
    // Other keys name the most specific model id they contain, so dated and provider-prefixed ids
    // match while the catalog's dotted aliases and a less specific model id do not.
    for (const key of [
      "claude-opus-5-5-20260101",
      "CLAUDE-OPUS-5-5-20260101[1m]",
      "us.anthropic.claude-opus-5-5-v1:0",
      "claude-opus-5-5-latest",
    ]) {
      assert.strictEqual(maxLabel([perModel({ [key]: "medium" })]), "Max (capped to Medium)", key);
    }
    for (const key of ["claude-opus-5.5", "opus-5.5", "opus-5-5", "opus [1m]", "claude-opus-5"]) {
      assert.strictEqual(maxLabel([perModel({ [key]: "medium" })]), "Max", key);
    }
    // Keys naming the same model keep the lowest cap, and a `max` key does not exempt it.
    assert.strictEqual(
      maxLabel([perModel({ opus: "max", "claude-opus-5-5": "low" })]),
      "Max (capped to Low)",
    );
    // A per-model `max` only exempts the model from its own source's top-level cap.
    assert.strictEqual(
      maxLabel([{ maxEffortLevel: "medium", ...perModel({ opus: "max" }) }]),
      "Max",
    );
    assert.strictEqual(
      maxLabel([perModel({ opus: "max" }), { maxEffortLevel: "high" }]),
      "Max (capped to High)",
    );
    assert.strictEqual(
      maxLabel([{ maxEffortLevel: "medium" }, perModel({ opus: "high" })]),
      "Max (capped to Medium)",
    );
  });
});
