import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import {
  AgentFeedbackMode,
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
} from "@t3tools/contracts";
import { useAuth } from "@clerk/react";
import { managedCapabilityDenial } from "@t3tools/shared/managedPolicyMessages";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingScope, supportsCapabilities } from "./SettingScope";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
  useScopedSettingsMixed,
} from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { t, tx, msg, type Message } from "~/i18n";

/** Opt-in features that used to live in Labs, now shown on the page they belong to. */
export function GuestLinksSetting() {
  return (
    <SettingScope setting="guest-links">
      {/* Clerk is only mounted when this build has T3 Connect. */}
      {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
    </SettingScope>
  );
}

export function BoringSidebarMultilineRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar-multiline")}
      devicePreference
      description={t(
        "When the sidebar groups threads into folders, show them on two lines: the title, then the branch, pull request, and agent.",
      )}
      control={
        <Switch
          checked={settings.boringSidebarMultilineRows}
          onCheckedChange={(checked) =>
            updateSettings({ boringSidebarMultilineRows: Boolean(checked) })
          }
          aria-label={t("Two-line folder rows")}
        />
      }
    />
  );
}

/** Signed out of T3 Connect, the row offers to sign in instead of its switch. */
function GuestLinksRowWithSignIn() {
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={t(
        "Let a guest watch a shared thread live and send it messages. Sign in to T3 Connect to use it.",
      )}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          {t("Sign in")}
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect"),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without T3 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={t(
        "Let a guest watch a shared thread live and send it messages; turning it off ends every guest link.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={t("Guest links")}
        />
      }
    />
  );
}

export function LinkedEnvironmentsRow() {
  return (
    <SettingScope setting="linked-environments-beta">
      <LinkedEnvironmentsRowBody />
    </SettingScope>
  );
}

function LinkedEnvironmentsRowBody() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("linked-environments-beta")}
      settingKeys={["linkedEnvironmentsEnabled"]}
      description={t("Let agents here work on your other machines, and theirs here.")}
      control={
        <ScopedSwitch
          settingKeys={["linkedEnvironmentsEnabled"]}
          checked={settings.linkedEnvironmentsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ linkedEnvironmentsEnabled: Boolean(checked) })
          }
          aria-label={t("Linked environments")}
        />
      }
    />
  );
}

export function FollowSharedSettingsRow() {
  return (
    <SettingScope setting="follow-shared-settings" requires={SHARED_SETTINGS}>
      <FollowSharedSettingsRowBody />
    </SettingScope>
  );
}

const SHARED_SETTINGS = ["sharedSettings"] as const;

/** Shown only where every machine in scope can follow shared settings. */
function FollowSharedSettingsRowBody() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  if (
    connectedEnvironments.length === 0 ||
    !connectedEnvironments.every((environment) =>
      supportsCapabilities(environment, SHARED_SETTINGS),
    )
  ) {
    return null;
  }
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("follow-shared-settings")}
      settingKeys={["followSharedSettings"]}
      description={t(
        "Settings you save for all machines also reach this machine, even if it was off at the time.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["followSharedSettings"]}
          checked={settings.followSharedSettings}
          onCheckedChange={(checked) => updateSettings({ followSharedSettings: Boolean(checked) })}
          aria-label={t("Follow shared settings")}
        />
      }
    />
  );
}

export function FollowSharedScheduledTasksRow() {
  return (
    <SettingScope setting="follow-shared-scheduled-tasks" requires={SHARED_SCHEDULED_TASKS_OPT_OUT}>
      <FollowSharedScheduledTasksRowBody />
    </SettingScope>
  );
}

const SHARED_SCHEDULED_TASKS_OPT_OUT = ["sharedScheduledTasksOptOut"] as const;

/** Shown only where every machine in scope can opt out of shared scheduled tasks. */
function FollowSharedScheduledTasksRowBody() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  if (
    connectedEnvironments.length === 0 ||
    !connectedEnvironments.every((environment) =>
      supportsCapabilities(environment, SHARED_SCHEDULED_TASKS_OPT_OUT),
    )
  ) {
    return null;
  }
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("follow-shared-scheduled-tasks")}
      settingKeys={["followSharedScheduledTasks"]}
      description={t(
        "Sync scheduled tasks shared across machines with this machine. Turn off on a machine that should stay isolated from other machines' tasks.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["followSharedScheduledTasks"]}
          checked={settings.followSharedScheduledTasks}
          onCheckedChange={(checked) =>
            updateSettings({ followSharedScheduledTasks: Boolean(checked) })
          }
          aria-label={t("Follow shared scheduled tasks")}
        />
      }
    />
  );
}

export function PromptSuggestionsRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("prompt-suggestions-beta")}
      settingKeys={["promptSuggestionsEnabled"]}
      description={t(
        "Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["promptSuggestionsEnabled"]}
          checked={settings.promptSuggestionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ promptSuggestionsEnabled: Boolean(checked) })
          }
          aria-label={t("Suggest next prompt")}
        />
      }
    />
  );
}

export function SimlockHostsRow() {
  return (
    <SettingScope setting="simlock-hosts">
      <SimlockHostsRowBody />
    </SettingScope>
  );
}

function SimlockHostsRowBody() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={tx(
        "Let the Device panel lease simulators and emulators from your own {simlock} pool, added under Device sources. An alpha that may change or break. T3.CodeShip never installs Simlock.",
        {
          simlock: (
            <a
              href="https://incubator.callstack.com/simlock/"
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              {"Simlock"}
            </a>
          ),
        },
      )}
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={t("Simlock device hosts")}
        />
      }
    />
  );
}

/** Shows only when every machine in scope is a Mac, since only macOS servers honor it. */
export function FastWorktreeCheckoutRow() {
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={t(
        "On a Mac, when several worktrees of a project are created at once, clone them from one temporary checkout instead of writing every file each time. Uses Git’s normal checkout when it can’t.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={t("Fast worktree checkout")}
        />
      }
    />
  );
}

export function WorkflowsRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={t(
        "Run multi-step workflows from files in the workflows folder of this server's T3 home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={t("Workflows")}
        />
      }
    />
  );
}

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

export function WorkflowSkippedRunsRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["workflowSkippedRunsKept"]);

  if (!settings.workflowsEnabled) return null;
  const kept = settings.workflowSkippedRunsKept;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflow-skipped-runs")}
      settingKeys={["workflowSkippedRunsKept"]}
      description={t(
        "How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.",
      )}
      resetAction={
        mixed || kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
          <SettingResetButton
            label={t("skipped runs kept")}
            onClick={() =>
              updateSettings({ workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : kept}
            min={0}
            max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
              updateSettings({ workflowSkippedRunsKept: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={t("Skipped runs kept")}
                placeholder={mixed ? t("Mixed") : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

const AGENT_FEEDBACK_MODES = AgentFeedbackMode.literals;
const AGENT_FEEDBACK_MODE_LABELS: Record<AgentFeedbackMode, Message> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};
const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, Message> = {
  off: msg("Agents send no feedback to the T3 team."),
  "on-request": msg(
    "When you ask, agents show you a short report about T3.CodeShip and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report T3.CodeShip problems they hit on their own, such as a T3 tool that failed.",
  ),
};

export function AgentFeedbackRow() {
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();

  const mixed = useScopedSettingsMixed(["agentFeedback"]);
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.agentFeedback !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("agent-feedback")}
      settingKeys={["agentFeedback"]}
      description={
        mixed
          ? t("The selected machines use different agent feedback modes.")
          : t(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode])
      }
      control={
        <Select
          value={mixed ? null : settings.agentFeedback.mode}
          onValueChange={(mode) => {
            if (mode !== null) updateSettings({ agentFeedback: { mode } });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={t("Agent feedback")}>
            <SelectValue>
              {(mode: AgentFeedbackMode | null) =>
                mode === null ? t("Mixed") : t(AGENT_FEEDBACK_MODE_LABELS[mode])
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {AGENT_FEEDBACK_MODES.map((mode) => (
              <SelectItem key={mode} hideIndicator value={mode}>
                {t(AGENT_FEEDBACK_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
