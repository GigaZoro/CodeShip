AB#22358, commit e0727124ab98bc8e18da8044c2d758b464fc879c, review round 2 (closed fix review) of CodeShip. Read only: do not edit, commit, push, or change any work item.

**Checkout:** your own worktree, created at the new commit. If `git cat-file -t 2be52ae27d1` fails, run `git fetch origin refs/gate/ab22358-reviewed-2be52ae27d1`.
**Reviewed in round 1:** `2be52ae27d1269aed3d8de952e7647f07aa8c6e6`, which is `7ca907757801e73e71f98fa0f8efff008f83c6ee` after a rebase onto current `main` (`git range-diff 611aded7855..2be52ae27d1 746954424df..7ca90775780` shows one added line that differs: a new test block passes `perTest`, because `main` now gives each test its own database). **New commit:** `e0727124ab98bc8e18da8044c2d758b464fc879c`. **Branch base:** `746954424dff94604a8e57e81b1730d9404cfed7`.

First confirm that `git rev-parse HEAD` is the new commit. If it is not, stop and say so.

## Scope
Review `git diff 7ca907757801e73e71f98fa0f8efff008f83c6ee..e0727124ab98bc8e18da8044c2d758b464fc879c`, the callers of what it changes, and the tests of that behaviour. Follow `~/.agents/rules/review.md` (four passes, rules 1 to 5; closed rounds, rule 8) and grade findings with `~/.agents/prompts/partials/severity-model.md`.
1. For each of the three findings in the fix contract below, say whether it is fixed. Run its search again on the new commit. An instance the search still finds that is a real case keeps the finding open.
2. Check the delta against the contract. A change outside it without a reason is a Minor finding.
3. Look for defects the delta adds.
A finding outside the delta and its callers is "late": mark it so. A late Critical or Major needs a witness, a test that fails on this commit.

## The task
AB#22358 implements its parent AB#22357, "A late delegate notice for a settled thread whose worktree was released does not reopen the thread or recreate its worktree".
**Outcome wanted (AB#22357):** the notice is added to the thread's history without starting a turn and without recreating the worktree. If it needs action, for example a failed delegate, it becomes an inbox or attention signal, not a code turn.
**Acceptance criteria:**
- Replay three old notices in one restart burst and one isolated notice: no workspace setup and no provider run for passive delivery, exactly one delivery for genuine unread work.
- A real new request under the disk floor still gets the same admission refusal.
- Only a missing folder may decide that a checkout was released: field cases show ownership rows that say "active" for a folder that is gone, no row at all, and a branch now held by another checkout.
**Limits:** keep branch ownership and disk checks as they are. Keeping old receipts is another task (AB#21764). No changes to schedules, models, provider settings, credentials or deployment.

## Conventions that apply
- `docs/internals/01_architecture.md:33-41`: the orchestrator "serializes commands and decides events without doing I/O", and "Never put external I/O in command decisions or the database transaction."
- `AGENTS.md`: wire changes go in `packages/contracts`; Effect services use `Effect.fn`; comments only for constraints the code cannot show; tests drain async work without sleeps.
- `~/.agents/rules/global.md`: no swallowed errors, no dead code, no compatibility shims.

## Decisions already made
- A folder that cannot be read counts as present, so the thread wakes as before. Losing a result is worse than one extra turn.
- A successful late result gets a notice and no unread mark. Only a result that did not complete marks the thread unread. The thread stays settled in both cases.
- The field is `optional` on the wire so older servers and stored threads still decode.
- The branch was rebased onto `main` `746954424df` between the rounds. The only conflicts were in `DelegatedCompletionDelivery.test.ts`, where the two new `it.layer` blocks now pass `perTest` like their neighbours on `main`. The delta above holds only the fix.

## Checks already run by the author (verify what you doubt)
This review starts only after both of these passed for exactly the new commit, on the machine you are on:
- **Failing-first proof.** `revert-proof.mjs` undid each part of the fix in turn and the matching test failed with the expected text, then passed with the fix back. Four cases: a cancelled run shows the late result, the result is filed with the provider off, a joined sibling is named, a restart burst stays settled. The cases are in `$HOME/.cache/ab22358-gate/cases.json`, the logs in `$HOME/.cache/ab22358-gate/logs`.
- **Project gate.** `vp run check:changed`. Confirm it with `node .github/scripts/check-changed-receipt.cjs covers e0727124ab98bc8e18da8044c2d758b464fc879c`.

Never call `t3_command_run` and never start async subagents: run commands synchronously in your own shell, so that the review finishes in one turn.

## Fix contract
# Fix contract, AB#22358, round 2

- Reviewed in round 1: `2be52ae27d1269aed3d8de952e7647f07aa8c6e6`, now `7ca907757801e73e71f98fa0f8efff008f83c6ee` after the rebase onto `main`
- New commit: `e0727124ab98bc8e18da8044c2d758b464fc879c`
- Delta: `git diff 7ca907757801e73e71f98fa0f8efff008f83c6ee..e0727124ab98bc8e18da8044c2d758b464fc879c` (16 files)

All three round 1 findings were ruled valid, in scope and Major. All three are fixed.

## 1. A racing sibling is marked delivered without appearing in history

- **Class:** a decision about a completion delivery is made from the task list its caller read before the thread lock, while the delivery accepted under the lock can hold more tasks.
- **Search:** `git grep -nE "(claim|delegatedCompletion|completion|command)\??\.taskIds" e0727124ab9 -- 'apps/server/src/*.ts' ':!*.test.ts'`
- **What it still finds, and why each is right:** `ThreadAnalysisReader.ts:215` and `storageCleanup.ts:659,660,674` read stored messages for reports and cleanup. `Orchestrator.ts:12436,12491,18286,21398` read the stored message of a real wake when its run starts or is interrupted. None of them files a result or decides attention.
- **Fix:** `acceptDelegatedCompletionDelivery` returns `{ runId, taskIds: delivery.taskIds }` from the delivery it accepted. The notice, the attention decision and the log use only that. The new command carries no task list, so a stale one cannot be passed.
- **Files:** `apps/server/src/orchestration-v2/Orchestrator.ts`, `packages/contracts/src/orchestrationV2.ts`.
- **Test:** `DelegatedCompletionDelivery.test.ts`, "reports a failed sibling that joined the delivery after its wake was offered".

## 2. Provider admission discards a passive result before the handler runs

- **Class:** a result that needs no turn goes through checks that exist only for turns (account routing, transcripts, provider enabled), so their refusal disposes it.
- **Search:** `git grep -nE "delegatedCompletion: |completion-delivery\.dispose" e0727124ab9 -- 'apps/server/src/*.ts' ':!*.test.ts'`, looking for a place that creates a new `message.dispatch` with `delegatedCompletion`, or disposes one after a refusal.
- **What it still finds, and why each is right:** `ProviderContinuationService.ts:306,335` is the only creator of a new wake, and it now files first. `EffectWorker.ts:452` re-queues the same stored message after its run had already started and the provider needed a new turn; that thread is not settled. `CommandRunner.ts:3161` and `OrchestratorMcpService.ts:6273` dispose tasks for their own reasons (a stopped command, a cancelled task), not after a provider refusal.
- **Fix:** `fileAfterRelease` in `ProviderContinuationService.ts` looks for the folder and sends `delegated_task.completion-delivery.file` before `message.dispatch`. `dispatchCompletionFile` checks again under the thread lock: settled, not archived or deleted, same worktree path, message not already there, not a pinned review run, and the delivery's run, generation and message ID. When it records nothing the caller sends the ordinary wake, with every admission, disk and branch check unchanged. The folder check has left the command decision.
- **Files:** `ProviderContinuationService.ts`, `Orchestrator.ts`, `packages/contracts/src/orchestrationV2.ts`.
- **Tests:** `ProviderContinuationService.test.ts`, "filing a completion for a released checkout" (five cases, including the provider turned off, a folder that cannot be read, and a thread that is not settled).

## 3. A failed result stays invisible after a cancelled or interrupted run

- **Class:** "unread" is derived only from the latest run's finish time and status, so a result that arrives without a run cannot be unread.
- **Search:** `git grep -n "hasUnseenCompletion" e0727124ab9 -- 'apps/*/src/*' 'packages/*/src/*' ':!*.test.*'` and `git grep -n "lastVisitedAt" e0727124ab9 -- 'apps/web/src/*' 'apps/mobile/src/*' 'packages/client-runtime/src/*' ':!*.test.*'`, looking for an unread decision that does not go through the shared check.
- **What it still finds, and why each is right:** every web and mobile unread mark calls the shared `hasUnseenCompletion`. `threadVisits.ts` decides whether to send a visit at once, and now also calls `hasUnreadResult`. `threadSettled.ts` `hasUnseenRunFailure` dates a failed run, and `threadListV2.ts` / `Sidebar.logic.ts` "woke" date a snooze wake; neither is about a result without a run. `needsYouTriage.ts` skips settled threads by design.
- **Fix:** the thread stores `unreadResultAt`. `hasUnseenCompletion` checks it before the run status. A visit clears it because a visit records the thread's `updatedAt`, which the same event moves to the same time. Forks and child threads start with `null`.
- **Files:** `packages/contracts/src/orchestrationV2.ts`, `Orchestrator.ts`, `ProjectionStore.ts` (both shell builders), `ThreadForkService.ts`, `packages/provider-core/src/server/subagentProjection.ts`, `packages/client-runtime/src/state/{models,threadStatus,threadVisits}.ts`.
- **Tests:** `threadStatus.test.ts` (cancelled and interrupted, then a visit), `threadVisits.test.ts`, `ThreadForkService.test.ts`, `subagentProjection.test.ts`.

## Changes outside the three fixes, with their reasons

- `Orchestrator.ts`, `thread.mark-unread`: the helper round 1 shared with the filing has one caller again, so it is inline as it is on `main`.
- `Orchestrator.ts`, the offer after a commit: it now follows a filed result only when that filing claimed a next delivery. A filing that recorded nothing falls through to its own wake, which must not be offered twice.
- `apps/web/src/components/Sidebar.logic.test.ts`: the fixture has the new field.

## Your answer
Start with the verdict: `approved` or `request_changes`. Then, for each of the three findings: fixed or open, with file and line. Then new findings, each with severity, file and line, root cause, a concrete failure scenario, the fix, and "fix delta", "blast radius" or "late". Then the pride check: **Proud to show it?**, **Best part:**, **One improvement:**. Say which commands you ran and what you could not check. Any open Critical or Major finding means `request_changes`. Do not run `vp run check:changed` or a repo-wide check; a targeted `vp test run <file>` is fine. Do not start other agents.
