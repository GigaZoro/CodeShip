## 2026-12-27 — A message with code such as `Constructor` no longer breaks the app

- A message or draft with a line such as `function Timestamped<TBase extends Constructor>(Base: TBase) {` outside a code block shows as text. Before, the whole app was replaced by an error page, and opening the chat again did the same.
- A code block or callout whose language or kind is `constructor` or a similar word no longer does this either. It shows as an ordinary code block or quote.
- A file whose name or extension is `constructor` attaches as a file, not as an image, and gets the usual file icon.
- If a message still cannot be formatted, you see its plain text. The other messages, the message box and the sidebar keep working.
