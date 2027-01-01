## 2027-01-01 — Windows checks recover after a GitHub sign-in changes

- When GitHub rejects a Windows check request during landing or test verification, CodeShip retries it once if the GitHub CLI has a newer sign-in. If access is still denied, CodeShip reports the problem promptly and releases the landing turn.
