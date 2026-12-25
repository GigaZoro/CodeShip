## 2026-12-25 — Linked issues no longer keep Azure DevOps busy

- The state shown for issues linked to your chats is now read for many issues at once. Before, CodeShip read every linked issue in full, one by one, and those reads could keep everything else waiting.
- Linking an issue, opening a pull request or opening a work item in an Azure DevOps project should now fail far less often with "Azure DevOps did not answer in time".
- When you open or change an issue, its row in the sidebar and in the thread details changes with it.
- An older server still shows the title of a linked issue, but its state appears only after that server is updated.
