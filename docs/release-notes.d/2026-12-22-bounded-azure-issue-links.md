## 2026-12-22 — Linking an Azure DevOps work item no longer hangs

- When an agent links an issue to its thread, it now gets an answer within 20 seconds. If the tracker is too busy to answer in time, the agent is told to try again and nothing is linked. Before, links could wait for minutes behind background reads.
- Linking an Azure DevOps work item needs one lookup instead of at least four, and none when the issue is already linked or was just read.
