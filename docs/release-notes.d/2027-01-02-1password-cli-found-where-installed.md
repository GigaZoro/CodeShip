## 2027-01-02 — CodeShip finds the 1Password command where you installed it

- With a service account, CodeShip now also finds the 1Password command in `~/.local/bin` on a Mac, and a winget or Scoop installation on Windows. Before, it looked in two folders on a Mac and one on Windows, and reads failed if the command was anywhere else.
- CodeShip gives the token only to a copy that 1Password signed, or on Linux to one that only an administrator can change. If it finds none, the server log names the folders it searched.
- A read no longer waits on macOS's question about access to other apps' data, which could hold it up for more than a minute with nobody there to answer.
- On a Mac, a read no longer leaves a 1Password helper process running that holds the token.
