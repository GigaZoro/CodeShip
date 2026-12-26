## 2026-12-26 — Commands on a Mac no longer show an error that is not theirs

- About one in two thousand commands CodeShip ran on a Mac printed a line such as `ls: child setpgid (737 to 737): Operation not permitted`, although the command had worked. The line came from the shell CodeShip starts commands through, and it no longer reaches the command's output. Git was the only command whose output had been cleaned of it.
