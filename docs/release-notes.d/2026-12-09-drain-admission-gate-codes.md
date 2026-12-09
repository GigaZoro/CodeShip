## 2026-12-09 — Drains start on an over-admitted repository, and refusals name their gate

- A scheduled drain (landing or review work) is now judged only by this machine's free seats and memory in the default admission mode too, so a repository already over its cap is no longer kept there by refusing the very work that brings it back down, and the drain no longer waits on peer probes.
- Exempt starts (broken-main fixes and incidents) take their seats at once instead of waiting behind an ordinary start's peer probe, and drains now count them.
- A refused start says which gate refused it: `repo_capacity_full` failures carry `gateFailure` (`machine_full`, `main_red` or `landing_buffer_full`), a start short of memory fails as `memory_short`, and deferred scheduled runs log the gate.
