## 2026-12-22 — Branch status tests no longer wait on the operating system's file watch

- The tests for how a terminal checkout or commit reaches the branch shown in CodeShip now hand the HEAD watch its events themselves. Before, they waited for the operating system to report a real rename of `HEAD`, which a busy Mac can report seconds late or never, so they timed out on loaded machines. CodeShip itself is unchanged.
