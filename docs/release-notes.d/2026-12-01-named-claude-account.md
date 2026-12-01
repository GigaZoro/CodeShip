## 2026-12-01 — Delegated tasks stay on the Claude account they name

- A delegated task, new thread or scheduled run that names a Claude plan account without Auto now
  runs on that account. Before, adding any pay-per-use Claude account, even a disabled one, could
  silently move it to another account.
- With **Switch accounts at usage limits** off, a thread on a plan account you picked now stays on
  it and waits for its reset at a limit. Before, a pay-per-use account could let its next turn move
  to another account. **Usage** now says which threads still move. With switching on, limited
  threads switch as before.
- Leaving a pay-per-use account for plan capacity now keeps the model and options you chose.
- A pay-per-use account that is signed out, disabled, turned off for the project or barred from
  background work no longer changes the order of your plan accounts for that work.
