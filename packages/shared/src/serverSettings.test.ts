// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";

import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { AutoCapabilityTier, ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { resolveServerBackgroundActivitySettings } from "./backgroundActivitySettings.ts";
import { createModelSelection } from "./model.ts";
import { resolveProjectScripts } from "./projectScripts.ts";
import {
  applyServerSettingsPatch,
  autoModePick,
  autoModeTarget,
  isAutoModePickSelected,
  fallbackTextGenerationModelSelection,
  firstByRank,
  modelPreferencesMigrationPatch,
  resolveModelPreferences,
  isModelSelectionProviderEnabled,
  parsePersistedServerObservabilitySettings,
  quotaAwareAutoModelTier,
  quotaAwareAutoModelVersion,
  quotaAwareAutoProfiles,
  quotaAwareAutoTierDistance,
  resolveInheritedDefaultModelSelection,
  resolveQuotaAwareAutoProfiles,
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
  supportsAccountFailover,
  resolveSpeechPostProcessingModelSelection,
} from "./serverSettings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

const FOLDED_SERVER_SETTINGS = { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: true };

describe("fallbackTextGenerationModelSelection", () => {
  it("uses Big Pickle when only OpenCode is enabled", () => {
    expect(
      fallbackTextGenerationModelSelection({}, (instanceId) => instanceId === "opencode"),
    ).toEqual({ instanceId: "opencode", model: "opencode/big-pickle" });
    const threadDefault = {
      instanceId: ProviderInstanceId.make("opencode"),
      model: "opencode-go/glm-5.3",
    };
    const providerInstances = {
      [threadDefault.instanceId]: {
        driver: ProviderDriverKind.make("opencode"),
        config: { customModels: [threadDefault.model] },
      },
    };
    // An exhausted Go quota leaves the custom model unusable but Big Pickle still works.
    expect(
      fallbackTextGenerationModelSelection(
        providerInstances,
        (instanceId, _driver, model) =>
          instanceId === "opencode" && !model.startsWith("opencode-go/"),
        { defaultModelSelection: threadDefault },
      ),
    ).toEqual({ instanceId: "opencode", model: "opencode/big-pickle" });
  });

  it("replaces and clears the fallback without carrying model options", () => {
    const fallbackModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "new" };
    const settings = applyServerSettingsPatch(
      {
        ...DEFAULT_SERVER_SETTINGS,
        fallbackModelSelection: {
          ...fallbackModelSelection,
          model: "old",
          options: [{ id: "effort", value: "high" }],
        },
      },
      { fallbackModelSelection },
    );
    expect(settings.fallbackModelSelection).toEqual(fallbackModelSelection);
    expect(
      applyServerSettingsPatch(settings, { fallbackModelSelection: null }).fallbackModelSelection,
    ).toBeNull();
  });

  it("replaces and clears one delegated task role without touching the others", () => {
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };
    const settings = applyServerSettingsPatch(
      {
        ...DEFAULT_SERVER_SETTINGS,
        delegatedTaskModelSelections: {
          implementation: { ...codex, options: [{ id: "effort", value: "high" }] },
          review: claude,
        },
      },
      { delegatedTaskModelSelections: { implementation: { ...codex, quotaAwareAuto: true } } },
    );
    expect(settings.delegatedTaskModelSelections).toEqual({
      implementation: { ...codex, quotaAwareAuto: true },
      review: claude,
    });
    expect(
      applyServerSettingsPatch(settings, { delegatedTaskModelSelections: { review: null } })
        .delegatedTaskModelSelections,
    ).toEqual({ implementation: { ...codex, quotaAwareAuto: true } });
  });
  it("falls back to a configured non-default instance", () => {
    const configured = ProviderInstanceId.make("codex_work");
    const providerInstances = {
      [configured]: { driver: ProviderDriverKind.make("codex"), config: {} },
    };
    const fallback = fallbackTextGenerationModelSelection(
      providerInstances,
      (instanceId) => instanceId === configured,
    );
    expect(fallback?.instanceId).toBe(configured);
  });

  it("never falls back to a pay-per-use configured instance", () => {
    const paid = ProviderInstanceId.make("claude_api");
    const plan = ProviderInstanceId.make("claude_plan");
    const providerInstances = {
      [paid]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { billingKind: "payPerUse" },
      },
      [plan]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { billingKind: "plan" },
      },
    };
    expect(
      fallbackTextGenerationModelSelection(providerInstances, (instanceId) => instanceId === paid),
    ).toBeNull();
    expect(
      fallbackTextGenerationModelSelection(
        providerInstances,
        (instanceId) => instanceId === paid || instanceId === plan,
      )?.instanceId,
    ).toBe(plan);
  });
});

describe("resolveInheritedDefaultModelSelection", () => {
  const mac = EnvironmentId.make("mac");
  const pc = EnvironmentId.make("pc");
  const cpc = EnvironmentId.make("cpc");
  const opus: ModelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "xhigh" }],
  };
  const sonnet: ModelSelection = { instanceId: opus.instanceId, model: "claude-sonnet-5-5" };
  const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
  const provider = (
    instanceId: string,
    overrides: Partial<ServerProvider> = {},
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-01T00:00:00.000Z",
    models: [model(opus.model), model(sonnet.model)],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
  const machine = (
    defaultModelSelection: ModelSelection | null,
    providers: ReadonlyArray<ServerProvider>,
  ) => ({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection,
      providerInstances: Object.fromEntries(
        providers.map((entry) => [entry.instanceId, { driver: entry.driver, config: {} }]),
      ),
    },
    providers,
  });
  const resolve = (
    configs: ReadonlyArray<readonly [EnvironmentId, ReturnType<typeof machine>]>,
    preferredEnvironmentId: EnvironmentId | null = null,
  ) =>
    resolveInheritedDefaultModelSelection({
      configs: new Map(configs),
      environmentId: pc,
      projectId: null,
      preferredEnvironmentId,
    });

  it.each([
    ["the same instance", [provider("claudeAgent")], opus],
    [
      "another account of that provider",
      [provider("claude_work")],
      { ...opus, instanceId: ProviderInstanceId.make("claude_work") },
    ],
    ["no instance offering the model", [provider("claudeAgent", { models: [] })], null],
    [
      "a signed-out instance",
      [provider("claudeAgent", { auth: { status: "unauthenticated" } })],
      null,
    ],
  ] as const)("follows another machine's default onto %s", (_name, providers, expected) => {
    expect(
      resolve([
        [mac, machine(opus, [provider("claudeAgent")])],
        [pc, machine(null, providers)],
      ]),
    ).toEqual(expected);
  });

  it("lets the preferred machine win when machines disagree", () => {
    const configs = [
      [cpc, machine(sonnet, [provider("claudeAgent")])],
      [mac, machine(opus, [provider("claudeAgent")])],
      [pc, machine(null, [provider("claudeAgent")])],
    ] as const;
    expect(resolve(configs, mac)?.model).toBe(opus.model);
    expect(resolve(configs)?.model).toBe(sonnet.model);
  });

  it("inherits fresh Auto across machines with different providers", () => {
    const auto = { ...opus, quotaAwareAuto: true };
    const destination = machine(null, [
      provider("custom", { driver: ProviderDriverKind.make("custom"), models: [model("local")] }),
    ]);
    const source = machine(auto, []);
    const capable = { ...destination, environment: { capabilities: { quotaAwareAuto: true } } };
    expect(
      resolve([
        [mac, source],
        [pc, capable],
      ]),
    ).toEqual(auto);
    expect(
      resolve([
        [mac, source],
        [pc, destination],
      ]),
    ).toBeNull();
  });

  it("never inherits another machine's plan default onto a pay-per-use account", () => {
    const paid = provider("claude_api", { billingKind: "payPerUse" });
    const plan = provider("claude_plan");
    expect(
      resolve([
        [mac, machine(opus, [provider("claudeAgent")])],
        [pc, machine(null, [paid])],
      ]),
    ).toBeNull();
    expect(
      resolve([
        [mac, machine(opus, [provider("claudeAgent")])],
        [pc, machine(null, [paid, plan])],
      ]),
    ).toEqual({ ...opus, instanceId: plan.instanceId });
    const explicitPaid = { instanceId: paid.instanceId, model: opus.model };
    expect(
      resolve([
        [mac, machine(explicitPaid, [paid])],
        [pc, machine(null, [paid])],
      ]),
    ).toEqual(explicitPaid);
  });
});

describe("serverSettings helpers", () => {
  it("translates a shipped client's idle compaction switch into a mode", () => {
    const off = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { idleCompaction: "off" });
    expect([off.idleCompaction, off.compactIdleThreads]).toEqual(["off", false]);
    // Turning the old switch off keeps "Never" instead of reverting to the default.
    const stillOff = applyServerSettingsPatch(off, { compactIdleThreads: false });
    expect(stillOff.idleCompaction).toBe("off");
    const on = applyServerSettingsPatch(off, { compactIdleThreads: true });
    expect([on.idleCompaction, on.compactIdleThreads]).toEqual(["beforeCacheExpires", true]);
  });

  it("changes a cleanup rule without replacing the machine's other rules", () => {
    const enabled = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: { worktreeAfterDays: 8, worktreeOnMerge: true, logsAfterDays: 30 },
    });
    expect(
      applyServerSettingsPatch(enabled, {
        storageCleanup: { worktreeAfterDays: null },
      }).storageCleanup,
    ).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: true,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: 30,
      toolOutputAfterDays: 7,
    });
  });
  it("replaces a source control host's patched field so a cleared account pin does not survive", () => {
    const pinned = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sourceControlHosts: {
        github: { hosts: { "github.com": { account: "work", enabled: true } }, tokens: {} },
      },
    });
    const unpinned = applyServerSettingsPatch(pinned, {
      sourceControlHosts: { github: { hosts: { "github.com": { enabled: false } } } },
    });
    expect(unpinned.sourceControlHosts.github).toEqual({
      hosts: { "github.com": { enabled: false } },
      tokens: {},
    });
  });

  it("keeps a source control host's saved tokens when a patch sets another host's token", () => {
    const reference = { provider: "vault", reference: "github/token" };
    const saved = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sourceControlHosts: { github: { tokens: { "github.com": reference } } },
    });
    const patched = applyServerSettingsPatch(saved, {
      sourceControlHosts: { github: { tokens: { "ghe.example": "x" } } },
    });
    expect(patched.sourceControlHosts.github?.tokens).toEqual({
      "github.com": reference,
      "ghe.example": "x",
    });
    const recased = applyServerSettingsPatch(saved, {
      sourceControlHosts: { github: { tokens: { " GitHub.com ": "ghp_new" } } },
    });
    expect(recased.sourceControlHosts.github?.tokens).toEqual({ "github.com": "ghp_new" });
  });

  it("inherits actions, preserves existing actions, and supports empty overrides and reset", () => {
    const project = { id: ProjectId.make("project-actions"), scripts: [] };
    const action = {
      id: "check",
      name: "Check",
      command: "npm test",
      icon: "play" as const,
      runOnWorktreeCreate: false,
    };
    const existing = { ...project, scripts: [{ ...action, command: "npm run lint" }] };
    const unfolded = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultProjectScripts: [action],
    });
    expect(resolveProjectScripts(unfolded, existing)).toEqual(existing.scripts);
    const defaults = applyServerSettingsPatch(FOLDED_SERVER_SETTINGS, {
      defaultProjectScripts: [action],
    });
    expect(resolveProjectScripts(defaults, project)).toEqual([action]);
    expect(resolveProjectScripts(defaults, existing)).toEqual([action]);
    const disabled = applyServerSettingsPatch(defaults, {
      projectScriptOverrides: { [project.id]: [] },
    });
    expect(resolveProjectScripts(disabled, project)).toEqual([]);
    const changedDefault = applyServerSettingsPatch(disabled, {
      defaultProjectScripts: [{ ...action, command: "npm run build" }],
    });
    expect(resolveProjectScripts(changedDefault, project)).toEqual([]);
    const reset = applyServerSettingsPatch(changedDefault, {
      projectScriptOverrides: { [project.id]: null },
    });
    expect(resolveProjectScripts(reset, existing)).toEqual(changedDefault.defaultProjectScripts);
    expect(
      resolveProjectScripts(
        applyServerSettingsPatch(reset, { defaultProjectScripts: [] }),
        existing,
      ),
    ).toEqual([]);
  });

  it("preserves other projects' actions when overriding, clearing, or resetting one project", () => {
    const firstProject = { id: ProjectId.make("first-project"), scripts: [] };
    const secondProject = { id: ProjectId.make("second-project"), scripts: [] };
    const defaultAction = {
      id: "check",
      name: "Check",
      command: "npm test",
      icon: "play" as const,
      runOnWorktreeCreate: false,
    };
    const firstAction = { ...defaultAction, command: "npm run lint" };
    const secondAction = { ...defaultAction, command: "npm run build" };
    const firstUpdate = applyServerSettingsPatch(FOLDED_SERVER_SETTINGS, {
      defaultProjectScripts: [defaultAction],
      projectScriptOverrides: { [firstProject.id]: [firstAction] },
    });
    const secondUpdate = applyServerSettingsPatch(firstUpdate, {
      projectScriptOverrides: { [secondProject.id]: [secondAction] },
    });
    expect(resolveProjectScripts(secondUpdate, firstProject)).toEqual([firstAction]);
    expect(resolveProjectScripts(secondUpdate, secondProject)).toEqual([secondAction]);

    const cleared = applyServerSettingsPatch(secondUpdate, {
      projectScriptOverrides: { [firstProject.id]: [] },
    });
    expect(resolveProjectScripts(cleared, firstProject)).toEqual([]);
    expect(resolveProjectScripts(cleared, secondProject)).toEqual([secondAction]);

    const reset = applyServerSettingsPatch(cleared, {
      projectScriptOverrides: { [firstProject.id]: null },
    });
    expect(resolveProjectScripts(reset, { ...firstProject, scripts: [firstAction] })).toEqual([
      defaultAction,
    ]);
    expect(resolveProjectScripts(reset, secondProject)).toEqual([secondAction]);
    expect(resolveProjectScripts(secondUpdate, firstProject)).toEqual([firstAction]);
  });

  it("preserves other projects' boolean overrides across separate updates and resets", () => {
    const firstProjectId = ProjectId.make("first-project");
    const secondProjectId = ProjectId.make("second-project");
    const firstUpdate = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultAutoPull: true,
      projectAutoPullOverrides: { [firstProjectId]: false },
      projectAgentBrowserAccessOverrides: { [firstProjectId]: false },
    });
    const secondUpdate = applyServerSettingsPatch(firstUpdate, {
      projectAutoPullOverrides: { [secondProjectId]: false },
      projectAgentBrowserAccessOverrides: { [secondProjectId]: false },
    });
    expect(secondUpdate.projectAutoPullOverrides).toEqual({
      [firstProjectId]: false,
      [secondProjectId]: false,
    });
    expect(secondUpdate.projectAgentBrowserAccessOverrides).toEqual({
      [firstProjectId]: false,
      [secondProjectId]: false,
    });

    const reset = applyServerSettingsPatch(secondUpdate, {
      projectAutoPullOverrides: { [firstProjectId]: null },
      projectAgentBrowserAccessOverrides: { [firstProjectId]: null },
    });
    expect(reset.projectAutoPullOverrides[firstProjectId]).toBeUndefined();
    expect(reset.projectAgentBrowserAccessOverrides[firstProjectId]).toBeUndefined();
    expect(reset.projectAutoPullOverrides[secondProjectId]).toBe(false);
    expect(reset.projectAgentBrowserAccessOverrides[secondProjectId]).toBe(false);
    expect(secondUpdate.projectAutoPullOverrides[firstProjectId]).toBe(false);
    expect(secondUpdate.projectAgentBrowserAccessOverrides[firstProjectId]).toBe(false);
  });

  it("parses lenient persisted settings JSON and trims observability URLs", () => {
    expect(
      parsePersistedServerObservabilitySettings(
        JSON.stringify({
          observability: {
            otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
            otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
            otlpLogsUrl: "  http://localhost:4318/v1/logs  ",
          },
        }),
      ),
    ).toEqual({
      otlpTracesUrl: "http://localhost:4318/v1/traces",
      otlpMetricsUrl: "http://localhost:4318/v1/metrics",
      otlpLogsUrl: "http://localhost:4318/v1/logs",
    });
    // The server still loads a file holding the retired token streaming mode.
    expect(
      parsePersistedServerObservabilitySettings(
        JSON.stringify({
          responseStreamingMode: "token",
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      ).otlpTracesUrl,
    ).toBe("http://localhost:4318/v1/traces");
  });

  it("falls back cleanly when persisted settings are invalid", () => {
    expect(parsePersistedServerObservabilitySettings("{")).toEqual({
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
    });
  });

  it("still deep merges text generation selection when only options are provided", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
      ],
    });
  });

  it("keeps fresh Auto through a text generation option edit and releases it for a manual pick", () => {
    const pin = createModelSelection(ProviderInstanceId.make("custom"), "local-model");
    const auto = { ...pin, quotaAwareAuto: true };
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      textGenerationModelSelection: auto,
    });
    expect(settings.textGenerationModelSelection).toEqual(auto);
    expect(
      applyServerSettingsPatch(settings, { textGenerationModelSelection: { options: [] } })
        .textGenerationModelSelection,
    ).toEqual(auto);
    expect(
      applyServerSettingsPatch(settings, { textGenerationModelSelection: pin })
        .textGenerationModelSelection,
    ).toEqual(pin);
    const writers = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWriterModelSelection: auto,
      reviewGuideModelSelection: auto,
    };
    expect(resolveSourceControlWriterModelSelection(writers, [], null)).toEqual(auto);
    expect(resolveReviewGuideModelSelection(writers, [], null)).toEqual(auto);
    const manual = applyServerSettingsPatch(
      { ...settings, scheduledTaskModelSelection: auto },
      {
        scheduledTaskModelSelection: pin,
      },
    );
    expect(manual.scheduledTaskModelSelection).toEqual(pin);
  });

  it("replaces text generation selection across providers without leaking stale options", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
    });
  });

  it("falls back from a disabled source control writer provider without clearing its selection", () => {
    const instanceId = ProviderInstanceId.make("codex_writer");
    const sourceControlWriterModelSelection = createModelSelection(instanceId, "gpt-5.4-mini");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          config: {},
        },
      },
      sourceControlWriterModelSelection,
    };

    expect(isModelSelectionProviderEnabled(settings, sourceControlWriterModelSelection)).toBe(
      false,
    );
    expect(resolveSourceControlWriterModelSelection(settings, undefined, null)).toBe(
      settings.textGenerationModelSelection,
    );
    expect(settings.sourceControlWriterModelSelection).toBe(sourceControlWriterModelSelection);
  });

  it("falls back from a removed instance whose id matches an inherited object key", () => {
    for (const id of ["constructor", "toString", "valueOf"]) {
      const speechPostProcessingModelSelection = createModelSelection(
        ProviderInstanceId.make(id),
        "gpt-5.4-mini",
      );
      const settings = { ...DEFAULT_SERVER_SETTINGS, speechPostProcessingModelSelection };

      expect(isModelSelectionProviderEnabled(settings, speechPostProcessingModelSelection)).toBe(
        false,
      );
      expect(resolveSpeechPostProcessingModelSelection(settings)).toBe(
        settings.textGenerationModelSelection,
      );
    }
  });

  it("falls back from a writer provider that cannot generate application text", () => {
    const instanceId = ProviderInstanceId.make("acp_writer");
    const sourceControlWriterModelSelection = createModelSelection(instanceId, "default");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: {},
        },
      },
      sourceControlWriterModelSelection,
    };
    const incapableProvider = {
      instanceId,
      driver: ProviderDriverKind.make("acpRegistry"),
      supportsTextGeneration: false,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-07-27T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    } satisfies ServerProvider;

    expect(resolveSourceControlWriterModelSelection(settings, [incapableProvider], null)).toBe(
      settings.textGenerationModelSelection,
    );
    expect(settings.sourceControlWriterModelSelection).toBe(sourceControlWriterModelSelection);
  });

  it("routes every text task but review guides to a text generator, until it is turned off", () => {
    const generatorId = ProviderInstanceId.make("openrouter");
    const selection = createModelSelection(generatorId, "openai/gpt-5-mini");
    const settings = (enabled: boolean) => ({
      ...DEFAULT_SERVER_SETTINGS,
      textGenerators: {
        [generatorId]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "",
          enabled,
        },
      },
      sourceControlWriterModelSelection: selection,
      reviewGuideModelSelection: selection,
      speechPostProcessingModelSelection: selection,
    });
    // A text generator has no provider snapshot; an empty list must not read as unusable.
    const on = settings(true);
    expect(resolveSourceControlWriterModelSelection(on, [], null)).toBe(selection);
    expect(resolveSpeechPostProcessingModelSelection(on, [])).toBe(selection);
    expect(resolveReviewGuideModelSelection(on, [], null)).toBe(selection);
    expect(
      resolveReviewGuideModelSelection(
        { ...on, sourceControlWriterModelSelection: null },
        [],
        null,
      ),
    ).toBe(on.textGenerationModelSelection);

    const off = settings(false);
    expect(resolveSourceControlWriterModelSelection(off, [], null)).toBe(
      off.textGenerationModelSelection,
    );
    expect(resolveSpeechPostProcessingModelSelection(off, [])).toBe(
      off.textGenerationModelSelection,
    );
  });

  it("falls back from a writer provider a project turned off, keeping it for other projects", () => {
    const instanceId = ProviderInstanceId.make("codex_writer");
    const projectId = ProjectId.make("project-a");
    const sourceControlWriterModelSelection = createModelSelection(instanceId, "gpt-5.4-mini");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
      sourceControlWriterModelSelection,
    };
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-07-27T00:00:00.000Z",
      availability: "available",
      models: [],
      slashCommands: [],
      skills: [],
    } satisfies ServerProvider;

    expect(resolveSourceControlWriterModelSelection(settings, [provider], projectId)).toBe(
      settings.textGenerationModelSelection,
    );
    expect(resolveSourceControlWriterModelSelection(settings, [provider], null)).toBe(
      sourceControlWriterModelSelection,
    );
  });

  it("keeps a writer on an instance the project turned on while the machine has it off", () => {
    const instanceId = ProviderInstanceId.make("codex_writer");
    const projectId = ProjectId.make("project-a");
    const sourceControlWriterModelSelection = createModelSelection(instanceId, "gpt-5.4-mini");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false, config: {} },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
      sourceControlWriterModelSelection,
    };
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-07-27T00:00:00.000Z",
      availability: "available",
      models: [],
      slashCommands: [],
      skills: [],
    } satisfies ServerProvider;

    expect(resolveSourceControlWriterModelSelection(settings, [provider], projectId)).toBe(
      sourceControlWriterModelSelection,
    );
    expect(resolveSourceControlWriterModelSelection(settings, [provider], null)).toBe(
      settings.textGenerationModelSelection,
    );
  });

  it("replaces providerInstances maps so omitted instance fields are cleared", () => {
    const codexId = ProviderInstanceId.make("codex");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex Work",
          accentColor: "#7c3aed",
          enabled: true,
          config: { homePath: "~/.codex" },
        },
      },
    };

    expect(
      applyServerSettingsPatch(current, {
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      }).providerInstances[codexId],
    ).toEqual({
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex Work",
      enabled: true,
      config: { homePath: "~/.codex" },
    });
  });

  it("keeps a project's providerInstances override when a patch entry omits the key", () => {
    const instanceId = ProviderInstanceId.make("codex_work");
    const projectId = ProjectId.make("project-a");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: false } },
        },
      },
    };

    const patched = applyServerSettingsPatch(current, {
      projectSettingsOverrides: {
        [projectId]: { newWorktreesStartFromOrigin: false },
      },
    });

    expect(patched.projectSettingsOverrides[projectId]).toEqual({
      newWorktreesStartFromOrigin: false,
      providerInstances: { [instanceId]: { enabled: false } },
    });
  });

  // regression: #18334 a newer client must still see this server drop a key it does not know
  it("drops an override key this server does not know from a patch and keeps one it stored", () => {
    const projectId = ProjectId.make("project-a");
    const current = decodeServerSettings({
      projectSettingsFolded: true,
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: 3 },
      },
    });
    const patch = decodeServerSettingsPatch({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: false, addedByNewerServer: 4, addedByNewerClient: "x" },
      },
    });

    const updated = applyServerSettingsPatch(current, patch);
    expect(updated.projectSettingsOverrides[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: 3,
    });
    const reset = applyServerSettingsPatch(updated, {
      projectSettingsOverrides: { [projectId]: {} },
    });
    expect(reset.projectSettingsOverrides[projectId]).toEqual({ addedByNewerServer: 3 });
    expect(
      applyServerSettingsPatch(reset, {
        projectSettingsOverrides: { [projectId]: null },
      }).projectSettingsOverrides[projectId],
    ).toBeUndefined();
  });

  it("clears a project's providerInstances override when a patch entry sends an empty map", () => {
    const instanceId = ProviderInstanceId.make("codex_work");
    const projectId = ProjectId.make("project-a");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: false } },
        },
      },
    };

    const patched = applyServerSettingsPatch(current, {
      projectSettingsOverrides: {
        [projectId]: { newWorktreesStartFromOrigin: true, providerInstances: {} },
      },
    });

    expect(patched.projectSettingsOverrides[projectId]).toEqual({
      newWorktreesStartFromOrigin: true,
      providerInstances: {},
    });
  });

  it("upserts and removes usageLimitSources per entry so concurrent edits cannot clobber", () => {
    const hubA = UsageLimitSourceId.make("cliproxy-a");
    const hubB = UsageLimitSourceId.make("cliproxy-b");
    const source = (url: string) => ({
      kind: "cliproxy" as const,
      url,
      managementKey: "secret",
      enabled: true,
    });
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: { [hubA]: source("http://a:8318") },
    };

    const added = applyServerSettingsPatch(current, {
      usageLimitSources: { [hubB]: source("http://b:8318") },
    });
    expect(Object.keys(added.usageLimitSources)).toEqual([hubA, hubB]);

    const removed = applyServerSettingsPatch(added, { usageLimitSources: { [hubA]: null } });
    expect(Object.keys(removed.usageLimitSources)).toEqual([hubB]);
  });

  it("upserts and removes secretProviders per entry so concurrent edits cannot clobber", () => {
    const personal = SecretProviderId.make("personal");
    const work = SecretProviderId.make("work");
    const onePassword = (label: string, account: string) => ({
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account },
    });
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      secretProviders: { [personal]: onePassword("Personal", "my.1password.com") },
    };

    const added = applyServerSettingsPatch(current, {
      secretProviders: { [work]: onePassword("Work", "team.1password.com") },
    });
    expect(Object.keys(added.secretProviders)).toEqual([personal, work]);

    const removed = applyServerSettingsPatch(added, { secretProviders: { [personal]: null } });
    expect(Object.keys(removed.secretProviders)).toEqual([work]);
  });

  it("replaces and removes individual usage prices without clobbering other models", () => {
    const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };
    const current = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      usagePriceOverrides: { "example-model": { ...prices, cacheReadCostPerMillionTokens: 0.5 } },
    });
    const added = applyServerSettingsPatch(current, {
      usagePriceOverrides: { "other-model": prices },
    });
    const replaced = applyServerSettingsPatch(added, {
      usagePriceOverrides: { "example-model": prices },
    });
    expect(replaced.usagePriceOverrides).toEqual({
      "example-model": prices,
      "other-model": prices,
    });
    const removed = applyServerSettingsPatch(replaced, {
      usagePriceOverrides: { "example-model": null },
    });
    expect(removed.usagePriceOverrides).toEqual({ "other-model": prices });
    expect(current.usagePriceOverrides["example-model"]?.cacheReadCostPerMillionTokens).toBe(0.5);
  });

  it("stores background activity profiles as a versioned object and syncs legacy aliases", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "battery-saver",
        overrides: {},
      },
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "battery-saver",
      overrides: {},
    });
    expect(next.backgroundActivityProfile).toBe("battery-saver");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(0);
    expect(Duration.toMillis(next.providerHealthRefreshInterval)).toBe(
      Duration.toMillis(Duration.minutes(15)),
    );
  });

  it("turns legacy interval patches into custom background activity overrides", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      automaticGitFetchInterval: Duration.seconds(15),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "balanced",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(15),
      },
    });
    expect(resolveServerBackgroundActivitySettings(next).profile).toBe("balanced");
    expect(
      Duration.toMillis(resolveServerBackgroundActivitySettings(next).automaticGitFetchInterval),
    ).toBe(15_000);
  });

  it("preserves legacy background activity settings when applying an unrelated patch", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivityProfile: "performance" as const,
      automaticGitFetchInterval: Duration.seconds(20),
      providerHealthRefreshInterval: Duration.minutes(4),
    };

    const next = applyServerSettingsPatch(current, {
      sourceControlWriterModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
      ),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(20),
        providerHealthRefreshInterval: Duration.minutes(4),
      },
    });
    expect(next.backgroundActivityProfile).toBe("performance");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(20_000);
    expect(Duration.toMillis(next.providerHealthRefreshInterval)).toBe(240_000);
  });

  it("does not reactivate dormant overrides from a concrete profile", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "battery-saver" as const,
        overrides: {
          providerHealthRefreshInterval: Duration.seconds(5),
        },
      },
    };

    const next = applyServerSettingsPatch(current, {
      automaticGitFetchInterval: Duration.seconds(15),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "battery-saver",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(15),
      },
    });
  });

  it("prefers structured background activity settings over legacy aliases", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "battery-saver",
        overrides: {},
      },
      automaticGitFetchInterval: Duration.seconds(5),
      backgroundActivityProfile: "performance",
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "battery-saver",
      overrides: {},
    });
    expect(next.backgroundActivityProfile).toBe("battery-saver");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(0);
  });

  it("reconciles custom background activity back to a preset when overrides match the preset", () => {
    const custom = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      automaticGitFetchInterval: Duration.seconds(15),
    });
    const next = applyServerSettingsPatch(custom, {
      automaticGitFetchInterval: Duration.seconds(30),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "balanced",
      overrides: {},
    });
    expect(next.backgroundActivityProfile).toBe("balanced");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(30_000);
  });

  it("replaces the complete background override record", () => {
    const current = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "custom",
        baseProfile: "balanced",
        overrides: {
          automaticGitFetchInterval: Duration.seconds(15),
          providerHealthRefreshInterval: Duration.minutes(3),
        },
      },
    });

    const next = applyServerSettingsPatch(current, {
      backgroundActivity: {
        overrides: {
          automaticGitFetchInterval: Duration.seconds(20),
        },
      },
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "balanced",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(20),
      },
    });
  });

  it("keeps interval overrides supplied with a profile patch", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivityProfile: "performance",
      automaticGitFetchInterval: Duration.seconds(0),
      providerHealthRefreshInterval: Duration.minutes(4),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(0),
        providerHealthRefreshInterval: Duration.minutes(4),
      },
    });
  });

  it("raises a git fetch interval below the per-repository fetch floor", () => {
    const stored = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "custom" as const,
        baseProfile: "balanced" as const,
        overrides: { automaticGitFetchInterval: Duration.seconds(1) },
      },
    };
    const patched = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      automaticGitFetchInterval: Duration.seconds(5),
    });

    expect(
      Duration.toMillis(resolveServerBackgroundActivitySettings(stored).automaticGitFetchInterval),
    ).toBe(15_000);
    expect(patched.backgroundActivity.overrides).toEqual({
      automaticGitFetchInterval: Duration.seconds(15),
    });
    expect(Duration.toMillis(patched.automaticGitFetchInterval)).toBe(15_000);
  });
});

describe("supportsAccountFailover", () => {
  it.each([
    ["codex", true],
    ["claudeAgent", true],
    ["muse", true],
    ["antigravity", true],
    ["cursor", false],
    ["grok", false],
    ["opencode", false],
    ["acpRegistry", false],
  ])("%s -> %s", (driver, supported) => {
    expect(supportsAccountFailover(ProviderDriverKind.make(driver))).toBe(supported);
  });
});

describe("Auto mode", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const account = (instanceId: string, models: ReadonlyArray<string>) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: claude,
    enabled: true,
    installed: true,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    models: models.map((slug) => ({ slug, name: slug })),
  });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("claude_off")]: { driver: claude, enabled: false },
      [ProviderInstanceId.make("claude_empty")]: { driver: claude, enabled: true },
      [ProviderInstanceId.make("claude_main")]: { driver: claude, enabled: true },
    },
  };

  it("names the first enabled account with models, and runs without one", () => {
    const accounts = [
      account("claude_off", ["claude-opus-5-5"]),
      account("claude_empty", []),
      account("claude_main", ["claude-opus-5-5"]),
    ];
    expect(autoModePick({ settings, accounts, projectId: null })).toEqual({
      instanceId: "claude_main",
      model: "claude-opus-5-5",
      quotaAwareAuto: true,
    });
    const pick = autoModePick({ settings, accounts: [], projectId: null });
    expect(pick).toEqual({ instanceId: "auto", model: "auto", quotaAwareAuto: true });
    expect(isAutoModePickSelected(pick)).toBe(true);
    expect(isAutoModePickSelected({ instanceId: pick.instanceId, model: pick.model })).toBe(false);

    const paidBySnapshot = {
      ...account("claude_paid_snap", ["claude-opus-5-5"]),
      billingKind: "payPerUse" as const,
    };
    const paidByConfig = account("claude_paid_cfg", ["claude-opus-5-5"]);
    const paidSettings = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [paidBySnapshot.instanceId]: { driver: claude, enabled: true },
        [paidByConfig.instanceId]: {
          driver: claude,
          enabled: true,
          config: { billingKind: "payPerUse" },
        },
      },
    };
    expect(
      autoModePick({
        settings: paidSettings,
        accounts: [paidBySnapshot, paidByConfig, account("claude_main", ["claude-opus-5-5"])],
        projectId: null,
      }),
    ).toEqual({
      instanceId: "claude_main",
      model: "claude-opus-5-5",
      quotaAwareAuto: true,
    });
    expect(
      autoModePick({
        settings: paidSettings,
        accounts: [paidBySnapshot, paidByConfig],
        projectId: null,
      }),
    ).toEqual({ instanceId: "auto", model: "auto", quotaAwareAuto: true });
  });

  it("skips hidden built-in models in autoModePick, falls back to auto when all built-ins are hidden, and keeps custom models", () => {
    const firstId = ProviderInstanceId.make("claude_first");
    const secondId = ProviderInstanceId.make("claude_second");
    const multiSettings = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [firstId]: { driver: claude, enabled: true },
        [secondId]: { driver: claude, enabled: true },
      },
      providerModelPreferences: {
        [firstId]: { hiddenModels: ["gpt-6.1-terra", "custom-model"], modelOrder: [] },
        [secondId]: { hiddenModels: ["gpt-6.1-terra"], modelOrder: [] },
      },
    };
    const allBuiltInsHiddenOnFirst = [
      account(firstId, ["gpt-6.1-terra"]),
      account(secondId, ["gpt-6.1-terra", "gpt-6.3-astra"]),
    ];
    expect(
      autoModePick({
        settings: multiSettings,
        accounts: allBuiltInsHiddenOnFirst,
        projectId: null,
      }),
    ).toEqual({
      instanceId: secondId,
      model: "gpt-6.3-astra",
      quotaAwareAuto: true,
    });

    const onlyHiddenBuiltIns = [account(firstId, ["gpt-6.1-terra"])];
    expect(
      autoModePick({ settings: multiSettings, accounts: onlyHiddenBuiltIns, projectId: null }),
    ).toEqual({
      instanceId: "auto",
      model: "auto",
      quotaAwareAuto: true,
    });

    const customWithHiddenSlug = [
      {
        ...account(firstId, []),
        models: [
          { slug: "gpt-6.1-terra", name: "GPT-6.1 Terra", isCustom: false, capabilities: null },
          { slug: "custom-model", name: "Custom", isCustom: true, capabilities: null },
        ],
      },
    ];
    expect(
      autoModePick({ settings: multiSettings, accounts: customWithHiddenSlug, projectId: null }),
    ).toEqual({
      instanceId: firstId,
      model: "custom-model",
      quotaAwareAuto: true,
    });
  });

  it("turns Auto on both before and after the thread has run", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("claude_main"),
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: "max" }],
    };
    const expected = {
      instanceId: selection.instanceId,
      model: selection.model,
      quotaAwareAuto: true,
    };
    expect(autoModeTarget({ selection, started: false })).toEqual(expected);
    expect(autoModeTarget({ selection, started: true })).toEqual(expected);
  });

  it("round-trips an Auto default through a settings patch", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("claude_main"),
      model: "claude-sonnet-5-5",
      quotaAwareAuto: true,
    };
    const patch = decodeServerSettingsPatch({ defaultModelSelection: selection });
    const next = applyServerSettingsPatch(settings, patch);
    expect(decodeServerSettings(encodeServerSettings(next)).defaultModelSelection).toEqual(
      selection,
    );
  });
});

describe("quotaAwareAutoTierDistance", () => {
  const [haiku, sonnet, sol, argon, astra, custom] = [
    "claude-haiku-5-5",
    "claude-sonnet-5-5",
    "gpt-6.2-sol",
    "gemini-4-argon",
    "gpt-6.2-astra",
    "custom-model",
  ].map((slug) => ({ slug }));

  it.each<
    [
      Parameters<typeof quotaAwareAutoTierDistance>[1],
      ReadonlyArray<Parameters<typeof quotaAwareAutoTierDistance>[0] | undefined>,
    ]
  >([
    [{ capabilityTier: "fast" }, [haiku, sonnet, argon, astra, custom]],
    // Equally near tiers: the stronger one is first.
    [{ capabilityTier: "standard" }, [sonnet, argon, haiku, astra, custom]],
    [{ capabilityTier: "deep" }, [argon, astra, sonnet, haiku, custom]],
    [{ capabilityTier: "frontier" }, [astra, argon, sonnet, haiku, custom]],
    [{ capabilityTier: "fast", minTier: "deep" }, [argon, astra]],
    [{ capabilityTier: "frontier", minTier: "fast" }, [astra, argon, sonnet, haiku]],
  ])("orders models by how near they are to %o", (constraints, expected) => {
    const near = [custom, astra, haiku, argon, sonnet].flatMap((model) => {
      const distance = quotaAwareAutoTierDistance(model!, constraints);
      return distance === null ? [] : [{ model, distance }];
    });
    near.sort((a, b) => a.distance - b.distance);
    expect(near.map(({ model }) => model)).toEqual(expected);
    expect(new Set(near.map(({ distance }) => distance)).size).toBe(near.length);
  });

  it.each([
    ["claude-opus-5-6", "claude-opus", "5.6"],
    ["claude-opus-5.5", "claude-opus", "5.5"],
    ["claude-4.6-opus", "claude-opus", "4.6"],
    ["Claude Opus 5.5", "claude-opus", "5.5"],
    ["claude-opus-5-0", "claude-opus", "5"],
    ["claude-opus-5-10", "claude-opus", "5.10"],
    ["claude-opus-5-06", "claude-opus", "5.6"],
    ["claude-opus-5-00", "claude-opus", "5"],
    ["openai.gpt-6.3-astra", "gpt-astra", "6.3"],
    ["gemini-4-neon", "gemini-neon", "4"],
    // How a model runs and when it was released make no other model.
    ["claude-opus-4-6-thinking", "claude-opus", "4.6"],
    ["Claude Opus 4.6 (Thinking)", "claude-opus", "4.6"],
    ["anthropic/claude-opus-5.5-fast", "claude-opus", "5.5"],
    ["claude-opus-5-5-(fast)", "claude-opus", "5.5"],
    ["anthropic/claude-sonnet-4-5-20250929", "claude-sonnet", "4.5"],
    ["claude-opus-4-20250514", "claude-opus", "4"],
    ["claude-3-5-haiku-20241022", "claude-haiku", "3.5"],
    // Any other word does.
    ["gemini-3.8-flash", "gemini-flash", "3.8"],
    ["gemini-3.8-flash-lite", "gemini-flash-lite", "3.8"],
    ["gpt-5.3-codex-spark", "gpt-codex-spark", "5.3"],
    ["claude-sonnet-5-5-opus", "claude-sonnet-opus", "5.5"],
  ])("reads the model family and version of %s", (slug, family, version) => {
    expect(quotaAwareAutoModelVersion({ slug })).toEqual({ family, version });
  });

  it("gives no version to a model Auto cannot place or a name it cannot read", () => {
    for (const model of [
      { slug: "opus" },
      { slug: "custom-model-5-6" },
      { slug: "claude-octopus-5-6" },
      { slug: "claude-opus-5-6", isCustom: true },
      { slug: "gemini-4-hydrogen-orchestrator" },
      // A release date is no version.
      { slug: "claude-opus-2026-12-01" },
      { slug: "claude-opus-5-6-v1:0" },
      { slug: "claude-opus-5-6-(fast" },
      { slug: "claude-opus-5-6-thinking)" },
    ])
      expect(quotaAwareAutoModelVersion(model)).toBeNull();
  });

  // Time that grows with the square of the length runs past the project's test limit here.
  it("reads a very long name in linear time", () => {
    for (const part of ["-", "-1", "-a", "a", "1"])
      expect(
        quotaAwareAutoModelVersion({ slug: `claude-opus-5${part.repeat(600_000)}!` }),
      ).toBeNull();
  });

  it("gives Antigravity's single-agent models a tier and its orchestrator models none", () => {
    const tiers = Object.fromEntries(
      [
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-4-hydrogen",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator-argon",
        "gemini-4-hydrogen-orchestrator",
      ].map((slug) => [slug, quotaAwareAutoModelTier({ slug })]),
    );

    expect(tiers).toEqual({
      "gemini-4-neon": "frontier",
      "gemini-4-carbon": "standard",
      "gemini-4-hydrogen": "fast",
      "gemini-pro-orchestrator": null,
      "gemini-pro-orchestrator-neon": null,
      "gemini-pro-orchestrator-argon": null,
      "gemini-4-hydrogen-orchestrator": null,
    });
    expect(
      quotaAwareAutoModelTier({ slug: "model-c", nativeModelFamily: "gemini-pro-orchestrator" }),
    ).toBeNull();
  });

  it.each([
    { slug: "google/gemini-pro-orchestrator-argon", nativeModelFamily: "gemini-4-argon" },
    { slug: "Gemini Pro Orchestrator" },
    { slug: "gemini-pro orchestrator" },
  ])("gives no tier to an orchestrator named by either identity: $slug", (model) => {
    expect(quotaAwareAutoModelTier(model)).toBeNull();
  });

  it("ranks no model without a requested tier, and still applies the floor", () => {
    for (const constraints of [undefined, {}]) {
      expect(quotaAwareAutoTierDistance(custom!, constraints)).toBe(0);
    }
    expect(quotaAwareAutoTierDistance(astra!, { minTier: "standard" })).toBe(0);
    expect(quotaAwareAutoTierDistance(sol!, { minTier: "standard" })).toBeNull();
    expect(quotaAwareAutoTierDistance(custom!, { minTier: "fast" })).toBeNull();
  });
});

describe("quotaAwareAutoProfiles", () => {
  const resolveQuotaAwareAutoProfile = (...args: Parameters<typeof quotaAwareAutoProfiles>) =>
    firstByRank([quotaAwareAutoProfiles(...args)]);
  const model = (slug: string, optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>) => ({
    slug,
    name: slug,
    capabilities: optionDescriptors === undefined ? null : { optionDescriptors },
  });
  const select = (id: string, values: ReadonlyArray<string>) => ({
    id,
    label: id,
    type: "select" as const,
    options: values.map((id) => ({ id, label: id })),
  });
  const account = (driver: string, models: ReadonlyArray<ReturnType<typeof model>>) => ({
    instanceId: ProviderInstanceId.make(`${driver}_account`),
    driver: ProviderDriverKind.make(driver),
    models,
  });
  const nativeFamilies = [
    ["antigravity", "thought_level", "gemini-4-neon", "gemini-4.1-neon"],
    ["antigravity", "thinking_level", "neon-5.9", "neon-5.10"],
    ["antigravity", "thinking_level", "gemini-4-neon", "gemini-4.1-neon"],
    ["claudeAgent", "effort", "claude-opus-5-9", "claude-opus-5-10"],
    ["codex", "reasoningEffort", "gpt-9-astra", "gpt-10-astra"],
  ] as const;

  it.each(nativeFamilies)(
    "picks the newest supported %s native profile at the tier's effort",
    (driver, id, older, newer) => {
      const options = [select(id, ["low", "medium", "high", "xhigh", "max"])];
      const destination = account(driver, [model(older, options), model(newer, options)]);
      const profile = (model: string, value: string) => ({
        instanceId: destination.instanceId,
        model,
        options: [{ id, value }],
      });

      for (const [tier, effort] of [
        ["fast", "low"],
        ["standard", "medium"],
        ["deep", "high"],
        ["frontier", "xhigh"],
      ] as const) {
        expect
          .soft(resolveQuotaAwareAutoProfile(destination, undefined, undefined, tier), tier)
          .toEqual(profile(newer, effort));
      }
      // Work nobody rated takes the higher of the two middle tiers.
      expect(resolveQuotaAwareAutoProfile(destination)).toEqual(profile(newer, "high"));
      expect(resolveQuotaAwareAutoProfile(destination, (slug) => slug !== newer)).toEqual(
        profile(older, "high"),
      );
      expect(
        resolveQuotaAwareAutoProfile(destination, () => true, [{ id, value: "medium" }]),
      ).toEqual({
        instanceId: destination.instanceId,
        model: newer,
        options: [{ id, value: "medium" }],
      });
    },
  );

  it.each(nativeFamilies)(
    "keeps the saved %s effort on the version that can reach the requested tier",
    (driver, id, older, newer) => {
      const destination = account(driver, [
        model(older, [select(id, ["medium", "xhigh"])]),
        model(newer, [select(id, ["medium", "high"])]),
      ]);
      const options = [{ id, value: "medium" }];
      expect(resolveQuotaAwareAutoProfile(destination, undefined, options, "frontier")).toEqual({
        instanceId: destination.instanceId,
        model: older,
        options,
      });
    },
  );

  it.each(nativeFamilies)(
    "requires the advertised family and native option for %s",
    (driver, id, older, newer) => {
      const lookalike = { ...select("anotherOption", ["xhigh"]), role: "reasoning" as const };
      const models = [
        {
          ...model(driver === "codex" ? "gpt-6.2-sol" : "other", [select(id, ["xhigh"])]),
          name: newer,
          aliases: [older],
        },
        model(older),
        model(newer, [select(id, ["max"]), lookalike]),
      ];

      expect(
        resolveQuotaAwareAutoProfile(account(driver, models), undefined, undefined, "frontier"),
      ).toBeNull();
    },
  );

  it.each([
    ["antigravity", "thought_level", ["gemini-4-neon", "gemini-4-argon", "gemini-4-carbon"]],
    ["claudeAgent", "effort", ["claude-opus-5-5", "claude-sonnet-5-5"]],
    ["codex", "reasoningEffort", ["gpt-6.3-astra", "gpt-6.2-terra"]],
  ] as const)("gives every model %s offers a tier the same effort", (driver, id, slugs) => {
    const options = [select(id, ["low", "medium", "high", "xhigh"])];
    const destination = account(
      driver,
      slugs.map((slug) => model(slug, options)),
    );
    const efforts = (required: NonNullable<ModelSelection["options"]>) =>
      resolveQuotaAwareAutoProfiles(destination, undefined, required, true, "standard").map(
        ({ model, options }) => [model, options],
      );

    expect(efforts([])).toEqual(slugs.map((slug) => [slug, [{ id, value: "medium" }]]));
    expect(efforts([{ id, value: "xhigh" }])).toEqual(
      slugs.map((slug) => [slug, [{ id, value: "xhigh" }]]),
    );
  });

  it("runs hard work at a lighter model's highest effort, never at its provider's default", () => {
    const destination = account("antigravity", [
      model("gemini-4-carbon", [select("thought_level", ["low", "medium", "high"])]),
    ]);
    expect(resolveQuotaAwareAutoProfiles(destination, undefined, [], true, "frontier")).toEqual([
      {
        instanceId: destination.instanceId,
        model: "gemini-4-carbon",
        options: [{ id: "thought_level", value: "high" }],
      },
    ]);
  });

  it("names an effort only in the tier table, never in a profile", () => {
    const source = NodeFS.readFileSync(new URL("./serverSettings.ts", import.meta.url), "utf8");
    const profiles = /const NATIVE_AUTO_PROFILES = [^]*?\n\]\);/.exec(source)?.[0];
    expect(profiles).toContain("claudeAgent");
    expect(profiles?.match(/["'`](?:low|medium|high|xhigh|max|ultra)["'`]/g)).toBe(null);
  });

  it.each(nativeFamilies)(
    "runs a tier %s cannot reach at its best model's nearest effort",
    (driver, id, older, newer) => {
      const upToHigh = [select(id, ["low", "medium", "high"])];
      const pick = (olderEfforts: ReadonlyArray<ProviderOptionDescriptor>) =>
        resolveQuotaAwareAutoProfile(
          account(driver, [model(older, olderEfforts), model(newer, upToHigh)]),
          undefined,
          undefined,
          "frontier",
        );

      expect(pick(upToHigh)).toMatchObject({ model: newer, options: [{ id, value: "high" }] });
      expect(pick([select(id, ["high", "xhigh"])])).toMatchObject({
        model: older,
        options: [{ id, value: "xhigh" }],
      });
    },
  );

  it.each([
    ["cursor", select("reasoning", ["low", "medium", "high", "xhigh"])],
    ["opencode", select("variant", ["low", "medium", "high", "xhigh"])],
    [
      "acpRegistry",
      { ...select("mode", ["low", "medium", "high", "xhigh"]), role: "reasoning" as const },
    ],
  ])("takes %s's effort from the same tier table", (driver, effort) => {
    const destination = account(driver, [model("some-model", [effort])]);
    const options = (tier: AutoCapabilityTier, required?: ModelSelection["options"]) => [
      resolveQuotaAwareAutoProfile(destination, undefined, required, tier)?.options,
      resolveQuotaAwareAutoProfiles(destination, undefined, required, true, tier)[0]?.options,
    ];
    const at = (value: string) => [{ id: effort.id, value }];

    expect(options("fast")).toEqual([at("low"), at("low")]);
    expect(options("frontier")).toEqual([at("xhigh"), at("xhigh")]);
    expect(options("frontier", at("medium"))).toEqual([at("medium"), at("medium")]);
  });

  it("never sends a driver without a native profile an effort its model does not offer", () => {
    const effort = select("reasoning", ["low", "xhigh"]);
    const pick = (descriptor: ProviderOptionDescriptor) =>
      resolveQuotaAwareAutoProfile(
        account("cursor", [model("some-model", [descriptor])]),
        undefined,
        undefined,
        "frontier",
      );

    expect(pick({ ...effort, promptInjectedValues: ["xhigh"] })?.options).toEqual([
      { id: "reasoning", value: "low" },
    ]);
    expect(pick(select("reasoning", ["extreme"]))).not.toHaveProperty("options");
    expect(pick(select("context", ["low", "xhigh"]))).not.toHaveProperty("options");
  });

  it("skips a newer model whose xhigh choice is prompt-injected", () => {
    const descriptor = select("effort", ["xhigh"]);
    const destination = account("claudeAgent", [
      model("claude-opus-5-9", [descriptor]),
      model("claude-opus-5-10", [{ ...descriptor, promptInjectedValues: ["xhigh"] }]),
    ]);

    expect(resolveQuotaAwareAutoProfile(destination)?.model).toBe("claude-opus-5-9");
  });

  it("never synthesizes missing or prompt-injected Codex effort", () => {
    const descriptor = select("reasoningEffort", ["medium", "xhigh"]);
    const destination = account("codex", [
      model("gpt-6.3-astra", [{ ...descriptor, promptInjectedValues: ["medium"] }]),
    ]);
    for (const tier of ["fast", "standard"] as const) {
      expect(
        resolveQuotaAwareAutoProfiles(destination, undefined, [], true, tier)[0]?.options,
      ).toEqual([{ id: "reasoningEffort", value: "xhigh" }]);
    }
  });

  it("runs Astra at the effort for the tier, or its highest one below it", () => {
    const destination = account("codex", [
      model("gpt-6.3-astra", [select("reasoningEffort", ["low", "medium", "high"])]),
    ]);
    for (const tier of ["deep", "frontier"] as const) {
      expect(resolveQuotaAwareAutoProfiles(destination, undefined, [], true, tier)).toEqual([
        {
          instanceId: destination.instanceId,
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      ]);
    }
  });

  it("dispatches opaque Neon IDs only when the provider identifies their family", () => {
    const options = [select("thinking_level", ["xhigh"])];
    const models = [
      { ...model("model-a", options), name: "Gemini 6 Neon" },
      { ...model("model-b", options), nativeModelFamily: "gemini-5.10-neon" },
      { ...model("gemini-6-argon", options), name: "Gemini 7 Neon" },
    ];

    expect(resolveQuotaAwareAutoProfile(account("antigravity", models))?.model).toBe("model-b");
  });

  it("prefers a new driver's admitted default and falls back to an included model", () => {
    const destination = {
      ...account("custom_adapter", []),
      models: [
        { ...model("legacy"), isLegacy: true, funding: "included" },
        { ...model("first"), funding: "included" },
        { ...model("account-default"), isDefault: true, funding: "metered" },
      ],
    };

    expect(resolveQuotaAwareAutoProfile(destination)).toEqual({
      instanceId: destination.instanceId,
      model: "account-default",
    });
    const included = new Set(
      destination.models.filter((entry) => entry.funding === "included").map((entry) => entry.slug),
    );
    expect(resolveQuotaAwareAutoProfile(destination, (slug) => included.has(slug))?.model).toBe(
      "first",
    );
    expect(resolveQuotaAwareAutoProfile(destination, (slug) => slug === "legacy")?.model).toBe(
      "legacy",
    );
    expect(resolveQuotaAwareAutoProfile(destination, () => false)).toBeNull();
  });

  it("returns no profile for an empty catalog", () => {
    expect(resolveQuotaAwareAutoProfile(account("custom_adapter", []))).toBeNull();
  });

  it("falls back from Antigravity's Neon to Claude Opus, at its highest effort without xhigh", () => {
    const thinking = (values: ReadonlyArray<string>) => [select("thinking_level", values)];
    const models = [
      model("gemini-4-neon", thinking(["high", "xhigh"])),
      model("claude-opus-5-9", thinking(["low", "high", "xhigh"])),
      model("claude-opus-5-10", thinking(["low", "high"])),
      { ...model("agy-opus", thinking(["low", "xhigh"])), nativeModelFamily: "claude-5.10-opus" },
    ];
    const destination = account("antigravity", models);
    const noNeon = (slug: string) => slug !== "gemini-4-neon";
    const frontier = (accepts?: (slug: string) => boolean) =>
      resolveQuotaAwareAutoProfile(destination, accepts, undefined, "frontier");

    expect(frontier()?.model).toBe("gemini-4-neon");
    expect(frontier(noNeon)).toEqual({
      instanceId: destination.instanceId,
      model: "agy-opus",
      options: [{ id: "thinking_level", value: "xhigh" }],
    });
    expect(frontier((slug) => noNeon(slug) && slug !== "agy-opus")).toEqual({
      instanceId: destination.instanceId,
      model: "claude-opus-5-10",
      options: [{ id: "thinking_level", value: "high" }],
    });
  });

  it("never offers an orchestrator model as an Antigravity profile or tier alternative", () => {
    const thinking = [select("thinking_level", ["xhigh"])];
    const listed = account(
      "antigravity",
      [
        "gemini-4.1-neon-orchestrator",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-argon",
        "gemini-4-neon",
        "gemini-4-carbon",
      ].map((slug) => model(slug, thinking)),
    );
    const destination = {
      ...listed,
      models: [
        ...listed.models,
        {
          ...model("google/gemini-pro-orchestrator-argon", thinking),
          nativeModelFamily: "gemini-4-argon",
        },
      ],
    };

    expect(
      resolveQuotaAwareAutoProfiles(destination, () => true, [], true).map((p) => p.model),
    ).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
  });

  it("never falls back to an orchestrator model on a driver without a native profile", () => {
    const destination = {
      ...account("acpRegistry", []),
      models: [{ ...model("gemini-pro-orchestrator"), isDefault: true }, model("custom-acp-model")],
    };

    expect(resolveQuotaAwareAutoProfile(destination)?.model).toBe("custom-acp-model");
  });

  it("prefers a better profile on a later account over a fallback on an earlier one", () => {
    const thinking = [select("thinking_level", ["xhigh"])];
    const opusOnly = account("antigravity", [model("claude-opus-5-5", thinking)]);
    const withNeon = {
      ...account("antigravity", [model("gemini-4-neon", thinking)]),
      instanceId: ProviderInstanceId.make("antigravity_second"),
    };
    const ranked = (accounts: ReadonlyArray<typeof opusOnly>) =>
      firstByRank(accounts.map((entry) => quotaAwareAutoProfiles(entry)))?.instanceId;

    expect(ranked([opusOnly, withNeon])).toBe(withNeon.instanceId);
    expect(ranked([opusOnly])).toBe(opusOnly.instanceId);
    expect(ranked([])).toBeUndefined();
  });

  it("normalizes legacy thinking_level required options to thought_level on ACP 1.4+ Antigravity models", () => {
    const thought = [select("thought_level", ["low", "medium", "high", "xhigh"])];
    const ag = account("antigravity", [model("gemini-4-neon", thought)]);
    expect(
      resolveQuotaAwareAutoProfile(ag, () => true, [{ id: "thinking_level", value: "high" }]),
    ).toEqual({
      instanceId: ag.instanceId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    });
    expect(
      resolveQuotaAwareAutoProfile(ag, () => true, [{ id: "thinking_level", value: "bogus" }]),
    ).toBeNull();

    // Non-native drivers (fallbackAutoProfiles) also normalize legacy thinking_level -> thought_level.
    const acpFallback = account("acpRegistry", [model("custom-acp-model", thought)]);
    expect(
      resolveQuotaAwareAutoProfile(acpFallback, () => true, [
        { id: "thinking_level", value: "high" },
      ]),
    ).toEqual({
      instanceId: acpFallback.instanceId,
      model: "custom-acp-model",
      options: [{ id: "thought_level", value: "high" }],
    });
  });
});

describe("worktreesDirectory", () => {
  it("remembers previous custom locations so their worktrees stay managed", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { worktreesDirectory: "/a" });
    expect(first.previousWorktreesDirectories).toEqual([]);
    const second = applyServerSettingsPatch(first, { worktreesDirectory: "/b" });
    expect(second.previousWorktreesDirectories).toEqual(["/a"]);
    const reset = applyServerSettingsPatch(second, { worktreesDirectory: "" });
    expect(reset.previousWorktreesDirectories).toEqual(["/a", "/b"]);
    const back = applyServerSettingsPatch(reset, { worktreesDirectory: "/a" });
    expect(back.previousWorktreesDirectories).toEqual(["/b"]);
  });
});

describe("synchronized model preferences", () => {
  it("supports provider identifiers that match inherited object keys", () => {
    const provider = ProviderInstanceId.make("toString");
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      setModelsHidden: [{ provider, model: "example", hidden: true }],
    });
    expect(next.providerModelPreferences?.[provider]?.hiddenModels).toEqual(["example"]);
  });
  const provider = ProviderInstanceId.make("codex_work");
  const legacy = {
    favorites: [{ provider, model: "sol" }],
    providerModelPreferences: { [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] } },
  };

  it("keeps concurrent adds and removes of the same favorite idempotent", () => {
    const add = { setModelFavorites: [{ provider, model: "sol", favorite: true }] };
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, add);
    expect(applyServerSettingsPatch(first, add).favorites).toEqual([{ provider, model: "sol" }]);
    const remove = { setModelFavorites: [{ provider, model: "sol", favorite: false }] };
    const removed = applyServerSettingsPatch(first, remove);
    expect(applyServerSettingsPatch(removed, remove).favorites).toEqual([]);
    expect(first.favorites).toEqual([{ provider, model: "sol" }]);
  });

  it("preserves unrelated models and providers during bulk visibility and order edits", () => {
    const otherProvider = ProviderInstanceId.make("claude_work");
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerModelPreferences: {
        ...legacy.providerModelPreferences,
        [otherProvider]: { hiddenModels: ["opus"], modelOrder: ["sonnet", "opus"] },
      },
    });
    const mobile = applyServerSettingsPatch(initial, {
      setModelsHidden: [{ provider, model: "luna", hidden: true }],
    });
    const web = applyServerSettingsPatch(mobile, {
      setModelsHidden: [
        { provider, model: "astra", hidden: false },
        { provider, model: "sol", hidden: true },
      ],
      setProviderModelOrder: { provider, modelOrder: ["sol", "luna", "astra"] },
    });
    expect(initial.providerModelPreferences?.[provider]).toEqual(
      legacy.providerModelPreferences[provider],
    );
    expect(web.providerModelPreferences?.[provider]).toEqual({
      hiddenModels: ["luna", "sol"],
      modelOrder: ["sol", "luna", "astra"],
    });
    expect(web.providerModelPreferences?.[otherProvider]).toEqual(
      initial.providerModelPreferences?.[otherProvider],
    );
    expect(
      applyServerSettingsPatch(web, {
        setProviderModelOrder: { provider, modelOrder: [] },
      }).providerModelPreferences?.[provider],
    ).toEqual({ hiddenModels: ["luna", "sol"], modelOrder: [] });
  });

  it("migrates saved lists independently without claiming empty legacy lists", () => {
    expect(modelPreferencesMigrationPatch(DEFAULT_SERVER_SETTINGS, {})).toBeNull();
    const patch = modelPreferencesMigrationPatch(DEFAULT_SERVER_SETTINGS, legacy)!;
    const migrated = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, patch);
    expect(resolveModelPreferences(migrated)).toEqual(legacy);
    expect(modelPreferencesMigrationPatch(migrated, legacy)).toBeNull();
    const favoritesOnly = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { favorites: [] });
    expect(modelPreferencesMigrationPatch(favoritesOnly, legacy)).toEqual({
      migrateModelPreferences: { providerModelPreferences: legacy.providerModelPreferences },
    });
  });

  it("keeps explicit clears when a delayed migration arrives from another device", () => {
    const staleMigration = modelPreferencesMigrationPatch(DEFAULT_SERVER_SETTINGS, legacy)!;
    const cleared = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      favorites: [],
      providerModelPreferences: {},
    });
    expect(
      resolveModelPreferences(applyServerSettingsPatch(cleared, staleMigration), legacy),
    ).toEqual({
      favorites: [],
      providerModelPreferences: {},
    });
  });

  it("replaces visibility records so showing every model clears removed entries", () => {
    const migrated = applyServerSettingsPatch(
      DEFAULT_SERVER_SETTINGS,
      modelPreferencesMigrationPatch(DEFAULT_SERVER_SETTINGS, legacy)!,
    );
    const cleared = applyServerSettingsPatch(migrated, { providerModelPreferences: {} });
    expect(cleared.providerModelPreferences).toEqual({});
    expect(cleared.favorites).toEqual(legacy.favorites);
  });

  it("sets favorites without losing changes from other clients", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      setModelFavorites: [{ provider, model: "sol", favorite: true }],
    });
    const second = applyServerSettingsPatch(first, {
      setModelFavorites: [{ provider, model: "astra", favorite: true }],
      migrateModelPreferences: { favorites: [] },
    });
    expect(second.favorites).toEqual([
      { provider, model: "sol" },
      { provider, model: "astra" },
    ]);
    const removed = applyServerSettingsPatch(second, {
      setModelFavorites: [{ provider, model: "sol", favorite: false }],
    });
    expect(removed.favorites).toEqual([{ provider, model: "astra" }]);
    expect(
      applyServerSettingsPatch(removed, {
        setModelFavorites: [{ provider, model: "astra", favorite: false }],
      }).favorites,
    ).toEqual([]);
  });

  it("keeps the same model on different provider instances as separate favorites", () => {
    const otherProvider = ProviderInstanceId.make("codex_personal");
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      setModelFavorites: [{ provider, model: "sol", favorite: true }],
    });
    const second = applyServerSettingsPatch(first, {
      setModelFavorites: [{ provider: otherProvider, model: "sol", favorite: true }],
    });
    expect(second.favorites).toEqual([
      { provider, model: "sol" },
      { provider: otherProvider, model: "sol" },
    ]);
    expect(
      applyServerSettingsPatch(second, {
        setModelFavorites: [{ provider, model: "sol", favorite: false }],
      }).favorites,
    ).toEqual([{ provider: otherProvider, model: "sol" }]);
  });
});

describe("resolveSpeechPostProcessingModelSelection", () => {
  it("follows the text generation model until a usable cleanup model is set", () => {
    const textGeneration = createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna");
    const cleanup = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-haiku", [
      { id: "effort", value: "low" },
    ]);
    const base = { ...DEFAULT_SERVER_SETTINGS, textGenerationModelSelection: textGeneration };
    expect(resolveSpeechPostProcessingModelSelection(base)).toBe(textGeneration);
    const pinned = applyServerSettingsPatch(base, { speechPostProcessingModelSelection: cleanup });
    expect(resolveSpeechPostProcessingModelSelection(pinned)).toEqual(cleanup);
    expect(
      resolveSpeechPostProcessingModelSelection({
        ...pinned,
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: {},
          },
        },
      }),
    ).toBe(textGeneration);
    expect(
      resolveSpeechPostProcessingModelSelection(pinned, [
        {
          instanceId: "claudeAgent",
          enabled: true,
          installed: true,
          supportsTextGeneration: false,
        },
      ] as never),
    ).toBe(textGeneration);
    expect(
      applyServerSettingsPatch(pinned, { speechPostProcessingModelSelection: null })
        .speechPostProcessingModelSelection,
    ).toBeNull();
  });
});
