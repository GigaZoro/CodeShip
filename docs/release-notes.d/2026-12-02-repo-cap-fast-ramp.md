## 2026-12-02 — Repository slots grow faster when landing is idle

- The automatic limit on active implementation threads can grow by two slots per repository when the fleet's estimated median landing wait is under 2 minutes and at least 4 check slots were free at every sample that day.
- When the estimated median landing wait exceeds an hour, the limit drops by two slots to ease the backlog. The tuner still makes one decision per day and keeps the automatic limit between 3 and 8.
