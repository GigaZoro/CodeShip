## 2026-12-24 — Three server tests give the right answer on a busy Mac

- The check that a server path makes no blocking disk call missed every SQLite call on a Mac, because SQLite names a database by its real path and a Mac's temporary folder is a link. It now matches both names.
- The folder watch tests counted a probe too many when macOS reported their own new folder late. They no longer listen to real file events.
- The test of a large change set reached its time limit on a Mac. It now uses fewer files with longer names for the same amount of text.
