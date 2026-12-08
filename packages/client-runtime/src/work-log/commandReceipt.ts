import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { t, tn } from "@t3tools/shared/i18n";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import {
  commandIndicatesFailure,
  countOutputLines,
  toolOutputIndicatesFailure,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

type CommandItem = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

export type CommandReceiptStatus = "succeeded" | "failed" | "stopped";

/** How a finished command ended. Each field is null when its adapter did not report it. */
export interface CommandReceipt {
  readonly status: CommandReceiptStatus;
  readonly durationMs: number | null;
  readonly exitCode: number | null;
  readonly outputLines: number | null;
}

const FAILURE_SCAN_BYTES = 32_768;

/** Whether a command's own result marks it failed; undefined when nothing it reported says so. */
export function commandResultIndicatesFailure(item: CommandItem): boolean | undefined {
  // An exit code settles the result; without one, the output text can still show a failure.
  if (item.exitCode !== undefined) return commandIndicatesFailure(item);
  if (
    item.outputIndicatesFailure ||
    (item.output && toolOutputIndicatesFailure(item.output.slice(0, FAILURE_SCAN_BYTES)))
  ) {
    return true;
  }
  return undefined;
}

// Some adapters stamp start and end when the result arrives; that span is not the command's.
function reportedDurationMs(item: CommandItem): number | null {
  if (item.startedAt === null || item.completedAt === null) return null;
  const ms = DateTime.toEpochMillis(item.completedAt) - DateTime.toEpochMillis(item.startedAt);
  return ms > 0 ? ms : null;
}

function receiptStatus(item: CommandItem): CommandReceiptStatus | null {
  switch (item.status) {
    case "completed":
      return commandResultIndicatesFailure(item) ? "failed" : "succeeded";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
      return "stopped";
    default:
      return null;
  }
}

/** The receipt of a settled command, or null while it runs or for any other item. */
export function commandReceipt(item: OrchestrationV2TurnItem | undefined): CommandReceipt | null {
  if (item?.type !== "command_execution") return null;
  const status = receiptStatus(item);
  if (status === null) return null;
  const outputLines =
    item.outputLineCount ?? (item.output === undefined ? null : countOutputLines(item.output));
  return {
    status,
    durationMs: reportedDurationMs(item),
    exitCode: item.exitCode ?? null,
    outputLines: outputLines === null || outputLines === 0 ? null : outputLines,
  };
}

/** "2.1s · exit 1 · 14 lines"; the status is left to the caller's icon. Empty when nothing was reported. */
export function commandReceiptText(receipt: CommandReceipt): string {
  const parts: string[] = [];
  if (receipt.durationMs !== null) parts.push(formatDuration(receipt.durationMs));
  if (receipt.exitCode !== null) parts.push(t("exit {code}", { code: receipt.exitCode }));
  if (receipt.outputLines !== null) {
    parts.push(tn(receipt.outputLines, "{count} line", "{count} lines"));
  }
  return parts.join(" · ");
}
