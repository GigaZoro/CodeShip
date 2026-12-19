## 2026-12-19 — A fork branch started from upstream's default branch finds its pull request

- In a fork checkout, where `origin` is your fork and `upstream` is the original repository, a branch you start from `upstream/main` and push to your fork under its own name now shows its pull request. Before, CodeShip looked for a pull request from upstream's `main` instead. It also checks again as soon as you push that branch for the first time, instead of waiting out the "no pull request" backoff.
