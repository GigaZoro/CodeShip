## 2026-12-19 — A Mac that sleeps no longer fails Claude and Codex turns as unanswered

- A Claude turn that was waiting on the API when the Mac went to sleep no longer fails on wake with "Claude sent nothing for 10 minutes". The 10-minute limit now counts only time the computer was awake, so a closed lid or Maintenance Sleep is not taken for an API that stopped answering.
- The same applies to the retry budget of Claude and Codex turns: only awake minutes count toward its 10 minutes, so a turn that was retrying a busy or rate-limited API when the Mac slept no longer fails at once on wake.
- A turn the API really leaves unanswered for 10 awake minutes still fails as before, with the same message.
