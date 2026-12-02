## 2026-12-02 — Bundled default Inter and JetBrains Mono fonts

- CodeShip now bundles the variable `Inter` and `JetBrains Mono` OFL-1.1 webfonts (with OFL license notices under `/licenses/`) as the default sans-serif and monospace font pairing, so web and desktop clients render consistent typography even when neither font is installed locally.
- Critical Latin variable `.woff2` subsets are preloaded and paired with metric-matched fallback `@font-face` rules to eliminate cold-load layout shifts.
- Custom font-family settings for UI, code, composer, and terminal continue to override the bundled defaults.
