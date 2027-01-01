## 2027-01-01 — A restarted server no longer makes checks run every test again

- On macOS and Linux, `vp run check:changed` no longer runs every cached test again when the folders in PATH come in another order, or one is listed twice.
- Tests run again when folders that hold a program of the same name change their order, or when a folder whose programs the check cannot be sure of moves, such as a relative one or one with an unusual character in its name.
- With more than 256 different folders in PATH, tests run again whenever the order changes.
