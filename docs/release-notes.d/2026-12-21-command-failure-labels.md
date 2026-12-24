## 2026-12-21 — Clearer background command failures

- A failed background command now says “Command failed” in the chat timeline and keeps its exit details visible.
- Background commands no longer show a provider and “Not reported” where an agent shows its model.
- On the web, a background command or agent without a label is named by what it was asked to run or do instead of “Subagent”.
- Groups of commands are labeled as commands. Groups that include both commands and agents are labeled as tasks.
- While a chat waits on a running background command, it says “Waiting on a command” instead of “Waiting on a subagent”.
- On mobile, the button and sheet that list a turn's background work say “Commands” or “Tasks” when they hold commands.
- An exported chat lists a background command as “Ran …” instead of “Delegated to a subagent”.
