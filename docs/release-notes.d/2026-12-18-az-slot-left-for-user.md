## 2026-12-18 — Background pull request checks no longer make your Azure DevOps actions wait

- CodeShip runs at most two Azure command-line (`az`) processes at once. Its background pull request checks could fill both and queue many more, so creating a pull request, opening an Azure pull request, or refreshing source control discovery in Settings could wait tens of seconds before its own `az` run started. Background checks now use one of the two, and the other stays free for everything else.
- Pull request discovery and the automatic settle sweep now count as background work for every command-line tool they run, as the pull request status sweep already did, so they also leave a forge CLI slot free for what you open.
