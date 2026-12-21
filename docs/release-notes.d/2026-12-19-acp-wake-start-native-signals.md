## 2026-12-19 — ACP wakes count as started only when the agent starts a turn

- On Grok and on ACP agents that report their own work state, a wake now counts as started when the agent itself opens a turn for it, even if the turn fails before its first word. On other ACP agents a wake counts as started once the model writes text or calls a tool. A late tool update that arrives after the agent went idle no longer counts as a started wake. Auto's quota history reads this record.
