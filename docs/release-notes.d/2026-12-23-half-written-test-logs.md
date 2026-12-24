## 2026-12-23 — Tests no longer fail on a half-written log line

- Some tests start a stand-in agent and read the log it writes. On Linux, a test that looked while the agent was adding a long line could see only its first half and fail with "Unterminated string in JSON", which held up unrelated changes. These tests now read only the lines the agent has finished writing.
