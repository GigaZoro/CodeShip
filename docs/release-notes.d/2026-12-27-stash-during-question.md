## 2026-12-27 — The prompt stash no longer deletes your unsent message while a question is open

- When you restore a stashed prompt while the agent waits for an answer, it now goes into the answer, after what you already typed. Before, it replaced the message you had not sent yet. A prompt the answer can't take, such as one with a machine or terminal output, stays in the stash and a notice says so.
- **Stash prompt** in the command palette no longer stashes your answer and deletes the unsent message with its images. It leaves both alone and asks you to answer the question first.
