## 2026-12-18 — A background command in an archived chat always says why it stopped

- When you archive a chat while one of its background commands (`t3_command_run`) is still running, CodeShip stops the command and records "Stopped: the chat was archived." as the command's result, followed by its last output. If recording that result fails the first time, CodeShip keeps retrying. Before, one failure left the command marked as cancelled, with no word about the archived chat. This also holds when the chat was archived while CodeShip was not running.
