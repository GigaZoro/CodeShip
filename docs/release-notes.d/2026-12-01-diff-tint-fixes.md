## 2026-12-01 — Diff tints follow the diff surface

- Added and removed line tints in diffs now mix from the surface the diff is painted on, so
  they match the rest of the diff in themes whose canvas and code backgrounds differ.
- The theme editor's contrast check now covers diff tints on both surfaces, changed-word
  emphasis and tool text, and a typed colour that is not valid is flagged instead of kept.
