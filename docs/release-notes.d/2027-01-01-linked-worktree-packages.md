## 2027-01-01 — New worktrees stop taking gigabytes of their own on Linux

- Setting up a CodeShip worktree on Linux now repairs a pnpm store that was filled under a stricter `umask`, for example by setting the machine up over SSH. pnpm copied every package from such a store into each worktree, about 4 GB a time. The first setup after that still copies them and then repairs the store, so that later worktrees share its packages. Existing worktrees keep their files unchanged.
- On ext filesystems, setup also checks up to 200 packages when the store needed no repair. If most of them are copies, it says how many and where to look.
