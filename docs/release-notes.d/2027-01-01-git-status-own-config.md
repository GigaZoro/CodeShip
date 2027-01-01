## 2027-01-01 — A `git status` no longer repeats your filters with an older Git

- With an older Git, such as the 2.50 that comes with Apple's developer tools, a `git status` in a repository with submodules could run your clean filters up to eleven times in a row when Git could not read the config of a submodule. CodeShip now starts a status again only when Git names the config of that repository itself, which it reads before it runs any program.
