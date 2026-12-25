## 2026-12-25 — The guides name settings and downloads as the app does

- The user guides use the current names of the Settings pages, such as **Machines & access**, **Providers & models** and **Chat & diffs**.
- The install steps in the README match the install guide: they download CodeShip from its own releases.
- The command reference lists `t3 report-failure` and `t3 failure-receipts`.
- Nine links between the docs that led to a renamed heading work again.
- The app loads faster: the full release history is fetched when you open the release notes, not with every page load.
- Maintainers: `check:changed` and CI fail on a link in a Markdown file that names a missing file or heading ([doc-links.cjs](../../.github/scripts/doc-links.cjs)).
- Maintainers: `machine-config.json` lists the MacBook EPUAVINW04C6, so its configuration check covers this repository.
