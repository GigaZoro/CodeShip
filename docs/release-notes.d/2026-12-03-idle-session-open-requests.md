## 2026-12-03 — Idle agent sessions keep open approvals and free their helper processes

- An idle agent session keeps running while an approval or question waits for your answer, for about 4 hours past its idle timeout, so a later answer still reaches the agent.
- Idle Antigravity sessions now stop the helper processes they started as well as the main agent process, so idle threads free their memory.
