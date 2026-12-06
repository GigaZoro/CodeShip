## 2026-12-06 — Branch checks pass on Windows without Developer Mode

- The migrate-dev-db, agent session scanner and Scratch folder tests no longer need permission to create file symlinks. On a Windows machine without Developer Mode or admin rights, `check:changed` no longer fails them with EPERM: they link folders with junctions, and the one case that needs a real file symlink is reported as skipped.
