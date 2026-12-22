import { t, tn } from "@t3tools/shared/i18n";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";

import { commandReceipt } from "./commandReceipt.ts";

import {
  workEntryChangedItsFiles,
  workEntryDisplayIndicatesToolFailure,
  workLogEntryIsToolLike,
  type WorkLogPresentationEntry,
} from "./presentation.ts";

/** What a folded turn did, counted from its work entries. */
export interface TurnFoldTally {
  readonly tools: number;
  readonly files: number;
  readonly failed: number;
  /** Summed duration of the commands whose adapter reported a real span. */
  readonly commandMs: number;
}

export type TurnFoldOutcome = "worked" | "continued" | "stopped";

export interface TurnFoldLabel {
  /** Duration and counts, in the fold's usual tone. */
  readonly text: string;
  /** Failed tool calls, shown apart in the alarm tone; null when none failed. */
  readonly failed: string | null;
}

interface EntryContribution {
  readonly tool: boolean;
  readonly failed: boolean;
  readonly commandMs: number;
}

// The failure check scans tool output, and folds are derived again on every
// timeline update, so each settled entry is classified once.
const contributions = new WeakMap<WorkLogPresentationEntry, EntryContribution>();

function entryContribution(entry: WorkLogPresentationEntry): EntryContribution {
  const cached = contributions.get(entry);
  if (cached) return cached;
  // A prompt for approval or input belongs to the tool that asked; counting it would count twice.
  const tool =
    workLogEntryIsToolLike(entry) &&
    entry.tone !== "thinking" &&
    entry.itemType !== "reasoning" &&
    entry.itemType !== "approval_request" &&
    entry.itemType !== "user_input_request";
  const contribution = {
    tool,
    // A declined approval is the user's choice, not a failure.
    failed:
      tool &&
      entry.toolLifecycleStatus !== "declined" &&
      workEntryDisplayIndicatesToolFailure(entry),
    // A monitor watches background work and can outlive the turn, so its span is not command time.
    commandMs:
      entry.structuredPayload?.type === "command_execution" && entry.structuredPayload.monitor
        ? 0
        : (commandReceipt(entry.structuredPayload)?.durationMs ?? 0),
  };
  contributions.set(entry, contribution);
  return contribution;
}

export function tallyTurnFoldWork(entries: Iterable<WorkLogPresentationEntry>): TurnFoldTally {
  let tools = 0;
  let failed = 0;
  let commandMs = 0;
  const files = new Set<string>();
  for (const entry of entries) {
    const contribution = entryContribution(entry);
    if (contribution.tool) tools += 1;
    if (contribution.failed) failed += 1;
    commandMs += contribution.commandMs;
    if (!entry.changedFiles || !workEntryChangedItsFiles(entry)) continue;
    for (const path of entry.changedFiles) files.add(path);
  }
  return { tools, files: files.size, failed, commandMs };
}

/** "Worked for 8m · 14 tools · 6 files · 3m in commands", with "2 failed" kept apart for its own tone. */
export function turnFoldLabel(
  outcome: TurnFoldOutcome,
  duration: string | null,
  tally: TurnFoldTally,
): TurnFoldLabel {
  const lead =
    outcome === "stopped"
      ? duration
        ? t("You stopped after {duration}", { duration })
        : t("You stopped this response")
      : outcome === "continued"
        ? duration
          ? t("Continued for {duration}", { duration })
          : t("Continued")
        : duration
          ? t("Worked for {duration}", { duration })
          : t("Worked");
  const parts = [lead];
  if (tally.tools > 0) parts.push(tn(tally.tools, "{count} tool", "{count} tools"));
  if (tally.files > 0) parts.push(tn(tally.files, "{count} file", "{count} files"));
  if (tally.commandMs > 0) {
    parts.push(t("{duration} in commands", { duration: formatDuration(tally.commandMs) }));
  }
  return {
    text: parts.join(" · "),
    failed: tally.failed > 0 ? t("{count} failed", { count: tally.failed }) : null,
  };
}
