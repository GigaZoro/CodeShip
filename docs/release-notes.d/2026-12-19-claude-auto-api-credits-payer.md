## 2026-12-19 — Auto Claude turns now pass payer verification when using included API credits

- Fixed an issue where Auto turns routed to a Claude subscription account with active included API credits failed before starting with `"Claude could not verify the payer of its active query."`, because the live query check only recognized OAuth subscription sessions after the adapter switched the process to `ANTHROPIC_API_KEY`.
- The live payer check now verifies included API-credit turns fail-closed against the configured first-party `ANTHROPIC_API_KEY`, `sdk-ts` entrypoint, non-overridden settings, and active API-credit grant balance while keeping OAuth and metered-overage checks unchanged.
