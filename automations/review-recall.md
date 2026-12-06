Measure how many defects each review route finds, and publish the result for review routing. The benchmark is the eval in `evals/review-recall/`; read its README first. You run it and publish what it wrote: do not review the cases yourself.

## Context

- This is a CodeShip shared task that runs on one machine per run (Zoro-VPS first, then Zoro-PC, then the MacBook as backup). Every step below works on all three hosts.
- Local checkout: `~/Projects/CodeShip`, the CodeShip project's folder on this machine. Do not switch branches, commit, stash, or edit files in it. Work in a separate git worktree next to it. This task never commits or pushes.
- The run spends subscription allowance only, including its Codex judge calls. The runner refuses a Codex account that reports no included usage or holds a paid credit balance. Never work around that refusal, add an API key, switch accounts or buy usage.
- The state folder is `${XDG_STATE_HOME:-~/.local/state}/review-recall` on macOS and Linux, and `%LOCALAPPDATA%\review-recall` on Windows.
- Claude reviewers run only when the folder `claude` in the state folder holds its own subscription sign-in and the runner's funding check shows paid extra usage off; the runner refuses otherwise before any review starts. Never point the runner at `~/.claude`, an account folder CodeShip uses, or a copy of either.
- Read AGENTS.md first and follow it (no repo-wide checks, no dev servers, never kill processes by name pattern, never touch ~/.t3/userdata).

## Steps

1. In `~/Projects/CodeShip` run `git fetch origin`. Create a worktree: `git worktree add --detach ../CodeShip-review-recall-YYYY-MM-DD origin/main` (today's local date; add a suffix such as -2 if it exists). Run `vp i` in it.
2. In the worktree's `evals` folder run `pnpm review-recall controls`. If it fails, stop and report the output.
3. Run `pnpm review-recall --out runs/review-recall-YYYY-MM-DD` with `t3_command_run` (`timeoutMinutes: 720`), adding:
   - `--claude-config-dir <state folder>/claude` when that folder exists;
   - `--baseline <state folder>/latest.json` when that file exists.
4. If the runner refuses the Codex account before writing anything, report its message and go to step 6. The next weekly run tries again.
5. Publish with `pnpm review-recall:publish --summary runs/review-recall-YYYY-MM-DD --latest <state folder>/latest.json` when the run command exited 0. It keeps the last qualifying result of each route in `latest.json`, with its timestamp, and replaces a route only when this run scored it over every case with at most five cases left out (unscored, or scored over fewer samples than asked); routes it skipped or only partly scored keep their earlier entry, so a Codex-only run never erases the Claude and paired baselines. Report which routes it published and which it kept. Review routing reads `latest.json`. Then replace the state folder's `last-run` folder with this run's output folder, so its replies can be read until the next run.
6. Remove the worktree with `git worktree remove --force` from `~/Projects/CodeShip`; it holds only this run's installed packages and output.
7. When Claude routes were not run because the state folder has no usable sign-in, add a Hands-on item to this machine's pending list as the machine-inbox skill describes, unless one is open: "Sign in a separate Claude login for the CodeShip review recall benchmark: run `CLAUDE_CONFIG_DIR=<state folder>/claude claude auth login`" with the folder written out.

## Report

Start with "Nothing needs you." Keep it short: the machine; published, kept the earlier result, or refused (and why); the summary's route table (blocking recall apart from all-severity recall) and correlated misses; and, against the baseline, any route whose recall changed and the cases it gained or lost, with the cases left out because their inputs changed.

## Finish

Whatever the outcome, archive this chat as your last action: call the `t3_thread_organize` tool with action `archive` and no `threadId`, after the report is written.
