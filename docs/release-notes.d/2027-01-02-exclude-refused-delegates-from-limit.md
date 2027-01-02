## 2027-01-02 — Refused pre-start delegates no longer count toward the 12-delegate cap

- Delegated launches that are definitively refused before any child thread or run starts (such as `disk_full`, `repo_capacity_full`, `memory_short`, or `auto_mode_unavailable` on a linked machine, or local preparation and pre-prompt failures) now record a typed `refusedBeforeStart` fact on the terminal event and projection and no longer consume an item's 12-delegate cap.
- Pending, uncertain/lost-reply, held, cancelled, deleted, and post-start failures remain counted, and legacy remote failed rows are reconciled on limit hit only while linked environments are enabled and the peer confirms the thread was never created.
