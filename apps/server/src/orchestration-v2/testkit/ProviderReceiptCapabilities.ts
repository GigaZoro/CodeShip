import { assert } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { commandReceipt } from "@t3tools/client-runtime/work-log/command-receipt";
import * as DateTime from "effect/DateTime";

/**
 * `always`: every applicable item carries the field. `never`: no item does.
 * `sometimes`: it depends on what the provider CLI sends for that call.
 */
type Reports = "always" | "sometimes" | "never";

interface ProviderReceiptCapabilities {
  /** On commands that finished or failed; stopped commands have no exit to report. */
  readonly exitCode: Reports;
  readonly reasoningOutputTokens: Reports;
  readonly promptCacheExpiresAt: Reports;
}

/**
 * Which adapter reports what a command receipt or a usage readout could show. Every replay fixture checks its
 * adapter's row, so a row that stops matching what the adapter emits fails that adapter's fixtures. Command
 * durations have no column: replays pair recorded start times with the test clock, so they cannot show it.
 */
const PROVIDER_RECEIPT_CAPABILITIES: Readonly<Record<string, ProviderReceiptCapabilities>> = {
  codex: {
    exitCode: "always",
    reasoningOutputTokens: "always",
    promptCacheExpiresAt: "never",
  },
  claudeAgent: {
    exitCode: "never",
    reasoningOutputTokens: "never",
    promptCacheExpiresAt: "sometimes",
  },
  opencode: {
    exitCode: "sometimes",
    reasoningOutputTokens: "always",
    promptCacheExpiresAt: "never",
  },
  muse: {
    exitCode: "sometimes",
    reasoningOutputTokens: "sometimes",
    promptCacheExpiresAt: "never",
  },
  pi: {
    exitCode: "sometimes",
    reasoningOutputTokens: "never",
    promptCacheExpiresAt: "never",
  },
  cursor: {
    exitCode: "sometimes",
    reasoningOutputTokens: "never",
    promptCacheExpiresAt: "never",
  },
  grok: {
    exitCode: "sometimes",
    reasoningOutputTokens: "never",
    promptCacheExpiresAt: "never",
  },
  fx: {
    exitCode: "sometimes",
    reasoningOutputTokens: "never",
    promptCacheExpiresAt: "never",
  },
  acpRegistry: {
    exitCode: "sometimes",
    reasoningOutputTokens: "never",
    promptCacheExpiresAt: "never",
  },
  kiro: {
    exitCode: "sometimes",
    reasoningOutputTokens: "never",
    promptCacheExpiresAt: "never",
  },
};

function assertReports(reports: Reports, present: boolean, what: string) {
  if (reports === "always") assert.isTrue(present, `${what} is listed as always reported`);
  if (reports === "never") assert.isFalse(present, `${what} is listed as never reported`);
}

/** Checks a replay's items against its adapter's row, and that receipts show only what the adapter reported. */
export function assertProviderReceiptCapabilities(
  driver: string,
  projections: Iterable<OrchestrationV2ThreadProjection>,
) {
  const capabilities = PROVIDER_RECEIPT_CAPABILITIES[driver];
  assert.isDefined(capabilities, `${driver} needs a row in PROVIDER_RECEIPT_CAPABILITIES`);
  for (const projection of projections) {
    for (const item of projection.turnItems) {
      if (item.type !== "command_execution") continue;
      const receipt = commandReceipt(item);
      if (receipt === null) continue;
      const what = `${driver} command ${item.id}`;
      if (item.exitCode === undefined) {
        assert.isNull(
          receipt.exitCode,
          `${what} receipt shows an exit code the adapter did not report`,
        );
      }
      const stampedAtOnce =
        item.startedAt === null ||
        item.completedAt === null ||
        DateTime.toEpochMillis(item.completedAt) <= DateTime.toEpochMillis(item.startedAt);
      if (stampedAtOnce) {
        assert.isNull(
          receipt.durationMs,
          `${what} receipt shows a duration the adapter did not report`,
        );
      }
      if (receipt.status !== "stopped") {
        assertReports(capabilities.exitCode, item.exitCode !== undefined, `${what} exit code`);
      }
    }
    for (const turn of projection.providerTurns) {
      const usage = turn.tokenUsage;
      if (usage === undefined) continue;
      const what = `${driver} turn ${turn.id}`;
      // A context-only update carries no per-kind breakdown at all.
      if (usage.outputTokens !== undefined) {
        assertReports(
          capabilities.reasoningOutputTokens,
          usage.reasoningOutputTokens !== undefined,
          `${what} reasoning tokens`,
        );
      }
      if (capabilities.promptCacheExpiresAt === "never") {
        assertReports("never", usage.promptCacheExpiresAt !== undefined, `${what} cache expiry`);
      }
    }
  }
}
