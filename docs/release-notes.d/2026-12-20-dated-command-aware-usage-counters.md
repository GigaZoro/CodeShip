## 2026-12-20 — UI feedback counters are dated, count commands and name every control

- UI feedback's usage counters now keep a count for each day of the last 60 days, so the export shows the last 7 days next to the total. Counts from before this update are kept as one undated span. The export names the device with a random id, so exports from several devices can be added up.
- Each command you run is counted by how you ran it: with its keybinding, from the command palette, or from the desktop menu bar. Every project action counts as one command, so action names stay private.
- The composer's model chip has its own counter, and the model, effort and permission choices in its picker each count separately. Every thread details and composer control now has its own id, so no click lands in an "unlabeled" bucket. Tests fail when a control in the nav rail, thread details or composer of an open thread has no id, or when a command runs without being counted.
