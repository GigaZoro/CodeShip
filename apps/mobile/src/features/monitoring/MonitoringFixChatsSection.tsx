import {
  activeFixChatCount,
  failureRetry,
  fixVerdict,
  missingEnvironments,
  type MonitoringFixChatsView,
} from "@t3tools/client-runtime/monitoring";
import {
  formatFixVerdict,
  monitoringFixChatRow,
  type MonitoringFixChatRow,
} from "@t3tools/client-runtime/monitoring-text";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { t } from "../../lib/i18n";
import {
  refreshMonitoringFixChats,
  useMonitoringFixAgain,
  useMonitoringFixChatDismiss,
  useMonitoringFixChats,
  useMonitoringFixOutcome,
} from "../../state/monitoring";
import { useOpenScheduledTaskThread } from "../settings/ScheduledTaskRunsRouteScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { MonitoringNote } from "./MonitoringNote";

/**
 * Collapsed "Fix chats" section under Weak points on mobile. Loads fix-chat history only once
 * expanded.
 */
export function MonitoringFixChatsSection({
  projectTitleOfKey,
  renderRowExtra,
  initialOpen = false,
  onLoaded,
}: {
  readonly projectTitleOfKey: (key: string) => string;
  readonly renderRowExtra?: ((row: MonitoringFixChatRow) => ReactNode) | undefined;
  readonly initialOpen?: boolean | undefined;
  readonly onLoaded?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [loaded, setLoaded] = useState(initialOpen);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !loaded) {
      setLoaded(true);
      onLoaded?.();
    }
  };

  if (!loaded) {
    return (
      <FixChatsSectionShell open={open} heading={t("Fix chats")} onToggle={toggle}>
        {null}
      </FixChatsSectionShell>
    );
  }

  return (
    <LoadedMobileFixChatsSection
      open={open}
      onToggle={toggle}
      projectTitleOfKey={projectTitleOfKey}
      renderRowExtra={renderRowExtra}
    />
  );
}

function LoadedMobileFixChatsSection({
  open,
  onToggle,
  projectTitleOfKey,
  renderRowExtra,
}: {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly projectTitleOfKey: (key: string) => string;
  readonly renderRowExtra?: ((row: MonitoringFixChatRow) => ReactNode) | undefined;
}) {
  const view = useMonitoringFixChats();
  const heading = view.isLoading
    ? t("Fix chats")
    : t("Fix chats ({count})", { count: activeFixChatCount(view.fixChats) });

  return (
    <FixChatsSectionShell open={open} heading={heading} onToggle={onToggle}>
      {open ? (
        <MobileFixChatsBody
          view={view}
          projectTitleOfKey={projectTitleOfKey}
          renderRowExtra={renderRowExtra}
        />
      ) : null}
    </FixChatsSectionShell>
  );
}

function FixChatsSectionShell({
  open,
  heading,
  onToggle,
  children,
}: {
  readonly open: boolean;
  readonly heading: string;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SettingsSection>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="min-h-touch flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70"
        onPress={onToggle}
      >
        <Text className="font-t3-medium text-foreground">{heading}</Text>
        <SymbolView
          name={open ? "chevron.down" : "chevron.right"}
          size={13}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </Pressable>
      {children}
    </SettingsSection>
  );
}

function MobileFixChatsBody({
  view,
  projectTitleOfKey,
  renderRowExtra,
}: {
  readonly view: MonitoringFixChatsView;
  readonly projectTitleOfKey: (key: string) => string;
  readonly renderRowExtra?: ((row: MonitoringFixChatRow) => ReactNode) | undefined;
}) {
  const missing = missingEnvironments(view);
  const retry = failureRetry(view);

  if (view.isLoading) {
    return (
      <View
        className="items-center border-t border-border-subtle py-6"
        accessibilityState={{ busy: true }}
      >
        <AppActivityIndicator />
      </View>
    );
  }

  return (
    <View className="border-t border-border-subtle">
      {missing.unreadable ? (
        <View className="px-4 py-2">
          <MonitoringNote
            announce
            text={t("Could not refresh these environments: {names}", {
              names: missing.unreadable,
            })}
            action={
              retry === "unavailable" ? undefined : (
                <Button
                  tone="secondary"
                  label={t("Retry")}
                  onPress={() => {
                    void refreshMonitoringFixChats();
                  }}
                />
              )
            }
          />
        </View>
      ) : null}
      {view.fixChats.length === 0 ? (
        <Text className="p-4 text-foreground-muted">{t("No fix chats started yet.")}</Text>
      ) : (
        view.fixChats.map((entry, index) => {
          const row = monitoringFixChatRow(entry, projectTitleOfKey);
          return (
            <MobileFixChatRow
              key={row.key}
              row={row}
              first={index === 0}
              extra={renderRowExtra?.(row)}
            />
          );
        })
      )}
    </View>
  );
}

function MobileFixChatRow({
  row,
  first,
  extra,
}: {
  readonly row: MonitoringFixChatRow;
  readonly first: boolean;
  readonly extra?: ReactNode;
}) {
  const openThread = useOpenScheduledTaskThread();
  const dismiss = useMonitoringFixChatDismiss(row.environmentId);
  const pending = dismiss.isPending(row.threadId);
  const secondary = [row.startDate, row.scopeSummary].filter((part) => part !== null).join(" · ");

  return (
    <View
      className={`gap-1 px-4 py-3 ${first ? "" : "border-t border-border-subtle"} ${row.dismissed ? "opacity-60" : ""}`}
    >
      <Text
        className={`font-t3-medium ${row.dismissed ? "text-foreground-muted line-through" : "text-foreground"}`}
        numberOfLines={1}
      >
        {`${row.weakPointTitle} · ${row.statusLabel}`}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
        {secondary}
      </Text>
      {!row.dismissed && row.liveStatus === "settled" ? (
        <MobileFixChatVerdict row={row} onOpened={openThread} />
      ) : null}
      {extra}
      <View className="flex-row flex-wrap items-center gap-3 pt-1">
        {row.canOpen ? (
          <Button
            tone="text"
            label={t("Open chat")}
            onPress={() => openThread(row.environmentId, row.threadId)}
          />
        ) : null}
        {dismiss.available ? (
          <Button
            tone="text"
            label={row.dismissed ? t("Undo") : t("Not a fix")}
            disabled={pending}
            onPress={() => {
              void dismiss.toggle(row.threadId, !row.dismissed);
            }}
          />
        ) : null}
      </View>
      {dismiss.error !== null ? (
        <Text textRole="footnote" accessibilityRole="alert" className="text-danger-foreground">
          {dismiss.error}
        </Text>
      ) : null}
    </View>
  );
}

function MobileFixChatVerdict({
  row,
  onOpened,
}: {
  readonly row: MonitoringFixChatRow;
  readonly onOpened: (
    environmentId: MonitoringFixChatRow["environmentId"],
    threadId: MonitoringFixChatRow["threadId"],
  ) => void;
}) {
  const read = useMonitoringFixOutcome(row.environmentId, row.threadId);
  const fixAgain = useMonitoringFixAgain(row.environmentId, row.fixChat, onOpened);
  if (read.result === null) return null;
  const verdict = fixVerdict(read.result);
  if (verdict === null) return null;
  const formatted = formatFixVerdict(verdict, read.result.fixMoment);
  if (formatted === null) return null;

  return (
    <View className="gap-1 pt-0.5">
      <Text
        textRole="footnote"
        className={
          formatted.tone === "warning" ? "text-warning-foreground" : "text-foreground-muted"
        }
      >
        {formatted.label}
      </Text>
      {formatted.analyzerNote !== null ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {formatted.analyzerNote}
        </Text>
      ) : null}
      {formatted.showFixAgain && fixAgain.available ? (
        <View className="items-start pt-0.5">
          <Button
            tone="secondary"
            label={fixAgain.pending ? t("Starting chat…") : t("Fix again")}
            loading={fixAgain.pending}
            onPress={fixAgain.start}
          />
        </View>
      ) : null}
      {fixAgain.failure !== null ? (
        <Text textRole="footnote" accessibilityRole="alert" className="text-danger-foreground">
          {fixAgain.failure}
        </Text>
      ) : null}
    </View>
  );
}
