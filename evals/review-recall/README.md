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

A finding hits a defect when it names the defect's file and a judge rules that its summary identifies the recorded failure. The file only shortlists: a finding of another file is a miss without a judge call, and the line it names is shown to the judge but does not decide, so "Rename this variable" at the defect's line is noise and the right diagnosis in other words, at another line of the file, is a find. The judge is a Codex model on included usage (`judge.ts` names it, and `summary.json` records it as `judge`, with a short hash of its prompt). It sees the defect's description and one finding at a time and answers `{"verdict":"yes"|"no","reason":"..."}`; a reply it cannot read twice fails the grading instead of being guessed. Its verdicts are kept in `judgements.ndjson` in the run directory, per judge, case input and finding text, so grading the same replies again is free. A judge is therefore part of every number here: runs graded by different judges are not strictly comparable, and `missedWithFindingsAtTheLines` lists the missed cases that had a finding at the defect's lines for a human to read. A case counts as found when half or more of its samples hit. A reply is `unparsed` unless every member of its findings list has a nonblank `file` and `summary` and a `severity` of `critical`, `major`, `minor` or `nit` (the prompt names no default, so an absent severity is not filled in); only an explicit empty list is a clean review. The summary reports per route:

- recall over seeded and escaped cases, together and apart, with a 95% Wilson interval, and the same counting only blocking findings (`recallBlocking`), since a hit that is only a `nit` would not stop a landing;
- noise per case: blocking findings on controls, and findings on bug cases that match no defect. `nit` never blocks. Cases found only through a `nit` are listed;
- tokens per case where every reply reported them;
- missed cases by id, and for two-reviewer routes how many bugs both missed against what independent misses would predict.

`grade.ts` is plain logic that takes the judge as a function, so `run.test.ts` and `judge.test.ts`, which CI runs along with the case checks, grade with a fake one.

## Run

From `evals/`:

```sh
pnpm review-recall controls
pnpm review-recall --out runs/review-recall-smoke --route codex-primary --case escaped-triage-question-eof
pnpm review-recall --out runs/review-recall --samples 3 --claude-config-dir <dir>
pnpm review-recall regrade --out runs/review-recall
```

`controls` needs no model. `regrade` grades a finished run again from its recorded replies, for a run whose grading stopped or whose grader changed; it asks the judge only about findings without a kept verdict and refuses when a case changed since the run. It checks that every diff parses and that every defect line exists in the changed file.

| Flag                                            | Meaning                                                                                                                                                   |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--out <dir>`                                   | Required. A new folder for `manifest.json`, `results.ndjson`, `summary.json` and `summary.md`.                                                            |
| `--case <id>`, `--route <id>`                   | Repeatable filters.                                                                                                                                       |
| `--samples <n>`                                 | Replies per case and reviewer. Default 1.                                                                                                                 |
| `--baseline <dir, summary.json or latest.json>` | Compares recall and noise per route over the cases both runs scored whose inputs (case, diff, prompt) hash the same in both. It lists the cases left out. |
| `--claude-config-dir <dir>`                     | A Claude config folder with its own subscription sign-in. Without it, routes with a Claude reviewer are reported as not run.                              |
| `--concurrency <n>`, `--timeout-seconds <n>`    | Defaults 3 and 600. Codex reviews and judge calls use `--concurrency`; Claude reviews always run one at a time.                                           |

Only included subscription usage runs; no API key is read.

- Every run needs the Codex login for the judge, whichever reviewers it runs, and checks it offers the judge's model before any review.
- Codex reviewers use the native ChatGPT login in `CODEX_HOME` or the default Codex home, through a temporary app-server home that holds the access token in memory. The account must report available included usage and no paid credit balance before every review.
- Claude reviewers run `claude -p` against `--claude-config-dir` only. Give it a sign-in of its own: two processes refreshing one login can sign the real account out, so never point it at `~/.claude` or an account folder CodeShip uses. Sign it in with `CLAUDE_CONFIG_DIR=<dir> claude auth login`. Before the first review the runner opens one prompt-less CLI session (no model call) and reads the account and its plan usage through the same `get_usage` control request the server checks before a restricted review. Claude routes run only when that read states a personal first-party subscription, no API key, rate limits reported, extra usage off and no spend budget; anything missing, unreadable or failing refuses every Claude route before any review process starts. The `claude` CLI has no flag or setting that forbids paid extra usage, and the usage events in a reply arrive after the call is billed, so a check after the review would let the first calls bill. The runner then reads the funding again immediately before every Claude review and runs those reviews one at a time, whatever `--concurrency` says, so a review never starts on a reading taken before an earlier review finished. Any refusal, including a read that fails, stops every later Claude call. The reply check stays as a second stop for later calls. No guarantee of zero spend is possible from here: that needs a restriction on the model request itself, which the CLI does not offer, so the residual risk is the seconds between the per-call check and the call. The probe uses an experimental SDK call and has not been run against a live account in this change: if the gate refuses a plain subscription, Claude routes stay off until it is fixed. A login that is not a personal subscription, or a reply that shows paid extra usage or a used-up allowance, also stops the Claude calls. Set `CLAUDE_BIN` or `CODEX_BIN` to choose an executable.

## Cost

A full run makes one call per case for each distinct reviewer and sample: 60 cases and 4 reviewers are 240 calls per sample, plus one short judge call per distinct finding in a bug case's file. Each call sends one diff of at most 400 lines. `tokensPerCase` in the summary records what a run used. Start with one case and one route.

A weekly task, [automations/review-recall.md](../../automations/review-recall.md), runs the benchmark and publishes it with `pnpm review-recall:publish --summary <run> --latest <file>`. `latest.json` keeps one entry per route, the newest run in which that route was scored over every case with at most five cases left out, with its timestamp. A case counts as left out when no sample scored it or fewer valid samples scored it than `--samples` asked for; the entry records the fewest samples any case was scored over (`samples`) beside the number requested (`samplesRequested`). A run that skipped or half-scored a route leaves that route's earlier entry alone. The publisher reads only a `latest.json` it wrote (`{"version":1,"routes":{...}}`) and refuses any other file with that format named; move such a file aside to start a new record.

## Add a case

1. Find candidates. `pnpm review-recall:mine escaped --limit 400` lists fixes whose removed lines all came from one earlier commit; `pnpm review-recall:mine controls` lists commits whose added lines still stand.
2. Write the diff: `pnpm --silent review-recall:mine diff <commit> <file...> > review-recall/cases/<id>.diff`. Keep it under 400 lines and leave tests out, since they can give the defect away.
3. Keep an escaped candidate only when the bug can be seen in that diff alone. For a seeded case, change added lines only, plant one realistic defect (an inverted guard, a wrong bound, dropped error handling, a lost condition), and keep the hunk headers right.
4. Add the entry to `cases.ts` with its `source` and, for a bug, the file, the line range in the changed file (at most 30 lines) and one sentence saying what is wrong.
5. Run `pnpm review-recall controls`.

Diffs are public: no user data and no home folders other than `/home/user`.
