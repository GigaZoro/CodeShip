## 2026-12-02 — A stopped landing stops its relaunch, and a conflict says so

- Maintainers: stopping a landing that had rebased onto a newer main now stops the landing it relaunched and that landing's checks too, also on a remote host, instead of leaving them running.
- Maintainers: a landing that stops on a rebase conflict prints `{"status":"conflict"}` like every other outcome, so a remote landing reports `conflict` rather than `remote-failed`.
