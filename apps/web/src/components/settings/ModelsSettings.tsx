import type { EnvironmentId, ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  isAutoModePickSelected,
  autoModePick,
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@t3tools/shared/serverSettings";
import { useNavigate } from "@tanstack/react-router";
import * as Equal from "effect/Equal";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import { useUsageLimitNow } from "../../hooks/useUsageNow";
import {
  defaultModelSelectionsAreMixed,
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  resolveEffectiveDefaultModelSelection,
} from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { useInheritedDefaultModelSelection } from "../../state/inheritedDefaultModel";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { Switch } from "../ui/switch";
import { AdvancedSettings } from "./AdvancedSettings";
import { DelegatedTaskModelRow, MachineModelUnit } from "./MachineModelRows";
import { ModelSelectionControl } from "./ModelSelectionControl";
import {
  newThreadModelLabel,
  newThreadModelOverride,
  resolveDefaultModelSettingsPresentation,
} from "./ProjectDefaultsSettings.logic";
import {
  reviewGuideModelInheritance,
  scheduledTaskModelInheritance,
  sourceControlWriterModelInheritance,
} from "./modelsSettings.logic";
import { ScheduledTasksOwnModelRow } from "./ScheduledTasksOwnModelRow";
import { SettingScope } from "./SettingScope";
import { searchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { ThreadTitleInstructionsSettings } from "./ThreadTitleInstructionsSettings";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingSource,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { t } from "~/i18n";

function useProviderSetupLink(environmentId: EnvironmentId | null) {
  const navigate = useNavigate();
  return environmentId === null
    ? undefined
    : (instanceId: ProviderInstanceId) => {
        void navigate({ to: "/settings/providers", search: { environmentId, instanceId } });
      };
}

function useEveryEnvironmentSupports(
  capability:
    | "lastPickedModel"
    | "scheduledTaskDefaultModel"
    | "quotaAwareAuto"
    | "backgroundTextAuto",
) {
  const { connectedEnvironments } = useSettingsScope();
  return (
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(
      (environment) => environment.serverConfig?.environment.capabilities[capability] === true,
    )
  );
}

/** What the default, scheduled tasks, and fallback rows share: the scope's providers and Auto pick. */
function useDefaultModelState() {
  const { scope, target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const clientSettings = useClientSettings();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const inheritedSelection = useInheritedDefaultModelSelection(
    target?.environmentId ?? null,
    target?.projectId ?? null,
  );
  const storedSelection =
    settings.defaultModelSelection === null && inheritedSelection === null
      ? resolveProjectDefaultProviderModelSelection(providers, settings, target?.projectId ?? null)
      : resolveDefaultProviderModelSelection(
          providers,
          settings.defaultModelSelection ?? inheritedSelection,
        );
  const projectId = target?.projectId ?? null;
  // Auto is offered only where every target environment runs it.
  const supportsAuto = useEveryEnvironmentSupports("quotaAwareAuto");
  const autoPick = supportsAuto ? autoModePick({ settings, accounts: providers, projectId }) : null;
  const selection = storedSelection
    ? resolveEffectiveDefaultModelSelection(settings, providers, storedSelection)
    : autoPick;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);
  return {
    settings,
    clientSettings,
    targets,
    providersByEnvironment,
    connectedEnvironments,
    representative,
    providers,
    inheritedSelection,
    storedSelection,
    autoPick,
    selection,
    entries,
    modelDisabledReason,
    isProjectScope: scope.kind === "project" || scope.kind === "checkout",
    projectId: target?.projectId ?? null,
  };
}

/** The model new threads start on, with the last-picked and fallback choices folded in. */
export function DefaultModelRow() {
  return (
    <>
      <SettingScope setting="default-model">
        <DefaultModelUnit />
      </SettingScope>
      <SettingScope setting="last-picked-model" requires={["lastPickedModel"]}>
        <LastPickedModelRow />
      </SettingScope>
      <SettingScope setting="fallback-model">
        <FallbackModelRow />
      </SettingScope>
    </>
  );
}

function useNewThreadModelNote(state: ReturnType<typeof useDefaultModelState>) {
  const now = useUsageLimitNow(undefined, false);
  const active = useComposerDraftStore((store) => store.stickyActiveProvider);
  const modelSelectionByProvider = useComposerDraftStore(
    (store) => store.stickyModelSelectionByProvider,
  );
  if (state.targets.length !== 1 || !state.representative?.serverConfig) return null;
  const override = newThreadModelOverride({
    defaultSelection: state.settings.defaultModelSelection ?? state.inheritedSelection,
    lastPicked: active === null ? null : (modelSelectionByProvider[active] ?? null),
    modelSelectionByProvider,
    settings: state.settings,
    providers: state.providers,
    projectId: state.projectId,
    supportsQuotaAwareAuto:
      state.representative.serverConfig.environment.capabilities.quotaAwareAuto === true,
    now,
  });
  if (!override) return null;
  if (override.reason === "unavailable") {
    return t("Your last pick is unavailable here. Choose a provider before sending.");
  }
  const model = newThreadModelLabel(override.selection, state.entries);
  if (override.reason === "unlisted") {
    return t("This machine does not list {model}. Check the model before sending.", { model });
  }
  if (override.reason === "substitute") {
    return t("Your last pick is unavailable here. The composer selects {model} instead.", {
      model,
    });
  }
  return override.reason === "lastPicked"
    ? t("New threads start with your last pick, {model}.", { model })
    : t("New threads currently use the fallback, {model}.", { model });
}

function DefaultModelUnit() {
  const state = useDefaultModelState();
  const overrideNote = useNewThreadModelNote(state);
  const {
    settings,
    selection,
    entries,
    providers,
    autoPick,
    isProjectScope,
    modelDisabledReason,
    representative,
  } = state;
  const updateSettings = useUpdateScopedSettings();
  const openProviderSetup = useProviderSetupLink(representative?.environmentId ?? null);
  const mixedModel = defaultModelSelectionsAreMixed(
    state.clientSettings,
    state.targets.map((candidate) => ({
      projectId: candidate.projectId,
      settings: candidate.settings,
      providers:
        state.providersByEnvironment.get(candidate.environmentId) ?? EMPTY_SERVER_PROVIDERS,
    })),
  );
  const automaticModel =
    state.targets.length > 0 &&
    state.targets.every((candidate) => candidate.settings.defaultModelSelection === null);
  const modelSource = useScopedSettingSource(["defaultModelSelection"]);
  const unavailable = state.connectedEnvironments.length === 0;
  const storedAuto = autoPick !== null && isAutoModePickSelected(state.storedSelection);
  const providerNote =
    settings.defaultModelSelection === null
      ? null
      : resolveDefaultModelSettingsPresentation({
          entries,
          providers,
          settings,
          projectId: state.projectId,
        }).providerNote;
  // A saved model whose provider cannot run stays shown, with the reason, instead of a stand-in.
  const shownSelection = providerNote ? settings.defaultModelSelection : selection;
  const effortDisabledReason =
    shownSelection && !storedAuto
      ? modelDisabledReason(shownSelection.instanceId, shownSelection.model)
      : null;
  const setModel = (value: ModelSelection | null) =>
    updateSettings({ defaultModelSelection: value });

  return (
    <SettingsRow
      serverScoped
      settingKeys={["defaultModelSelection"]}
      mixed={mixedModel}
      {...searchableSetting("default-model")}
      description={
        isProjectScope
          ? t("Model for new threads in this project.")
          : !unavailable && modelSource !== "project" && automaticModel
            ? state.inheritedSelection === null
              ? t("Model for new threads, selected automatically. Projects can override it.")
              : t(
                  "Model for new threads, following the default saved on another machine. Projects can override it.",
                )
            : t("Model for new threads. Projects can override it.")
      }
      status={
        mixedModel
          ? automaticModel
            ? t(
                "Automatic defaults differ. Select one environment or choose a shared model to edit effort.",
              )
            : t("Defaults differ. Select one environment or choose a shared model to edit effort.")
          : [providerNote ?? effortDisabledReason, overrideNote].filter(Boolean).join(" ")
      }
      resetAction={
        settings.defaultModelSelection !== null ? (
          <SettingResetButton label={t("default model")} onClick={() => setModel(null)} />
        ) : null
      }
      control={
        shownSelection && (entries.length > 0 || autoPick !== null) ? (
          <ModelSelectionControl
            environmentId={representative?.environmentId ?? null}
            label={t("Default model")}
            shown={shownSelection}
            entries={entries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              shownSelection.instanceId,
              shownSelection.model,
            )}
            {...(mixedModel
              ? { triggerLabel: automaticModel ? t("Automatic (mixed)") : t("Mixed") }
              : {})}
            showEffort={!mixedModel && !providerNote && !effortDisabledReason}
            {...(autoPick ? { auto: { pick: autoPick, checked: !mixedModel && storedAuto } } : {})}
            disabledReason={modelDisabledReason}
            failureTitle={t("Default model not saved")}
            {...(openProviderSetup ? { onOpenProviderSetup: openProviderSetup } : {})}
            onChange={setModel}
          />
        ) : (
          <span className="text-sm text-muted-foreground">
            {mixedModel ? t("Mixed") : t("No providers available")}
          </span>
        )
      }
    />
  );
}

function LastPickedModelRow() {
  const { scope } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedLastModel = useScopedSettingsMixed(["newThreadsUseLastModel"]);
  const supported = useEveryEnvironmentSupports("lastPickedModel");
  if (scope.kind === "project" || scope.kind === "checkout" || !supported) return null;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["newThreadsUseLastModel"]}
      mixed={mixedLastModel}
      {...searchableSetting("last-picked-model")}
      description={t(
        "Reuse the last model you picked on this device, including Auto, when available. Until you pick one, new threads use the model above. Scheduled tasks are not affected.",
      )}
      control={
        <Switch
          aria-label={t("Use last picked model")}
          mixed={mixedLastModel}
          checked={mixedLastModel ? false : settings.newThreadsUseLastModel}
          onCheckedChange={(enabled) => updateSettings({ newThreadsUseLastModel: enabled })}
        />
      }
    />
  );
}

function FallbackModelRow() {
  const {
    settings,
    selection,
    entries,
    providers,
    autoPick,
    isProjectScope,
    modelDisabledReason,
    representative,
  } = useDefaultModelState();
  const updateSettings = useUpdateScopedSettings();
  const mixedFallback = useScopedSettingsMixed(["fallbackModelSelection"]);
  if (isProjectScope) return null;
  const storedFallback = settings.fallbackModelSelection;
  const fallbackAuto = autoPick !== null && isAutoModePickSelected(storedFallback);
  const fallbackSelection = storedFallback ?? selection;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["fallbackModelSelection"]}
      mixed={mixedFallback}
      {...searchableSetting("fallback-model")}
      description={t("Used for new threads when the default model's provider is out of usage.")}
      resetAction={
        mixedFallback || storedFallback !== null ? (
          <SettingResetButton
            label={t("fallback model")}
            onClick={() => updateSettings({ fallbackModelSelection: null })}
          />
        ) : null
      }
      control={
        fallbackSelection && (entries.length > 0 || autoPick !== null) ? (
          <ModelSelectionControl
            environmentId={representative?.environmentId ?? null}
            label={t("Fallback model")}
            shown={fallbackSelection}
            entries={entries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              fallbackSelection.instanceId,
              fallbackSelection.model,
            )}
            {...(mixedFallback
              ? { triggerLabel: t("Mixed") }
              : storedFallback === null
                ? { triggerLabel: t("None") }
                : {})}
            showEffort={storedFallback !== null && !mixedFallback}
            {...(autoPick
              ? { auto: { pick: autoPick, checked: !mixedFallback && fallbackAuto } }
              : {})}
            disabledReason={modelDisabledReason}
            failureTitle={t("Fallback model not saved")}
            onChange={(next) => updateSettings({ fallbackModelSelection: next })}
          />
        ) : (
          <span className="text-sm text-muted-foreground">{t("No providers available")}</span>
        )
      }
    />
  );
}

/** The model scheduled tasks run, which follows the default until one is picked. */
function ScheduledTaskModelRow() {
  const state = useDefaultModelState();
  const { settings, selection, entries, providers, autoPick } = state;
  const updateSettings = useUpdateScopedSettings();
  const mixedTaskModel = useScopedSettingsMixed(["scheduledTaskModelSelection"]);
  const supported = useEveryEnvironmentSupports("scheduledTaskDefaultModel");
  if (state.isProjectScope || !supported) return null;
  const stored = settings.scheduledTaskModelSelection;
  const inheritance = scheduledTaskModelInheritance(settings);
  const taskAuto = autoPick !== null && isAutoModePickSelected(stored);
  // Empty follows the new-thread model, so it shows that model.
  const shown = stored ?? selection;

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["scheduledTaskModelSelection"]}
        mixed={mixedTaskModel}
        {...searchableSetting("scheduled-task-model")}
        description={t(
          "Runs scheduled tasks that use the default model. Same as default follows the model for new threads, including project overrides.",
        )}
        resetAction={
          stored !== null ? (
            <SettingResetButton
              label={t("scheduled tasks model")}
              tooltip={t("Same as default")}
              onClick={() => updateSettings({ scheduledTaskModelSelection: null })}
            />
          ) : null
        }
        control={
          shown && (entries.length > 0 || autoPick !== null) ? (
            <ModelSelectionControl
              environmentId={state.representative?.environmentId ?? null}
              label={t("Scheduled tasks model")}
              shown={shown}
              entries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                shown.instanceId,
                shown.model,
              )}
              {...(mixedTaskModel
                ? { triggerLabel: t("Mixed") }
                : inheritance
                  ? { triggerLabel: t(inheritance.label) }
                  : {})}
              showEffort={stored !== null && !mixedTaskModel}
              {...(autoPick
                ? { auto: { pick: autoPick, checked: !mixedTaskModel && taskAuto } }
                : {})}
              disabledReason={state.modelDisabledReason}
              failureTitle={t("Scheduled tasks model not saved")}
              onChange={(next) => updateSettings({ scheduledTaskModelSelection: next })}
            />
          ) : (
            <span className="text-sm text-muted-foreground">
              {mixedTaskModel ? t("Mixed") : t("No providers available")}
            </span>
          )
        }
      />
      <ScheduledTasksOwnModelRow />
    </>
  );
}

/** The text generation providers of the scope's single environment, shared by the three writing rows. */
function useTextGenerationState() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environment, connectedEnvironments, target } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const providersByEnvironment = useEnvironmentProviders();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const textGenerationProviders = serverProviders.filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  const projectId = target?.projectId ?? null;
  const supportsAuto = useEveryEnvironmentSupports("backgroundTextAuto");
  const autoPick = supportsAuto
    ? autoModePick({ settings, accounts: textGenerationProviders, projectId })
    : null;
  const entries = providerInstanceEntriesFor(textGenerationProviders, settings, projectId);
  const enabledInstanceIds = new Set(
    entries.filter((entry) => entry.enabled && entry.isAvailable).map((entry) => entry.instanceId),
  );
  return {
    settings,
    updateSettings,
    environmentId,
    hasServerTargets: connectedEnvironments.length > 0,
    projectId,
    textGenerationProviders,
    // A project's disabled instances cannot run its text generation.
    projectEffectiveProviders: textGenerationProviders.filter((provider) =>
      enabledInstanceIds.has(provider.instanceId),
    ),
    entries,
    hasTextGenerationProvider: enabledInstanceIds.size > 0,
    autoPick,
    disabledReason: useScopedModelDisabledReason(settings, entries),
  };
}

type TextGenerationState = ReturnType<typeof useTextGenerationState>;

function TextGenerationModelControl({
  state,
  label,
  failureTitle,
  shown,
  providers,
  entries,
  disabledReason,
  triggerLabel,
  showEffort,
  unavailableMessage,
  onChange,
}: {
  readonly state: TextGenerationState;
  readonly label: string;
  readonly failureTitle: string;
  readonly shown: ModelSelection;
  readonly providers: TextGenerationState["textGenerationProviders"];
  /** Replaces the scope's agent instances, for a row that also offers text generators. */
  readonly entries?: TextGenerationState["entries"];
  readonly disabledReason?: TextGenerationState["disabledReason"];
  readonly triggerLabel: string | undefined;
  readonly showEffort: boolean;
  readonly unavailableMessage: string;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const openProviderSetup = useProviderSetupLink(state.environmentId);
  if (!state.hasServerTargets) {
    return <span className="text-sm text-muted-foreground">{unavailableMessage}</span>;
  }
  if (!state.hasTextGenerationProvider && !state.autoPick) {
    return (
      <span className="text-sm text-muted-foreground">
        {t("No text generation providers available.")}
      </span>
    );
  }
  return (
    <ModelSelectionControl
      environmentId={state.environmentId}
      label={label}
      shown={shown}
      entries={entries ?? state.entries}
      modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
        state.settings,
        providers,
        shown.instanceId,
        shown.model,
      )}
      {...(triggerLabel !== undefined ? { triggerLabel } : {})}
      {...(state.autoPick
        ? {
            auto: {
              capability: "backgroundTextAuto",
              pick: state.autoPick,
              checked: triggerLabel === undefined && shown.quotaAwareAuto === true,
            },
          }
        : {})}
      showEffort={showEffort && shown.quotaAwareAuto !== true}
      disabledReason={disabledReason ?? state.disabledReason}
      failureTitle={failureTitle}
      {...(openProviderSetup ? { onOpenProviderSetup: openProviderSetup } : {})}
      onChange={onChange}
    />
  );
}

/** Thread titles and other background text, which every writing role falls back to. */
function TitlesModelRow() {
  const state = useTextGenerationState();
  const { settings, updateSettings, textGenerationProviders } = state;
  const mixed = useScopedSettingsMixed(["textGenerationModelSelection"]);
  const shown = resolveAppModelSelectionState(settings, textGenerationProviders);
  const dirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["textGenerationModelSelection"]}
      {...searchableSetting("text-generation-model")}
      description={t(
        "Thread titles and other generated text on connected devices with this provider. Commit and pull request writing and review guides follow it until they pick their own.",
      )}
      resetAction={
        state.hasServerTargets && dirty ? (
          <SettingResetButton
            label={t("titles and background text model")}
            onClick={() =>
              updateSettings({
                textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
              })
            }
          />
        ) : null
      }
      control={
        <TextGenerationModelControl
          state={state}
          label={t("Titles and background text model")}
          failureTitle={t("Titles and background text model not saved")}
          shown={shown}
          providers={textGenerationProviders}
          triggerLabel={mixed ? t("Mixed") : undefined}
          showEffort={!mixed}
          unavailableMessage={t("Connect an environment to choose its titles model.")}
          onChange={(next) =>
            updateSettings({
              textGenerationModelSelection: resolveAppModelSelectionState(
                { ...settings, textGenerationModelSelection: next },
                textGenerationProviders,
              ),
            })
          }
        />
      }
    />
  );
}

/** The model that writes commit messages, pull request text, and branch or bookmark names. */
function SourceControlWriterModelRow() {
  const state = useTextGenerationState();
  const { settings, updateSettings, textGenerationProviders, projectId } = state;
  // Text generators may write source control text, but never review guides.
  const writerTargets = useTextGenerationTargets({
    environmentId: state.environmentId,
    settings,
    providers: textGenerationProviders,
    projectId,
    selections: [settings.sourceControlWriterModelSelection, settings.textGenerationModelSelection],
  });
  const writerEnabledIds = new Set(
    writerTargets.entries
      .filter((entry) => entry.enabled && entry.isAvailable)
      .map((entry) => entry.instanceId),
  );
  const writerProviders = writerTargets.providers.filter((provider) =>
    writerEnabledIds.has(provider.instanceId),
  );
  const writerDisabledReason = useScopedModelDisabledReason(settings, writerTargets.entries, true);
  const mixed = useScopedSettingsMixed(["sourceControlWriterModelSelection"]);
  const inheritance = sourceControlWriterModelInheritance(settings);
  const { scope } = useSettingsScope();
  // In a project the row's own reset only drops the override, which brings back the machine's model.
  const followsTitlesHere =
    (scope.kind === "project" || scope.kind === "checkout") && !mixed && inheritance === null;
  const shown = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: resolveSourceControlWriterModelSelection(
        settings,
        writerProviders,
        projectId,
      ),
    },
    writerProviders,
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["sourceControlWriterModelSelection"]}
      mixed={mixed}
      {...searchableSetting("source-control-writer-model")}
      description={t(
        "Model for commit messages, pull request text, and branch or bookmark names. When disabled, use the text generation model configured for this environment.",
      )}
      resetAction={
        mixed || settings.sourceControlWriterModelSelection !== null ? (
          <SettingResetButton
            label={t("commit and pull request writing model")}
            tooltip={t("Same as titles")}
            onClick={() => updateSettings({ sourceControlWriterModelSelection: null })}
          />
        ) : null
      }
      control={
        <div className="flex items-center gap-1">
          {followsTitlesHere ? (
            <SettingResetButton
              label={t("commit and pull request writing model")}
              tooltip={t("Same as titles")}
              onClick={() => updateSettings({ sourceControlWriterModelSelection: null })}
            />
          ) : null}
          <TextGenerationModelControl
            state={state}
            label={t("Commit and pull request writing model")}
            failureTitle={t("Commit and pull request writing model not saved")}
            shown={shown}
            providers={writerProviders}
            entries={writerTargets.entries}
            disabledReason={writerDisabledReason}
            triggerLabel={mixed ? t("Mixed") : inheritance ? t(inheritance.label) : undefined}
            showEffort={inheritance === null && !mixed}
            unavailableMessage={t("Connect an environment to choose its writing model.")}
            onChange={(next) => updateSettings({ sourceControlWriterModelSelection: next })}
          />
        </div>
      }
    />
  );
}

/** The model that reads a pull request to write its review guide. */
function ReviewGuideModelRow() {
  const state = useTextGenerationState();
  const { settings, updateSettings, projectEffectiveProviders, projectId } = state;
  const mixed = useScopedSettingsMixed(["reviewGuideModelSelection"]);
  const mixedEnabled = useScopedSettingsMixed(["reviewGuidesEnabled"]);
  const inheritance = reviewGuideModelInheritance(settings);
  const { scope } = useSettingsScope();
  // In a project the row's own reset only drops the override, which brings back the machine's model.
  const followsWritingHere =
    (scope.kind === "project" || scope.kind === "checkout") && !mixed && inheritance === null;
  const shown = resolveAppModelSelectionState(
    {
      ...settings,
      // Resolve against agents this project can use, so the fallback never lands on one it turned off.
      textGenerationModelSelection: resolveReviewGuideModelSelection(
        settings,
        projectEffectiveProviders,
        projectId,
      ),
    },
    projectEffectiveProviders,
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["reviewGuideModelSelection"]}
      mixed={mixed}
      {...searchableSetting("review-guide-model")}
      description={t(
        "Must be a coding agent: it reads the pull request over many steps. Off uses the writer model, or Codex or Claude if that model is a text generator.",
      )}
      status={
        !settings.reviewGuidesEnabled && !mixedEnabled
          ? t("Review guides are off. Turn them on in Source control & worktrees.")
          : undefined
      }
      resetAction={
        mixed || settings.reviewGuideModelSelection !== null ? (
          <SettingResetButton
            label={t("review guide model")}
            tooltip={t("Same as writing")}
            onClick={() => updateSettings({ reviewGuideModelSelection: null })}
          />
        ) : null
      }
      control={
        <div className="flex items-center gap-1">
          {followsWritingHere ? (
            <SettingResetButton
              label={t("review guide model")}
              tooltip={t("Same as writing")}
              onClick={() => updateSettings({ reviewGuideModelSelection: null })}
            />
          ) : null}
          <TextGenerationModelControl
            state={state}
            label={t("Review guide model")}
            failureTitle={t("Review guide model not saved")}
            shown={shown}
            providers={projectEffectiveProviders}
            triggerLabel={mixed ? t("Mixed") : inheritance ? t(inheritance.label) : undefined}
            showEffort={inheritance === null && !mixed}
            unavailableMessage={t("Connect an environment to choose its review guide model.")}
            onChange={(next) => updateSettings({ reviewGuideModelSelection: next })}
          />
        </div>
      }
    />
  );
}

/** Every model role in one list, in the order a thread meets them. */
export function ModelsSettingsSection() {
  return (
    <SettingsSection id="models" title={t("Models")}>
      <DefaultModelRow />
      <SettingScope setting="scheduled-task-model" requires={["scheduledTaskDefaultModel"]}>
        <ScheduledTaskModelRow />
      </SettingScope>
      <SettingScope setting="text-generation-model">
        <TitlesModelRow />
      </SettingScope>
      <SettingScope setting="source-control-writer-model">
        <SourceControlWriterModelRow />
      </SettingScope>
      <SettingScope setting="review-guide-model">
        <ReviewGuideModelRow />
      </SettingScope>
      <MachineModelUnit setting="delegated-task-models" requires={["delegatedTaskModels"]}>
        <DelegatedTaskModelRow />
      </MachineModelUnit>
      <AdvancedSettings targetIds={[searchableSetting("thread-title-instructions").id]}>
        <ThreadTitleInstructionsSettings />
      </AdvancedSettings>
    </SettingsSection>
  );
}
