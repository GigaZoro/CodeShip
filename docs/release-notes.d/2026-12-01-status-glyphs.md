## 2026-12-01 — Status shapes, unread markers and one-shot moments

- Every chat status in the sidebar now has its own shape, drawn in the text colour, so states
  stay apart in greyscale and Windows high contrast. Goal and usage limit no longer reuse the
  working and failed shapes.
- A finished chat you have not opened keeps one dot on its row until you open it. It replaces the
  row's other marker rather than adding one.
- When a chat finishes, needs you or fails while you watch, its row plays one short moment
  (under half a second) that settles into the marker: a sweep, a beacon, or a colour change.
  Moments never replay when you scroll or reopen the sidebar, a burst plays one, and Off or
  reduced motion plays none.
- Themes, including imported theme files, can set optional colours for calm, attention, alarm
  and done-unread status, as text and surface (`statusRoles`). Themes without them look the
  same as before.
