import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type DelegatedTaskRole,
  type EnvironmentId,
  type ModelSelection,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import {
  autoModePick,
  isAutoModePickSelected,
  effectiveAutoModeModelFor,
  resolveAutoModelSelection,
  supportsAutoCoordinator,
} from "@t3tools/shared/serverSettings";
import { createModelSelection } from "@t3tools/shared/model";
import { createContext, use, type ComponentProps, type ReactNode } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "../../providerInstances";
import {
  EMPTY_SERVER_PROVIDERS,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ModelSelectionControl } from "./ModelSelectionControl";
import { ModelSubRow } from "./ModelSubRow";
import {
  accountGroups,
  autoModeModelChoices,
  type AutoModeModelChoices,
} from "./modelsSettings.logic";
import { SettingScope } from "./SettingScope";
import { useSettingsScope } from "./SettingsScopeContext";
import { searchableSetting, type SettingsSearchItemId } from "./settingsSearch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { msg, t, type Message } from "~/i18n";

const DELEGATED_ROLES: ReadonlyArray<{
  readonly role: DelegatedTaskRole;
  readonly title: Message;
}> = [
  { role: "implementation", title: msg("Implementation") },
  { role: "research", title: msg("Research") },
  { role: "review", title: msg("Review") },
  { role: "design", title: msg("Design") },
  { role: "test", title: msg("Testing") },
  { role: "general", title: msg("Other tasks") },
];

const AUTO_MODE_OFF = "off";

const providerName = (driver: ProviderDriverKind) => PROVIDER_DISPLAY_NAMES[driver] ?? driver;

interface MachineModels {
  readonly environmentId: EnvironmentId;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
  readonly supportsAccountFailover: boolean;
  readonly supportsAutoMode: boolean;
  readonly supportsQuotaAwareAuto: boolean;
  readonly supportsDelegatedTaskModels: boolean;
}

/** The one machine whose providers and accounts the machine-wide model rows use; null spans several. */
const MachineModelsContext = createContext<MachineModels | null>(null);

function useCapability(
  environmentId: EnvironmentId,
  key: "usageLimitAccountFailover" | "autoMode" | "quotaAwareAuto" | "delegatedTaskModels",
) {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities[key] === true,
  );
}

function ConnectedMachineModels({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(providersIgnoringCheckedAtAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const value: MachineModels = {
    environmentId,
    settings,
    providers,
    readOnly: !canWriteSettings,
    supportsAccountFailover: useCapability(environmentId, "usageLimitAccountFailover"),
    supportsAutoMode: useCapability(environmentId, "autoMode"),
    supportsQuotaAwareAuto: useCapability(environmentId, "quotaAwareAuto"),
    supportsDelegatedTaskModels: useCapability(environmentId, "delegatedTaskModels"),
  };
  return <MachineModelsContext value={value}>{children}</MachineModelsContext>;
}

function MachineModelsProvider({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly children: ReactNode;
}) {
  if (environmentId === null) {
    return <MachineModelsContext value={null}>{children}</MachineModelsContext>;
  }
  return (
    <ConnectedMachineModels key={environmentId} environmentId={environmentId}>
      {children}
    </ConnectedMachineModels>
  );
}

function ScopedMachineModels({ children }: { readonly children: ReactNode }) {
  const { environment } = useSettingsScope();
  return (
    <MachineModelsProvider environmentId={environment?.environmentId ?? null}>
      {children}
    </MachineModelsProvider>
  );
}

/** A machine-wide row with its own machine pill; it reads that machine's providers and accounts. */
export function MachineModelUnit({
  setting,
  requires,
  children,
}: {
  readonly setting: SettingsSearchItemId;
  readonly requires: NonNullable<ComponentProps<typeof SettingScope>["requires"]>;
  readonly children: ReactNode;
}) {
  return (
    <SettingScope setting={setting} requires={requires}>
      <ScopedMachineModels>{children}</ScopedMachineModels>
    </SettingScope>
  );
}

/** A machine-wide model choice with its effort, or Auto; `selection` null shows `emptyLabel`. */
function MachineModelControl({
  machine,
  label,
  selection,
  emptyLabel,
  autoModeModel,
  onChange,
}: {
  readonly machine: MachineModels;
  readonly label: string;
  readonly selection: ModelSelection | null;
  readonly emptyLabel?: string;
  /** A provider's Auto model choices: no Auto option, and no account, since Auto picks that. */
  readonly autoModeModel?: AutoModeModelChoices;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const { settings, providers } = machine;
  const entries = autoModeModel
    ? [
        {
          ...autoModeModel.entry,
          displayName: providerName(autoModeModel.entry.driverKind),
          accentColor: undefined,
        },
      ]
    : providerInstanceEntriesFor(providers, settings, null);
  const fallbackEntry = entries.find(isProviderInstancePickerReady);
  const autoPick = autoModeModel
    ? null
    : autoModePick({
        settings,
        accounts: providers,
        projectId: null,
        quotaAwareAuto: machine.supportsQuotaAwareAuto,
      });
  const resolved =
    selection &&
    resolveAutoModelSelection({
      selection,
      settings,
      accounts: providers,
      projectId: null,
      started: false,
    });
  const shown =
    resolved ??
    (fallbackEntry === undefined
      ? null
      : createModelSelection(fallbackEntry.instanceId, fallbackEntry.models[0]?.slug ?? ""));
  if (shown === null) {
    return <span className="text-sm text-muted-foreground">{t("No providers available")}</span>;
  }
  return (
    <ModelSelectionControl
      environmentId={machine.environmentId}
      disabled={machine.readOnly}
      label={label}
      shown={shown}
      entries={entries}
      modelOptionsByInstance={
        autoModeModel
          ? new Map([[autoModeModel.entry.instanceId, autoModeModel.options]])
          : getCustomModelOptionsByInstance(settings, providers, shown.instanceId, shown.model)
      }
      showEffort={selection !== null}
      {...(selection === null && emptyLabel !== undefined ? { triggerLabel: emptyLabel } : {})}
      {...(autoModeModel
        ? {}
        : {
            auto: { pick: autoPick, checked: isAutoModePickSelected(selection, autoPick) },
          })}
      onChange={onChange}
    />
  );
}

/** Auto mode: the primary provider, and the coordinator model each provider runs. */
export function AutoModeModelRow() {
  const machine = use(MachineModelsContext);
  const updateSettings = useUpdateEnvironmentSettings(machine?.environmentId ?? null);
  if (machine?.supportsQuotaAwareAuto)
    return (
      <SettingsRow
        {...searchableSetting("auto-mode")}
        title={t("Auto")}
        description={t(
          "Auto chooses a provider when work starts, using available allowance and reset times.",
        )}
      />
    );
  if (!machine || !machine.supportsAccountFailover || !machine.supportsAutoMode) return null;
  const { settings, providers, readOnly } = machine;
  const groups = accountGroups(settings.providerInstanceFailoverOrder, providers);
  const autoProviders = groups.map((accounts) => accounts[0]!.driver);
  const autoProvider = settings.autoModeProvider;

  return (
    <SettingsRow
      {...searchableSetting("auto-mode")}
      description={
        settings.failoverLimitedThreads
          ? t(
              "Pick a primary provider to enable Auto mode. Auto starts new chats on that provider's healthy account with the most remaining headroom that can run its coordinator model, set below, avoiding accounts near their limit. Pick Auto in the model picker to use it.",
            )
          : t(
              "Pick a primary provider to enable Auto mode. Auto starts new chats on that provider's first account that can run its coordinator model, set below. Pick Auto in the model picker to use it.",
            )
      }
      control={
        <Select
          value={autoProvider ?? AUTO_MODE_OFF}
          disabled={readOnly}
          onValueChange={(value) => {
            const driver = autoProviders.find((candidate) => candidate === value) ?? null;
            if (value === AUTO_MODE_OFF || driver !== null)
              updateSettings({ autoModeProvider: driver });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-44"
            aria-label={t("Auto mode primary provider")}
          >
            <SelectValue>
              {autoProvider === null ? t("Off") : providerName(autoProvider)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value={AUTO_MODE_OFF}>
              {t("Off")}
            </SelectItem>
            {autoProviders.map((driver) => (
              <SelectItem key={driver} hideIndicator value={driver}>
                {providerName(driver)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {groups.map((accounts) => {
        const driver = accounts[0]!.driver;
        const name = providerName(driver);
        const autoModel = effectiveAutoModeModelFor(settings, driver, accounts);
        const choices = autoModeModelChoices(accounts, settings);
        const stored = settings.autoModeModels[driver];
        return (
          <ModelSubRow
            key={driver}
            title={t("{provider} coordinator", { provider: name })}
            description={
              supportsAutoCoordinator(driver)
                ? t(
                    "Auto's coordinator: it does small requests itself, chooses models from available providers for larger work, and checks the result.",
                  )
                : t("Auto runs this model.")
            }
            reset={
              stored !== undefined && !readOnly ? (
                <SettingResetButton
                  label={t("{provider} coordinator model", { provider: name })}
                  tooltip={t("Use the default model")}
                  onClick={() => updateSettings({ autoModeModels: { [driver]: null } })}
                />
              ) : null
            }
            control={
              <MachineModelControl
                machine={machine}
                label={t("{provider} coordinator model", { provider: name })}
                selection={
                  autoModel &&
                  createModelSelection(choices.entry.instanceId, autoModel.model, autoModel.options)
                }
                emptyLabel={t("Choose a model")}
                autoModeModel={choices}
                onChange={(selection) =>
                  updateSettings({
                    autoModeModels: {
                      [driver]: {
                        model: selection.model,
                        ...(selection.options?.length ? { options: selection.options } : {}),
                      },
                    },
                  })
                }
              />
            }
          />
        );
      })}
    </SettingsRow>
  );
}

/** Delegated tasks: the model each role runs when an agent hands off work without naming one. */
export function DelegatedTaskModelRow() {
  const machine = use(MachineModelsContext);
  const updateSettings = useUpdateEnvironmentSettings(machine?.environmentId ?? null);
  if (!machine || !machine.supportsDelegatedTaskModels) return null;
  const { settings, readOnly } = machine;
  const setRole = (role: DelegatedTaskRole, selection: ModelSelection | null) =>
    updateSettings({ delegatedTaskModelSelections: { [role]: selection } });

  return (
    <SettingsRow
      {...searchableSetting("delegated-task-models")}
      description={t(
        "When an agent hands work to a child task without naming a model, the task runs on the model set for its role. Unset roles use the thread's own model.",
      )}
    >
      {DELEGATED_ROLES.map(({ role, title }) => {
        const selection = settings.delegatedTaskModelSelections?.[role] ?? null;
        return (
          <ModelSubRow
            key={role}
            title={t(title)}
            reset={
              selection !== null && !readOnly ? (
                <SettingResetButton
                  label={t("{role} model", { role: t(title).toLowerCase() })}
                  tooltip={t("Use the thread's model")}
                  onClick={() => setRole(role, null)}
                />
              ) : null
            }
            control={
              <MachineModelControl
                machine={machine}
                label={t("{role} model", { role: t(title) })}
                selection={selection}
                emptyLabel={t("Same as the thread")}
                onChange={(next) => setRole(role, next)}
              />
            }
          />
        );
      })}
    </SettingsRow>
  );
}
