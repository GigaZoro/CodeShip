import { printJson } from "../cli/thread.ts";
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
  summary: Flag.Boolean("summary").pipe(
    Flag.withDescription(
      "Print local daily event counts, distinct signatures, and overflow for seven calendar days.",
    ),
  ),
}).pipe(
  Command.withDescription("Record a local failure from a JSON report on stdin (32 KiB maximum)."),
  Command.withHandler(
    Effect.fn("cli.reportFailure")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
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
