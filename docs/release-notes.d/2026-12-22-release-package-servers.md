## 2026-12-22 — Releases no longer stop when Microsoft's package server refuses a build

- The Linux build steps of a release now drop Microsoft's package server from the build machine's list before they fetch packages. None of them installs anything from it, yet one refusal from it failed the whole release.
