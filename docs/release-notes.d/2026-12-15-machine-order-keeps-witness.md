## 2026-12-15 — A one-machine order keeps its witness when machines join, leave or are off

- A project's always-on witness and machine order now survive a machine joining, linking a new machine, or being offline. A machine in the order that can't confirm the witness waits in its place, without a vote, until a later save of a one-machine task in the project reaches it, instead of the witness being cleared or the save refused. Saving a witness is refused only while the witness itself can't be reached or a machine in the order runs an older version.
- The task's badge and the editor show which machines are waiting to confirm the witness, and warn about a machine in the order that no connected machine links to. The editor lists machines in the order that aren't connected here, so you can remove one you no longer use.
- `list_scheduled_tasks` reports the full ranked order in `machineOrder` and the waiting machines in `machinesPending`.
