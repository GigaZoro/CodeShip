## 2026-12-31 — A chat that cannot take a finished result now says why

- When a chat keeps refusing the result of a finished subagent or command, for example because Auto finds no account for its model, it now shows the reason for as long as the result waits: at the end of the chat, in the sidebar's hover card and in **Background work** on mobile.
- Such a chat now waits up to five minutes between tries instead of trying every five seconds, and keeps that wait when the server restarts. Sending a message or changing the chat's model makes it try again at once.
- While a chat waits like that, results for other chats no longer queue behind its own.
- A result the agent has read in the meantime no longer starts an extra turn, and a result that waited behind it is delivered.
- A result whose delivery was cut off by a short fault on the server or an unclear error from the provider is now sent again within minutes. Before, it waited for the next restart.
- When the running turn does not take a message or result and the database fails for a moment, it is now queued on the next try. Before, a message waited until the turn ended, and a result could wait for the next restart.
- A message that met such a fault while the connection dropped is now accepted when the app sends it again. Before, every new try of it was refused.
- When Auto finds no account, it now says in plain words which accounts it passed over and why.
