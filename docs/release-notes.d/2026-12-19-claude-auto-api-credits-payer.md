## 2026-12-19 — Auto Claude turns now pass payer verification when using included API credits

- Fixed an issue where Auto turns routed to a Claude subscription account with active included API credits failed before starting with `"Claude could not verify the payer of its active query."`, because the live query check only recognized OAuth subscription sessions after the adapter switched the process to `ANTHROPIC_API_KEY`.
- The live payer check now verifies included API-credit turns fail-closed against the configured first-party `ANTHROPIC_API_KEY`, the `sdk-ts` entrypoint, settings that do not override them, and an active API-credit grant balance.
- Both this check and the OAuth check now refuse a launch or settings environment that selects another backend, gateway, socket, credential source, settings file or Keychain item, and settings Claude could not read cleanly. The provider's funding status refuses an inherited backend selector even when settings switch it off.
- A refused payer or credit check refuses only that turn: a Claude process that already ran turns keeps its background work for the next checked turn, and a process that never took a prompt is closed.
