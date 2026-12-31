## 2026-12-31 — A Git activity check that cannot fill the machine

- The script CodeShip uses to check that a run's Git activity can be recorded now starts other shells only once. Run by hand with itself as input, it started seven shells from every shell and could use up a Mac's process limit within seconds, which stopped every other program from starting.
