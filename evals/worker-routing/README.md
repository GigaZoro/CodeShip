# Worker routing

This eval runs real coding turns through the native Codex app-server used by T3.CodeShip. It compares current Auto, a candidate Auto briefing, fixed native workers, and inline execution. It measures the resulting code and all observed attempts in each request.

## Run

From `evals/`, run the hidden grader's controls and list the models eligible for the existing subscription.

```sh
pnpm worker-routing controls
pnpm worker-routing catalog
```

Set `CODEX_BIN` to the bundled CodeShip Codex executable if several versions are installed. The runner uses the native ChatGPT login in `CODEX_HOME` or the user's default Codex home. Each trial starts a separate app-server with a temporary home and the existing access token in memory. The account must report available included usage and no paid credit balance before every trial. Each fixture is a disposable Git repository. The runner launches with workspace-write permissions and keeps `.env` out of the invocation.

Without `--baseline`, the baseline is the current Auto coordinator brief for the coordinator model, with no peer targets. To compare a replacement, pass its text in a file as `--candidate`. For an exact replay, use two Auto policy files produced for the same coordinator model and effort, passed as `--baseline` and `--candidate`. Select one task to verify the setup, then add samples and cases for a comparison. Use model IDs and effort levels from `catalog`.

```sh
pnpm worker-routing run --out runs/routing-pilot --case mechanical \
  --model "$COORDINATOR_MODEL" --effort "$COORDINATOR_EFFORT" \
  --worker-model "$WORKER_MODEL_A" --worker-model "$WORKER_MODEL_B" \
  --worker-effort low --worker-effort medium \
  --baseline /path/to/current.txt --candidate /path/to/candidate.txt \
  --arms auto-a1,auto-a2,candidate,fixed-1,fixed-2,fixed-3,fixed-4,inline \
  --samples 2
```

- The two `auto-a` arms use identical policy text and measure variation between repetitions. Each Auto coordinator chooses its own route. The benchmark delivers the Auto briefing using CodeShip's native Codex additional-context field.
- Fixed arms run the Cartesian product of the selected worker models and efforts. A single combination uses `fixed`. The numbered arms follow the worker model order and then the effort order from the command. Each asks one actual native worker to edit the fixture with the same task brief. Inline runs the task in the coordinator.
- Native trials use Codex's multi-agent v2 tools. Fresh workers use `fork_turns: "none"`, and inherited workers use `fork_turns: "all"`.
- For `prior-decision`, `fixed-inherited` and `inline-inherited` receive the decision on an earlier turn. The inherited worker must use the coordinator's model and effort. Use `fixed-parent` for the matching fresh control when the fixed matrix omits that pair. The fresh arms receive the decision in their task. A worker's brief, model, effort and context evidence come from native launch or thread events.
- The five available cases are `mechanical`, `bounded-edit`, `deceptively-short`, `prior-decision`, and `uncommitted-state`. `--case` can be repeated. The runner seeds a reproducible order per case and sample. Use `--seed` to vary that order, and `--timeout-seconds` to set the limit per turn.

The selected cases run their known-good, plausible wrong edit, and starting snapshot through the executable grader before any subscription calls. The grader stays outside the workspace. The case with existing local changes also verifies the user's staged and untracked state.

## Evidence

`manifest.json` identifies the repo commit, runner, inputs and policy hashes. `results.ndjson` records each trial as it finishes with the snapshot and prompt hashes, lifecycle and route evidence, patch and grading outcome, timings and observed token coverage. `summary.json` pairs each matching fresh trial against the first Auto arm and compares inherited trials to their matched fresh arms. Deltas use verified outcomes and comparable measurements. A token delta requires complete coverage on both sides.

Native workers and the coordinator are separate attempts. The earlier decision turn contributes to the inherited request's resource totals. All eligible requests count in the denominator, including those that lost transport before verification. The summary exposes verification and eligibility gaps. A final hidden grade establishes the completed outcome. First-pass verification and repairs within a turn remain unknown. Tool arguments and actual observed model and effort are recorded separately.

Each observed worker turn contributes to the request. A launch without a receiver keeps its own attempt row and reports a rejection only when the app-server supplied failure evidence. Captures made before per-turn accounting can still be summarized with incomplete lifecycle coverage.

Brief verification uses the first observed worker turn's delivered input or the provider's decoded spawn event. Opaque model-side message arguments provide no brief evidence, and copied parent history does not stand in for a worker turn.

Rebuild a summary locally from existing rows with `pnpm worker-routing summarize --out runs/routing-pilot`. This uses no subscription quota. Unknown usage and cost stay unknown. This eval covers native Codex execution. CodeShip-managed delegates, linked accounts, Claude, and independent reviewers are outside this isolated transport.
