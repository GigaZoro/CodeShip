## 2026-12-19 — Usage forgets old answers when a restart moves provider history

- When a server restarts with a different home folder or a different variable that tells a provider where it keeps its history (such as `CODEX_HOME` or `CLAUDE_CONFIG_DIR`), connected apps now drop the Usage answers they kept from before and ask again. They used to keep showing totals counted from the old folders until a manual refresh. A restart that changes nothing a provider reads still keeps those answers, though apps ask again once after the first restart on this version.
