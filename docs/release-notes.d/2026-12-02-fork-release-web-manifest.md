## 2026-12-02 — Fork release stages the Vite web asset manifest

- Maintainers: `release-fork.yml` now copies `apps/server/dist/client/.vite/manifest.json` to `vite-manifest.release.json` before uploading `js-bundle` so `release-desktop.yml` restores it and the CLI archive smoke test passes.
