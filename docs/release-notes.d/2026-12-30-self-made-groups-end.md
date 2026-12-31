## 2026-12-30 — What a command started ends with it, and nothing else does

- Some commands move themselves into a process group of their own, a few only when they are asked to stop. When T3.CodeShip ended such a command on Linux or macOS, something it had started could go on running. T3.CodeShip now ends the whole group, as it does for all other commands: first it asks, and where a command has a waiting time, it uses force once that is over.
- When such a command ended by itself, what it had started and left running in that group went on without end. T3.CodeShip now ends that as well once it is done with the command, as it does for all other commands.
- T3.CodeShip no longer signals the process group of a command once it has seen that everybody in it has ended. The system can give its number to another program by then.
- The waiting time before a command is ended by force no longer gets longer or shorter when the clock of the machine changes.
- Limit: T3.CodeShip looks once a second whether what a finished command left behind is still running. Between the end of the last of it and the next look, it still takes the group for that command's own.
- Limit: for agents that speak ACP, and for OpenCode, T3.CodeShip still decides in part on its own whether a group is theirs. In rare cases it can still signal a group that has ended. That is fixed separately.
