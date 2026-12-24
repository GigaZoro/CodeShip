## 2026-12-24 — Ctrl+C on a test run also stops the test run it started

- A few tests start a whole test run of their own. On macOS and Linux, interrupting the outer run left the inner one going and its temporary folder on the disk. Now both end with the outer run.
- The web test of failed scripts keeps its fixtures inside the checkout, so on Windows it no longer depends on which drive holds the temporary folder.
- The check that every package explains its test timeouts now fails on a test project or a config option it cannot read, instead of passing it.
- The lint rule against linking a whole `node_modules` folder also reports a path read with `await` or `yield*`, one that ends in a separator, and a link to `node_modules/.bin` or to a scope's folder.
- An edit to a file that others only start by its path, such as the process behind these inner test runs, now selects their tests too. The upstream sync leases such files the same way.
- When `CODEX_HOME` holds a `~` that no shell expanded, the evals say so instead of advising to create that folder.
