## 2026-12-13 — Keep Azure DevOps pull request watches alive while offline

- Azure DevOps CLI commands that emit the generic login prompt during an offline Microsoft Entra token refresh are now verified with `az account get-access-token` and treated as transient failures instead of signed-out errors, so active pull request watches stay alive until connectivity returns.
- Genuinely signed-out or revoked Azure CLI sessions still report as unauthenticated and stop watches with `az login` guidance.
