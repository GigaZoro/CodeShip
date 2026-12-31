## 2026-12-31 — A process test no longer hangs on Macs

- Maintainers: a test of stopped Windows commands hung for two minutes in more than half of its runs on a Mac and failed `check:changed`. Its stand-in for the Windows job host could be ended by a second stop before it had ended its command. It now always ends the command first, as a real job does. The app itself is unchanged.
