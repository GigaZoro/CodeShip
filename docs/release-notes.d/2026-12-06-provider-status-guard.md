## 2026-12-06 — Windows suite no longer fails on a stale provider status list

- The provider status guard test no longer hard-codes the list of renderers, so removing or adding one no longer fails the full Windows suite. It still fails when any renderer reads a raw provider status.
