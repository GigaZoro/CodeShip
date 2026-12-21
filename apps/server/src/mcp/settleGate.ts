import type { OrchestratorMcpCommandReceipt } from "@t3tools/contracts/orchestratorMcp";

import { isVerificationCommand, provesCheckPassed } from "../peer/ThreadIntent.ts";

export type SettleGateUnmergedWork =
  | { readonly unmergedCommitCount: number; readonly changedFileCount: number }
  | { readonly checkFailed: string }
  | null;

type SettleGateReceipt = Pick<
  OrchestratorMcpCommandReceipt,
  "command" | "status" | "exitCode" | "assertionOutcome" | "pipefail"
>;

export interface SettleGateInput {
  /**
   * A plan, review or other passive thread has no code outcome, so it needs no receipts; nor does
   * a chat whose worktree still holds exactly the files it started with.
   */
  readonly codeOutcome: boolean;
  readonly unmergedWork: SettleGateUnmergedWork;
  /** The thread's `t3_command_run` receipts, newest first. */
  readonly receipts: ReadonlyArray<SettleGateReceipt>;
}

const RECEIPTS_NAMED_MAX = 5;
const COMMAND_SHOWN_MAX_CHARS = 120;

const shown = (receipt: SettleGateReceipt) => {
  const command =
    receipt.command.length > COMMAND_SHOWN_MAX_CHARS
      ? `${receipt.command.slice(0, COMMAND_SHOWN_MAX_CHARS)}…`
      : receipt.command;
  return `\`${command}\` (${receipt.status}, exit ${receipt.exitCode ?? "none"})`;
};

/** Every refusal names what it judged, so an agent can tell a missing check from a misread one. */
const receiptsSeen = (receipts: ReadonlyArray<SettleGateReceipt>) => {
  if (receipts.length === 0) return "This thread has no t3_command_run receipts.";
  const named = receipts.slice(0, RECEIPTS_NAMED_MAX).map(shown).join(", ");
  const more =
    receipts.length > RECEIPTS_NAMED_MAX
      ? ` and ${receipts.length - RECEIPTS_NAMED_MAX} older`
      : "";
  return `Receipts seen, none a check, test or landing command: ${named}${more}.`;
};

/**
 * Why a settle must be refused, from facts the server holds rather than the agent's own report.
 * Empty means the thread may settle.
 */
export function settleRefusals(input: SettleGateInput): ReadonlyArray<string> {
  const reasons: string[] = [];
  const work = input.unmergedWork;
  if (work !== null) {
    if ("checkFailed" in work) {
      reasons.push(
        `The unmerged-work check failed (${work.checkFailed}), so nothing proves the work landed. Retry t3_worktree_status.`,
      );
    } else if (work.unmergedCommitCount > 0 || work.changedFileCount > 0) {
      reasons.push(
        `${work.unmergedCommitCount} commit(s) are not on the default branch and ${work.changedFileCount} file(s) are uncommitted. Land them first.`,
      );
    }
  }
  if (input.codeOutcome) {
    const newest = input.receipts.find(({ command }) => isVerificationCommand(command));
    if (newest === undefined) {
      reasons.push(
        `The worktree differs from its snapshot when this chat started (or has none), and no check or test ran through t3_command_run, so no receipt shows the work was verified. ${receiptsSeen(input.receipts)} Run the checks with t3_command_run.`,
      );
    } else if (newest.assertionOutcome !== undefined) {
      reasons.push(
        `A failing-first reproduction cannot verify a fix. Run a separate passing check. ${shown(newest)}.`,
      );
    } else if (newest.status !== "exited" || newest.exitCode !== 0) {
      reasons.push(
        `The newest check or test receipt did not pass, and an older pass does not cover it: ${shown(newest)}.`,
      );
    } else if (!provesCheckPassed(newest.command, { pipefail: newest.pipefail === true })) {
      reasons.push(
        `The newest receipt shows exit 0 for the shell command, but the check could have been skipped or its failure hidden: ${shown(newest)}. Run the check on its own with t3_command_run; its result already carries the output tail and log path, so it needs no \`| tail\` or exit-code wrapper.`,
      );
    }
  }
  return reasons;
}
