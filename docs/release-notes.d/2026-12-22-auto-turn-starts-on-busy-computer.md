## 2026-12-22 — Auto starts your turn on a busy computer

- On a busy computer, a chat on Auto could stop with "The provider could not start this turn" because the check that the chosen account's plan covers it was cut off after 8 seconds. That check now gets a minute, like the account check before it. If it still gets no answer, the turn is tried again instead of failing. Auto still never starts a turn without a confirmed answer.
