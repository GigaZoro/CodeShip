import type { OrchestratorMcpCommandReceipt } from "@t3tools/contracts/orchestratorMcp";

import type { CommitsMadeSince } from "../git/GitWorkflowService.ts";
import { isCheckOrTestCommand, isLandingOrCheckCommand } from "../peer/ThreadIntent.ts";

export type SettleGateUnmergedWork =
  | { readonly unmergedCommitCount: number; readonly changedFileCount: number }
  | { readonly checkFailed: string }
  | null;

/** The thread folder's own record of the commits made in it since the thread started. */
export type SettleGateCommits =
  | CommitsMadeSince
  | { readonly kind: "unreadable"; readonly detail: string };

export type SettleGateReceipt = Pick<
  OrchestratorMcpCommandReceipt,
  "command" | "status" | "exitCode"
>;

export interface SettleGateInput {
  /** A plan, review or other passive thread has no code outcome, so it needs no receipts. */
  readonly passive: boolean;
  readonly unmergedWork: SettleGateUnmergedWork;
  /** Null for a thread in the project's own checkout, whose history other work shares. */
  readonly commits: SettleGateCommits | null;
  /** The thread's `t3_command_run` receipts, newest first. */
  readonly receipts: ReadonlyArray<SettleGateReceipt>;
}

const RECEIPTS_LISTED = 5;
const COMMAND_SHOWN_CHARS = 120;

const isVerification = (command: string) =>
  isCheckOrTestCommand(command) || isLandingOrCheckCommand(command);

const passed = (receipt: SettleGateReceipt) =>
  receipt.status === "exited" && receipt.exitCode === 0;

const outcome = (receipt: SettleGateReceipt) =>
  `${receipt.status}, exit ${receipt.exitCode ?? "none"}`;

const shown = (command: string) =>
  command.length > COMMAND_SHOWN_CHARS ? `${command.slice(0, COMMAND_SHOWN_CHARS)}…` : command;

/** Why the thread must show a passing check, or null when nothing shows it changed code. */
function verificationNeed(input: SettleGateInput): string | null {
  if (input.passive || input.commits === null) return null;
  switch (input.commits.kind) {
    case "outside_git":
      return null;
    case "git":
      return input.commits.commits === 0
        ? null
        : `it made ${input.commits.commits} commit(s) in its folder since it started`;
    case "missing":
      return "its folder is gone, so nothing shows it made no commit";
    case "unreadable":
      return `its folder's Git history could not be read (${input.commits.detail}), so nothing shows it made no commit`;
  }
}

function receiptsSeen(receipts: ReadonlyArray<SettleGateReceipt>): string {
  if (receipts.length === 0) return "This thread has no t3_command_run receipts.";
  const newestCheck = receipts.find((receipt) => isVerification(receipt.command));
  const why = (receipt: SettleGateReceipt) => {
    if (!isVerification(receipt.command)) return "not a check or test";
    if (receipt !== newestCheck) return "an older check, replaced by a newer one";
    return passed(receipt)
      ? "the newest check, which passed"
      : "the newest check, which did not pass";
  };
  const listed = receipts
    .slice(0, RECEIPTS_LISTED)
    .map((receipt) => `\`${shown(receipt.command)}\` (${outcome(receipt)}): ${why(receipt)}`);
  const more = receipts.length - listed.length;
  return `Receipts seen, newest first: ${listed.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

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
  const need = verificationNeed(input);
  if (need !== null) {
    const newest = input.receipts.find((receipt) => isVerification(receipt.command));
    if (newest === undefined || !passed(newest)) {
      reasons.push(
        `This thread needs a passing check or test run through t3_command_run, because ${need}, and ${newest === undefined ? "none ran" : "the newest one did not pass"}. Run the checks with t3_command_run. ${receiptsSeen(input.receipts)}`,
      );
    }
  }
  return reasons;
}
