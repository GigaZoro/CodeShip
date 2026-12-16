## 2026-12-17 — A turn that T3.CodeShip refuses before sending says why

- When T3.CodeShip itself stops a turn before its prompt is sent, the thread now shows the reason instead of "The provider could not start this turn … check the provider setup". That covers Auto when it cannot confirm the account or funding it chose (for example "The selected account is no longer available.") and a provider that did not acknowledge the required model and options. Retries and Auto's move to another account work as before.
