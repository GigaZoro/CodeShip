## 2026-12-18 — A finished turn asks the host about its branch's pull request once

- When a turn ends on a branch without a pull request, CodeShip now asks GitHub, GitLab, Bitbucket or Azure DevOps about that branch once instead of up to three times, so busy machines run fewer `gh` and `az` processes and use less of the host's rate limit. A push, or a new turn, still asks again at once.
