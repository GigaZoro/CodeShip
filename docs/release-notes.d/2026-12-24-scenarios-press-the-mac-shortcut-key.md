## 2026-12-24 — Maintenance: app walkthroughs press the right shortcut key on a Mac

- Maintainers: web scenarios that open Find, the file picker and other panels by shortcut, or a terminal link by click, now press Cmd on a Mac. They held Ctrl on every system, so a landing from a Mac that ran one of them always failed (AB#9173).
- Maintainers: a new lint rule, `t3code/no-control-only-shortcut`, reports a scenario or app render test that presses Ctrl alone.
- Maintainers: two of the scenarios that click file links in the terminal got those links from GNU `ls --hyperlink` and now print the same bytes themselves. They called that `ls`, which a Mac does not have, so they failed there with no link to click.
- Maintainers: the scenario that edits a shortcut looks for the label a Mac shows (⌘N, not Ctrl+N), and three scenarios that move the caret with Home or End press Cmd+Left or Cmd+Right on a Mac, where Home and End only scroll.
- Maintainers: the scenario for a terminal whose shell cannot start needs Linux and is skipped on a Mac. `check:changed` there passes a change whose only scenarios are skipped and says so; it still fails when it finds no scenario to run for another reason.
- Maintainers: a scenario switched off with `test.skip` now needs a tracking issue in the comment above it, as other tests do.
- Maintainers: the tests of `check:changed` stop a hung run after three minutes on every system, not after one on macOS and Linux, where a stalled machine failed two of them (AB#10588).
