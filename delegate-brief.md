AB#22358, commit e0727124ab98bc8e18da8044c2d758b464fc879c: run the failing-first proof, the project gate and review round 2 on this machine.

You do this for a finished CodeShip change (https://dev.azure.com/DiamondDogTrade/CodeShip/_workitems/edit/22358). The chat that owns it is on a Windows PC without the memory for the gate. The gate, the review dispatch, the reviewer's start and the receipt must all happen on one machine, by you (`~/.agents/rules/review.md` rule 14). You may start exactly one other agent: the reviewer in step 3.

**Limits.** No code edits, commits, pushes, landing, or deletions. On the work item, post only the one comment of step 3 and leave its state alone. No changes to schedules, models, provider settings, credentials or deployment. Never kill a process by name or pattern. A failure is a result: report it, do not fix it. Never ask the user anything; if you are blocked, end with the exact blocker and its evidence.

**1. Checkout**
- `git remote -v` must name `GigaZoro/CodeShip`, and `git rev-parse HEAD` must be the commit above. Wait while `.t3/setup-running` names a live PID. With no `.t3/setup-*` marker, run `vp i`. Do not rebase, even if `origin/main` moved: the landing does that.
- `git fetch -q origin main refs/gate/ab22358-reviewed-2be52ae27d1`
- Get the files: `mkdir -p "$HOME/.cache/ab22358-gate" && git fetch -q origin refs/gate/ab22358-spec-e0727124ab9 && git archive -o "$HOME/.cache/ab22358-gate/spec.tar" FETCH_HEAD && tar -xf "$HOME/.cache/ab22358-gate/spec.tar" -C "$HOME/.cache/ab22358-gate"`. Read `run.sh` before you run it.

**2. Proof and gate**
- Start `bash "$HOME/.cache/ab22358-gate/run.sh"` with `t3_command_run` (`shell: "bash"`, `timeoutMinutes: 720`, a `clientRequestId`, a label under 120 characters) and end your turn. It wakes you. Never poll, and edit nothing in the checkout meanwhile.
- Exit codes: 7 wrong or edited checkout, 8 the proof failed, 9 the checkout was not clean after the proof, anything else is the gate's own code.
- If a restart cut it off, run it once more. If the gate failed, run each failed test file once alone (`vp test run <file> -t "<name>"`) to tell a load timeout from a real failure. Only if all of them pass alone, run `run.sh` once more. After a second failure, or one that fails alone, stop and report: no third run and no review.

**3. Review round 2, only after `run.sh` exited 0**
- Read `~/.agents/rules/review.md` rules 8 to 20.
- Save the full JSON of `orchestrator_capabilities({usage: true})` to `$HOME/.cache/ab22358-gate/caps.json`.
- `node ~/.agents/tools/review-dispatch.mjs start --item 22358 --head e0727124ab98bc8e18da8044c2d758b464fc879c --cause fix --reviewed 2be52ae27d1269aed3d8de952e7647f07aa8c6e6 --fix-contract "$HOME/.cache/ab22358-gate/fix-contract-r2.md" --worktree "$(pwd)" --base origin/main --capabilities "$HOME/.cache/ab22358-gate/caps.json" --author-vendor claudeAgent_vitalii --avoid-model claude-opus-5-6`. This is round 2; round 1 ran on zoro-vps and asked for changes. If it does not count round 1 by itself, add `--prior-rounds 1`. If it refuses, report its exact answer and start nobody.
- Post the `itemComment` line it prints as the first line of a comment: `node ~/.agents/tools/long-term-fix.mjs comment 22358 --comment-file <file outside the checkout>`.
- Start the reviewer with `delegate_task`, using exactly the fields of the `launch` it returns, plus a `title` and as `task` the full, unchanged text of `$HOME/.cache/ab22358-gate/review-brief-r2.md`. End your turn; its result wakes you. If its account or provider fails before a verdict, follow rule 19 and no other fallback.
- Save the reviewer's full answer to `$HOME/.cache/ab22358-gate/review-r2.md` and read the verdict with `node ~/.agents/tools/review-route.mjs outcome --file <that file>`.
- Approved with no open Critical or Major finding: record it with `node ~/.agents/tools/review-receipt.mjs record` for `AB#22358`, the reviewed head and its full base, and confirm it reports success. Never record a verdict the reviewer did not give. Changes requested: record no approval.

**Report back**
- Machine, commit, `git status --short`, and the path of your checkout. Keep the checkout: the landing may need it.
- `run.sh`: command id, exit code, duration, load before and after, any rerun and why, and the log path. The verdict of each of the four proof cases with the matched text. The gate's summary word for word with its test counts, any failed test in full, and how long the GitManager test "a private push refused for its hooks leaves the branch's push remote as it was" took.
- The review: provider, model, effort, verdict, every finding word for word with severity, file and line, the three pride-check lines, and the checks the reviewer ran.
- The output of `record`, or why there is none.
