import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { CliAuthLocationFlags } from "../cli/config.ts";
import { printJson } from "../cli/printJson.ts";
import { resolveStateLocation } from "../cli/stateLocation.ts";
import { captureAudit } from "./captureCheck.ts";
import { readReceipts } from "./receipts.ts";
import { dailyFailureVolume, reportFailure } from "./report.ts";

class ReceiptReadError extends Schema.TaggedError<ReceiptReadError>()("ReceiptReadError", {}) {
  override get message() {
    return "Could not read the local failure ledger. Check the cursor and database version.";
  }
}

class FailureReportError extends Schema.TaggedError<FailureReportError>()("FailureReportError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

interface FailureReceiptsFlags extends Required<CliAuthLocationFlags> {
  readonly after: number;
}

interface ReportFailureFlags extends Required<CliAuthLocationFlags> {
  readonly audit: boolean;
  readonly summary: boolean;
}

export const runFailureReceipts = Effect.fn("cli.failureReceipts")(function* (
  flags: FailureReceiptsFlags,
) {
  const { dbPath } = (yield* resolveStateLocation(flags)).derivedPaths;
  const page = yield* Effect.try({
    try: () => readReceipts(dbPath, flags.after),
    catch: () => new ReceiptReadError({}),
  });
  yield* printJson(page);
});

export const runReportFailure = Effect.fn("cli.reportFailure")(function* (
  flags: ReportFailureFlags,
) {
  const { dbPath } = (yield* resolveStateLocation(flags)).derivedPaths;
  if (flags.audit) {
    const now = yield* Clock.currentTimeMillis;
    const result = yield* Effect.try({
      try: () => captureAudit(dbPath, now),
      catch: () => new FailureReportError({ detail: "Could not check the local failure ledger." }),
    });
    return yield* printJson(result);
  }
  if (flags.summary) {
    const days = yield* Effect.try({
      try: () => dailyFailureVolume(dbPath),
      catch: (cause) =>
        new FailureReportError({
          detail: cause instanceof Error ? cause.message : "Could not read the failure ledger.",
        }),
    });
    return yield* printJson(days);
  }
  yield* Effect.tryPromise({
    try: () => reportFailure(dbPath, process.stdin),
    catch: (cause) =>
      new FailureReportError({
        detail: cause instanceof Error ? cause.message : "Could not record failure.",
      }),
  });
});
