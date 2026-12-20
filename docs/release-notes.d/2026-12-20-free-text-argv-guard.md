## 2026-12-20 — A check keeps long text off the command line in agent instructions

- A repository test now fails when an agent instruction, scheduled-task prompt, skill or the ACP fallback text puts a comment, brief or tool arguments on the command line instead of in a file or on stdin. An instruction that teaches the long-text form again fails the checks before it ships.
- A terminal fallback call whose stdin holds a JSON string instead of an object no longer shows input it never sent. `acp-mcp-call` refuses that input, so the tool call now shows without it.
