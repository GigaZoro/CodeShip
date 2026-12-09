## 2026-12-09 — Filter non-actionable usage holds and preserve plan refusal retries

- Usage holds and Needs You now omit disabled, unavailable, and signed-out accounts as well as consolidated Claude subscription accounts whose plan still has room or whose `Check API credit` button would be refused (`grantStopped` or earlier-expiring plan capacity).
- Clicking `Try again` on a consolidated Claude subscription account with an active plan refusal now lifts the plan refusal without running a billable API credit check, and the retry toast only reports `API credit available` when the server actually ran and confirmed an API credit check.
