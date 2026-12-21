## 2026-12-21 — Wake-up turns survive a slow account check, a closed session or a usage limit

- An Auto turn whose account check doesn't finish in time now retries by itself instead of failing with "The provider could not start this turn" and losing the run. This happened most to wake-up turns that start when a delegated task or background command ends on a busy machine.
- The same holds when the account check itself fails or runs out of time, for example a Claude CLI that does not answer or an Antigravity health check that cannot finish: Auto moves the turn to another account when it has one, or retries it, instead of failing it for good.
- A turn whose provider session closed, or whose sign-in changed, before the turn could use it now retries on a new session instead of failing. The message never reached the agent, so nothing runs twice.
- When the account an Auto chat runs on has reached its usage limit, a later turn stops as "Usage limit reached" instead of failing as a setup error. It then follows your usage-limit settings like any limited chat: it switches to another account, or resumes when the limit resets if the provider reported when that is.
