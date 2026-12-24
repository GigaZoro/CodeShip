## 2026-12-22 — A failed check counts whatever launches it

- A chat can no longer settle, or claim a verified fix, on an older pass when a newer check failed behind a wrapper or option, such as `env CI=1 vp test`, `bash -c 'vp test'`, `vp run -w check:changed` or `vp.cmd run check:changed`.
- Passing checks that name a folder, package or test slot, such as `vp -C apps/server test`, `vpr test` or `vp run web#test`, now count as proof.
