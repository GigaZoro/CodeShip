## 2026-12-22 — Releases no longer stop when Microsoft's package server refuses a build

- The Linux steps of a release now ask only Ubuntu's servers for packages. Before, one refusal from a Microsoft server the build machine also lists, but which no release step needs, failed the whole release.
