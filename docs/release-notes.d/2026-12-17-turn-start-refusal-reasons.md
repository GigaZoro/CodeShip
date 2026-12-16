## 2026-12-17 — A turn that T3.CodeShip refuses before sending says why

- When T3.CodeShip itself stops a turn before its prompt is sent, the thread now shows the reason and what to do next instead of "The provider could not start this turn … check the provider setup". That covers Auto when it cannot confirm the account it chose (for example "The account Auto chose is no longer available. Retry the turn."), a provider that did not confirm the selected model and options, and a provider that cannot resume without a new message. Retries and Auto's move to another account work as before.
