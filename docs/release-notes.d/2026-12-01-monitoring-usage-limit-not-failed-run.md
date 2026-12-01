## 2026-12-01 — A usage-limit stop no longer counts as a failed run in Monitoring

- Monitoring listed a chat under "Runs failed" when a usage limit had stopped one of its runs, and counted that run's whole working time as lost, although "Stopped by usage limits" already counted the same stop. A run whose last error is a usage limit now counts only under usage limits. A run that failover carried past a limit and that then failed for another reason still counts as a failed run.
- Past chats are analyzed again, so their weak points and lost time change too.
- A fix chat for "Runs failed" is now told that time lost is the working time of the failed runs and that usage-limit stops are counted elsewhere.
