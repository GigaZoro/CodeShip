## 2027-01-02 — A refresh no longer asks 1Password for what it already has

- CodeShip keeps every secret it has read until a new value arrives. Before, one refresh or one rejected key made it forget all of them, so a locked 1Password stopped accounts that were working.
- Starting CodeShip asks each 1Password source once for everything the accounts and the usage page need, instead of once for each of them.
- **Refresh** reads what is missing, and everything from a service account, in one request. For a login that the 1Password app reads, use the check button beside the reference after you change it.
- A service account's failed reads are tried again after a growing wait, and CodeShip stops its own reads for the day after 500 of them. Both now survive a restart, so a server that keeps restarting no longer uses up the account's daily reads.
- Changing an account's settings keeps the running account until its new key has been read.
- **Settings → Secrets** now shows on every server that has a saved source.
