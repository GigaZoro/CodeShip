## 2026-12-27 — Git activity in chats without a project

- CodeShip now keeps a private record of the Git commands that agents, terminals and background commands run in a chat without a project. It is removed with the chat. Chats in a project are not recorded.
- Whether a chat without a project can settle does not change yet.
- A CodeShip server that runs as a service, or was started over SSH, now gives agents and commands exactly the environment it means to. Before, settings from `.bashrc` could get mixed in. The Linux desktop app restarts after an update the same way.
