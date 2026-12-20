## 2026-12-20 — UI slots ratchet downward and hidden controls stay reachable

- **Command palette reachability:** Added command palette entries (with their shortcuts) for hidden-by-default thread details (`Open in editor`, `Project scripts`, `Web assistants`, `Git actions`, and `Thread servers`) and non-resting composer controls (`Choose model`, `Change reasoning effort`, `Change permissions`, `Choose machine`, `Change workspace mode`, `Switch branch`, `Use previous worktree`, `Stash prompt`, and `Start or finish dictation`).
- **Accessible row overflow markers:** Thread hover-card overflow markers now open reliably on keyboard focus with Escape dismissal on web, and appear in the long-press menu on mobile (with a direct action to open overflowed pull requests).
- **UI slot ratcheting:** Locked UI slot caps in `uiSlotLimits.test.ts` to ratchet downward only and added the removal-first rule before UI additions in `docs/internals/10_web-ui.md` and the triage prompt.
