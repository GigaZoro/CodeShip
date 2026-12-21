## 2026-12-17 — Messages in long chats send within the confirm window again

- A message in a long chat whose provider session is shared with many other chats no longer times out with "did not confirm the message within 60 seconds". Each send used to spend 15 to 20 seconds reading that chat's provider threads, several times over.
- An Auto command the server has already refused no longer waits behind other Auto sends, or holds them up, each time an automatic resume retries it.
