import { printJson } from "../cli/thread.ts";
import * as Clock from "effect/Clock";
import { captureAudit } from "./captureCheck.ts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { Command, Flag, GlobalFlag } from "effect/cli";
import { authLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import { dailyFailureVolume, reportFailure } from "./report.ts";

class FailureReportError extends Schema.TaggedError<FailureReportError>()("FailureReportError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export const reportFailureCommand = Command.make("report-failure", {
  ...authLocationFlags,
  audit: Flag.Boolean("audit").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Test isolated capture paths and count recent missing failure receipts without changing the app database.",
    ),
  ),
  summary: Flag.Boolean("summary").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Print local daily event counts, distinct signatures, and overflow for seven calendar days.",
    ),
  ),
}).pipe(
  Command.withDescription("Record a local failure from a JSON report on stdin (32 KiB maximum)."),
  Command.withHandler(
    Effect.fn("cli.reportFailure")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      if (flags.audit) {
        const now = yield* Clock.currentTimeMillis;
        const result = yield* Effect.try({
          try: () => captureAudit(config.dbPath, now),
          catch: () =>
            new FailureReportError({ detail: "Could not check the local failure ledger." }),
        });
        return yield* printJson(result);
      }
      if (flags.summary) {
        const days = yield* Effect.try({
          try: () => dailyFailureVolume(config.dbPath),
          catch: (cause) =>
            new FailureReportError({
              detail: cause instanceof Error ? cause.message : "Could not read the failure ledger.",
            }),
        });
        return yield* printJson(days);
      }
      yield* Effect.tryPromise({
        try: () => reportFailure(config.dbPath, process.stdin),
        catch: (cause) =>
          new FailureReportError({
            detail: cause instanceof Error ? cause.message : "Could not record failure.",
          }),
      });
    }),
  ),
);
