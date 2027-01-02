## 2027-01-02 — Your message no longer starts the one that waits for a slot

- A message you type now runs at once and leaves a message marked **Waiting for repository slot** in the queue. Before, the waiting message started first and yours ran after it.
- This holds for everything you type: a second message you send while the agent works, a follow-up or an answer the agent could not take in mid-turn, and a message that waited for an app update. It also holds when your turn moves to another account at a usage limit.
- The waiting message also stays in the queue when your turn ends. It starts when there is room, or when you press **Send now** on it or **Resume**.
- A new chat whose first message still waits for a slot starts with that message when you write to it, as before.
- While the agent works, the button next to an empty message box on web and desktop stays **Stop**. Before, it turned into **Resume** when a message waited in the queue, and pressing Enter started that message.
