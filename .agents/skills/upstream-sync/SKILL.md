---
name: upstream-sync
description: Merge upstream T3 Code (pingdotgg/t3code) into T3.CodeShip and bring the result back to a translated, green state. Use when asked to sync with, pull from, or catch up with upstream t3code.
---

# Sync with upstream T3 Code

T3.CodeShip is a fork of `pingdotgg/t3code`. Upstream writes UI text in plain English, while every
T3.CodeShip client string goes through the translator (see
[Interface translation](../../../docs/internals/i18n.md)). A sync is done only when upstream's
new text is translatable and translated, as well as merged. To size one first,
`node scripts/upstream-sync-census.ts` prints how many files conflict after each number of upstream
commits, changing nothing.

## 1. Merge

1. `git remote get-url upstream || git remote add upstream https://github.com/pingdotgg/t3code.git`,
   then `git fetch origin && git fetch upstream main`.
2. Branch from the latest `origin/main` (`sync/upstream-<date>`) in a new worktree, never on `main`
   itself. That commit is the sync's base: do not pull, rebase or merge main into the branch.
3. In that worktree, `node scripts/upstream-sync.ts begin` merges upstream/main as
   `chore: sync with upstream t3code (<upstream short sha>)` and starts the run's bounds (3 merges,
   3 hours). With conflicts it also takes the sync lease, which keeps other pushes to main off the
   files to resolve: [automations/upstream-sync.md](../../../automations/upstream-sync.md) says how
   to keep it, and `node scripts/upstream-sync.ts release` gives it back when you stop without
   landing. Amend the merge commit's body with the commit count and range and the conflict
   decisions.

## 2. Resolve conflicts

- Keep T3.CodeShip's naming and the fork's own features. New upstream text that names the product
  says T3.CodeShip.
- Where both sides built the same feature, upstream's version usually wins; record the call.
- Text conflicts are the common case: take upstream's English wording, written through the
  translator the way T3.CodeShip's side wrote it (`t("...")`, `tn(...)`, `msg("...")` in
  module-level tables, `tx(...)` for sentences with elements). Never resolve by dropping a `t()`
  wrapper to take upstream's raw string.
- Protocol identifiers, wire names and recorded replay fixtures keep upstream's literals (for
  example "T3 Code" in a Codex replay fixture's `clientInfo` is the server's protocol originator);
  only product text says T3.CodeShip.
- Model-facing text (agent instructions, MCP tool descriptions, prompts) stays English; check
  `evals/README.md` when it changes.
- A file the fork deleted stays deleted. Before you settle a modify/delete conflict, read why it went:
  `git log -1 --diff-filter=D -- <file>`. Upstream's later edits to it are no reason to restore it.
- `apps/server/src/persistence/Migrations/` is upstream's alone. A fork migration found there is
  moved into `CodeShipMigrations/` with an upgrade step, never renumbered: the migrator skips every
  id up to the highest recorded one.

## 2b. Check each resolution against both parents

For every conflicted file, run `git diff <base> HEAD -- <file>` and
`git diff upstream/main HEAD -- <file>`. Every line that appears in neither diff's expected
direction, that is, matches neither parent, must be intended. Mixed resolutions are where
real regressions hid: a lock release passed straight to `Effect.tryPromise`, a spawn's dropped
stderr, a field one side's comparison never learned about. Typecheck every package after each
repair that touches it.

## 3. Make new upstream text translatable

1. `vp lint apps/web/src apps/mobile/src apps/desktop/src packages/client-runtime/src` and fix every
   `t3code/no-untranslated-text` finding the way `docs/internals/i18n.md` describes. Text that
   isn't copy (stored data, text sent away, names) gets a suppression with its reason.
2. Typecheck the clients and shared packages. `not assignable to parameter of type 'Message'`
   means text reaches `t()` without the extractor seeing it: mark its source with `msg()`.
3. The lint rule doesn't see every string. Read upstream's diff of user-facing files
   (`git diff ORIG_HEAD..HEAD -- apps/*/src packages/client-runtime/src packages/shared/src`) for
   text in helpers, error builders, and option tables, and route it through the translator too.
4. A `t3code/require-toast-source` finding is an upstream toast without a `data.source` tag.
   Tag the ones a fork coordinator owns; for the rest run `node scripts/lint-baseline.ts require-toast-source`,
   which rewrites the per-file counts of untagged toasts the rule allows.
5. For a large sync, split this step by directory across subagents with explicit file lists and
   this skill's path, then review their diffs.

## 4. Translate and verify

1. Follow the [translate-ui](../translate-ui/SKILL.md) skill until
   `node scripts/i18n-catalog.ts check` passes. Then `node scripts/upstream-sync.ts notes` writes
   the sync's release note fragment from upstream's pull request titles and moves the base's
   fragments into `docs/release-notes.md`; commit both.
2. Run step 7d before 7a until AB#18564 lands so scenario failures surface in minutes instead of after the long test step: `node scripts/upstream-sync.ts check` (step 7a) scans every scenario for upstream-only UI labels and missing settings routes; list changed scenarios with `node scripts/upstream-sync.ts scenarios` and run `vp run scenarios --target web <files>` without `--pass-with-no-tests` (step 7d, bounded to ~30 min) and port label, route, or language failures to the fork's UI. Then run `node scripts/upstream-sync.ts check` (check:changed against the run's own base; a pass records HEAD and the run's base, and its receipt lists every passed or host-skipped test file), followed by step 7b in one command, `node scripts/upstream-sync.ts suites <package dir> [<package dir>...]`: it skips any package 7a already covered in full at the same commit and base (reporting host-skipped and config-excluded files separately) and runs `vp run check:changed --suites` on the machine-wide slot budget only for uncovered packages (with a 7200 s default timeout for `apps/server`, while renewing the sync lease). Rerun each failing file alone and compare it in a base worktree, as [automations/upstream-sync.md](../../../automations/upstream-sync.md) step 7 requires. Fix tests one side broke against the other side's code. For a large sync, split repairs by area across worktrees and merge them back. Lint packages/client-runtime too once its untranslated-text coverage lands.
3. Spot-check the app in Ukrainian and in the development pseudo-language
   (Settings → General → Language → Pseudo, dev builds only): untranslated text shows up
   without the `⟦…⟧` brackets.
4. Before each landing, get independent approval for the entire checked range from `base` to
   `checked` in `node scripts/upstream-sync.ts status`. Record it on this machine as described in
   [Approval for the candidate](../../../docs/operations/development.md#approval-for-the-candidate).
   Every new merge from `verify` needs fresh checks and approval, even with no conflicts.
5. Land it the way the developer asks. Every push to `main` publishes a release. To land on `main`,
   run `node scripts/upstream-sync.ts land`: it pushes only the commit `check` last passed for,
   as a fast-forward of the base that pass ran against, merges a main that moved into that commit
   at most twice without moving the checkout (each time the sync fast-forwards to the merge and
   checks again), and holds, naming the files, when main conflicts or the bounds run out.
   [automations/upstream-sync.md](../../../automations/upstream-sync.md) says what to do with each
   answer.
