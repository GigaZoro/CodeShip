import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  REASONING_EFFORT_OPTION_IDS,
  type ModelCapabilities,
} from "@t3tools/contracts/model";
import type { AutoCapabilityTier, ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProviderModel,
} from "@t3tools/contracts/provider";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type AutoModeModel,
  globalIdleCompaction,
  type IdleCompactionMode,
  isProviderInstanceBackgroundAllowed,
  isUnconfiguredDefaultInstanceEnabled,
  type ModelPreferences,
  type ProjectScopedServerSettingKey,
  ProjectSettingsOverrides,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
  withIdleCompaction,
} from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { deepMerge } from "./Struct.ts";
import { fromLenientJson } from "./schemaJson.ts";
import {
  acceptedOptionSelections,
  antigravityModelFamily,
  createModelSelection,
  optionSelectionProblem,
  readCustomModelEntries,
  resolveSelectableModel,
  type SelectableModelOption,
} from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

// Only observability: a value the server migrates on load elsewhere in the file must not drop it.
const ServerObservabilitySettingsJson = fromLenientJson(
  Schema.Struct({ observability: ServerSettings.fields.observability }),
);
const decodeServerObservabilitySettingsJson = Schema.decodeUnknownOption(
  ServerObservabilitySettingsJson,
);

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  const generator = textGeneratorForSelection(settings, selection.instanceId);
  if (generator !== undefined) return generator.enabled;
  const instanceConfig = Object.hasOwn(settings.providerInstances, selection.instanceId)
    ? settings.providerInstances[selection.instanceId]
    : undefined;
  if (instanceConfig !== undefined) {
    return resolveProviderInstanceEnabled(instanceConfig);
  }

  return isUnconfiguredDefaultInstanceEnabled(selection.instanceId);
}

const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "muse",
  "pi",
  "opencode",
  "antigravity",
].map((driver) => ProviderDriverKind.make(driver));

/** Configured instances come after every default instance, so they only win when no default qualifies. */
export function fallbackTextGenerationModelSelection(
  providerInstances: ServerSettings["providerInstances"],
  isEnabled: (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: string) => boolean,
  options?: { readonly defaultModelSelection?: ModelSelection | null },
): ModelSelection | null {
  const threadDefault = options?.defaultModelSelection;
  // The thread default's custom model wins on its instance; the driver default still serves when that model is unusable.
  const selectionsFor = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const config = providerInstances[instanceId]?.config as { customModels?: unknown } | undefined;
    const driverDefault = { instanceId, model: defaultTextGenerationModel(driver) };
    return threadDefault?.instanceId === instanceId &&
      readCustomModelEntries(config?.customModels).some(
        (entry) => entry.slug === threadDefault.model,
      )
      ? [threadDefault, driverDefault]
      : [driverDefault];
  };
  const candidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...Object.entries(providerInstances).flatMap(([instanceId, instance]) =>
      TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
        ? [[ProviderInstanceId.make(instanceId), instance.driver] as const]
        : [],
    ),
  ];
  for (const [instanceId, driver] of candidates) {
    for (const selection of selectionsFor(instanceId, driver)) {
      if (isEnabled(instanceId, driver, selection.model)) return selection;
    }
  }
  return null;
}

function defaultTextGenerationModel(driver: ProviderDriverKind): string {
  return (
    DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_TEXT_GENERATION_MODEL
  );
}

// Only these drivers report a usage-limit reset time and a rejected login, which failover needs to
// skip an account that cannot run.
export const ACCOUNT_FAILOVER_DRIVERS = ["codex", "claudeAgent", "muse", "antigravity"] as const;
export type AccountFailoverDriver = (typeof ACCOUNT_FAILOVER_DRIVERS)[number];
const accountFailoverDrivers: ReadonlySet<string> = new Set(ACCOUNT_FAILOVER_DRIVERS);

export const supportsAccountFailover = (driver: ProviderDriverKind): boolean =>
  accountFailoverDrivers.has(driver);

// Their native subagent tools or orchestration capabilities let Auto's coordinator delegate work.
const AUTO_COORDINATOR_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
]);

export const supportsAutoCoordinator = (driver: ProviderDriverKind): boolean =>
  AUTO_COORDINATOR_DRIVERS.has(driver);

/** Saved failover order first, then the instances it does not list in their given order. */
export function orderProviderInstancesForFailover<
  T extends { readonly instanceId: ProviderInstanceId },
>(order: ReadonlyArray<ProviderInstanceId>, instances: ReadonlyArray<T>): ReadonlyArray<T> {
  const rank = new Map(order.map((instanceId, index) => [instanceId, index]));
  return instances
    .map((instance, index) => ({
      instance,
      rank: rank.get(instance.instanceId) ?? order.length + index,
    }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ instance }) => instance);
}

type AutoModeSettings = Pick<
  ServerSettings,
  | "autoModeProvider"
  | "autoModeModels"
  | "providerInstanceFailoverOrder"
  | "providerInstances"
  | "projectSettingsOverrides"
>;

type RunnableAccount = Pick<
  ServerProvider,
  "instanceId" | "enabled" | "installed" | "status" | "auth" | "availability"
>;

type AutoModeAccount = RunnableAccount & {
  readonly driver: ProviderDriverKind;
  readonly models: ReadonlyArray<
    SelectableModelOption & {
      readonly capabilities?: ModelCapabilities | null | undefined;
      readonly nativeModelFamily?: string | undefined;
      readonly isDefault?: boolean | undefined;
      readonly isCustom?: boolean | undefined;
      readonly isLegacy?: boolean | undefined;
    }
  >;
};

function isAccountEnabledIn(
  account: RunnableAccount,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  options?: { readonly background?: boolean | undefined },
): boolean {
  return (
    account.enabled &&
    resolveProjectProviderInstanceEnabled(settings, projectId, account.instanceId) &&
    (options?.background !== true ||
      isProviderInstanceBackgroundAllowed(settings, account.instanceId))
  );
}

/** Whether the account itself can take turns, before its machine's settings for a project. */
export function isAccountReady(account: RunnableAccount): boolean {
  return (
    account.enabled &&
    account.installed &&
    account.status !== "error" &&
    account.auth.status !== "unauthenticated" &&
    isProviderAvailable(account)
  );
}

/**
 * Whether this account can take a turn in the project (null: on this machine), usage limits and
 * models aside.
 */
export function canAccountRun(
  account: RunnableAccount,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  options?: { readonly background?: boolean | undefined },
): boolean {
  return isAccountReady(account) && isAccountEnabledIn(account, settings, projectId, options);
}

/** Auto's primary provider, or null while Auto mode is off. */
export function activeAutoModeProvider(settings: AutoModeSettings): ProviderDriverKind | null {
  const driver = settings.autoModeProvider;
  return driver !== null && supportsAccountFailover(driver) ? driver : null;
}

/** What Auto runs on `driver`: its Auto model, else the provider's default model. */
export function autoModeModelFor(
  settings: Pick<ServerSettings, "autoModeModels">,
  driver: ProviderDriverKind,
): AutoModeModel | null {
  const model = settings.autoModeModels[driver] ?? DEFAULT_MODEL_BY_PROVIDER[driver];
  return model === undefined ? null : typeof model === "string" ? { model } : model;
}

// Both `claude-opus-5-5` and the older `claude-4.6-opus` naming.
const claudeFamily = (name: string) =>
  new RegExp(
    `^(?:claude[ -])?(?:(\\d+(?:[.-]\\d+)*)[ -])?${name}\\b(?:[ .-]+(\\d+(?:[.-]\\d+)*))?`,
    "i",
  );
const CLAUDE_OPUS_FAMILY = claudeFamily("opus");
const codexFamily = (name: string) =>
  new RegExp(`^(?:openai\\.)?gpt[ -](\\d+(?:\\.\\d+)*)[ -]${name}\\b`, "i");

interface NativeAutoProfile {
  readonly family: RegExp;
  readonly optionId: string;
  /** "required" skips a model without xhigh; "offered" sets xhigh only where the model lists it. */
  readonly xhigh: "required" | "offered";
}

/** Each driver's Auto profiles, best first. */
const NATIVE_AUTO_PROFILES = new Map<string, ReadonlyArray<NativeAutoProfile>>([
  [
    "antigravity",
    [
      {
        family: /^gemini-(?:(\d+(?:[.-]\d+)*)-)?neon\b(?:[.-]+(\d+(?:[.-]\d+)*))?/i,
        optionId: "thinking_level",
        xhigh: "required",
      },
      // Claude draws on Antigravity's third-party quota, apart from Gemini's, and may list no xhigh.
      { family: CLAUDE_OPUS_FAMILY, optionId: "thinking_level", xhigh: "offered" },
    ],
  ],
  ["claudeAgent", [{ family: CLAUDE_OPUS_FAMILY, optionId: "effort", xhigh: "required" }]],
  [
    "codex",
    [
      {
        family: codexFamily("astra"),
        optionId: "reasoningEffort",
        xhigh: "required",
      },
    ],
  ],
]);

/** The cheaper families a driver offers below its Auto profile; drivers without one run the top profile. */
const NATIVE_TIER_FAMILIES = new Map<
  string,
  Readonly<Record<"standard" | "fast", NativeAutoProfile>>
>([
  [
    "claudeAgent",
    {
      standard: { family: claudeFamily("sonnet"), optionId: "effort", xhigh: "offered" },
      fast: { family: claudeFamily("haiku"), optionId: "effort", xhigh: "offered" },
    },
  ],
  [
    "codex",
    {
      standard: {
        family: codexFamily("sol"),
        optionId: "reasoningEffort",
        xhigh: "offered",
      },
      fast: {
        family: codexFamily("luna"),
        optionId: "reasoningEffort",
        xhigh: "offered",
      },
    },
  ],
]);

const TIER_EFFORT_CHOICES: Readonly<
  Record<"fast" | "standard" | "frontier", ReadonlyArray<string>>
> = {
  fast: ["low", "medium"],
  standard: ["medium", "high"],
  frontier: ["ultra", "max", "xhigh"],
};

type AutoProfileModel = Pick<ServerProviderModel, "slug"> & {
  readonly nativeModelFamily?: ServerProviderModel["nativeModelFamily"] | undefined;
  readonly isDefault?: ServerProviderModel["isDefault"] | undefined;
  readonly capabilities?: ServerProviderModel["capabilities"] | undefined;
  readonly isCustom?: ServerProviderModel["isCustom"] | undefined;
  readonly isLegacy?: ServerProviderModel["isLegacy"] | undefined;
};

interface AutoProfileAccount {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly models: ReadonlyArray<AutoProfileModel>;
}

export function supportsNativeAutoOptions(
  model: AutoProfileModel,
  options: NonNullable<ModelSelection["options"]>,
): boolean {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  return options.every((option) => {
    const descriptor = descriptors.find((d) => d.id === option.id);
    return (
      !optionSelectionProblem(option, descriptors) &&
      !(
        descriptor?.type === "select" &&
        typeof option.value === "string" &&
        descriptor.promptInjectedValues?.includes(option.value)
      )
    );
  });
}

/** The first of `choices` the select option `optionId` offers on `model`, never a prompt-injected one. */
function offeredChoice(
  model: AutoProfileModel,
  optionId: string,
  choices: ReadonlyArray<string>,
): string | undefined {
  const option = model.capabilities?.optionDescriptors?.find((entry) => entry.id === optionId);
  if (option?.type !== "select") return undefined;
  return choices.find(
    (choice) =>
      option.options.some((offered) => offered.id === choice) &&
      !option.promptInjectedValues?.includes(choice),
  );
}

function fallbackAutoProfiles(
  account: AutoProfileAccount,
  acceptsModel: (slug: string) => boolean,
  required: NonNullable<ModelSelection["options"]> = [],
  effortChoices?: ReadonlyArray<string>,
): ModelSelection[] {
  const preference = (model: AutoProfileModel) => (model.isDefault ? 0 : model.isLegacy ? 2 : 1);
  return account.models
    .filter((m) => acceptsModel(m.slug) && supportsNativeAutoOptions(m, required))
    .sort((a, b) => preference(a) - preference(b))
    .map((m) => {
      const effortOption =
        effortChoices === undefined
          ? undefined
          : m.capabilities?.optionDescriptors?.find(
              (d) =>
                d.type === "select" &&
                (d.role === "reasoning" || REASONING_EFFORT_OPTION_IDS.includes(d.id)),
            );
      const effort =
        effortOption === undefined ||
        effortChoices === undefined ||
        required.some((option) => option.id === effortOption.id)
          ? undefined
          : offeredChoice(m, effortOption.id, effortChoices);
      const options =
        effortOption !== undefined && effort !== undefined
          ? [{ id: effortOption.id, value: effort }, ...required]
          : required.length > 0
            ? required
            : undefined;
      return createModelSelection(account.instanceId, m.slug, options);
    });
}

/** A driver without a native profile: its default, else a current model, else a legacy one. */
export function fallbackAutoProfile(
  account: AutoProfileAccount,
  acceptsModel: (slug: string) => boolean,
  required: NonNullable<ModelSelection["options"]> = [],
): ModelSelection | null {
  return fallbackAutoProfiles(account, acceptsModel, required)[0] ?? null;
}

/** The newest model of `profile`'s family on `account` that it accepts. */
function nativeAutoProfile(
  account: AutoProfileAccount,
  profile: NativeAutoProfile,
  acceptsModel: (slug: string) => boolean,
  required: NonNullable<ModelSelection["options"]> = [],
  effortChoices?: ReadonlyArray<string>,
): ModelSelection | null {
  const requested = required.find((o) => o.id === profile.optionId);
  if (requested !== undefined && typeof requested.value !== "string") return null;
  const eligible = account.models.flatMap((model) => {
    if (model.isCustom || !acceptsModel(model.slug)) return [];
    const identity =
      account.driver === "antigravity"
        ? (antigravityModelFamily(model.slug) ?? model.nativeModelFamily)
        : model.slug;
    const match = identity === undefined ? null : profile.family.exec(identity);
    if (match === null || !supportsNativeAutoOptions(model, required)) return [];
    const version = (match[1] ?? match[2] ?? "").replaceAll("-", ".");
    if (requested !== undefined) {
      return [{ model, xhigh: false, version }];
    }
    const option = model.capabilities?.optionDescriptors?.find(
      (option) => option.id === profile.optionId,
    );
    const xhigh =
      option?.type === "select" &&
      option.options.some((choice) => choice.id === "xhigh") &&
      !option.promptInjectedValues?.includes("xhigh");
    return xhigh || profile.xhigh === "offered" ? [{ model, xhigh, version }] : [];
  });
  const [preferred] = eligible.sort(
    (left, right) =>
      right.version.localeCompare(left.version, "en", { numeric: true }) ||
      Number(right.xhigh) - Number(left.xhigh) ||
      Number(right.model.isDefault === true) - Number(left.model.isDefault === true),
  );
  if (preferred === undefined) return null;
  const effort =
    effortChoices === undefined
      ? preferred.xhigh
        ? "xhigh"
        : undefined
      : offeredChoice(preferred.model, profile.optionId, effortChoices);
  const options =
    requested !== undefined
      ? required
      : effort !== undefined
        ? [{ id: profile.optionId, value: effort }, ...required]
        : required.length > 0
          ? required
          : undefined;
  return createModelSelection(account.instanceId, preferred.model.slug, options);
}

/**
 * Each Auto profile `account` offers for fresh work, best first, as a choice that yields null when
 * it accepts none of that profile's models. The caller decides which accounts may run and verifies
 * required options at dispatch.
 */
export function quotaAwareAutoProfiles(
  account: AutoProfileAccount,
  acceptsModel: (slug: string) => boolean = () => true,
  required: NonNullable<ModelSelection["options"]> = [],
): ReadonlyArray<() => ModelSelection | null> {
  const native = NATIVE_AUTO_PROFILES.get(account.driver);
  return native === undefined
    ? [() => fallbackAutoProfile(account, acceptsModel, required)]
    : native.map((profile) => () => nativeAutoProfile(account, profile, acceptsModel, required));
}

/**
 * The best rank any account fills, on the first account (in the order given) that fills it, so a
 * lesser choice on an earlier account never beats a better one on a later account.
 */
export function firstByRank<T>(ranked: ReadonlyArray<ReadonlyArray<() => T | null>>): T | null {
  for (let rank = 0; rank < Math.max(0, ...ranked.map((choices) => choices.length)); rank++) {
    for (const choices of ranked) {
      const choice = choices[rank]?.() ?? null;
      if (choice !== null) return choice;
    }
  }
  return null;
}

/**
 * Whether Auto mode should resolve `account` through its ranked native Auto profiles instead of
 * `auto.model`: no Auto model is saved for the driver, the driver has native profiles, and the
 * account does not list the provider's default slug directly (for example Antigravity's
 * `antigravity-default` placeholder alias).
 */
function usesNativeAutoProfiles(
  settings: Pick<ServerSettings, "autoModeModels">,
  account: Pick<AutoProfileAccount, "driver" | "models">,
  auto: AutoModeModel,
): boolean {
  return (
    settings.autoModeModels[account.driver] === undefined &&
    NATIVE_AUTO_PROFILES.has(account.driver) &&
    !account.models.some((candidate) => candidate.slug === auto.model)
  );
}

/**
 * Ranked native Auto profile choices for `account` when no Auto model is saved for its driver and
 * its catalog does not list the default slug directly; null when `autoModeModelFor` applies.
 */
export function autoModeProfileSelections(
  settings: Pick<ServerSettings, "autoModeModels">,
  account: AutoProfileAccount,
  acceptsModel: (slug: string) => boolean = () => true,
): ReadonlyArray<() => ModelSelection | null> | null {
  const auto = autoModeModelFor(settings, account.driver);
  if (auto === null || !usesNativeAutoProfiles(settings, account, auto)) return null;
  return quotaAwareAutoProfiles(account, acceptsModel);
}

/**
 * What Auto runs on `driver` across `accounts` (for UI display and defaults): the saved Auto
 * model, else the top native Auto profile when accounts do not list the default slug directly,
 * else `autoModeModelFor`.
 */
export function effectiveAutoModeModelFor(
  settings: Pick<ServerSettings, "autoModeModels">,
  driver: ProviderDriverKind,
  accounts: ReadonlyArray<AutoProfileAccount>,
): AutoModeModel | null {
  const auto = autoModeModelFor(settings, driver);
  if (auto === null || settings.autoModeModels[driver] !== undefined) return auto;
  const pick = firstByRank(
    accounts
      .filter((account) => account.driver === driver)
      .map((account) => autoModeProfileSelections(settings, account) ?? []),
  );
  return pick === null
    ? auto
    : { model: pick.model, ...(pick.options?.length ? { options: pick.options } : {}) };
}

/**
 * Each profile `account` offers for fresh work at `tier`, best first. `deep` is the driver's Auto
 * profile at xhigh. `frontier` is the same at the highest effort offered. `standard` and `fast` run
 * the driver's cheaper family at a lower effort, or its top profile at a lower effort when it has
 * none, and climb to the next tier up when the account offers no model of that family.
 */
export function resolveQuotaAwareAutoProfiles(
  account: AutoProfileAccount,
  acceptsModel: (slug: string) => boolean = () => true,
  required: NonNullable<ModelSelection["options"]> = [],
  tier: AutoCapabilityTier = "deep",
): ModelSelection[] {
  const native = NATIVE_AUTO_PROFILES.get(account.driver);
  const topProfiles = (effortChoices?: ReadonlyArray<string>) =>
    native === undefined
      ? fallbackAutoProfiles(account, acceptsModel, required, effortChoices)
      : native.flatMap((profile) => {
          const selection = nativeAutoProfile(
            account,
            profile,
            acceptsModel,
            required,
            effortChoices,
          );
          return selection === null ? [] : [selection];
        });
  if (tier === "deep") return topProfiles();
  if (tier === "frontier") return topProfiles(TIER_EFFORT_CHOICES.frontier);
  const families = NATIVE_TIER_FAMILIES.get(account.driver);
  if (families === undefined) return topProfiles(TIER_EFFORT_CHOICES.standard);
  for (const step of tier === "fast" ? (["fast", "standard"] as const) : (["standard"] as const)) {
    const selection = nativeAutoProfile(
      account,
      families[step],
      acceptsModel,
      required,
      TIER_EFFORT_CHOICES[step],
    );
    if (selection !== null) return [selection];
  }
  return topProfiles();
}

export function resolveQuotaAwareAutoProfile(
  account: AutoProfileAccount,
  acceptsModel: (slug: string) => boolean = () => true,
  required: NonNullable<ModelSelection["options"]> = [],
): ModelSelection | null {
  return firstByRank([quotaAwareAutoProfiles(account, acceptsModel, required)]);
}

export function isAutoModePickSelected(
  selection: ModelSelection | null | undefined,
  pick: ModelSelection | null,
): boolean {
  return (
    pick !== null &&
    (pick.quotaAwareAuto === true
      ? selection?.quotaAwareAuto === true
      : selection?.autoAccount === true && selection?.quotaAwareAuto !== true)
  );
}

interface AutoModeInput {
  readonly quotaAwareAuto?: boolean;
  readonly settings: AutoModeSettings;
  readonly accounts: ReadonlyArray<AutoModeAccount>;
  /** Where the thread runs; null for this machine's settings. */
  readonly projectId: ProjectId | null;
  /** True for background, scheduled, failover, and delegated/agent runs. */
  readonly background?: boolean | undefined;
}

/**
 * Auto's model on its primary provider (`lockedDriver` for a thread that already ran), with the
 * accounts enabled in the project in the order tried, those that can run first; null while Auto
 * cannot run.
 */
function autoModeRun(input: AutoModeInput, lockedDriver: ProviderDriverKind | null) {
  const primary = activeAutoModeProvider(input.settings);
  const driver = primary === null ? null : (lockedDriver ?? primary);
  if (driver === null || !supportsAccountFailover(driver)) return null;
  const auto = autoModeModelFor(input.settings, driver);
  if (auto === null) return null;
  const enabled = orderProviderInstancesForFailover(
    input.settings.providerInstanceFailoverOrder,
    input.accounts.filter(
      (candidate) =>
        candidate.driver === driver &&
        isAccountEnabledIn(candidate, input.settings, input.projectId, {
          background: input.background,
        }),
    ),
  );
  if (enabled.length === 0) return null;
  // While none can run (as the server starts, before any check finishes), every enabled one is
  // tried, so the turn goes to one that lists the model and its provider reports what it lacks.
  const runnable = enabled.filter((candidate) =>
    canAccountRun(candidate, input.settings, input.projectId, {
      background: input.background,
    }),
  );
  return { auto, accounts: runnable.length > 0 ? runnable : enabled };
}

/**
 * `auto` on `account`, by the id its catalog gives the model when it lists it, with the saved
 * options that model still offers.
 */
function autoModeSelection(account: AutoModeAccount, auto: AutoModeModel): ModelSelection {
  const model = resolveSelectableModel(account.driver, auto.model, account.models) ?? auto.model;
  const descriptors = account.models.find((candidate) => candidate.slug === model)?.capabilities
    ?.optionDescriptors;
  return {
    ...createModelSelection(
      account.instanceId,
      model,
      acceptedOptionSelections(descriptors, auto.options),
    ),
    autoAccount: true,
  };
}

function pickAutoModeAccount(
  settings: AutoModeInput["settings"],
  run: NonNullable<ReturnType<typeof autoModeRun>>,
): ModelSelection | null {
  const choice = firstByRank(
    run.accounts.map((candidate) =>
      usesNativeAutoProfiles(settings, candidate, run.auto)
        ? quotaAwareAutoProfiles(candidate)
        : [
            () =>
              resolveSelectableModel(candidate.driver, run.auto.model, candidate.models) !== null
                ? autoModeSelection(candidate, run.auto)
                : null,
          ],
    ),
  );
  if (choice !== null) return { ...choice, autoAccount: true };
  // With no catalog listing the model (one still loading), the first account runs it and its
  // provider reports what it lacks.
  return run.accounts[0] === undefined ? null : autoModeSelection(run.accounts[0], run.auto);
}

/**
 * What a new Auto thread starts on, or null while Auto cannot run: the primary provider's Auto
 * model on its first account that can run in the project and offers that model.
 */
export function autoModePick(input: AutoModeInput): ModelSelection | null {
  if (input.quotaAwareAuto) {
    const first = input.accounts.find(
      (account) =>
        isAccountEnabledIn(account, input.settings, input.projectId) && account.models.length > 0,
    );
    return {
      instanceId: first?.instanceId ?? ProviderInstanceId.make("auto"),
      model: first?.models[0]?.slug ?? "auto",
      quotaAwareAuto: true,
    };
  }
  const run = autoModeRun(input, null);
  return run === null ? null : pickAutoModeAccount(input.settings, run);
}

/**
 * What turning Auto on for `selection` runs, or null where Auto cannot run. A new thread starts
 * as `autoModePick` says; a thread that already ran keeps its provider and account (or another
 * background-allowed account on the same provider when running in background off a firewalled
 * account) and runs that provider's Auto model and options.
 */
export function autoModeTarget(
  input: AutoModeInput & { readonly selection: ModelSelection; readonly started: boolean },
): ModelSelection | null {
  if (input.quotaAwareAuto)
    return input.started
      ? null
      : {
          instanceId: input.selection.instanceId,
          model: input.selection.model,
          quotaAwareAuto: true,
        };
  if (!input.started) return autoModePick(input);
  const own = input.accounts.find((account) => account.instanceId === input.selection.instanceId);
  const run = own === undefined ? null : autoModeRun(input, own.driver);
  if (own === undefined || run === null) return null;
  if (
    input.background === true &&
    !isProviderInstanceBackgroundAllowed(input.settings, own.instanceId)
  ) {
    return pickAutoModeAccount(input.settings, run);
  }
  if (usesNativeAutoProfiles(input.settings, own, run.auto)) {
    const choice = firstByRank([quotaAwareAutoProfiles(own)]);
    if (choice !== null) return { ...choice, autoAccount: true };
  }
  return autoModeSelection(own, run.auto);
}

/** What an Auto pick runs (see `autoModeTarget`); with Auto mode off, it runs as it names. */
export function resolveAutoModelSelection(
  input: AutoModeInput & { readonly selection: ModelSelection; readonly started: boolean },
): ModelSelection {
  if (input.selection.quotaAwareAuto === true || input.selection.autoAccount !== true) {
    return input.selection;
  }
  return autoModeTarget(input) ?? input.selection;
}

/**
 * A machine with no default model of its own runs the default saved on another machine,
 * as long as it can run that model. `preferredEnvironmentId` wins when machines disagree.
 */
export function resolveInheritedDefaultModelSelection(input: {
  readonly configs: ReadonlyMap<
    EnvironmentId,
    {
      readonly settings: ServerSettings;
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly environment?: { readonly capabilities: { readonly quotaAwareAuto?: boolean } };
    }
  >;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly preferredEnvironmentId: EnvironmentId | null;
}): ModelSelection | null {
  const target = input.configs.get(input.environmentId);
  if (target === undefined) return null;
  const sources = [...input.configs]
    .filter(([environmentId]) => environmentId !== input.environmentId)
    .sort(
      ([left], [right]) =>
        Number(right === input.preferredEnvironmentId) -
        Number(left === input.preferredEnvironmentId),
    );
  for (const [, source] of sources) {
    const selection = source.settings.defaultModelSelection;
    if (selection === null) continue;
    if (selection.quotaAwareAuto === true) {
      if (target.environment?.capabilities.quotaAwareAuto === true) return selection;
      continue;
    }
    const driver = source.providers.find(
      (provider) => provider.instanceId === selection.instanceId,
    )?.driver;
    if (driver === undefined) continue;
    const runnable = target.providers.flatMap((provider) => {
      const ready =
        provider.driver === driver && canAccountRun(provider, target.settings, input.projectId);
      const model = ready ? resolveSelectableModel(driver, selection.model, provider.models) : null;
      return model === null ? [] : [{ instanceId: provider.instanceId, model }];
    });
    const match =
      runnable.find((candidate) => candidate.instanceId === selection.instanceId) ?? runnable[0];
    if (match) return { ...selection, ...match };
  }
  return null;
}

/** A text generator, or a provider whose snapshot can generate text; no snapshots trusts settings. */
function isTextGenerationTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  if (providers === undefined || textGeneratorForSelection(settings, instanceId) !== undefined) {
    return true;
  }
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return (
    provider?.enabled === true &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
  );
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;
  if (selection?.quotaAwareAuto === true) return selection;
  return selection &&
    resolveTextGenerationSelectionEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

export function resolveReviewGuideModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.reviewGuideModelSelection;
  if (selection?.quotaAwareAuto === true) return selection;
  // Text generators cannot investigate a checkout, so they never write review guides.
  return selection &&
    textGeneratorForSelection(settings, selection.instanceId) === undefined &&
    resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : resolveSourceControlWriterModelSelection(settings, providers, projectId);
}

/** Transcript cleanup follows the text generation model unless its own usable model is set. */
export function resolveSpeechPostProcessingModelSelection(
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const selection = settings.speechPostProcessingModelSelection;
  return selection &&
    isModelSelectionProviderEnabled(settings, selection) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpLogsUrl: string | undefined;
}

function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
    otlpLogsUrl: normalizePersistedServerSettingString(input.observability?.otlpLogsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerObservabilitySettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }
  return Object.fromEntries(next);
}

// Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key.
const byHost = (tokens: unknown) =>
  Object.fromEntries(
    Object.entries(Predicate.isObject(tokens) ? tokens : {}).map(([host, token]) => [
      host.trim().toLowerCase(),
      token,
    ]),
  );

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

function pickOverrideKeys(entry: ProjectSettingsOverrides | undefined, known: boolean) {
  return Object.fromEntries(
    Object.entries<unknown>(entry ?? {}).filter(
      ([key]) => knownProjectOverrideKeys.has(key) === known,
    ),
  );
}

// Older clients omit providerInstances during whole-entry replacement; preserve it to avoid wiping overrides.
function mergeProjectSettingsOverridesPatch(
  current: Readonly<Record<string, ProjectSettingsOverrides>>,
  patch: Readonly<Record<string, ProjectSettingsOverrides | null>>,
): Record<string, ProjectSettingsOverrides> {
  const next = new Map(Object.entries(current));
  for (const [projectId, entry] of Object.entries(patch)) {
    if (entry === null) {
      next.delete(projectId);
      continue;
    }
    const storedProviderInstances = current[projectId]?.providerInstances;
    next.set(projectId, {
      // Preserve downgraded storage, but reject new unknown writes so clients can detect unsupported settings.
      ...pickOverrideKeys(current[projectId], false),
      ...pickOverrideKeys(entry, true),
      ...(Object.hasOwn(entry, "providerInstances") || storedProviderInstances === undefined
        ? {}
        : { providerInstances: storedProviderInstances }),
    });
  }
  return Object.fromEntries(next);
}

export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }
    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }
    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }
  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

function translateLegacyProjectOverridePatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
    ...rest
  } = patch;
  if (
    projectAgentBrowserAccessOverrides === undefined &&
    projectAutoPullOverrides === undefined &&
    projectScriptOverrides === undefined
  ) {
    return patch;
  }
  const currentEntries: Readonly<Record<string, ProjectSettingsOverrides>> =
    current.projectSettingsOverrides;
  const entries = new Map<string, ProjectSettingsOverrides | null>(
    Object.entries(rest.projectSettingsOverrides ?? {}),
  );
  // Canonical entries outrank legacy maps, including deliberately omitted keys.
  const canonicalProjectIds = new Set(Object.keys(rest.projectSettingsOverrides ?? {}));
  const applyKey = <K extends ProjectScopedServerSettingKey>(
    map: Readonly<Record<string, ProjectSettingsOverrides[K] | null>> | undefined,
    key: K,
  ) => {
    if (map === undefined) return;
    for (const [projectId, value] of Object.entries(map)) {
      if (canonicalProjectIds.has(projectId)) continue;
      const entry: ProjectSettingsOverrides = {
        ...(entries.get(projectId) ?? currentEntries[projectId]),
      };
      if (value === null || value === undefined) {
        delete entry[key];
      } else {
        entry[key] = value;
      }
      entries.set(projectId, Object.keys(entry).length === 0 ? null : entry);
    }
  };
  applyKey(projectAgentBrowserAccessOverrides, "enableAgentBrowserAccess");
  applyKey(projectAutoPullOverrides, "defaultAutoPull");
  applyKey(projectScriptOverrides, "defaultProjectScripts");
  return {
    ...rest,
    projectSettingsOverrides: Object.fromEntries(entries),
  } as ServerSettingsPatch;
}

/**
 * A client from before `idleCompaction` patches the old boolean switch. Turning
 * it off keeps "Never" rather than reverting to the default.
 */
function patchedIdleCompaction(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): IdleCompactionMode {
  if (patch.idleCompaction !== undefined) return patch.idleCompaction;
  const legacy = patch.compactIdleThreads;
  if (legacy === undefined) return globalIdleCompaction(current);
  if (typeof legacy === "string") return legacy;
  if (legacy) return "beforeCacheExpires";
  return globalIdleCompaction(current) === "off" ? "off" : "onReturn";
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  rawPatch: ServerSettingsPatch,
): ServerSettings {
  const patch = translateLegacyProjectOverridePatch(current, rawPatch);
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    migrateModelPreferences,
    setModelFavorites,
    setModelsHidden,
    setProviderModelOrder,
    providerModelPreferences,
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    usageLimitSources: usageLimitSourcesPatch,
    textGenerators: textGeneratorsPatch,
    secretProviders: secretProvidersPatch,
    sourceControlHosts: sourceControlHostsPatch,
    usagePriceOverrides: usagePriceOverridesPatch,
    usageModelAliases: usageModelAliasesPatch,
    delegatedTaskModelSelections: delegatedTaskModelSelectionsPatch,
    autoModeModels: autoModeModelsPatch,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    projectAgentBrowserAccessOverrides: _legacyBrowserAccess,
    projectAutoPullOverrides: _legacyAutoPull,
    projectScriptOverrides: _legacyScripts,
    ...patchForMerge
  } = patch;
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(providerHealthRefreshInterval !== undefined
              ? { providerHealthRefreshInterval }
              : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(providerHealthRefreshInterval !== undefined
                ? { providerHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;
  const favorites =
    setModelFavorites?.reduce(
      (current, change) => {
        const exists = current.some(
          (favorite) => favorite.provider === change.provider && favorite.model === change.model,
        );
        if (change.favorite) {
          if (!exists) current.push({ provider: change.provider, model: change.model });
          return current;
        }
        return current.filter(
          (favorite) => favorite.provider !== change.provider || favorite.model !== change.model,
        );
      },
      [...(initialFavorites ?? [])],
    ) ?? initialFavorites;
  const initialModelPreferences =
    providerModelPreferences ??
    current.providerModelPreferences ??
    migrateModelPreferences?.providerModelPreferences ??
    null;
  let nextModelPreferences = initialModelPreferences;
  if (setModelsHidden?.length) {
    const updated = { ...initialModelPreferences };
    for (const change of setModelsHidden) {
      const preferences = (Object.hasOwn(updated, change.provider)
        ? updated[change.provider]
        : undefined) ?? {
        hiddenModels: [],
        modelOrder: [],
      };
      const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);
      if (change.hidden) hiddenModels.push(change.model);
      updated[change.provider] = { ...preferences, hiddenModels };
    }
    nextModelPreferences = updated;
  }
  if (setProviderModelOrder) {
    const preferences = nextModelPreferences?.[setProviderModelOrder.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    nextModelPreferences = {
      ...nextModelPreferences,
      [setProviderModelOrder.provider]: {
        ...preferences,
        modelOrder: [...setProviderModelOrder.modelOrder],
      },
    };
  }
  const next = deepMerge(current, patchForMerge);
  const nextWithReplacementsBase = {
    ...next,
    favorites,
    providerModelPreferences: nextModelPreferences,
    ...(worktreeCleanupPatch === undefined
      ? {}
      : {
          worktreeCleanup:
            worktreeCleanupPatch?.mode === "custom"
              ? {
                  mode: "custom" as const,
                  rules: {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...(current.worktreeCleanup?.mode === "custom"
                      ? current.worktreeCleanup.rules
                      : {}),
                    ...worktreeCleanupPatch.rules,
                  },
                }
              : worktreeCleanupPatch,
        }),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            ...(backgroundActivity.overrides !== undefined
              ? { overrides: backgroundActivity.overrides }
              : {}),
          },
        }
      : { backgroundActivity: currentBackgroundActivity }),
    ...(backgroundActivity === undefined && backgroundActivityPatch !== undefined
      ? { backgroundActivity: backgroundActivityPatch }
      : {}),
    ...(patch.providerInstances !== undefined
      ? { providerInstances: patch.providerInstances }
      : {}),
    ...(patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
      ? {
          previousWorktreesDirectories: [
            ...current.previousWorktreesDirectories.filter(
              (directory) => directory !== patch.worktreesDirectory,
            ),
            ...(current.worktreesDirectory !== "" &&
            !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
              ? [current.worktreesDirectory]
              : []),
          ],
        }
      : {}),
    // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
    ...(sourceControlHostsPatch !== undefined
      ? {
          sourceControlHosts: {
            ...current.sourceControlHosts,
            ...Object.fromEntries(
              Object.entries(sourceControlHostsPatch).map(([kind, fields]) => {
                const saved = current.sourceControlHosts[kind];
                return [
                  kind,
                  {
                    ...saved,
                    ...fields,
                    // Older clients send the whole token map; a host missing from it keeps its saved
                    // token. An empty map still clears them all.
                    ...(Predicate.isObject(fields.tokens) && Object.keys(fields.tokens).length > 0
                      ? {
                          tokens: {
                            ...byHost(saved?.tokens),
                            ...byHost(fields.tokens),
                          },
                        }
                      : {}),
                  },
                ];
              }),
            ),
          },
        }
      : {}),
    ...(projectSettingsOverridesPatch !== undefined
      ? {
          projectSettingsOverrides: Object.fromEntries(
            Object.entries(
              mergeProjectSettingsOverridesPatch(
                current.projectSettingsOverrides,
                projectSettingsOverridesPatch,
              ),
            ).filter(([, entry]) => Object.keys(entry).length > 0),
          ),
        }
      : {}),
    ...(patch.defaultModelSelection !== undefined
      ? { defaultModelSelection: patch.defaultModelSelection }
      : {}),
    ...(patch.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: patch.fallbackModelSelection }
      : {}),
    ...(patch.speechPostProcessingModelSelection !== undefined
      ? { speechPostProcessingModelSelection: patch.speechPostProcessingModelSelection }
      : {}),
    ...(patch.scheduledTaskModelSelection !== undefined
      ? { scheduledTaskModelSelection: patch.scheduledTaskModelSelection }
      : {}),
    ...(patch.defaultProjectScripts !== undefined
      ? { defaultProjectScripts: patch.defaultProjectScripts }
      : {}),
    // One version is one whole value; merging would keep keys a newer profile no longer holds.
    ...(patch.deviceSettingsProfile !== undefined
      ? { deviceSettingsProfile: patch.deviceSettingsProfile }
      : {}),
    ...(usageLimitSourcesPatch !== undefined
      ? {
          usageLimitSources: mergeSettingsEntries(
            current.usageLimitSources,
            usageLimitSourcesPatch,
          ),
        }
      : {}),
    ...(textGeneratorsPatch !== undefined
      ? { textGenerators: mergeSettingsEntries(current.textGenerators, textGeneratorsPatch) }
      : {}),
    ...(secretProvidersPatch !== undefined
      ? { secretProviders: mergeSettingsEntries(current.secretProviders, secretProvidersPatch) }
      : {}),
    ...(usagePriceOverridesPatch !== undefined
      ? {
          usagePriceOverrides: mergeSettingsEntries(
            current.usagePriceOverrides,
            usagePriceOverridesPatch,
          ),
        }
      : {}),
    ...(usageModelAliasesPatch !== undefined
      ? {
          usageModelAliases: mergeSettingsEntries(
            current.usageModelAliases,
            usageModelAliasesPatch,
          ),
        }
      : {}),
    ...(delegatedTaskModelSelectionsPatch !== undefined
      ? {
          // A role's selection is replaced whole, so stale options or auto account never linger.
          delegatedTaskModelSelections: mergeSettingsEntries(
            current.delegatedTaskModelSelections,
            delegatedTaskModelSelectionsPatch,
          ),
        }
      : {}),
    ...(autoModeModelsPatch !== undefined
      ? {
          // A provider's model is replaced whole, so a cleared effort never lingers.
          autoModeModels: mergeSettingsEntries(current.autoModeModels, autoModeModelsPatch),
        }
      : {}),
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(patch.reviewGuideModelSelection !== undefined
      ? { reviewGuideModelSelection: patch.reviewGuideModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
  };
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const nextWithReplacements = {
    ...withIdleCompaction(nextWithReplacementsBase, patchedIdleCompaction(current, patch)),
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };
  if (!selectionPatch) {
    return nextWithReplacements;
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const replace = shouldReplaceTextGenerationModelSelection(selectionPatch);
  const options = replace
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: {
      ...createModelSelection(instanceId, model, options),
      ...((selectionPatch.autoAccount ??
      (!replace && current.textGenerationModelSelection.autoAccount))
        ? { autoAccount: true }
        : {}),
      ...((selectionPatch.quotaAwareAuto ??
      (!replace && current.textGenerationModelSelection.quotaAwareAuto))
        ? { quotaAwareAuto: true }
        : {}),
    },
  };
}

export function resolveModelPreferences(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences {
  return {
    favorites: settings.favorites ?? legacy.favorites ?? [],
    providerModelPreferences:
      settings.providerModelPreferences ?? legacy.providerModelPreferences ?? {},
  };
}

/** Empty legacy values do not claim ownership before another client can migrate its saved list. */
export function modelPreferencesMigrationPatch(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences>,
): ServerSettingsPatch | null {
  const favorites =
    settings.favorites === null && (legacy.favorites?.length ?? 0) > 0
      ? legacy.favorites
      : undefined;
  const providerModelPreferences =
    settings.providerModelPreferences === null &&
    Object.keys(legacy.providerModelPreferences ?? {}).length > 0
      ? legacy.providerModelPreferences
      : undefined;
  return favorites === undefined && providerModelPreferences === undefined
    ? null
    : {
        migrateModelPreferences: {
          ...(favorites === undefined ? {} : { favorites }),
          ...(providerModelPreferences === undefined ? {} : { providerModelPreferences }),
        },
      };
}
