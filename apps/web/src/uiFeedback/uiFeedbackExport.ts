import { selectBlockedMinutesByDay } from "@t3tools/client-runtime/state/needs-you-blocked-minutes";

import { loadUiCaptures } from "./captureStore";
import { uiFeedbackMarkdown } from "./exportMarkdown";
import { syncBlockedMinutesForExport } from "./needsYouBlockedStore";
import { syncUsageCounters } from "./usageCounters";

export function hasDesktopUiFeedbackBridge(): boolean {
  return typeof window !== "undefined" && window.desktopBridge?.uiFeedback !== undefined;
}

export async function buildUiFeedbackMarkdown(now = new Date()): Promise<string> {
  const blocked = syncBlockedMinutesForExport(now);
  return uiFeedbackMarkdown({
    captures: await loadUiCaptures(),
    counters: syncUsageCounters(),
    blockedMinutes: {
      recordedSince: blocked.recordedSince,
      summary: selectBlockedMinutesByDay({
        intervals: Object.values(blocked.episodes),
        archivedMs: blocked.archivedMs,
        now: now.getTime(),
        timeZone: "local",
        recordedSince: blocked.recordedSince,
        clearedAtMs: blocked.clearedAtMs,
      }),
    },
    now,
  });
}

/**
 * Desktop keeps a copy in the T3 home for the weekly triage task, which cannot read browser storage.
 * Returns the file's path, or null on the web.
 */
export async function writeDesktopUiFeedbackExport(
  markdown?: string,
  now = new Date(),
): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.uiFeedback;
  if (bridge === undefined) return null;
  return bridge.writeExport(markdown ?? (await buildUiFeedbackMarkdown(now)));
}

/** Best effort: the file only feeds the weekly triage, so a failure is logged and skipped. */
export function refreshDesktopUiFeedbackExport(now?: Date): void {
  writeDesktopUiFeedbackExport(undefined, now).catch((cause: unknown) => {
    console.warn("Could not write the UI feedback export file.", cause);
  });
}

export function uiFeedbackExportFilename(now = new Date()): string {
  return `codeship-ui-feedback-${now.toISOString().slice(0, 10)}.md`;
}
