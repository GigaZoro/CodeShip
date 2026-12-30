// The installed verifier uses synchronous Git and SQLite. Run it in a bounded child of the
// reviewing server, with no executable or workspace path supplied by the landing request.
export const LANDING_REVIEW_PROGRAM = String.raw`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
const service = await import(pathToFileURL(path.join(os.homedir(), ".agents", "tools", "review-receipt.mjs")).href);
const { request, worktree, dbPath } = JSON.parse(fs.readFileSync(0, "utf8"));
const { taskId, threadId, item, head, base, tree, round, reviewer, newMain } = request;

function decide() {
  const snapshot = service.readCodeshipReviewRecords({ head, taskId, dbPath });
  if (!snapshot.available) return "review service unavailable";
  const record = snapshot.records.find(row => row.taskId === taskId);
  if (!record || record.threadId !== threadId || record.round !== round ||
      (record.role && record.role !== "review")) return "wrong review task";
  if (record.head !== head) return "wrong review head";
  if (record.base !== request.reviewBase) return "wrong review base";
  if (record.tree !== tree) return "wrong review tree";
  const dispatch = service.readDispatchRound({ item, head });
  if (!dispatch.available && dispatch.reason !== "dispatch_ledger_missing") return "review service unavailable";
  // Commit-scoped work has no item to dispatch. Never ignore a round that does exist.
  if ((item.startsWith("AB#") || dispatch.round || request.dispatchRound !== null) &&
      (!dispatch.round || dispatch.round.round !== request.dispatchRound ||
      !service.FULL_REVIEW_SCOPES.includes(dispatch.round.cause) ||
      !dispatch.seats.some(seat => seat.chat === threadId && seat.reviewer === record.reviewer.providerInstanceId))) {
    return "missing review seat";
  }
  const receipts = service.readApprovalReceipts();
  // Main may have moved on the publisher since submission. Use known history here;
  // the publisher checks the actual tip and its own known copies independently.
  const opts = { env: process.env, gitEnv: {} };
  const tip = service.resolveCommit(worktree, request.oldMain, opts) ??
    service.resolveCommit(worktree, "refs/remotes/origin/main", opts);
  if (!tip) return "review service unavailable";
  const coverage = service.findCoveringApproval(worktree, { item, head, base, receipts, tip });
  if (coverage.vetoed) return "review vetoed";
  if (!coverage.covered && coverage.landed) return "review already used on main";
  const receipt = coverage.receipt;
  if (!coverage.exact || !coverage.covered || receipt?.carried_from || receipt?.item !== item ||
      receipt.base !== base || receipt.provenance?.task_id !== taskId ||
      receipt.provenance.round !== round || receipt.provenance.base !== request.reviewBase ||
      receipt.reviewer !== reviewer) return "missing approval";
  if (newMain !== head) {
    const proposed = service.readCodeshipReviewRecords({ head: newMain, dbPath });
    if (!proposed.available) return "review service unavailable";
    if (proposed.records.some(row => row.status === "completed" && ["blocked", "changes_required"].includes(row.verdict)) ||
        receipts.some(row => row.reviewed_commit === newMain && row.verdict !== "approved")) return "review vetoed";
  }
  const verified = service.verifyReviewEvidence({
    taskId, item, commit: head, base, reviewer, worktree, codeshipDb: dbPath, existingReceipts: receipts,
  });
  if (!verified.ok) return ["unresolved_changes_required", "verdict_not_approved", "verdict_mismatch"].includes(verified.reason)
    ? "review vetoed" : "missing approval";
  const proof = verified.provenance;
  if (proof.thread_id !== threadId || proof.reviewer_thread_id !== receipt.provenance.reviewer_thread_id ||
      proof.reviewer !== reviewer || proof.round !== round) return "wrong review task";
  if (proof.base !== request.reviewBase) return "wrong review base";
  return proof.tree === tree ? "approved" : "wrong review tree";
}
process.stdout.write(decide());
`;
