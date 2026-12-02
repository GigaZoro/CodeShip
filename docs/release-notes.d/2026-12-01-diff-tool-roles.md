## 2026-12-01 — Diff and tool colours in themes

- Themes can set their own colours for added, removed and hunk-header lines in diffs and
  for running, successful and failed tool calls, with backgrounds for diff lines. Themes that leave
  them out get colours derived from their palette.
- The theme editor lists these colours under "Diffs and tool calls" in advanced mode, with
  a button to return any of them to the derived colour.
- The blue and orange diff colour scheme still takes precedence over a theme's diff colours.
- The theme editor's contrast check covers diff tints on both surfaces, changed-word emphasis
  and tool text, and a typed diff colour that is not valid is flagged instead of kept.
- The blue and orange diff scheme uses a darker orange for removed-line text in light mode so it meets contrast guidelines.
