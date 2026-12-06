# Review recall

This eval measures how many defects each review route finds. Model errors correlate, also across providers ([arXiv 2506.07962](https://arxiv.org/abs/2506.07962)), so a second reviewer is worth what it adds on the bugs the first one misses.

Each reviewer gets one diff and the review brief that `delegate_task` role `review` sends, imported from source, around a task that asks for findings as JSON. It has no checkout and no shell, so the numbers measure what is visible in the diff.

## Cases

`cases.ts` lists the cases and `cases/<id>.diff` holds each diff. All of them come from this repository's own history.

- Seeded: a real commit's diff with one small mutation planted in its added lines.
- Escaped: the diff of a commit that shipped a bug, with the defect where the later fix landed. `source` names both commits.
- Control: a commit whose added lines still stand. A correct reviewer raises nothing blocking. A control can still hold an unknown real bug, so read a blocked control before calling it noise.

## Routes

`routes.ts` holds the reviewers and the routes. A route's findings are the union of its reviewers' findings in the same sample. `both-primaries` reuses the two primaries' replies.

## Grading

A finding hits a defect when it names the defect's file and its summary identifies the recorded failure. Location only shortlists: the summary must share meaningful words with the defect's `description` (two when the finding names a line within five lines of the range, three when it names another line or none), so "Rename this variable" at the defect's line is noise and the right diagnosis a few lines off is a find. The match is a word overlap, not a judgement: a correct finding in other words is a miss, which is why `missedWithFindingsAtTheLines` lists the missed cases that had a finding at the defect's lines. A case counts as found when half or more of its samples hit. A reply whose findings list holds anything that is not a finding (`{"findings":["bug detected"]}`) is `unparsed`; only an explicit empty list is a clean review. The summary reports per route:

- recall over seeded and escaped cases, together and apart, with a 95% Wilson interval, and the same counting only blocking findings (`recallBlocking`), since a hit that is only a `nit` would not stop a landing;
- noise per case: blocking findings on controls, and findings on bug cases that match no defect. `nit` never blocks. Cases found only through a `nit` are listed;
- tokens per case where every reply reported them;
- missed cases by id, and for two-reviewer routes how many bugs both missed against what independent misses would predict.

`grade.ts` is plain logic, tested in `run.test.ts`, which CI runs along with the case checks.

## Run

From `evals/`:

```sh
pnpm review-recall controls
pnpm review-recall --out runs/review-recall-smoke --route codex-primary --case escaped-triage-question-eof
pnpm review-recall --out runs/review-recall --samples 3 --claude-config-dir <dir>
```

`controls` needs no model. It checks that every diff parses and that every defect line exists in the changed file.

| Flag                                            | Meaning                                                                                                                                                   |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--out <dir>`                                   | Required. A new folder for `manifest.json`, `results.ndjson`, `summary.json` and `summary.md`.                                                            |
| `--case <id>`, `--route <id>`                   | Repeatable filters.                                                                                                                                       |
| `--samples <n>`                                 | Replies per case and reviewer. Default 1.                                                                                                                 |
| `--baseline <dir, summary.json or latest.json>` | Compares recall and noise per route over the cases both runs scored whose inputs (case, diff, prompt) hash the same in both. It lists the cases left out. |
| `--claude-config-dir <dir>`                     | A Claude config folder with its own subscription sign-in. Without it, routes with a Claude reviewer are reported as not run.                              |
| `--concurrency <n>`, `--timeout-seconds <n>`    | Defaults 3 and 600.                                                                                                                                       |

Only included subscription usage runs; no API key is read.

- Codex reviewers use the native ChatGPT login in `CODEX_HOME` or the default Codex home, through a temporary app-server home that holds the access token in memory. The account must report available included usage and no paid credit balance before every review.
- Claude reviewers run `claude -p` against `--claude-config-dir` only. Give it a sign-in of its own: two processes refreshing one login can sign the real account out, so never point it at `~/.claude` or an account folder CodeShip uses. Sign it in with `CLAUDE_CONFIG_DIR=<dir> claude auth login`. Before the first review the runner opens one prompt-less CLI session (no model call) and reads the account and its plan usage through the same `get_usage` control request the server checks before a restricted review. Claude routes run only when that read states a personal first-party subscription, no API key, rate limits reported, extra usage off and no spend budget; anything missing, unreadable or failing refuses every Claude route before any review process starts. The `claude` CLI has no flag or setting that forbids paid extra usage, and the usage events in a reply arrive after the call is billed, so a check after the review would let the first calls bill. The reply check stays as a second stop for later calls. The probe uses an experimental SDK call and has not been run against a live account in this change: if the gate refuses a plain subscription, Claude routes stay off until it is fixed. A login that is not a personal subscription, or a reply that shows paid extra usage or a used-up allowance, also stops the Claude calls. Set `CLAUDE_BIN` or `CODEX_BIN` to choose an executable.

## Cost

A full run makes one call per case for each distinct reviewer and sample: 60 cases and 4 reviewers are 240 calls per sample. Each call sends one diff of at most 400 lines. `tokensPerCase` in the summary records what a run used. Start with one case and one route.

A weekly task, [automations/review-recall.md](../../automations/review-recall.md), runs the benchmark and publishes it with `pnpm review-recall:publish --summary <run> --latest <file>`. `latest.json` keeps one entry per route, the newest run in which that route was scored over every case (at most five unscored), with its timestamp; a run that skipped or half-scored a route leaves that route's earlier entry alone.

## Add a case

1. Find candidates. `pnpm review-recall:mine escaped --limit 400` lists fixes whose removed lines all came from one earlier commit; `pnpm review-recall:mine controls` lists commits whose added lines still stand.
2. Write the diff: `pnpm --silent review-recall:mine diff <commit> <file...> > review-recall/cases/<id>.diff`. Keep it under 400 lines and leave tests out, since they can give the defect away.
3. Keep an escaped candidate only when the bug can be seen in that diff alone. For a seeded case, change added lines only, plant one realistic defect (an inverted guard, a wrong bound, dropped error handling, a lost condition), and keep the hunk headers right.
4. Add the entry to `cases.ts` with its `source` and, for a bug, the file, the line range in the changed file (at most 30 lines) and one sentence saying what is wrong.
5. Run `pnpm review-recall controls`.

Diffs are public: no user data and no home folders other than `/home/user`.
