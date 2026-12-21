## 2026-12-20 — Review rounds tell agents what the next call needs

- A review result before the last round now says the next round is a new `delegate_task` whose task restates the findings, since its reviewer does not see the earlier round. Agents had sent round 2 briefs that only said "the findings are fixed".
- A refused fourth review round now first tells an agent whose change was already re-planned or split to retry in the same turn with `newReviewPart`, and only then quotes the stop rule. Agents had announced the retry and ended the turn without making it.
- The MCP tool-use eval places review rounds with the orchestrator's own rule, reports each review task's round and retry hint as the server does, refuses a fourth round and an invalid `delegate_task` with T3's own checks, and answers a reused `clientRequestId` with the task's current state the way T3 does. Its two review-round cases now pass only when the call they ask for is the one that starts the review.
