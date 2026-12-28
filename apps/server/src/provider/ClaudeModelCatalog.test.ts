import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { resolveQuotaAwareAutoProfile } from "@t3tools/shared/serverSettings";
import { assert, describe, it } from "@effect/vitest";

import { resolveProviderCatalog, type ModelManifestData } from "./ModelManifest.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  capClaudeCatalogEffort,
  type ClaudeModelCatalog,
  claudeReportedModels,
  formatClaudeVersionUpgradeMessage,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogContextWindowTokens,
  resolveClaudeCatalogEffort,
  resolveClaudeCatalogModel,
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

  it("counts a configured gateway alias as reported even when it resolves to a catalog model", () => {
    const catalog = catalogFromManifest(manifest());
    const reported = [
      {
        value: "gateway/current[1m]",
        resolvedModel: "claude-synthetic-next",
        displayName: "Current",
        description: "",
      },
    ];

    assert.deepStrictEqual(claudeReportedModels(catalog, catalog, ["GATEWAY/current"], reported), {
      models: [],
      hasNonCatalogModels: true,
    });
    assert.deepStrictEqual(claudeReportedModels(catalog, catalog, [], reported), {
      models: [],
      hasNonCatalogModels: false,
    });
  });

  it.each([
    ["synthetic", "gateway/current", ["synthetic"], true],
    ["synthetic", "gateway/current", ["gateway/current"], true],
    ["synthetic", "gateway/current", [], false],
    ["synthetic", "", ["synthetic"], false],
    ["synthetic", "SYNTHETIC[1m]", ["synthetic"], false],
    ["synthetic", "claude-synthetic-next", ["synthetic"], false],
    ["synthetic", "global.anthropic.claude-synthetic-next-v1:0[1m]", ["synthetic"], false],
    ["sonnet", "gateway/current", ["sonnet"], false],
    ["sonnet", "gateway/current", ["gateway/current"], false],
    ["sonnet", "global.anthropic.claude-sonnet-5-5[1m]", ["sonnet"], false],
  ])(
    "checks gateway inventory for %s resolving to %s with custom models %j",
    (value, resolvedModel, customModels, hasNonCatalogModels) => {
      const catalog =
        value === "sonnet" ? BUNDLED_CLAUDE_MODEL_CATALOG : catalogFromManifest(manifest());
      const reported = [{ value, resolvedModel, displayName: "", description: "" }];

      assert.deepStrictEqual(claudeReportedModels(catalog, catalog, customModels, reported), {
        models: [],
        hasNonCatalogModels,
      });
    },
  );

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

  describe("a release Claude Code runs behind a family alias before the manifest lists it", () => {
    const latest = "claude-opus-9-10";
    const us = "us.anthropic.claude-opus-9-10-v1";
    const eu = "eu.anthropic.claude-opus-9-10-v1";
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const bundled = BUNDLED_CLAUDE_MODEL_CATALOG;
    const current = resolveClaudeModelSlug(bundled, "opus");
    const row = (value: string, resolvedModel = value) => ({
      value,
      resolvedModel,
      displayName: "Opus",
      description: "",
      supportsEffort: true,
      supportedEffortLevels: ["xhigh" as const],
    });
    type Row = ReturnType<typeof row>;
    type Rows = ReadonlyArray<Omit<Row, "resolvedModel"> & Partial<Pick<Row, "resolvedModel">>>;
    type Custom = Parameters<typeof scopeClaudeModelCatalog>[1];
    // The status check routes the whole catalog; a turn routes the one scoped to custom models.
    const listed = (rows: Rows, custom: Custom = []) => {
      const routed = withClaudeCodeModelRoutes(bundled, rows, custom);
      return [
        ...resolveClaudeModelsForVersion(routed, "9.9.9"),
        ...claudeReportedModels(bundled, routed, custom, rows).models,
      ];
    };
    const auto = (rows: Rows, custom: Custom = []) =>
      resolveQuotaAwareAutoProfile({ driver: CLAUDE, instanceId, models: listed(rows, custom) })
        ?.model;
    // What Claude Code is sent when a person picks `choice`.
    const sent = (choice: string, rows: Rows, custom: Custom = []) =>
      resolveClaudeCatalogApiModelId(
        withClaudeCodeModelRoutes(scopeClaudeModelCatalog(bundled, custom), rows, custom),
        { instanceId, model: resolveSelectableModel(CLAUDE, choice, listed(rows, custom))! },
      );

    it.each([
      latest,
      `${latest}[1m]`,
      `${latest}-20260101`,
      us,
      "us.anthropic.claude-opus-9-10-20260101-v1:0[1m]",
      `${latest}@20260101`,
    ])("lists it once under its version, for Auto and the alias (%s)", (resolvedModel) => {
      const rows = [row("opus[1m]", resolvedModel), row("opus", resolvedModel)];
      const models = listed(rows);
      assert.deepStrictEqual(
        models
          .filter(({ slug, aliases }) => slug.includes("opus-9") || aliases?.includes("opus"))
          .map(({ slug, name, aliases }) => [slug, name, aliases]),
        [[latest, "Claude Opus 9.10", ["opus"]]],
      );
      assert.strictEqual(auto(rows), latest);
      assert.strictEqual(sent("opus", rows), "opus");
      assert.strictEqual(sent(latest, rows), "opus");
      assert.strictEqual(
        sent(current, rows),
        resolveClaudeCatalogApiModelId(bundled, { instanceId, model: current }),
      );
    });

    it("launches by the only alias form reported", () => {
      assert.strictEqual(sent(latest, [row("opus[1m]", us)]), "opus[1m]");
    });

    it.each(["opus", "opus[1m]"])(
      "ignores a conflicting alias instead of launching either release through %s",
      (alias) => {
        const named = row(alias, us);
        for (const target of [
          "claude-sonnet-9-10",
          "claude-opus-9-9",
          `${us}-extra`,
          `us.anthropic.${current}`,
        ]) {
          const other = row(alias, target);
          for (const rows of [
            [named, other],
            [other, named],
          ]) {
            assert.strictEqual(auto(rows), current);
            assert.strictEqual(sent(current, rows), sent(current, []));
            assert.isNull(resolveSelectableModel(CLAUDE, latest, listed(rows)));
          }
        }
      },
    );

    it.each(["opus", "opus[1m]"])(
      "uses the resolving row for repeated %s and keeps its options",
      (alias) => {
        const { resolvedModel: _, ...unresolved } = row(alias);
        for (const supportsEffort of [true, false]) {
          const named = { ...row(alias, us), supportsEffort };
          const missing = { ...unresolved, supportsEffort: !supportsEffort };
          for (const rows of [
            [named, missing],
            [missing, named],
          ]) {
            const release = listed(rows).find(({ slug }) => slug === latest);
            assert.deepStrictEqual(
              release?.capabilities?.optionDescriptors?.map(({ id }) => id),
              supportsEffort ? ["effort"] : [],
            );
            assert.strictEqual(sent(latest, rows), alias);
            // Auto requires native xhigh, even when the release is available to pick by hand.
            assert.strictEqual(auto(rows), supportsEffort ? latest : current);
          }
        }
      },
    );

    it("accepts repeated reports of the same release under different backend names", () => {
      for (const rows of [
        [row("opus", us), row(" opus ", latest)],
        [row(" opus ", latest), row("opus", us)],
      ]) {
        assert.strictEqual(auto(rows), latest);
        assert.strictEqual(sent(latest, rows), "opus");
      }
    });

    it("keeps an unresolved plain alias ahead of the long context alias", () => {
      const { resolvedModel: _, ...plain } = row("opus");
      const long = row("opus[1m]", us);
      for (const rows of [
        [plain, long],
        [long, plain],
      ]) {
        assert.strictEqual(auto(rows), current);
      }
    });

    it.each(["opus", "opus[1m]"])(
      "rejects a conflicting backend route for an existing release through %s",
      (alias) => {
        const named = row(alias, `us.anthropic.${current}`);
        const other = row(` ${alias} `, "claude-sonnet-9-10");
        for (const rows of [
          [named, other],
          [other, named],
        ]) {
          assert.strictEqual(sent(current, rows), sent(current, []));
        }
      },
    );

    it.each([
      ["claude-opus-9-9", "claude-opus-9-9"],
      [us, us],
      [latest, `${latest}[1m]`],
    ])("a suppressed row resolving to %s cannot hide the direct choice %s", (resolved, choice) => {
      const own = row(latest, resolved);
      const direct = row(choice);
      for (const pair of [
        [own, direct],
        [direct, own],
      ]) {
        const rows = [row("opus", us), ...pair];
        assert.strictEqual(resolveSelectableModel(CLAUDE, choice, listed(rows)), choice);
        assert.strictEqual(sent(choice, rows), choice);
      }
    });

    it("keeps every id Claude Code reports directly a choice of its own", () => {
      const direct = [us, eu, `${latest}[1m]`, "claude-opus-9-9"].map((id) => row(id));
      for (const rows of [
        [row("opus", us), ...direct],
        [...direct, row("opus", eu)],
      ]) {
        for (const { value } of direct) assert.strictEqual(sent(value, rows), value);
        assert.strictEqual(sent("opus", rows), "opus");
        assert.strictEqual(auto(rows), latest);
      }
    });

    it("keeps the launch id and options of a release Claude Code also reports by its own id", () => {
      const alias = { ...row("opus[1m]", `${latest}[1m]`), supportsEffort: false };
      const direct = row(latest);
      for (const rows of [
        [alias, direct],
        [direct, alias],
      ]) {
        const releases = listed(rows).filter(({ slug }) => slug === latest);
        assert.deepStrictEqual(
          releases.map(({ aliases, capabilities }) => [
            aliases,
            capabilities?.optionDescriptors?.map(({ id }) => id),
          ]),
          [[["opus"], ["effort"]]],
        );
        assert.strictEqual(auto(rows), latest);
        assert.strictEqual(sent(latest, rows), latest);
      }
    });

    it("takes the options of the own-id row that names its model when the id is reported twice", () => {
      const named = { ...row(latest, us), supportsEffort: false };
      const { resolvedModel: _, ...unresolved } = row(latest, us);
      for (const repeated of [
        [named, unresolved],
        [unresolved, named],
      ]) {
        const rows = [row("opus", us), ...repeated];
        assert.strictEqual(sent(latest, rows), latest);
        const releases = listed(rows).filter(({ slug }) => slug === latest);
        assert.lengthOf(releases, 1);
        assert.isEmpty(releases[0]?.capabilities?.optionDescriptors ?? []);
      }
    });

    it.each(["claude-sonnet-5-5", current, "claude-opus-9-9", `${us}-extra`])(
      "launches by the alias when the release's own id is reported to run another model (%s)",
      (elsewhere) => {
        const alias = row("opus", us);
        const redirected = { ...row(latest, elsewhere), supportsEffort: false };
        const { resolvedModel: _, ...unresolved } = row(latest, us);
        for (const rows of [
          [alias, redirected],
          [redirected, alias],
          ...[unresolved, row(latest, us)].flatMap((repeated) => [
            [alias, redirected, repeated],
            [repeated, redirected, alias],
          ]),
        ]) {
          assert.strictEqual(auto(rows), latest);
          assert.strictEqual(sent(latest, rows), "opus");
          const release = listed(rows).find(({ slug }) => slug === latest);
          assert.lengthOf(release?.capabilities?.optionDescriptors ?? [], 1);
        }
      },
    );

    const withFamily = (family: string) => {
      const data = manifest();
      const provider = data.providers!.claudeAgent!;
      const slug = `claude-${family}-8`;
      return catalogFromManifest({
        ...data,
        providers: {
          claudeAgent: {
            ...provider,
            models: [
              {
                ...provider.models[0]!,
                slug,
                aliases: [family.toUpperCase(), `${slug}-0`],
              },
            ],
          },
        },
      });
    };

    it("moves a manifest alias regardless of its case", () => {
      const catalog = withFamily("opus");
      assert.strictEqual(resolveClaudeModelSlug(catalog, "opus"), "claude-opus-8");
      const routed = withClaudeCodeModelRoutes(catalog, [row("opus", us)]);
      assert.strictEqual(resolveClaudeModelSlug(routed, "OPUS"), latest);
      assert.strictEqual(resolveClaudeModelSlug(routed, "claude-opus-8-0"), "claude-opus-8");
    });

    it.each(["opus", "sonnet"])(
      "adds no release for a manifest alias the user also added as a custom model (%s)",
      (family) => {
        const catalog = withFamily(family);
        const known = resolveClaudeCatalogModel(catalog, family)!.model;
        const slug = `${known.slug}-0`;
        assert.strictEqual(resolveClaudeModelSlug(catalog, slug), known.slug);
        const rows = [row(`${family}[1m]`, `${slug}[1m]`)];
        const tuned = { slug, name: "Mine", capabilities: known.capabilities! };
        for (const custom of [[slug], [tuned]]) {
          const scoped = scopeClaudeModelCatalog(catalog, custom);
          assert.strictEqual(withClaudeCodeModelRoutes(catalog, rows, custom), catalog);
          assert.strictEqual(withClaudeCodeModelRoutes(scoped, rows, custom), scoped);
        }
      },
    );

    it("follows plain opus when opus[1m] runs another version, in either order", () => {
      const known = `us.anthropic.${current}`;
      const long = row("opus[1m]", known);
      const plain = row("opus", us);
      for (const rows of [
        [long, plain, row(known)],
        [plain, long, row(known)],
      ]) {
        assert.strictEqual(auto(rows), latest);
        assert.strictEqual(sent("opus", rows), "opus");
        assert.strictEqual(sent(current, rows), known);
      }
      assert.strictEqual(auto([row("opus[1m]", us), row("opus", current)]), current);
    });

    it("lists it as built in when the user added it by hand, with the options they gave it", () => {
      const rows = [row("opus", us)];
      const effort = {
        id: "effort",
        label: "Mine",
        type: "select" as const,
        options: [{ id: "xhigh", label: "Mine" }],
      };
      const tuned = { slug: latest, name: "Mine", capabilities: { optionDescriptors: [effort] } };
      for (const custom of [[latest], [tuned]]) {
        assert.strictEqual(auto(rows, custom), latest);
        assert.strictEqual(sent(latest, rows, custom), "opus");
      }
      const release = listed(rows, [tuned]).find(({ slug }) => slug === latest);
      assert.deepStrictEqual(release?.capabilities?.optionDescriptors, [effort]);
    });

    it("takes the options of the custom model with exactly its slug, in either order", () => {
      const tuned = (slug: string, option: string) => ({
        slug,
        name: slug,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select" as const,
              options: [{ id: option, label: option }],
            },
          ],
        },
      });
      const own = tuned(latest, "high");
      const other = tuned(latest.toUpperCase(), "xhigh");
      for (const custom of [
        [own, other],
        [other, own],
      ]) {
        const release = listed([row("opus", us)], custom).find(({ slug }) => slug === latest);
        assert.deepStrictEqual(release?.capabilities, own.capabilities);
      }
    });

    it.each([
      [[row("opus", "claude-sonnet-9-10")], []],
      [[row("opus", "claude-opus-9-10-extra")], []],
      [[row("opus", `${latest}@`)], []],
      [[row("opus", `${latest}@junk`)], []],
      [[row("opus", `${latest}[invalid]`)], []],
      [[row("opus", `${latest}-1234`)], []],
      [[row("opus", `-.anthropic.${latest}`)], []],
      [[row("opus", `us-.anthropic.${latest}`)], []],
      [[row("opus", `${latest}-20260101@20260202`)], []],
      [[row("opus", `${us}@20260101`)], []],
      [[row("opus[invalid]", latest)], []],
      [[row("opus", latest)], ["opus"]],
      [[row("opus", current)], []],
      [[row("opus", `${current}-20260101`)], []],
      [[row(us)], []],
    ])("adds no release for a mismatched, malformed, custom or known one (%#)", (rows, custom) => {
      assert.strictEqual(withClaudeCodeModelRoutes(bundled, rows, custom), bundled);
    });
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
