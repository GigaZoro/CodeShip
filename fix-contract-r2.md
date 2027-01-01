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
