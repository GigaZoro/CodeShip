## 2026-12-09 — Keep Claude subscription accounts live when optional API credits keys are locked

- Keep Claude subscription accounts running and authenticated when an optional included API credits key cannot be read from a locked secret provider (such as 1Password), instead of taking the entire Claude account offline.
- Report unavailable provider snapshots as **Unavailable** with their actual reason across Settings, thread notices, mobile, and `orchestrator_capabilities` rather than mislabeling them as **Disabled**.
- Show both subscription account status and a dedicated included API credits status line and row in Settings → Providers & models (web and mobile), and distinguish unavailable/locked API credits from expired credits on the Usage page.
