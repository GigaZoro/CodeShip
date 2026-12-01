## 2026-11-19 — Updates from T3 Code

- A first run now opens one Welcome page instead of a three-step wizard.
- Kiro joins the providers, and Claude Fable 5.2 is in the model picker. The picker checks for new models when it opens, and you can @-mention a model in the composer to name it for the agent.
- A stopped chat resumes its provider session where it left off, `/clear` starts a fresh session in the same chat, and a scheduled task can run in one chat with a fresh session each run.
- Agents can restyle T3.CodeShip with theme colors and CSS, and other apps can use T3.CodeShip through MCP: run **Use T3.CodeShip in another app (MCP)** from the command palette.
- The computer stays awake while agents work (**Keep awake while agents work**, on by default), and you can send a message while its attachments still upload.
- T3 Connect asks you to approve each new device, and an agent's sign-in can be approved through T3 Connect instead of a code.
- Cursor usage and limits come from the Cursor account the Cursor agent signs in with, a `CURSOR_API_KEY`, or a token you give for limits. The **Enable Cursor usage** prompt and its macOS Keychain access are gone, and a machine with only the Cursor CLI's login shows no Cursor usage.
- Pull request comments can be added to the chat, and watched pull requests react to check suites and host events instead of waiting for the two-minute sweep. GitLab reviews can request changes, and a merged merge request can be reverted.
- In Ukrainian, the mobile app also translates the message of its alerts for an archived project, a draft or pending task being discarded, triage that could not start, and a server that could not be deregistered.
- A subagent's thread settles when its parent thread settles, is archived or is deleted, even with automatic settlement turned off, and never opens a pull request for its work.
- Maintainers: `vp run typecheck` and `vp run check:changed` print only Effect's errors and warnings. Its suggestions, which numbered several hundred after this update's Effect upgrade, stay in the editor.
