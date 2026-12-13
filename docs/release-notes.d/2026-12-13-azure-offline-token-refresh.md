## 2026-12-13 — Keep Azure DevOps pull request watches alive while offline

- Azure DevOps CLI commands that emit the generic login prompt are now verified across signed-in tenants and organization reachability before being treated as signed out, so offline Microsoft Entra token refreshes, gateway 5xx/Entra outages, and inconclusive probes stay transient and keep active pull request watches alive until connectivity returns.
- Genuinely signed-out sessions, revoked tokens, and reachable organizations rejecting credentials still report as unauthenticated and stop watches with `az login` guidance.
