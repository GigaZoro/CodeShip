## 2026-12-01 — Edit rows show their size and first hunk

- Edit rows in the chat show how many lines they added and removed (`+12 -3`) without expanding
  them.
- Expanding any edit, not only a failed one, now shows its first hunk (up to 40 lines, syntax
  coloured) above **Open diff**. The row takes its final height as soon as it opens, so the
  timeline no longer jumps when the diff arrives. Shared (guest) chats still show no diffs.
