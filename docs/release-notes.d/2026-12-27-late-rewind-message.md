## 2026-12-27 — A slow or interrupted rewind no longer loses your message

- When the connection drops while **Retry** or **Edit from here** takes the chat back, or going back takes longer than two minutes, your message still returns to the message box once the chat has gone back. Before, the message left the chat and came back nowhere. This works on web, desktop and mobile.
- Meanwhile a note says that the chat is still going back or that the server has not answered yet, and you can keep typing. What you typed stays above the returned message.
- Going back, deleting a chat, and changing or removing a queued message are now sent again by themselves when the connection drops before the server answers.
