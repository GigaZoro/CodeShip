import { getFormattingLocale, msg, t, tn } from "~/i18n";
import type {
  StorageCleanupReport,
  StorageCleanupSettings,
  WorktreeCleanupRules,
} from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useDebouncedValue } from "../../state/queries";
import { AnimatedHeight } from "../AnimatedHeight";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { DatabaseStorageNotice } from "./DatabaseStorageNotice";
import { WorktreeQueuePanel } from "./WorktreeQueuePanel";
import { AdvancedSettings } from "./AdvancedSettings";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import {
  SettingScope,
  supportsCapabilities,
  UnavailableSettingRow,
  useAnotherMachineMaySupport,
} from "./SettingScope";
import { SettingsGroup } from "./SettingsGroup";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { searchableSetting } from "./settingsSearch";
import {
  useClearScopedSettings,
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

export function WorktreesDirectoryRow() {
  return (
    <SettingScope setting="storage-worktrees-location" requires={["worktreesDirectory"]}>
      <WorktreesDirectoryUnit />
    </SettingScope>
  );
}

function WorktreesDirectoryUnit() {
  const { connectedEnvironments, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["worktreesDirectory"]);
  const edited = useRef(false);
  const draft = useRef("");
  if (
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.worktreesDirectory !== true,
    )
  )
    return null;
  const scopeKey = targets.map((target) => target.environmentId).join(",");

  return (
    <SettingsRow
      {...searchableSetting("storage-worktrees-location")}
      description={t(
        "Folder where new worktrees are created, on any drive, such as D:\\worktrees or ~/worktrees. Existing worktrees stay where they are. Leave empty to use the T3.CodeShip home folder.",
      )}
      serverScoped
      settingKeys={["worktreesDirectory"]}
      resetAction={
        mixed || settings.worktreesDirectory !== "" ? (
          <SettingResetButton
            label={t("worktree location")}
            onClick={() => updateSettings({ worktreesDirectory: "" })}
          />
        ) : null
      }
      control={
        <Input
          key={`${scopeKey}:${mixed}:${settings.worktreesDirectory}`}
          aria-label={t("Worktree location")}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={mixed ? t("Mixed") : t("Default")}
          defaultValue={mixed ? "" : settings.worktreesDirectory}
          onFocus={(event) => {
            draft.current = event.target.value;
          }}
          onChange={(event) => {
            edited.current = true;
            draft.current = resolvePastedPath(draft.current, event.target.value);
            event.target.value = draft.current;
          }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== settings.worktreesDirectory))
              updateSettings({ worktreesDirectory: value });
            edited.current = false;
          }}
        />
      }
    />
  );
}

type SaveOptions = Parameters<ReturnType<typeof useUpdateScopedSettings>>[1];

function RetentionControl({
  label,
  value,
  onChange,
  minimum = 1,
}: {
  label: string;
  value: number | null;
  onChange: (value: number | null, onFailed: () => void) => void;
  minimum?: number;
}) {
  const [draft, setDraft] = useState(value);
  const [savedValue, setSavedValue] = useState(value);
  // Saving an age can start a cleanup sweep, so turning a rule on only opens a draft.
  // While its first save is in flight this holds that submission.
  const [enabling, setEnabling] = useState<"draft" | "edited" | { days: number } | null>(null);
  // Holds an age until Enter or focus leaves the row: one edited before focus moved to the
  // switch, so switching off never saves it first, or one stepped toward a rule's first age,
  // so raising it from 8 never saves a shorter age on the way.
  const [held, setHeld] = useState(false);
  // Hides a saved rule's age once it is switched off, so no blur can save it after null.
  const [switchedOff, setSwitchedOff] = useState(false);
  if (savedValue !== value) {
    setSavedValue(value);
    setDraft(value);
    setEnabling(null);
    setHeld(false);
    setSwitchedOff(false);
  }
  const pending = typeof enabling === "object" ? enabling : null;
  const on = (value !== null && !switchedOff) || enabling !== null;
  const row = useRef<HTMLDivElement>(null);

  const commit = (next: number) => {
    const days = Math.min(3650, Math.max(minimum, Math.round(next)));
    setDraft(days);
    setHeld(false);
    if (days === pending?.days) return;
    if (value !== null) {
      onChange(days, () => {});
      return;
    }
    const submission = { days };
    setEnabling(submission);
    onChange(days, () => setEnabling((current) => (current === submission ? null : current)));
  };

  const switchOff = () => {
    setDraft(value);
    setHeld(false);
    setEnabling(null);
    if (value === null && pending === null) return;
    setSwitchedOff(true);
    onChange(null, () => setSwitchedOff(false));
  };

  return (
    <div
      ref={row}
      className="flex items-center gap-3"
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (held && draft !== null) commit(draft);
        else setEnabling((current) => (typeof current === "string" ? null : current));
      }}
    >
      {on ? (
        <NumberField
          value={draft}
          min={minimum}
          max={3650}
          step={1}
          size="sm"
          className="w-auto"
          onValueChange={(next) => {
            setDraft(next);
            setEnabling((current) => (current === "draft" ? "edited" : current));
          }}
          onValueCommitted={(next, { reason, event }) => {
            if (next === null) setDraft(value);
            else if (
              reason === "input-blur"
                ? event instanceof FocusEvent &&
                  event.relatedTarget instanceof Node &&
                  row.current?.contains(event.relatedTarget)
                : value === null
            ) {
              setDraft(next);
              setHeld(true);
            } else commit(next);
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={t("Decrease {setting}", { setting: label })} />
            <NumberFieldInput
              aria-label={t("{setting} in days", { setting: label })}
              autoFocus={value === null}
              size={5}
              className="w-auto grow-0 text-right"
              // Any typed or pasted edit replaces a held age: NumberField commits it on blur itself,
              // and text it cannot parse yet must not leave the held age to be saved.
              onChange={() => setHeld(false)}
              onPaste={() => setHeld(false)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  // Blurring lets NumberField parse the visible text and commit it once. It
                  // skips an unedited value, so an untouched draft is committed here.
                  const input = event.currentTarget;
                  const shown =
                    draft !== null &&
                    input.value === new Intl.NumberFormat(getFormattingLocale()).format(draft);
                  if (enabling === "draft" && shown) commit(draft);
                  input.blur();
                  input.focus();
                } else if (event.key === "Escape" && (held || typeof enabling === "string")) {
                  // An unhandled Escape closes the settings page.
                  event.preventDefault();
                  event.stopPropagation();
                  setDraft(pending?.days ?? value);
                  setHeld(false);
                  setEnabling((current) => (typeof current === "string" ? null : current));
                }
              }}
            />
            <span aria-hidden="true" className="self-center pr-2 text-xs">
              {t("days")}
            </span>
            <NumberFieldIncrement aria-label={t("Increase {setting}", { setting: label })} />
          </NumberFieldGroup>
        </NumberField>
      ) : (
        <span className="text-xs text-muted-foreground">{t("Off")}</span>
      )}
      <Switch
        aria-label={label}
        checked={on}
        // Keeps focus in the age field, so switching off never commits an edited age first.
        onMouseDown={(event) => event.preventDefault()}
        onCheckedChange={(enabled) => {
          if (enabled) {
            setDraft(8);
            setEnabling("draft");
          } else switchOff();
        }}
      />
    </div>
  );
}

const KEEP_WHEN_LABELS = {
  "any-local-files": msg("Any local files"),
  "uncommitted-changes": msg("Uncommitted changes"),
  "tracked-changes": msg("Edited tracked files"),
} as const;

function lastRunSummary(
  entries: readonly { readonly label: string; readonly counts: string }[],
  machineCount: number,
) {
  const first = entries[0];
  if (!first) return "";
  if (machineCount <= 1) return first.counts;
  if (entries.length === machineCount && entries.every((entry) => entry.counts === first.counts)) {
    return t("{counts} on every machine", { counts: first.counts });
  }
  return entries.map((entry) => `${entry.label}: ${entry.counts}`).join(" · ");
}

function CleanupResults({
  report,
  environmentLabel,
}: {
  report: StorageCleanupReport;
  environmentLabel: string;
}) {
  return (
    <>
      {report.entries.map((entry, index) => {
        const name =
          entry.kind === "worktree"
            ? ((entry.threadId === null
                ? entry.path
                : entry.path?.split(/[\\/]/).findLast(Boolean)) ?? t("Worktrees"))
            : entry.kind === "logs"
              ? t("Rotated logs")
              : t("Browser artifacts");
        return (
          <SettingsRow
            key={`${entry.path ?? entry.kind}:${entry.threadId ?? index}`}
            title={<span className="wrap-anywhere select-text">{name}</span>}
            description={
              <span className="block space-y-2 wrap-anywhere select-text">
                <span
                  className={`block ${entry.outcome === "failed" ? "text-destructive-foreground" : ""}`}
                >
                  {entry.reason}
                </span>
                <span className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-l border-border/60 pl-3">
                  <span>{t("Machine")}</span>
                  <span className="text-foreground/80">{environmentLabel}</span>
                  {entry.projectPath && (
                    <>
                      <span>{t("Project")}</span>
                      <code className="text-foreground/80">{entry.projectPath}</code>
                    </>
                  )}
                  {entry.path && (
                    <>
                      <span>{t("Folder")}</span>
                      <code className="text-foreground/80">{entry.path}</code>
                    </>
                  )}
                  {entry.threadTitle && (
                    <>
                      <span>{t("Thread")}</span>
                      <span>{entry.threadTitle}</span>
                    </>
                  )}
                </span>
              </span>
            }
            control={
              (entry.outcome === "removed" ||
                (entry.outcome === "kept" && entry.bytes !== null)) && (
                <span className="text-xs text-muted-foreground">
                  {[
                    entry.kind !== "worktree" && entry.files !== null
                      ? tn(entry.files, "{count} file", "{count} files", {
                          count: entry.files.toLocaleString(getFormattingLocale()),
                        })
                      : null,
                    entry.bytes !== null
                      ? t("Estimated {size}", { size: formatBytes(entry.bytes) })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )
            }
          />
        );
      })}
      {report.omittedCount > 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {tn(
            report.omittedCount,
            "{environment}: {count} more result.",
            "{environment}: {count} more results.",
            {
              environment: environmentLabel,
              count: report.omittedCount.toLocaleString(getFormattingLocale()),
            },
          )}
        </p>
      )}
      {report.entries.length === 0 && report.omittedCount === 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {t("{environment}: Nothing needed cleanup.", { environment: environmentLabel })}
        </p>
      )}
    </>
  );
}

const storageCleanupReportsAtom = environmentAtomList(
  "web-storage-cleanup-reports",
  (environmentId) => serverEnvironment.storageCleanupReport({ environmentId, input: {} }),
);
const storageCleanupPermissionsAtom = environmentAtomList(
  "web-storage-cleanup-permissions",
  serverEnvironment.runStorageCleanup.permissionAtom,
);

const CLEANUP_RUN = ["storageCleanupRun"] as const;

function CleanupSection() {
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const { connectedEnvironments } = useSettingsScope();
  const anotherMachine = useAnotherMachineMaySupport(CLEANUP_RUN);
  const [pending, setPending] = useState(false);
  const run = useAtomCommand(serverEnvironment.runStorageCleanup);
  const supported = connectedEnvironments.filter((environment) =>
    supportsCapabilities(environment, CLEANUP_RUN),
  );
  const supportedIds = supported.map(({ environmentId }) => environmentId);
  const reports = useAtomValue(storageCleanupReportsAtom(environmentIdsKey(supportedIds)));
  const permissions = useAtomValue(storageCleanupPermissionsAtom(environmentIdsKey(supportedIds)));
  const state = supportedIds.map((environmentId, index) => {
    const query = reports[index]!;
    return {
      environmentId,
      allowed: permissions[index]!,
      report: query._tag === "Success" ? query.value : null,
      loading: query.waiting,
      failed: query._tag === "Failure",
    };
  });
  const hasRules = supported.some((environment) => {
    const settings = environment.serverConfig?.settings;
    if (!settings) return false;
    const enabled = (rules: WorktreeCleanupRules) =>
      rules.worktreeAfterDays !== null ||
      rules.worktreeSettledAfterDays !== null ||
      rules.worktreeOnMerge ||
      rules.worktreeOnDelete ||
      rules.worktreeUnchanged;
    return (
      settings.storageCleanup.browserArtifactsAfterDays !== null ||
      settings.storageCleanup.logsAfterDays !== null ||
      enabled(resolveWorktreeCleanup(settings, null)) ||
      Object.values(settings.projectSettingsOverrides).some(
        (override) =>
          override.worktreeCleanup?.mode === "custom" && enabled(override.worktreeCleanup.rules),
      )
    );
  });
  if (supported.length === 0)
    return anotherMachine ? <UnavailableSettingRow setting="storage-delete-now" /> : null;
  const summaries = supported.map((environment) => {
    const query = state.find((entry) => entry.environmentId === environment.environmentId);
    const report = query?.report?.queueOnly ? null : (query?.report ?? null);
    return {
      environment,
      report,
      queue: query?.report?.worktreeReleaseQueue,
      label: settingsScopeEnvironmentLabel(environment, connectedEnvironments),
      counts: report
        ? report.counts.failed > 0
          ? t("{removed} removed, {kept} kept, {failed} failed", {
              removed: report.counts.removed,
              kept: report.counts.kept,
              failed: report.counts.failed,
            })
          : t("{removed} removed, {kept} kept", {
              removed: report.counts.removed,
              kept: report.counts.kept,
            })
        : "",
      description: report
        ? [
            t("Last run {when}. An estimated {size} recovered.", {
              when: formatRelativeTimeLabel(report.finishedAt, nowMs),
              size: formatBytes(report.bytesFreed),
            }),
            ...(report.counts.failed > 0
              ? [
                  tn(
                    report.counts.failed,
                    "{count} item couldn't be removed.",
                    "{count} items couldn't be removed.",
                  ),
                ]
              : []),
          ].join(" ")
        : query?.failed
          ? t("Could not load the last run.")
          : query?.loading
            ? t("Loading last run…")
            : t("Cleanup hasn't run yet."),
    };
  });
  const deleteNow = async () => {
    if (pending) return;
    setPending(true);
    await Promise.all(
      supported
        .filter((environment) =>
          state.some((entry) => entry.environmentId === environment.environmentId && entry.allowed),
        )
        .map(async (environment) => {
          const result = await run({ environmentId: environment.environmentId, input: {} });
          if (result._tag === "Success") {
            const failures = result.value.entries.filter((entry) => entry.outcome === "failed");
            if (failures.length > 0)
              toastManager.add({
                type: "error",
                title: t("Cleanup failed on {machine}", { machine: environment.label }),
                description: failures[0]!.reason,
              });
          } else if (!isAtomCommandInterrupted(result)) {
            toastManager.add({
              type: "error",
              title: t("Could not run cleanup on {machine}", { machine: environment.label }),
              description: String(squashAtomCommandFailure(result)),
            });
          }
        }),
    ).finally(() => setPending(false));
  };
  return (
    <SettingsSection hideTitle id="storage-cleanup" title={t("Cleanup")} variant="plain">
      <SettingsGroup>
        <SettingsRow
          {...searchableSetting("storage-delete-now")}
          description={
            <span>
              {!hasRules
                ? t(
                    "No automatic deletion rules are on. Enable a rule above to choose what Delete now removes; worktrees with local changes are kept according to your rules.",
                  )
                : summaries.map(({ environment, label, description }) => (
                    <span key={environment.environmentId} className="block">
                      {supported.length > 1 ? `${label}: ` : ""}
                      {description}
                    </span>
                  ))}
              {summaries.map(
                ({ environment, label, queue }) =>
                  queue && (
                    <span key={environment.environmentId} className="block">
                      {supported.length > 1 ? `${label}: ` : ""}
                      {t(
                        "Worktree releases: {pending} pending, {stale} stale, oldest pending {age}.",
                        {
                          pending: queue.pendingCount.toLocaleString(getFormattingLocale()),
                          stale: queue.staleCount.toLocaleString(getFormattingLocale()),
                          age:
                            queue.oldestPendingAgeMs === null
                              ? "–"
                              : tn(
                                  Math.floor(queue.oldestPendingAgeMs / 3_600_000),
                                  "{count} hour",
                                  "{count} hours",
                                ),
                        },
                      )}
                    </span>
                  ),
              )}
            </span>
          }
          control={
            <Button
              variant="outline"
              size="sm"
              disabled={pending || !hasRules || !state.some((entry) => entry.allowed)}
              onClick={() => void deleteNow()}
            >
              {pending ? t("Deleting…") : t("Delete now")}
            </Button>
          }
        />
      </SettingsGroup>
      {summaries.some(({ report }) => report !== null) && (
        <FoldedSettingsSection
          id="storage-cleanup-last-run"
          title={t("Last run")}
          headerPlacement="inside"
          summary={lastRunSummary(
            summaries.filter(({ report }) => report !== null),
            connectedEnvironments.length,
          )}
        >
          {summaries.map(
            ({ environment, label, report }) =>
              report && (
                <CleanupResults
                  key={environment.environmentId}
                  report={report}
                  environmentLabel={label}
                />
              ),
          )}
        </FoldedSettingsSection>
      )}
    </SettingsSection>
  );
}

function supportsStorageCleanup(
  environments: ReadonlyArray<{
    readonly serverConfig: {
      readonly environment: { readonly capabilities: { readonly storageCleanup?: boolean } };
    } | null;
  }>,
) {
  return environments.every(
    (environment) => environment.serverConfig?.environment.capabilities.storageCleanup === true,
  );
}

function StorageCleanupUnsupported() {
  return (
    <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
      {t("Update the selected machines to use storage cleanup, or choose one that supports it.")}
    </p>
  );
}

function WorktreeCleanupSection() {
  const { scope, environments, connectedEnvironments, targets, target } = useSettingsScope();
  const scopedSettings = useScopedSettings();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const settings = {
    ...scopedSettings.storageCleanup,
    ...resolveWorktreeCleanup(scopedSettings, null),
  };
  const projectMode = (entry: ScopedSettingsTarget | null) =>
    entry?.sources.worktreeCleanup === "project"
      ? (entry.settings.worktreeCleanup?.mode ?? "inherit")
      : "inherit";
  const mode = projectMode(target);
  const mixedModes = targets.some((entry) => projectMode(entry) !== mode);
  const updateSettings = useUpdateScopedSettings();
  const clearSettings = useClearScopedSettings();
  const ruleStatus = (key: keyof StorageCleanupSettings) =>
    targets.some(
      (target) =>
        ({ ...target.settings.storageCleanup, ...resolveWorktreeCleanup(target.settings, null) })[
          key
        ] !== settings[key],
    )
      ? t("Mixed across selected machines")
      : undefined;
  // A policy locks these through worktreeCleanup, which also reaches each project's own rules.
  const lockablePath = (key: keyof WorktreeCleanupRules) =>
    isProjectScope ? ["worktreeCleanup"] : ["worktreeCleanup", `storageCleanup.${key}`];
  const update = (patch: Partial<StorageCleanupSettings>, options?: SaveOptions) =>
    updateSettings({ storageCleanup: patch }, options);
  const updateWorktree = (patch: Partial<WorktreeCleanupRules>, options?: SaveOptions) =>
    isProjectScope
      ? updateSettings({ worktreeCleanup: { mode: "custom", rules: patch } }, options)
      : update(patch, options);

  if (
    isProjectScope &&
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.projectWorktreeCleanup !== true,
    )
  ) {
    return (
      <SettingsSection id="storage-worktrees" title={t("Worktree cleanup")} variant="plain">
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          {t("Update the selected machines to configure project worktree cleanup.")}
        </p>
      </SettingsSection>
    );
  }
  if (!supportsStorageCleanup(connectedEnvironments)) {
    return (
      <SettingsSection id="storage-worktrees" title={t("Worktree cleanup")} variant="plain">
        <StorageCleanupUnsupported />
      </SettingsSection>
    );
  }

  return (
    <SettingsSection id="storage-worktrees" title={t("Worktree cleanup")}>
      <>
        {isProjectScope && (
          <SettingsRow
            title={t("Automatic worktree cleanup")}
            description={
              mode === "off"
                ? t("Keep this project's worktrees until you delete them manually.")
                : mode === "custom"
                  ? t("Use these rules for this project.")
                  : t("Use each machine's worktree cleanup settings.")
            }
            serverScoped
            settingKeys={["worktreeCleanup"]}
            mixed={mixedModes}
            control={
              <Select
                value={mixedModes ? null : mode}
                onValueChange={(next) => {
                  if (next === "inherit") clearSettings(["worktreeCleanup"]);
                  else if (next === "off") updateSettings({ worktreeCleanup: { mode: "off" } });
                  else if (next === "custom")
                    updateSettings({ worktreeCleanup: { mode: "custom", rules: {} } });
                }}
              >
                <SelectTrigger size="sm" aria-label={t("Automatic worktree cleanup")}>
                  <SelectValue>
                    {mixedModes
                      ? t("Mixed")
                      : mode === "inherit"
                        ? t("Inherit")
                        : mode === "off"
                          ? t("Off")
                          : t("Custom")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="inherit">{t("Inherit")}</SelectItem>
                  <SelectItem value="off">{t("Off")}</SelectItem>
                  <SelectItem value="custom">{t("Custom")}</SelectItem>
                </SelectPopup>
              </Select>
            }
          />
        )}
        {(!isProjectScope || (!mixedModes && mode === "custom")) && (
          <>
            <SettingsRow
              title={t("Delete worktrees with deleted threads")}
              status={ruleStatus("worktreeOnDelete")}
              managedPaths={lockablePath("worktreeOnDelete")}
              description={t(
                "Remove unused worktrees when active or archived threads are deleted. Worktrees with local changes are kept.",
              )}
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label={t("Delete worktrees with deleted threads")}
                  checked={settings.worktreeOnDelete}
                  onCheckedChange={(worktreeOnDelete) => updateWorktree({ worktreeOnDelete })}
                />
              }
            />
            <SettingsRow
              title={t("Delete merged worktrees")}
              status={ruleStatus("worktreeOnMerge")}
              managedPaths={lockablePath("worktreeOnMerge")}
              description={t(
                "Remove worktrees whose pull request is merged and whose commits are included in the default branch.",
              )}
              serverScoped={!isProjectScope}
              control={
                <Switch
                  aria-label={t("Delete merged worktrees")}
                  checked={settings.worktreeOnMerge}
                  onCheckedChange={(worktreeOnMerge) => updateWorktree({ worktreeOnMerge })}
                />
              }
            />
            <SettingsRow
              title={t("Delete inactive worktrees")}
              status={ruleStatus("worktreeAfterDays")}
              managedPaths={lockablePath("worktreeAfterDays")}
              description={t(
                "Remove worktrees after their threads have been inactive for this many days. Branches and thread history are kept.",
              )}
              serverScoped={!isProjectScope}
              control={
                <RetentionControl
                  label={t("Delete inactive worktrees")}
                  value={settings.worktreeAfterDays}
                  onChange={(worktreeAfterDays, onFailed) =>
                    updateWorktree({ worktreeAfterDays }, { onFailed })
                  }
                />
              }
            />
            <AdvancedSettings
              // The keep-when search result lands on this section, not its row.
              targetIds={["storage-worktrees", searchableSetting("storage-worktree-keep-when").id]}
            >
              {connectedEnvironments.length > 0 &&
                connectedEnvironments.every(
                  (environment) =>
                    environment.serverConfig?.environment.capabilities.settledWorktreeCleanup ===
                    true,
                ) && (
                  <SettingsRow
                    title={t("Delete settled worktrees")}
                    managedPaths={lockablePath("worktreeSettledAfterDays")}
                    status={[
                      ruleStatus("worktreeSettledAfterDays"),
                      environments.length > connectedEnvironments.length
                        ? t("Offline machines will not get this setting")
                        : undefined,
                    ]
                      .filter(Boolean)
                      .join(". ")}
                    description={t(
                      "Remove worktrees this many days after their thread settles. Set 0 days to remove them at the next cleanup. Branches and thread history are kept.",
                    )}
                    serverScoped={!isProjectScope}
                    control={
                      <RetentionControl
                        label={t("Delete settled worktrees")}
                        value={settings.worktreeSettledAfterDays}
                        minimum={0}
                        onChange={(worktreeSettledAfterDays, onFailed) =>
                          updateWorktree({ worktreeSettledAfterDays }, { onFailed })
                        }
                      />
                    }
                  />
                )}
              <SettingsRow
                title={t("Delete unchanged worktrees")}
                status={ruleStatus("worktreeUnchanged")}
                managedPaths={lockablePath("worktreeUnchanged")}
                description={t("Remove worktrees with no commits beyond the default branch.")}
                serverScoped={!isProjectScope}
                control={
                  <Switch
                    aria-label={t("Delete unchanged worktrees")}
                    checked={settings.worktreeUnchanged}
                    onCheckedChange={(worktreeUnchanged) => updateWorktree({ worktreeUnchanged })}
                  />
                }
              />
              {connectedEnvironments.every(
                (environment) =>
                  environment.serverConfig?.environment.capabilities.storageCleanupRun === true,
              ) && (
                <SettingsRow
                  {...searchableSetting("storage-worktree-keep-when")}
                  status={ruleStatus("worktreeKeepWhen")}
                  managedPaths={lockablePath("worktreeKeepWhen")}
                  description={
                    settings.worktreeKeepWhen === "any-local-files"
                      ? t("Includes ignored files, except node_modules.")
                      : settings.worktreeKeepWhen === "tracked-changes"
                        ? t("Deletes untracked and ignored files, including .env.")
                        : t(
                            "Keeps edits and untracked files. Deletes ignored files, including .env.",
                          )
                  }
                  serverScoped={!isProjectScope}
                  control={
                    <Select
                      value={ruleStatus("worktreeKeepWhen") ? null : settings.worktreeKeepWhen}
                      onValueChange={(next) => {
                        if (
                          next === "any-local-files" ||
                          next === "uncommitted-changes" ||
                          next === "tracked-changes"
                        )
                          updateWorktree({ worktreeKeepWhen: next });
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={t("Keep worktrees with local changes")}>
                        <SelectValue>
                          {ruleStatus("worktreeKeepWhen")
                            ? t("Mixed")
                            : t(KEEP_WHEN_LABELS[settings.worktreeKeepWhen])}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        <SelectItem value="any-local-files">{t("Any local files")}</SelectItem>
                        <SelectItem value="uncommitted-changes">
                          {t("Uncommitted changes")}
                        </SelectItem>
                        <SelectItem value="tracked-changes">{t("Edited tracked files")}</SelectItem>
                      </SelectPopup>
                    </Select>
                  }
                />
              )}
            </AdvancedSettings>
          </>
        )}
      </>
    </SettingsSection>
  );
}

/** Retention for logs and captures, and the manual cleanup run, which covers worktrees too. */
export function StorageCleanupSections() {
  const { connectedEnvironments } = useSettingsScope();
  return (
    <SettingsSection id="storage" title={t("Storage & cleanup")} variant="plain">
      <SettingScope setting="storage-worktree-queue" requires={["worktreeQueue"]}>
        <WorktreeQueuePanel />
      </SettingScope>
      <SettingScope setting="storage-worktrees">
        <WorktreeCleanupSection />
      </SettingScope>
      <SettingScope setting="storage-artifacts">
        <ArtifactsCleanupSection />
      </SettingScope>
      <SettingScope setting="storage-delete-now">
        <CleanupSection />
      </SettingScope>
      {/* Machines report their databases after the page renders, so the notice goes last to push nothing down. */}
      <DatabaseStorageNotice
        environments={connectedEnvironments.filter(
          (environment) =>
            environment.serverConfig?.environment.capabilities.databaseStorage === true,
        )}
      />
    </SettingsSection>
  );
}

function ArtifactsCleanupSection() {
  const { connectedEnvironments, targets } = useSettingsScope();
  const scopedSettings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const settings = scopedSettings.storageCleanup;
  const targetIdsKey = environmentIdsKey(targets.map((target) => target.environmentId).sort());
  const artifactsMixed =
    targets.length > 1 &&
    targets.some(
      (target) =>
        target.settings.storageCleanup.browserArtifactsAfterDays !==
        settings.browserArtifactsAfterDays,
    );
  const logsMixed =
    targets.length > 1 &&
    targets.some(
      (target) => target.settings.storageCleanup.logsAfterDays !== settings.logsAfterDays,
    );
  const toolOutputMixed =
    targets.length > 1 &&
    targets.some(
      (target) =>
        target.settings.storageCleanup.toolOutputAfterDays !== settings.toolOutputAfterDays,
    );
  const settledToolOutputStatus = useDebouncedValue(`${targetIdsKey}:${toolOutputMixed}`, 300);
  const settledArtifactsStatus = useDebouncedValue(`${targetIdsKey}:${artifactsMixed}`, 300);
  const settledLogsStatus = useDebouncedValue(`${targetIdsKey}:${logsMixed}`, 300);
  const artifactsStatus =
    targets.length > 1 && settledArtifactsStatus === `${targetIdsKey}:true`
      ? t("Mixed across selected machines")
      : undefined;
  const logsStatus =
    targets.length > 1 && settledLogsStatus === `${targetIdsKey}:true`
      ? t("Mixed across selected machines")
      : undefined;
  const toolOutputStatus =
    targets.length > 1 && settledToolOutputStatus === `${targetIdsKey}:true`
      ? t("Mixed across selected machines")
      : undefined;
  const update = (patch: Partial<StorageCleanupSettings>, options: SaveOptions) =>
    updateSettings({ storageCleanup: patch }, options);
  if (!supportsStorageCleanup(connectedEnvironments)) {
    return (
      <SettingsSection id="storage-artifacts" title={t("Artifacts and logs")} variant="plain">
        <StorageCleanupUnsupported />
      </SettingsSection>
    );
  }

  // Machines report their databases after the page renders, so the notice goes last to push nothing down.
  return (
    <SettingsSection id="storage-artifacts" title={t("Artifacts and logs")}>
      <AnimatedHeight>
        <SettingsRow
          title={t("Delete old browser artifacts")}
          status={artifactsStatus}
          managedPaths={["storageCleanup.browserArtifactsAfterDays"]}
          description={t(
            "Delete saved browser captures after this many days. Older capture links will no longer open.",
          )}
          serverScoped
          control={
            <RetentionControl
              label={t("Delete old browser artifacts")}
              value={settings.browserArtifactsAfterDays}
              onChange={(browserArtifactsAfterDays, onFailed) =>
                update({ browserArtifactsAfterDays }, { onFailed })
              }
            />
          }
        />
      </AnimatedHeight>
      <AnimatedHeight>
        <SettingsRow
          title={t("Delete old rotated logs")}
          status={logsStatus}
          managedPaths={["storageCleanup.logsAfterDays"]}
          description={t(
            "Delete inactive rotated log files after this many days. Current logs are kept.",
          )}
          serverScoped
          control={
            <RetentionControl
              label={t("Delete old rotated logs")}
              value={settings.logsAfterDays}
              onChange={(logsAfterDays, onFailed) => update({ logsAfterDays }, { onFailed })}
            />
          }
        />
      </AnimatedHeight>
      <AnimatedHeight>
        <SettingsRow
          title={t("Remove old tool output")}
          status={toolOutputStatus}
          managedPaths={["storageCleanup.toolOutputAfterDays"]}
          description={t(
            "Remove command and tool output from settled and archived chats after this many days without activity. The steps stay in the chat.",
          )}
          serverScoped
          control={
            <RetentionControl
              label={t("Remove old tool output")}
              value={settings.toolOutputAfterDays}
              onChange={(toolOutputAfterDays, onFailed) =>
                update({ toolOutputAfterDays }, { onFailed })
              }
            />
          }
        />
      </AnimatedHeight>
    </SettingsSection>
  );
}
