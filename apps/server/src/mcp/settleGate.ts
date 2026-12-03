import type { OrchestratorMcpCommandReceipt } from "@t3tools/contracts/orchestratorMcp";

import { isCheckOrTestCommand, isLandingOrCheckCommand } from "../peer/ThreadIntent.ts";

export type SettleGateUnmergedWork =
  | { readonly unmergedCommitCount: number; readonly changedFileCount: number }
  | { readonly checkFailed: string }
  | null;

export interface SettleGateInput {
  /** A plan, review or other passive thread has no code outcome, so it needs no receipts. */
  readonly codeOutcome: boolean;
  readonly unmergedWork: SettleGateUnmergedWork;
  /** The thread's `t3_command_run` receipts, newest first. */
  readonly receipts: ReadonlyArray<
    Pick<OrchestratorMcpCommandReceipt, "command" | "status" | "exitCode">
  >;
}

const isVerification = (command: string) =>
  isCheckOrTestCommand(command) || isLandingOrCheckCommand(command);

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
    const checks = input.receipts.filter((receipt) => isVerification(receipt.command));
    const newest = checks[0];
    if (newest === undefined) {
      reasons.push(
        "No check or test ran through t3_command_run, so no receipt shows the work was verified. Run the checks with t3_command_run.",
      );
    } else if (newest.status !== "exited" || newest.exitCode !== 0) {
      reasons.push(
        `The newest check or test receipt did not pass (${newest.status}, exit ${newest.exitCode ?? "none"}): ${newest.command}`,
      );
    }
  }
  return reasons;
}
