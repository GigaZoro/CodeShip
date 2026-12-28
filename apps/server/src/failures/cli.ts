import { Command, Flag } from "effect/cli";

import { authLocationFlags } from "../cli/config.ts";
import { runFailureReceipts, runReportFailure } from "./ledgerCli.ts";

export const failureReceiptsCommand = Command.make("failure-receipts", {
  ...authLocationFlags,
  after: Flag.Int("after").pipe(Flag.withDefault(0)),
}).pipe(
  Command.withDescription(
    "Read one bounded, redacted failure ledger page after a confirmed sequence number.",
  ),
  Command.withHandler(runFailureReceipts),
);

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
  Command.withHandler(runReportFailure),
);
