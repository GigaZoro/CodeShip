import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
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
  canAccountRun,
  isAutoModePickSelected,
  fallbackTextGenerationModelSelection,
  firstByRank,
  modelPreferencesMigrationPatch,
  resolveModelPreferences,
  isModelSelectionProviderEnabled,
  parsePersistedServerObservabilitySettings,
  quotaAwareAutoProfiles,
  resolveAutoModelSelection,
  resolveQuotaAwareAutoProfiles,
  resolveInheritedDefaultModelSelection,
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
      { delegatedTaskModelSelections: { implementation: { ...codex, autoAccount: true } } },
    );
    expect(settings.delegatedTaskModelSelections).toEqual({
      implementation: { ...codex, autoAccount: true },
      review: claude,
    });
    expect(
      applyServerSettingsPatch(settings, { delegatedTaskModelSelections: { review: null } })
        .delegatedTaskModelSelections,
    ).toEqual({ implementation: { ...codex, autoAccount: true } });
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
  const codex = ProviderDriverKind.make("codex");
  const account = (
    instanceId: string,
    driver: ProviderDriverKind,
    models: ReadonlyArray<string | { slug: string; name: string }> = [],
    auth: ServerProvider["auth"]["status"] = "authenticated",
  ) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled: true,
    installed: true,
    status: "ready" as const,
    auth: { status: auth },
    models: models.map((model) =>
      typeof model === "string" ? { slug: model, name: model } : model,
    ),
  });
  const accounts = [
    account("claude_second", claude),
    account("claude_first", claude),
    account("codex_main", codex),
  ];
  const max = [{ id: "effort", value: "max" }];
  const ultra = [{ id: "reasoningEffort", value: "ultra" }];
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    // Auto runs without account switching.
    failoverLimitedThreads: false,
    autoModeProvider: claude,
    autoModeModels: {
      [claude]: { model: "claude-opus-5-5", options: max },
      [codex]: { model: "gpt-6-astra", options: ultra },
    },
    providerInstanceFailoverOrder: [ProviderInstanceId.make("claude_first")],
    providerInstances: {
      [ProviderInstanceId.make("claude_first")]: { driver: claude, enabled: true },
      [ProviderInstanceId.make("claude_second")]: { driver: claude, enabled: true },
      [ProviderInstanceId.make("claude_signed_out")]: { driver: claude, enabled: true },
      [ProviderInstanceId.make("codex_main")]: { driver: codex, enabled: true },
    },
  };
  const resolve = (
    selection: ModelSelection,
    started: boolean,
    overrides: Partial<ServerSettings> = {},
  ) =>
    resolveAutoModelSelection({
      selection,
      settings: { ...settings, ...overrides },
      accounts,
      projectId: null,
      started,
    });
  const auto = (instanceId: string, model = "claude-sonnet-5-5"): ModelSelection => ({
    instanceId: ProviderInstanceId.make(instanceId),
    model,
    options: [{ id: "effort", value: "low" }],
    autoAccount: true,
  });

  it.each([
    [
      "a new thread starts on the primary provider's first account",
      auto("codex_main", "gpt-5.5"),
      false,
      { instanceId: "claude_first", model: "claude-opus-5-5", options: max },
    ],
    [
      "a new thread on the primary provider moves to its first account and Auto model",
      auto("claude_second"),
      false,
      { instanceId: "claude_first", model: "claude-opus-5-5", options: max },
    ],
    [
      "a thread that already ran keeps its account",
      auto("claude_second"),
      true,
      { instanceId: "claude_second", model: "claude-opus-5-5", options: max },
    ],
    [
      "a thread that already ran keeps its provider and runs that provider's Auto model",
      auto("codex_main", "gpt-5.5"),
      true,
      { instanceId: "codex_main", model: "gpt-6-astra", options: ultra },
    ],
  ] as const)("%s", (_, selection, started, expected) => {
    expect(resolve(selection, started)).toEqual({ ...expected, autoAccount: true });
    const quotaAware = { ...selection, quotaAwareAuto: true };
    expect(resolve(quotaAware, started)).toBe(quotaAware);
  });

  const project = ProjectId.make("project");
  const opus = { slug: "claude-opus-5-5", name: "Claude Opus 5.5" };
  it.each([
    [
      "a new thread starts on the first account that offers the Auto model",
      false,
      [account("claude_second", claude, [opus]), account("claude_first", claude, ["sonnet"])],
      false,
      "claude_second",
    ],
    [
      "a new thread starts on the first account that can run in its project",
      false,
      [
        account("claude_first", claude, [opus]),
        account("claude_signed_out", claude, [opus], "unauthenticated"),
        account("claude_second", claude, [opus]),
      ],
      true,
      "claude_second",
    ],
    [
      "a thread that already ran gets the model id its own account lists",
      true,
      [
        account("claude_first", claude, ["claude-opus-5"]),
        account("claude_second", claude, [opus]),
      ],
      false,
      "claude_second",
    ],
  ] as const)("%s", (_, started, accounts, firstOffInProject, instanceId) => {
    const firstOff = {
      [project]: {
        providerInstances: { [ProviderInstanceId.make("claude_first")]: { enabled: false } },
      },
    };
    expect(
      resolveAutoModelSelection({
        selection: auto("claude_second"),
        settings: {
          ...settings,
          autoModeModels: { [claude]: { model: "Claude Opus 5.5" } },
          projectSettingsOverrides: firstOffInProject ? firstOff : {},
        },
        accounts,
        projectId: project,
        started,
      }),
    ).toEqual({ instanceId, model: "claude-opus-5-5", autoAccount: true });
  });

  it.each([
    ["drops a saved option value its model no longer offers", ["low", "high"], []],
    ["keeps a saved option value its model offers", ["low", "max"], max],
    ["keeps saved options while the model's options are unknown", undefined, max],
  ] as const)("Auto's pick %s", (_, efforts, options) => {
    const model = {
      ...opus,
      ...(efforts === undefined
        ? {}
        : {
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select" as const,
                  options: efforts.map((id) => ({ id, label: id })),
                },
              ],
            },
          }),
    };
    expect(
      autoModePick({
        settings,
        accounts: [account("claude_first", claude, [model])],
        projectId: null,
      }),
    ).toEqual({
      instanceId: "claude_first",
      model: "claude-opus-5-5",
      ...(options.length === 0 ? {} : { options }),
      autoAccount: true,
    });
  });

  it("runs a provider with no Auto model on its default model", () => {
    expect(resolve(auto("claude_second"), false, { autoModeModels: {} })).toEqual({
      instanceId: "claude_first",
      model: "claude-opus-5-5",
      autoAccount: true,
    });
  });

  it("picks Antigravity's ranked native Auto profile when no Antigravity Auto model is saved", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agId = ProviderInstanceId.make("antigravity_main");
    const agAccount = {
      ...account("antigravity_main", antigravity, []),
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          aliases: ["antigravity-default"],
          isDefault: true,
        },
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          capabilities: {
            optionDescriptors: [
              {
                id: "thinking_level",
                label: "Thinking",
                type: "select" as const,
                options: [
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra high" },
                ],
              },
            ],
          },
        },
      ],
    };
    expect(
      autoModePick({
        settings: {
          ...settings,
          autoModeProvider: antigravity,
          autoModeModels: {},
          providerInstances: { [agId]: { driver: antigravity, enabled: true } },
        },
        accounts: [agAccount],
        projectId: null,
      }),
    ).toEqual({
      instanceId: agId,
      model: "gemini-4-neon",
      options: [{ id: "thinking_level", value: "xhigh" }],
      autoAccount: true,
    });
  });

  it("leaves Auto picks as they are while no primary provider is picked", () => {
    const overrides = { autoModeProvider: null };
    const selection = auto("claude_second");
    expect(resolve(selection, false, overrides)).toBe(selection);
    expect(
      autoModePick({ settings: { ...settings, ...overrides }, accounts, projectId: null }),
    ).toBeNull();
  });

  it("offers destination Auto without an account, catalog or configured primary and keeps old picks distinct", () => {
    const context = {
      settings: { ...settings, autoModeProvider: null },
      accounts: [],
      projectId: null,
      quotaAwareAuto: true,
    };
    const pick = autoModePick(context);
    expect(pick).toMatchObject({ quotaAwareAuto: true });
    expect(isAutoModePickSelected(pick, pick)).toBe(true);
    expect(isAutoModePickSelected(auto("claude_second"), pick)).toBe(false);
    expect(isAutoModePickSelected(pick, auto("claude_second"))).toBe(false);
    const selection = auto("missing");
    expect(autoModeTarget({ ...context, selection, started: false })).toEqual({
      instanceId: selection.instanceId,
      model: selection.model,
      quotaAwareAuto: true,
    });
    expect(autoModeTarget({ ...context, selection, started: true })).toBeNull();
  });

  it("leaves explicit and quota-aware picks to their own routing paths", () => {
    const explicit = {
      instanceId: ProviderInstanceId.make("claude_second"),
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: "max" }],
    };
    expect(resolve(explicit, false)).toBe(explicit);
    const quotaAware = { ...explicit, quotaAwareAuto: true };
    expect(resolve(quotaAware, false)).toBe(quotaAware);
  });

  it("round-trips a quota-aware default alongside a legacy provider pin", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("claude_second"),
      model: "claude-sonnet-5-5",
      quotaAwareAuto: true,
    };
    const patch = decodeServerSettingsPatch({ defaultModelSelection: selection });
    const next = applyServerSettingsPatch(settings, patch);
    const decoded = decodeServerSettings(encodeServerSettings(next));

    expect(decoded.defaultModelSelection).toEqual(selection);
    expect(decoded.autoModeProvider).toBe(claude);
    expect(decoded.autoModeModels).toEqual(settings.autoModeModels);
  });

  it("replaces and clears one provider's Auto model without touching the others", () => {
    const next = applyServerSettingsPatch(settings, {
      autoModeModels: { [claude]: { model: "claude-sonnet-5-5" } },
    });
    expect(next.autoModeModels).toEqual({
      [claude]: { model: "claude-sonnet-5-5" },
      [codex]: { model: "gpt-6-astra", options: ultra },
    });
    expect(
      applyServerSettingsPatch(next, { autoModeModels: { [codex]: null } }).autoModeModels,
    ).toEqual({ [claude]: { model: "claude-sonnet-5-5" } });
  });

  it("excludes allowBackground: false instances from Auto background picks while keeping them for interactive chats", () => {
    const reservedSettings: ServerSettings = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [ProviderInstanceId.make("claude_first")]: {
          driver: claude,
          enabled: true,
          allowBackground: false,
        },
      },
    };
    const [second, first, codexAccount] = accounts;
    const interactive = autoModePick({
      settings: reservedSettings,
      accounts,
      projectId: null,
    });
    expect(interactive?.instanceId).toBe(first?.instanceId);

    const background = autoModePick({
      settings: reservedSettings,
      accounts,
      projectId: null,
      background: true,
    });
    expect(background?.instanceId).toBe(second?.instanceId);
    expect(canAccountRun(first!, reservedSettings, null, { background: true })).toBe(false);
    expect(canAccountRun(first!, reservedSettings, null)).toBe(true);
    expect(
      autoModeTarget({
        selection: {
          instanceId: first!.instanceId,
          model: "claude-opus-5-5",
          autoAccount: true,
        },
        started: true,
        settings: reservedSettings,
        accounts: [second!, first!, codexAccount!],
        projectId: null,
        background: true,
      })?.instanceId,
    ).toBe(second?.instanceId);
    expect(
      autoModeTarget({
        selection: {
          instanceId: first!.instanceId,
          model: "claude-opus-5-5",
          autoAccount: true,
        },
        started: true,
        settings: reservedSettings,
        accounts: [first!],
        projectId: null,
        background: true,
      }),
    ).toBeNull();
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
    ["antigravity", "thinking_level", "neon-5.9", "neon-5.10"],
    ["antigravity", "thinking_level", "gemini-4-neon", "gemini-4.1-neon"],
    ["claudeAgent", "effort", "claude-opus-5-9", "claude-opus-5-10"],
    ["codex", "reasoningEffort", "gpt-9-astra", "gpt-10-astra"],
  ] as const;

  it.each(nativeFamilies)(
    "pins the newest supported %s native profile at xhigh",
    (driver, id, older, newer) => {
      const options = [select(id, ["medium", "xhigh"])];
      const destination = account(driver, [model(older, options), model(newer, options)]);

      expect(resolveQuotaAwareAutoProfile(destination)).toEqual({
        instanceId: destination.instanceId,
        model: newer,
        options: [{ id, value: "xhigh" }],
      });
      expect(resolveQuotaAwareAutoProfile(destination, (slug) => slug !== newer)).toEqual({
        instanceId: destination.instanceId,
        model: older,
        options: [{ id, value: "xhigh" }],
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
        model(newer, [select(id, ["high", "max"]), lookalike]),
      ];

      expect(resolveQuotaAwareAutoProfile(account(driver, models))).toBeNull();
    },
  );

  it("skips a newer model whose xhigh choice is prompt-injected", () => {
    const descriptor = select("effort", ["xhigh"]);
    const destination = account("claudeAgent", [
      model("claude-opus-5-9", [descriptor]),
      model("claude-opus-5-10", [{ ...descriptor, promptInjectedValues: ["xhigh"] }]),
    ]);

    expect(resolveQuotaAwareAutoProfile(destination)?.model).toBe("claude-opus-5-9");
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

  it("falls back from Antigravity's Neon to Claude Opus, at xhigh only where offered", () => {
    const thinking = (values: ReadonlyArray<string>) => [select("thinking_level", values)];
    const models = [
      model("gemini-4-neon", thinking(["high", "xhigh"])),
      model("claude-opus-5-9", thinking(["low", "high", "xhigh"])),
      model("claude-opus-5-10", thinking(["low", "high"])),
      { ...model("agy-opus", thinking(["low", "xhigh"])), nativeModelFamily: "claude-5.10-opus" },
    ];
    const destination = account("antigravity", models);
    const noNeon = (slug: string) => slug !== "gemini-4-neon";

    expect(resolveQuotaAwareAutoProfile(destination)?.model).toBe("gemini-4-neon");
    expect(resolveQuotaAwareAutoProfile(destination, noNeon)).toEqual({
      instanceId: destination.instanceId,
      model: "agy-opus",
      options: [{ id: "thinking_level", value: "xhigh" }],
    });
    expect(
      resolveQuotaAwareAutoProfile(destination, (slug) => noNeon(slug) && slug !== "agy-opus"),
    ).toEqual({ instanceId: destination.instanceId, model: "claude-opus-5-10" });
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

  describe("capability tiers", () => {
    const efforts = ["low", "medium", "high", "xhigh", "max"];
    const claudeModels = [
      model("claude-opus-5-5", [select("effort", efforts)]),
      model("claude-sonnet-5-5", [select("effort", efforts)]),
      model("claude-sonnet-5-4", [select("effort", efforts)]),
      model("claude-haiku-5-5", [select("effort", efforts)]),
    ];
    const codexModels = [
      model("gpt-6-astra", [select("reasoningEffort", efforts)]),
      model("gpt-6-sol", [select("reasoningEffort", efforts)]),
      model("gpt-5-sol", [select("reasoningEffort", efforts)]),
      model("gpt-6-luna", [select("reasoningEffort", efforts)]),
    ];
    const first = (
      destination: ReturnType<typeof account>,
      tier: Parameters<typeof resolveQuotaAwareAutoProfiles>[3],
      accepts: (slug: string) => boolean = () => true,
    ) => resolveQuotaAwareAutoProfiles(destination, accepts, [], tier)[0];

    it("runs a standard Claude worker on the newest Sonnet at medium", () => {
      const destination = account("claudeAgent", claudeModels);
      expect(first(destination, "standard")).toEqual({
        instanceId: destination.instanceId,
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "medium" }],
      });
    });

    it("runs a standard Codex worker on the newest Sol at medium", () => {
      const destination = account("codex", codexModels);
      expect(first(destination, "standard")).toEqual({
        instanceId: destination.instanceId,
        model: "gpt-6-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      });
    });

    it("runs a fast worker on Haiku or Luna at low", () => {
      const claude = account("claudeAgent", claudeModels);
      const codex = account("codex", codexModels);
      expect(first(claude, "fast")).toMatchObject({
        model: "claude-haiku-5-5",
        options: [{ id: "effort", value: "low" }],
      });
      expect(first(codex, "fast")).toMatchObject({
        model: "gpt-6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      });
    });

    it("keeps today's profile for deep and defaults to it", () => {
      const destination = account("claudeAgent", claudeModels);
      const deep = {
        instanceId: destination.instanceId,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "xhigh" }],
      };
      expect(first(destination, "deep")).toEqual(deep);
      expect(first(destination, undefined)).toEqual(deep);
    });

    it("runs frontier on the top profile at the highest offered effort, never a prompt-injected one", () => {
      const injected = { ...select("effort", efforts), promptInjectedValues: ["max"] };
      const destination = account("claudeAgent", [model("claude-opus-5-5", [injected])]);
      expect(first(destination, "frontier")).toMatchObject({
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "xhigh" }],
      });
      const open = account("claudeAgent", [model("claude-opus-5-5", [select("effort", efforts)])]);
      expect(first(open, "frontier")?.options).toEqual([{ id: "effort", value: "max" }]);
    });

    it("falls up to the deep profile when no standard family is listed or accepted", () => {
      const destination = account("claudeAgent", claudeModels);
      expect(first(destination, "standard", (slug) => slug.includes("opus"))).toMatchObject({
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "xhigh" }],
      });
    });

    it("runs other drivers' top profile at medium, or high when medium is not offered", () => {
      const thinking = (values: ReadonlyArray<string>) => [select("thinking_level", values)];
      const withMedium = account("antigravity", [
        model("gemini-4-neon", thinking(["medium", "high", "xhigh"])),
      ]);
      const withoutMedium = account("antigravity", [
        model("gemini-4-neon", thinking(["high", "xhigh"])),
      ]);
      expect(first(withMedium, "standard")?.options).toEqual([
        { id: "thinking_level", value: "medium" },
      ]);
      expect(first(withoutMedium, "standard")?.options).toEqual([
        { id: "thinking_level", value: "high" },
      ]);
    });

    it("lets a requested effort win over the tier's", () => {
      const destination = account("claudeAgent", claudeModels);
      const [profile] = resolveQuotaAwareAutoProfiles(
        destination,
        () => true,
        [{ id: "effort", value: "high" }],
        "standard",
      );
      expect(profile).toMatchObject({
        model: "claude-sonnet-5-5",
        options: [{ id: "effort", value: "high" }],
      });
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
