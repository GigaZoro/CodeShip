import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ProcessSignalActions, processSignalTarget } from "./ProcessSignalActions";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import { environmentSession } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";
import {
  AlertTriangleIcon,
  CopyIcon,
  FolderOpenIcon,
  InfoIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState, type ReactNode } from "react";
import type {
  ServerProcessDiagnosticsEntry,
  ServerProcessResourceHistorySummary,
  ServerProcessSignal,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { formatBytes } from "@t3tools/shared/formatBytes";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import {
  formatDiagnosticsDuration,
  groupRecentFailures,
  formatProcessName,
  formatShortProcessName,
} from "./DiagnosticsSettings.logic";
import { CrashDiagnostics } from "./CrashDiagnostics";
import { DiagnosticsRefreshButton } from "./DiagnosticsRefreshButton";
import { ExpandableText } from "./ExpandableText";
import { RecentNoticesDiagnostics } from "./RecentNoticesDiagnostics";
import { ResourceTelemetryDiagnostics } from "./ResourceTelemetryDiagnostics";
import { formatCpuTime } from "./ResourceTelemetryDiagnostics.logic";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingScope } from "./SettingScope";
import { TelemetryExportSettings } from "./TelemetryExportSettings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { UiFeedbackSettingsSection } from "../../uiFeedback/UiFeedbackSettingsSection";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { getFormattingLocale, msg, t, tn, tx } from "~/i18n";

function formatCount(value: number): string {
  return new Intl.NumberFormat(getFormattingLocale()).format(value);
}

function RelativeTimeNoWrap(props: { value: DateTime.Utc }) {
  const relative = useRelativeTimeState(DateTime.formatIso(props.value));
  if (relative.status !== "relative") return null;
  return relative.suffix ? `${relative.value}\u00a0${relative.suffix}` : relative.value;
}

function shortenTraceId(traceId: string): string {
  if (traceId.length <= 32) return traceId;
  return `${traceId.slice(0, 18)}...${traceId.slice(-10)}`;
}

function isStaleProcessSignalMessage(message: string | undefined): boolean {
  return message?.includes("not a live descendant") ?? false;
}

function StatBlock({
  label,
  value,
  tooltip,
  tone = "default",
}: {
  label: string;
  value: string;
  tooltip?: ReactNode;
  tone?: "default" | "warning" | "danger";
}) {
  return (
    <div className="min-w-0 border-border/60 px-4 py-3 sm:px-5">
      <div className="flex min-w-0 items-center gap-1.5 text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
        <span className="min-w-0 truncate">{label}</span>
        {tooltip ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                className="cursor-pointer inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground/60 hover:text-foreground"
                aria-label={t("{label} details", { label })}
              >
                <InfoIcon className="size-3" />
              </button>
            }
            label={tooltip}
          />
        ) : null}
      </div>
      <div
        className={cn(
          "mt-1 truncate font-mono text-lg font-semibold tabular-nums text-foreground",
          tone === "warning" && "text-warning-foreground",
          tone === "danger" && "text-destructive-foreground",
        )}
      >
        {value}
      </div>
    </div>
  );
}

function StatsGrid({ children }: { children: ReactNode }) {
  return (
    <div className="relative grid grid-cols-2 sm:grid-cols-4">
      <span
        className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-border/60"
        aria-hidden
      />
      <span
        className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-border/60 sm:hidden"
        aria-hidden
      />
      <span
        className="pointer-events-none absolute inset-y-0 left-1/4 hidden w-px bg-border/60 sm:block"
        aria-hidden
      />
      <span
        className="pointer-events-none absolute inset-y-0 left-3/4 hidden w-px bg-border/60 sm:block"
        aria-hidden
      />
      {children}
    </div>
  );
}

function EmptyRows({ label }: { label: string }) {
  return <div className="px-4 py-4 text-xs text-muted-foreground sm:px-5">{label}</div>;
}

function DiagnosticsTable({
  headers,
  children,
  minTableWidth = "min-w-[640px]",
  columnWidths,
}: {
  headers: ReadonlyArray<string>;
  children: ReactNode;
  minTableWidth?: string;
  columnWidths?: ReadonlyArray<string>;
}) {
  return (
    <ScrollArea
      radius="none"
      chainVerticalScroll
      scrollFade
      hideScrollbars
      className="w-full max-w-full"
    >
      <table
        className={cn("w-full text-left text-xs", minTableWidth, columnWidths && "table-fixed")}
      >
        {columnWidths ? (
          <colgroup>
            {headers.map((header, index) => (
              <col key={header} className={columnWidths[index]} />
            ))}
          </colgroup>
        ) : null}
        <thead className="border-b border-border/60 text-2xs uppercase tracking-widest text-muted-foreground/70">
          <tr>
            {headers.map((header, index) => (
              <th
                key={header}
                className={cn(
                  "whitespace-nowrap px-4 py-2.5 font-semibold first:sm:pl-5 last:sm:pr-5",
                  !columnWidths && index === headers.length - 1 && "w-px",
                )}
              >
                {header.replaceAll(" ", "\u00a0")}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">{children}</tbody>
      </table>
    </ScrollArea>
  );
}

function TraceIdCell({ traceId }: { traceId: string }) {
  const { copyToClipboard, isCopied: copied } = useCopyToClipboard({
    target: {
      target: "trace ID",
      unavailableMessage: msg("Clipboard API is unavailable while copying trace ID."),
      failureMessage: msg("Failed to copy trace ID to the clipboard."),
    },
    timeout: 1_200,
  });

  return (
    <div className="flex w-full min-w-0 max-w-full items-center gap-2">
      <SharedTooltipTrigger
        render={
          <span className="min-w-0 flex-1 truncate font-mono text-2xs">
            {shortenTraceId(traceId)}
          </span>
        }
        label={traceId}
        variant="code"
      />
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={copied ? t("Copied trace ID") : t("Copy trace ID")}
            onClick={() => copyToClipboard(traceId)}
          >
            <CopyIcon className="size-3" />
          </Button>
        }
        label={copied ? t("Copied") : t("Copy full trace ID")}
      />
    </div>
  );
}

function RecentFailureRow({
  failures,
}: {
  failures: ReturnType<typeof groupRecentFailures>[number];
}) {
  const [expanded, setExpanded] = useState(false);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [latest] = failures;
  return (
    <>
      <tr>
        <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
          {latest.name}
          {failures.length > 1 ? (
            <div className="mt-1">
              <Button
                variant="outline"
                size="xs"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
                {tn(failures.length, "{count} occurrence", "{count} occurrences")}
                <span className="sr-only">{latest.name}</span>
              </Button>
            </div>
          ) : null}
        </td>
        <td className="max-w-[360px] px-4 py-3 align-top text-muted-foreground">
          <ExpandableText text={latest.cause} />
        </td>
        <td className="px-4 py-3 align-top font-mono tabular-nums">
          {formatDiagnosticsDuration(latest.durationMs)}
        </td>
        <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground last:sm:pr-5">
          <RelativeTimeNoWrap value={latest.endedAt} />
        </td>
      </tr>
      {expanded && failures.length > 1 ? (
        <tr>
          <td colSpan={4} className="bg-muted/30 px-4 py-2 sm:px-5">
            <ol>
              {failures.map((failure) => {
                const time = DateTime.formatIso(failure.endedAt);
                return (
                  <li
                    key={JSON.stringify([failure.traceId, failure.spanId])}
                    className="flex items-center gap-4 py-1 font-mono tabular-nums"
                  >
                    <time dateTime={time}>{formatDayAwareTimestamp(time, timestampFormat)}</time>
                    <span className="shrink-0">
                      {formatDiagnosticsDuration(failure.durationMs)}
                    </span>
                    <TraceIdCell traceId={failure.traceId} />
                  </li>
                );
              })}
            </ol>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function formatProcessType(process: ServerProcessDiagnosticsEntry): string {
  if (process.depth > 0) return t("Subprocess");
  if (/\b(codex|claude|opencode|cursor)\b/i.test(process.command)) return t("Agent");
  return t("Process");
}

function ProcessNameCell({
  process,
  isExpanded,
  onToggle,
}: {
  process: ServerProcessDiagnosticsEntry;
  isExpanded: boolean;
  onToggle: (pid: number) => void;
}) {
  const name = formatProcessName(process.command);
  const hasChildren = process.childPids.length > 0;

  return (
    <div
      className="grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2"
      style={{ paddingLeft: `${Math.min(process.depth, 6) * 10}px` }}
    >
      {hasChildren ? (
        <Button
          size="icon-micro"
          variant="ghost-muted"
          aria-label={isExpanded ? t("Collapse {name}", { name }) : t("Expand {name}", { name })}
          onClick={() => onToggle(process.pid)}
        >
          {isExpanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </Button>
      ) : (
        <span className="size-5 shrink-0" aria-hidden="true" />
      )}
      <span className="size-1.5 shrink-0 rounded-full bg-success/80" />
      <SharedTooltipTrigger
        render={<span className="min-w-0 truncate font-medium text-foreground">{name}</span>}
        label={process.command}
        variant="code"
      />
    </div>
  );
}

function visibleProcessTree(
  processes: ReadonlyArray<ServerProcessDiagnosticsEntry>,
  collapsedPids: ReadonlySet<number>,
) {
  const visible: ServerProcessDiagnosticsEntry[] = [];
  let hiddenChildDepth: number | null = null;

  for (const process of processes) {
    if (hiddenChildDepth !== null) {
      if (process.depth > hiddenChildDepth) continue;
      hiddenChildDepth = null;
    }

    visible.push(process);
    if (collapsedPids.has(process.pid)) {
      hiddenChildDepth = process.depth;
    }
  }

  return visible;
}

function ProcessDiagnosticsTable({
  environmentLabel,
  processes,
  canMaintainEnvironment,
  signalingPid,
  onSignal,
  emptyLabel,
}: {
  environmentLabel: string;
  processes: ReadonlyArray<ServerProcessDiagnosticsEntry>;
  canMaintainEnvironment: boolean;
  signalingPid: number | null;
  onSignal: (pid: number, signal: ServerProcessSignal) => void;
  emptyLabel?: string;
}) {
  const [collapsedPids, setCollapsedPids] = useState<ReadonlySet<number>>(() => new Set());
  const visibleProcesses = visibleProcessTree(processes, collapsedPids);

  const toggleProcess = (pid: number) => {
    setCollapsedPids((previous) => {
      const next = new Set(previous);
      if (next.has(pid)) {
        next.delete(pid);
      } else {
        next.add(pid);
      }
      return next;
    });
  };

  return (
    <div className="border-t border-border/60">
      <ScrollArea
        radius="none"
        chainVerticalScroll
        scrollFade
        hideScrollbars
        className="max-h-[min(64vh,44rem)] w-full max-w-full"
      >
        <table className="w-full min-w-[1040px] table-fixed text-left text-xs">
          <colgroup>
            <col className="w-[24%]" />
            <col className="w-[8%]" />
            <col className="w-[10%]" />
            <col className="w-[33%]" />
            <col className="w-[8%]" />
            <col className="w-[11%]" />
            <col className="w-[6%]" />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b border-border/60 bg-card text-2xs uppercase tracking-widest text-muted-foreground/70">
            <tr>
              <th className="px-4 py-2 font-semibold sm:pl-5">{t("Name")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("CPU")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("Memory")}</th>
              <th className="px-3 py-2 font-semibold">{t("Command")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("PID")}</th>
              <th className="px-3 py-2 font-semibold">{t("Type")}</th>
              <th className="p-2 text-right font-semibold sm:pr-4">
                <span className="sr-only">{t("Process actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {visibleProcesses.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-4 text-xs text-muted-foreground sm:px-5">
                  {emptyLabel ?? t("No live descendant processes found.")}
                </td>
              </tr>
            ) : null}
            {visibleProcesses.map((process) => (
              <tr key={`${process.pid}:${process.startTimeMs}`} className="hover:bg-muted/20">
                <td className="px-4 py-2 align-middle sm:pl-5">
                  <ProcessNameCell
                    process={process}
                    isExpanded={!collapsedPids.has(process.pid)}
                    onToggle={toggleProcess}
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {process.cpuPercent.toFixed(1)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatBytes(process.rssBytes)}
                </td>
                <td className="px-3 py-2 align-middle text-muted-foreground">
                  <SharedTooltipTrigger
                    render={<span className="block truncate">{process.command}</span>}
                    label={process.command}
                    variant="code"
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums text-muted-foreground">
                  {process.pid}
                </td>
                <td className="truncate px-3 py-2 align-middle text-muted-foreground">
                  {formatProcessType(process)}
                </td>
                <td className="p-2 text-right align-middle sm:pr-4">
                  <ProcessSignalActions
                    target={processSignalTarget(
                      formatProcessName(process.command),
                      process.pid,
                      environmentLabel,
                    )}
                    disabled={!canMaintainEnvironment || signalingPid === process.pid}
                    onSignal={(signal) => onSignal(process.pid, signal)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

const RESOURCE_HISTORY_WINDOWS = [
  { label: msg("5m"), windowMs: 5 * 60_000, bucketMs: 30_000 },
  { label: msg("15m"), windowMs: 15 * 60_000, bucketMs: 60_000 },
  { label: msg("30m"), windowMs: 30 * 60_000, bucketMs: 2 * 60_000 },
  { label: msg("1h"), windowMs: 60 * 60_000, bucketMs: 5 * 60_000 },
] as const;

function ResourceHistoryProcessNameCell({
  process,
  visualDepth,
}: {
  process: ServerProcessResourceHistorySummary;
  visualDepth: number;
}) {
  const name = formatShortProcessName(process.command);

  return (
    <div
      className="grid min-w-0 grid-cols-[1.25rem_0.375rem_minmax(0,1fr)] items-center gap-2"
      style={{ paddingLeft: `${Math.min(visualDepth, 6) * 10}px` }}
      aria-label={
        process.isServerRoot
          ? t("Root process {name}", { name })
          : t("Child process {name}", { name })
      }
    >
      <span className="size-5 shrink-0" aria-hidden="true" />
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          process.isServerRoot ? "bg-warning/90" : "bg-success/80",
        )}
      />
      <SharedTooltipTrigger
        render={<span className="min-w-0 truncate font-medium text-foreground">{name}</span>}
        label={process.command}
        variant="code"
      />
    </div>
  );
}

function ProcessResourceHistoryChart({
  buckets,
}: {
  buckets: ReadonlyArray<{
    readonly startedAt: DateTime.Utc;
    readonly avgCpuPercent: number;
    readonly maxCpuPercent: number;
  }>;
}) {
  const maxCpuPercent = Math.max(1, ...buckets.map((bucket) => bucket.maxCpuPercent));

  return (
    <div className="border-t border-border/60 px-4 py-3 sm:px-5">
      <div className="flex h-28 items-end gap-1 overflow-hidden rounded-sm bg-muted/10 p-2">
        {buckets.map((bucket) => {
          const peakHeight = Math.max(2, (bucket.maxCpuPercent / maxCpuPercent) * 100);
          const averageHeight = Math.max(2, (bucket.avgCpuPercent / maxCpuPercent) * 100);
          return (
            <SharedTooltipTrigger
              key={DateTime.formatIso(bucket.startedAt)}
              render={
                <div className="flex h-full min-w-1 flex-1 items-end">
                  <div className="relative h-full w-full">
                    <span className="sr-only">
                      {t("Average CPU {average}%, peak CPU {peak}%", {
                        average: bucket.avgCpuPercent.toFixed(1),
                        peak: bucket.maxCpuPercent.toFixed(1),
                      })}
                    </span>
                    <div
                      className="absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/15 transition-colors"
                      style={{ height: `${peakHeight}%` }}
                    />
                    <div
                      className="absolute inset-x-0 bottom-0 rounded-t-sm bg-foreground/60 transition-colors"
                      style={{ height: `${averageHeight}%` }}
                    />
                  </div>
                </div>
              }
              label={t("Avg {average}%, peak {peak}%", {
                average: bucket.avgCpuPercent.toFixed(1),
                peak: bucket.maxCpuPercent.toFixed(1),
              })}
            />
          );
        })}
      </div>
    </div>
  );
}

function ResourceHistoryWindowSelector({
  selectedWindowMs,
  onSelect,
}: {
  selectedWindowMs: number;
  onSelect: (windowMs: number) => void;
}) {
  return (
    <ToggleGroup
      aria-label={t("Process history period")}
      variant="segmented"
      value={[String(selectedWindowMs)]}
      onValueChange={(next) => {
        const selected = RESOURCE_HISTORY_WINDOWS.find(
          (option) => String(option.windowMs) === next[0],
        );
        if (selected) onSelect(selected.windowMs);
      }}
    >
      {RESOURCE_HISTORY_WINDOWS.map((option) => (
        <Toggle key={option.windowMs} value={String(option.windowMs)}>
          {t(option.label)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

function ProcessResourceHistoryTable({
  processes,
  emptyLabel,
}: {
  processes: ReadonlyArray<ServerProcessResourceHistorySummary>;
  emptyLabel: string;
}) {
  const shallowestChildDepth = processes.reduce<number | null>((minDepth, process) => {
    if (process.isServerRoot) return minDepth;
    return minDepth === null ? process.depth : Math.min(minDepth, process.depth);
  }, null);

  return (
    <div className="border-t border-border/60">
      <ScrollArea
        chainVerticalScroll
        scrollFade
        hideScrollbars
        className="max-h-[min(64vh,44rem)] w-full max-w-full"
      >
        <table className="w-full min-w-[980px] table-fixed text-left text-xs">
          <colgroup>
            <col className="w-[24%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[16%]" />
            <col className="w-[10%]" />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b border-border/60 bg-card text-2xs uppercase tracking-widest text-muted-foreground/70">
            <tr>
              <th className="px-4 py-2 font-semibold sm:pl-5">{t("Process")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("CPU Time")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("Current")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("Average")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("Peak")}</th>
              <th className="px-3 py-2 text-right font-semibold">{t("Max Mem")}</th>
              <th className="px-3 py-2 font-semibold">{t("Command")}</th>
              <th className="px-3 py-2 text-right font-semibold sm:pr-5">{t("PID")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {processes.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-4 text-xs text-muted-foreground sm:px-5">
                  {emptyLabel}
                </td>
              </tr>
            ) : null}
            {processes.map((process) => (
              <tr key={process.processKey} className="hover:bg-muted/20">
                <td className="px-4 py-2 align-middle sm:pl-5">
                  <ResourceHistoryProcessNameCell
                    process={process}
                    visualDepth={
                      process.isServerRoot || shallowestChildDepth === null
                        ? 0
                        : Math.max(1, process.depth - shallowestChildDepth + 1)
                    }
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatCpuTime(process.cpuSecondsApprox)}
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {process.currentCpuPercent.toFixed(1)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {process.avgCpuPercent.toFixed(1)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {process.maxCpuPercent.toFixed(1)}%
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums">
                  {formatBytes(process.maxRssBytes)}
                </td>
                <td className="px-3 py-2 align-middle text-muted-foreground">
                  <SharedTooltipTrigger
                    render={<span className="block truncate">{process.command}</span>}
                    label={process.command}
                    variant="code"
                  />
                </td>
                <td className="px-3 py-2 text-right align-middle font-mono tabular-nums text-muted-foreground sm:pr-5">
                  {process.pid}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

function DiagnosticsLastChecked({ checkedAt }: { checkedAt: DateTime.Utc | null }) {
  const relative = useRelativeTimeState(checkedAt ? DateTime.formatIso(checkedAt) : null);

  if (relative.status === "missing") {
    return <span className="text-2xs text-muted-foreground/50">{t("Checking")}</span>;
  }

  if (relative.status === "invalid") {
    return <span className="text-2xs text-muted-foreground/50">{t("Checked unavailable")}</span>;
  }

  return (
    <span className="text-2xs text-muted-foreground/60">
      {tx("Checked {time}", {
        time: relative.suffix ? (
          <>
            <span className="font-mono tabular-nums">{relative.value}</span> {relative.suffix}
          </>
        ) : (
          relative.value
        ),
      })}
    </span>
  );
}

export function DiagnosticsSettingsPanel() {
  const { environment } = useSettingsScope();
  // Signals and pending UI state belong to one environment, so a scope switch starts fresh.
  return <DiagnosticsSettingsBody key={environment?.environmentId ?? ""} />;
}

function DiagnosticsSettingsBody() {
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const environmentLabel = environment?.label ?? t("This machine");
  const canMaintainEnvironment = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const observability = environment?.serverConfig?.observability;
  const availableEditors = environment?.serverConfig?.availableEditors;
  const canOpenHostEditor = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const session = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const diagnosticsAccess = resolveUsageAccess({
    connection: environment?.connection ?? { phase: "available", error: null },
    session: session.data,
    hasSessionError: session.error !== null,
  });
  const canReadDiagnostics = diagnosticsAccess.canReadDiagnostics;
  const signalServerProcess = useAtomCommand(serverEnvironment.signalProcess, {
    reportFailure: false,
  });
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors ?? []);
  const [resourceWindowMs, setResourceWindowMs] = useState(15 * 60_000);
  const selectedResourceWindow =
    RESOURCE_HISTORY_WINDOWS.find((option) => option.windowMs === resourceWindowMs) ??
    RESOURCE_HISTORY_WINDOWS[1];
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.traceDiagnostics({ environmentId, input: {} }),
  );
  const {
    data: processData,
    error: processError,
    isPending: isProcessPending,
    refresh: refreshProcesses,
  } = useEnvironmentQuery(
    environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.processDiagnostics({ environmentId, input: {} }),
  );
  const {
    data: resourceData,
    error: resourceError,
    isPending: isResourcePending,
    refresh: refreshResources,
  } = useEnvironmentQuery(
    environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.processResourceHistory({
          environmentId,
          input: {
            windowMs: selectedResourceWindow.windowMs,
            bucketMs: selectedResourceWindow.bucketMs,
          },
        }),
  );
  const [isOpeningLogsDirectory, setIsOpeningLogsDirectory] = useState(false);
  const [openLogsDirectoryError, setOpenLogsDirectoryError] = useState<string | null>(null);
  const [signalingPid, setSignalingPid] = useState<number | null>(null);
  const signalingPidRef = useRef<number | null>(null);

  const openLogsDirectory = () => {
    const logsDirectoryPath = observability?.logsDirectoryPath ?? null;
    if (!logsDirectoryPath) return;

    if (
      environmentId === null ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    setIsOpeningLogsDirectory(true);
    setOpenLogsDirectoryError(null);
    void (async () => {
      const result = await openInEditor(logsDirectoryPath);
      setIsOpeningLogsDirectory(false);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setOpenLogsDirectoryError(
          error instanceof Error
            ? (thrownErrorMessage(error) ?? error.message)
            : t("Unable to open logs folder."),
        );
      }
    })();
  };

  const isInitialLoading = isPending && data === null;
  const isProcessInitialLoading = isProcessPending && processData === null;
  const isResourceInitialLoading = isResourcePending && resourceData === null;
  // Wait for initial tables to stabilize search targets; later loads must preserve export drafts.
  const [exportFormEnvironmentId, setExportFormEnvironmentId] =
    useState<typeof environmentId>(null);
  if (
    exportFormEnvironmentId !== environmentId &&
    canReadDiagnostics &&
    !isInitialLoading &&
    !isProcessInitialLoading &&
    !isResourceInitialLoading
  ) {
    setExportFormEnvironmentId(environmentId);
  }
  const signalProcess = async (pid: number, signal: ServerProcessSignal) => {
    const targetEnvironmentId = environmentId;
    const process = processData?.processes.find((entry) => entry.pid === pid);
    if (
      targetEnvironmentId === null ||
      process === undefined ||
      !readEnvironmentScope(targetEnvironmentId, AuthEnvironmentMaintainScope)
    )
      return;
    if (signalingPidRef.current !== null) return;
    signalingPidRef.current = pid;
    setSignalingPid(pid);
    const clearSignaling = () => {
      signalingPidRef.current = null;
      setSignalingPid(null);
    };
    if (signal === "SIGKILL") {
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          t("Force stop {target}? The process cannot save its work before it stops.", {
            target: processSignalTarget(formatProcessName(process.command), pid, environmentLabel),
          }),
          { variant: "destructive" },
        );
      } catch (error) {
        clearSignaling();
        toastManager.add({
          type: "error",
          title: t("Could not confirm signal"),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error) ?? error.message)
              : t("Failed to send {signal}.", { signal }),
        });
        return;
      }
      if (!confirmed) {
        clearSignaling();
        return;
      }
    }
    // The server rejects a pid whose start time no longer matches, so a process that exited
    // during confirmation is never signaled by mistake.
    if (!readEnvironmentScope(targetEnvironmentId, AuthEnvironmentMaintainScope)) {
      clearSignaling();
      return;
    }

    const result = await signalServerProcess({
      environmentId: targetEnvironmentId,
      input: { pid, startTimeMs: process.startTimeMs, signal },
    });
    clearSignaling();
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: t("Could not send {signal}", { signal }),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error) ?? error.message)
              : t("Failed to send {signal}.", { signal }),
        });
      }
      return;
    }
    if (!result.value.signaled) {
      const message = Option.getOrUndefined(result.value.message);
      refreshProcesses();
      if (isStaleProcessSignalMessage(message)) {
        toastManager.add({
          type: "info",
          title: t("Process already exited"),
          description: t(
            "The process is not a child of the T3.CodeShip server. It might already have exited.",
          ),
        });
        return;
      }

      toastManager.add({
        type: "error",
        title: t("Could not send {signal}", { signal }),
        description: message ?? t("Failed to send {signal}.", { signal }),
      });
      return;
    }
    refreshProcesses();
  };

  const processDiagnosticsError = processData ? Option.getOrNull(processData.error) : null;
  const processResourceError = resourceData ? Option.getOrNull(resourceData.error) : null;
  const traceDiagnosticsError = data ? Option.getOrNull(data.error) : null;
  const traceDiagnosticsPartialFailure = data
    ? Option.getOrElse(data.partialFailure, () => false)
    : false;

  if (!canReadDiagnostics) {
    return (
      <SettingsPageContainer scopeLead={t("Showing diagnostics for")}>
        <p className="text-sm text-muted-foreground">
          {environmentId === null
            ? t("Connect an environment to see diagnostics.")
            : diagnosticsAccess.isPending
              ? t("Checking diagnostics access…")
              : diagnosticsAccess.error}
        </p>
        <UiFeedbackSettingsSection />
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer
      width="expanded"
      className="gap-10"
      scopeLead={t("Showing diagnostics for")}
    >
      {environment?.serverConfig?.environment.capabilities.crashSummary ? (
        <CrashDiagnostics environmentId={environmentId} />
      ) : null}
      <ResourceTelemetryDiagnostics
        environmentId={environmentId}
        environmentLabel={environmentLabel}
      />
      <RecentNoticesDiagnostics />

      <SettingsSection
        title={t("Live Processes")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <DiagnosticsLastChecked checkedAt={processData?.readAt ?? null} />
            <DiagnosticsRefreshButton
              isPending={isProcessPending}
              label={t("Refresh process diagnostics")}
              onClick={refreshProcesses}
            />
          </div>
        }
      >
        <StatsGrid>
          <StatBlock
            label={t("Child Processes")}
            value={processData ? formatCount(processData.processCount) : "..."}
          />
          <StatBlock
            label={t("CPU")}
            value={processData ? `${processData.totalCpuPercent.toFixed(1)}%` : "..."}
            tooltip={t(
              "Total CPU across live child processes of the current server process. The desktop shell and other parent processes are not included.",
            )}
          />
          <StatBlock
            label={t("Memory")}
            value={processData ? formatBytes(processData.totalRssBytes) : "..."}
            tooltip={t(
              "Total resident memory across live child processes of the current server process. The desktop shell and other parent processes are not included.",
            )}
          />
          <StatBlock
            label={t("Server PID")}
            value={processData ? String(processData.serverPid) : "..."}
          />
        </StatsGrid>
        {processDiagnosticsError || processError ? (
          <div className="space-y-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
            {processDiagnosticsError ? (
              <div className="flex items-start gap-2 text-destructive-foreground">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{processDiagnosticsError.message}</span>
              </div>
            ) : null}
            {processError ? (
              <div className="flex items-start gap-2 text-destructive-foreground">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{processError}</span>
              </div>
            ) : null}
          </div>
        ) : null}
        <ProcessDiagnosticsTable
          environmentLabel={environmentLabel}
          processes={processData?.processes ?? []}
          canMaintainEnvironment={canMaintainEnvironment}
          signalingPid={signalingPid}
          onSignal={signalProcess}
          emptyLabel={
            isProcessInitialLoading
              ? t("Loading live processes...")
              : t("No live descendant processes found.")
          }
        />
      </SettingsSection>

      <SettingsSection
        title={t("Resource History")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <ResourceHistoryWindowSelector
              selectedWindowMs={resourceWindowMs}
              onSelect={setResourceWindowMs}
            />
            <DiagnosticsLastChecked checkedAt={resourceData?.readAt ?? null} />
            <DiagnosticsRefreshButton
              isPending={isResourcePending}
              label={t("Refresh resource history")}
              onClick={refreshResources}
            />
          </div>
        }
      >
        <StatsGrid>
          <StatBlock
            label={t("CPU Time")}
            value={resourceData ? formatCpuTime(resourceData.totalCpuSecondsApprox) : "..."}
            tooltip={t(
              "Approximate active CPU time for the T3.CodeShip server root process and its descendants during the selected window. It grows only while sampled processes use CPU and older samples leave as the window moves.",
            )}
          />
          <StatBlock
            label={t("Samples")}
            value={resourceData ? formatCount(resourceData.retainedSampleCount) : "..."}
            tooltip={t(
              "In-memory process samples retained by the server. The server samples only while diagnostics is open, and this resets when the server restarts.",
            )}
          />
          <StatBlock
            label={t("Interval")}
            value={
              resourceData
                ? resourceData.sampleIntervalMs === 0
                  ? t("On demand")
                  : formatDiagnosticsDuration(resourceData.sampleIntervalMs)
                : "..."
            }
          />
          <StatBlock
            label={t("Processes")}
            value={resourceData ? formatCount(resourceData.topProcesses.length) : "..."}
          />
        </StatsGrid>
        {processResourceError || resourceError ? (
          <div className="space-y-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
            {processResourceError ? (
              <div className="flex items-start gap-2 text-destructive-foreground">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{processResourceError.message}</span>
              </div>
            ) : null}
            {resourceError ? (
              <div className="flex items-start gap-2 text-destructive-foreground">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{resourceError}</span>
              </div>
            ) : null}
          </div>
        ) : null}
        <ProcessResourceHistoryChart buckets={resourceData?.buckets ?? []} />
        <ProcessResourceHistoryTable
          processes={resourceData?.topProcesses ?? []}
          emptyLabel={
            isResourceInitialLoading
              ? t("Collecting process resource samples...")
              : t("No process resource samples found for this window.")
          }
        />
      </SettingsSection>

      <SettingsSection
        title={t("Trace Diagnostics")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <DiagnosticsLastChecked checkedAt={data?.readAt ?? null} />
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={
                    !canOpenHostEditor ||
                    !observability?.logsDirectoryPath ||
                    isOpeningLogsDirectory
                  }
                  onClick={openLogsDirectory}
                  aria-label={t("Open logs folder")}
                >
                  <FolderOpenIcon />
                </Button>
              }
              label={<>{t("Open logs folder")}</>}
            />
            <DiagnosticsRefreshButton
              isPending={isPending}
              label={t("Refresh trace diagnostics")}
              onClick={refresh}
            />
          </div>
        }
      >
        <StatsGrid>
          <StatBlock label={t("Spans")} value={data ? formatCount(data.recordCount) : "..."} />
          <StatBlock
            label={t("Failures")}
            value={data ? formatCount(data.failureCount) : "..."}
            tone={data && data.failureCount > 0 ? "danger" : "default"}
          />
          <StatBlock
            label={t("Slow Spans")}
            value={data ? formatCount(data.slowSpanCount) : "..."}
            tooltip={
              data
                ? t("Spans with a duration of {duration} or longer.", {
                    duration: formatDiagnosticsDuration(data.slowSpanThresholdMs),
                  })
                : t("Spans at or above the configured slow-span threshold.")
            }
            tone={data && data.slowSpanCount > 0 ? "warning" : "default"}
          />
          <StatBlock
            label={t("Parse Errors")}
            value={data ? formatCount(data.parseErrorCount) : "..."}
            tone={data && data.parseErrorCount > 0 ? "warning" : "default"}
          />
        </StatsGrid>
        {openLogsDirectoryError || traceDiagnosticsError || error ? (
          <div className="space-y-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
            {openLogsDirectoryError ? (
              <div className="flex items-start gap-2 text-destructive-foreground">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{openLogsDirectoryError}</span>
              </div>
            ) : null}
            {traceDiagnosticsError ? (
              <div
                className={cn(
                  "flex items-start gap-2",
                  traceDiagnosticsPartialFailure
                    ? "text-warning-foreground"
                    : "text-destructive-foreground",
                )}
              >
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>
                  {traceDiagnosticsPartialFailure
                    ? t(
                        "Some trace files could not be read, so diagnostics may be incomplete. {message}",
                        { message: traceDiagnosticsError.message },
                      )
                    : traceDiagnosticsError.message}
                </span>
              </div>
            ) : null}
            {error ? (
              <div className="flex items-start gap-2 text-destructive-foreground">
                <AlertTriangleIcon className="size-3.5 h-lh shrink-0" />
                <span>{error}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </SettingsSection>

      <SettingsSection title={t("Latest Failures")}>
        {data && data.latestFailures.length > 0 ? (
          <DiagnosticsTable headers={[t("Span"), t("Cause"), t("Duration"), t("Ended")]}>
            {groupRecentFailures(data.latestFailures).map((failures) => (
              <RecentFailureRow
                key={JSON.stringify([failures[0].name, failures[0].cause])}
                failures={failures}
              />
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows
            label={isInitialLoading ? t("Loading failures...") : t("No failed spans found.")}
          />
        )}
      </SettingsSection>

      <SettingsSection title={t("Most Common Failures")}>
        {data && data.commonFailures.length > 0 ? (
          <DiagnosticsTable
            headers={[t("Span"), t("Count"), t("Cause"), t("Last Seen")]}
            minTableWidth="min-w-[760px]"
          >
            {data.commonFailures.map((failure) => (
              <tr key={`${failure.name}:${failure.cause}`}>
                <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
                  {failure.name}
                </td>
                <td className="px-4 py-3 align-top font-mono tabular-nums">
                  {formatCount(failure.count)}
                </td>
                <td className="max-w-[360px] px-4 py-3 align-top text-muted-foreground">
                  <ExpandableText text={failure.cause} />
                </td>
                <td className="w-px whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground last:sm:pr-5">
                  <RelativeTimeNoWrap value={failure.lastSeenAt} />
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows
            label={
              isInitialLoading ? t("Loading failure groups...") : t("No repeated failures found.")
            }
          />
        )}
      </SettingsSection>

      <SettingsSection title={t("Slowest Spans")}>
        {data && data.slowestSpans.length > 0 ? (
          <DiagnosticsTable
            headers={[t("Span"), t("Duration"), t("Ended"), t("Trace")]}
            minTableWidth="min-w-[900px]"
            columnWidths={["w-[44%]", "w-[14%]", "w-[12%]", "w-[30%]"]}
          >
            {data.slowestSpans.map((span) => (
              <tr key={`${span.traceId}:${span.spanId}`}>
                <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
                  {span.name}
                </td>
                <td className="px-4 py-3 align-top font-mono tabular-nums">
                  {formatDiagnosticsDuration(span.durationMs)}
                </td>
                <td className="w-px whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground">
                  <RelativeTimeNoWrap value={span.endedAt} />
                </td>
                <td className="min-w-0 whitespace-nowrap px-4 py-3 align-top text-muted-foreground last:sm:pr-5">
                  <TraceIdCell traceId={span.traceId} />
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows label={isInitialLoading ? t("Loading slow spans...") : t("No spans found.")} />
        )}
      </SettingsSection>

      <SettingsSection title={t("Span Logs")}>
        {data && data.latestWarningAndErrorLogs.length > 0 ? (
          <ScrollArea
            radius="none"
            chainVerticalScroll
            scrollFade
            hideScrollbars
            className="w-full max-w-full"
          >
            <table className="w-full min-w-[920px] table-fixed text-left text-xs">
              <colgroup>
                <col className="w-[11%]" />
                <col className="w-[9%]" />
                <col className="w-[24%]" />
                <col className="w-[26%]" />
                <col className="w-[30%]" />
              </colgroup>
              <thead className="border-b border-border/60 text-2xs uppercase tracking-widest text-muted-foreground/70">
                <tr>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold sm:pl-5">
                    {t("Time")}
                  </th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold">{t("Level")}</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold">{t("Span")}</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold">{t("Message")}</th>
                  <th className="whitespace-nowrap px-4 py-2.5 font-semibold sm:pr-5">
                    {t("Trace")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.latestWarningAndErrorLogs.map((event) => (
                  <tr
                    key={`${event.traceId}:${event.spanId}:${DateTime.formatIso(event.seenAt)}:${event.message}`}
                    className="hover:bg-muted/15"
                  >
                    <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums text-muted-foreground sm:pl-5">
                      <RelativeTimeNoWrap value={event.seenAt} />
                    </td>
                    <td className="px-4 py-3 align-top">
                      <span className="inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-medium uppercase text-foreground/80">
                        {event.level}
                      </span>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="truncate font-medium text-foreground">{event.spanName}</div>
                    </td>
                    <td className="px-4 py-3 align-top text-muted-foreground">
                      <ExpandableText
                        collapsedClassName="line-clamp-2"
                        expandLabel={msg("Show full message")}
                        text={event.message}
                      />
                    </td>
                    <td className="min-w-0 whitespace-nowrap px-4 py-3 align-top text-muted-foreground sm:pr-5">
                      <TraceIdCell traceId={event.traceId} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        ) : (
          <EmptyRows
            label={
              isInitialLoading ? t("Loading recent logs...") : t("No warnings or errors found.")
            }
          />
        )}
      </SettingsSection>

      <SettingsSection title={t("Top Span Names")}>
        {data && data.topSpansByCount.length > 0 ? (
          <DiagnosticsTable
            headers={[t("Span"), t("Count"), t("Failures"), t("Average"), t("Max")]}
            minTableWidth="min-w-[760px]"
            columnWidths={["w-[48%]", "w-[13%]", "w-[13%]", "w-[13%]", "w-[13%]"]}
          >
            {data.topSpansByCount.map((span) => (
              <tr key={span.name}>
                <td className="px-4 py-3 align-top text-xs font-medium text-foreground first:sm:pl-5">
                  {span.name}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums">
                  {formatCount(span.count)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums">
                  {formatCount(span.failureCount)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums">
                  {formatDiagnosticsDuration(span.averageDurationMs)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 align-top font-mono tabular-nums last:sm:pr-5">
                  {formatDiagnosticsDuration(span.maxDurationMs)}
                </td>
              </tr>
            ))}
          </DiagnosticsTable>
        ) : (
          <EmptyRows label={isInitialLoading ? t("Loading span names...") : t("No spans found.")} />
        )}
      </SettingsSection>
      {exportFormEnvironmentId === environmentId && (
        <SettingScope setting="telemetry-export">
          <TelemetryExportSettings />
        </SettingScope>
      )}
      <UiFeedbackSettingsSection />
    </SettingsPageContainer>
  );
}
