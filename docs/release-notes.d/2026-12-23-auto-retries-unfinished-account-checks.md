## 2026-12-23 — Auto no longer mistakes a slow sign-in check for another login

- Before a chat on Auto sends its first message, CodeShip also checks that the login it chose is still the one signed in. On a busy computer that check could take longer than eight seconds, and the chat then stopped with "The provider could not start this turn", even though nothing was wrong with the account. It now gets a minute too. A check that still does not finish, or that cannot read the saved login or its plan limits, is retried a few times without sending anything.
- An account that turns out to belong to another login, or that would be paid for differently, is still refused at once.
