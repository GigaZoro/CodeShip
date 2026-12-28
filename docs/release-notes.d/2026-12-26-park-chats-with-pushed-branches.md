## 2026-12-26 — Idle chats with pushed branches give back their repository slot

- An idle chat that committed to or pushed more than one branch is now parked once a remote holds the latest commit of each, under any branch name. Before, a second branch that had not reached the default branch and had no pull request kept the chat active and its repository slot taken for as long as it stayed idle, although nothing could be lost.
- A branch no remote holds, or a remote that cannot be read, still keeps the chat active, and the chat is checked again every hour. The reason names the branch, or says what could not be read.
- Settling a chat as finished is unchanged: each branch still has to reach the default branch or be covered by a pull request.
