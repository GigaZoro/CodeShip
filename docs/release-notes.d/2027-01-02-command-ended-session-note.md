## 2027-01-02 — A command from an ended Mac login session always reports its exit code

- When a background command failed after the Mac's login session had ended and CodeShip could not save its note about that, the command was reported as lost. It now keeps its exit code.
- CodeShip now recognizes the ended session also when the command runs with Perl settings of its own, such as `PERL5OPT`.
