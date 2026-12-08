## 2026-12-08 — Delegated workflow participation validates nested keys and clarifies declaration errors

- MCP tool calls now reject unknown nested object keys (such as `workflowParticipation.declaredRounds` or `model` placed directly on a workflow participant) with the unknown path and accepted keys for that object, instead of silently stripping them during decoding.
- Delegating a workflow participant with a missing `declaredBy` task ID or an unknown `participant` now returns distinct, actionable error messages telling the caller whether the declaring task must be created first or which participants exist in the declared rounds.
- Workflow targets that include the local environment's own `environmentId` are now normalized to local targets instead of failing target matching, and agent orchestration instructions clarify waiting for the declaring task's returned `taskId` before passing `declaredBy`.
