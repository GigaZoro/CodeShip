const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  auditDirectory,
  auditFile,
  newAudit,
  writeCacheAudit,
} = require("../../scripts/lib/cache-audit.ts");
const { recordPass } = require("./check-changed-receipt.cjs");
const { CANDIDATE_REF } = require("./landing-turn.cjs");
const { land, main, pushChecked } = require("./landing-turn.api.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");
const { setupGatedRepo } = require("./landing-turn.repo.testkit.cjs");

function reviewedItem(t) {
  const repo = setupGatedRepo();
  const { root, origin, git, cloneGated, commitChange } = repo;
  const home = path.join(root, "home");
  const env = { HOME: home, USERPROFILE: home };
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const tools = path.join(home, ".agents", "tools");
  fs.mkdirSync(tools, { recursive: true });
  const evidence = path.join(home, "evidence.json");
  // The machine's receipt service is external to this repository. Only the exact request
  // authorized by the fixture can return an approval, including inside the real Git hook.
  fs.writeFileSync(
    path.join(tools, "review-receipt.mjs"),
    `import fs from "node:fs";
     const file = new URL("../../evidence.json", import.meta.url);
     export function findCoveringApproval(cwd, { head, base, item }) {
       const row = JSON.parse(fs.readFileSync(file, "utf8"));
       if (!row || item !== row.item) return { covered: false };
       const receipt = { item, reviewed_commit: row.subject, base: row.base, verdict: "approved", reviewer: "fixture", round: 1, tier: 2 };
       if (row.retire) fs.copyFileSync(...row.retire);
       if (row.vetoed) return { covered: false, vetoed: true };
       const exact = head === row.subject && base === row.base;
       const carried = head === row.rebased && base === row.onto;
       return exact || carried
         ? { covered: true, receipt, exact, carried, proof: carried ? { identical: true } : null }
         : { covered: false, nearest: { receipt } };
     }
     export function appendApprovalReceipt(row) {
       fs.writeFileSync(new URL("../../carried.json", import.meta.url), JSON.stringify(row));
     }`,
  );
  const base = git(origin, "rev-parse", "main");
  const approved = cloneGated("approved");
  commitChange(approved, "feature.txt", "Shared item AB#11447");
  const subject = git(approved, "rev-parse", "HEAD");
  const allow = (extra = {}) =>
    fs.writeFileSync(evidence, JSON.stringify({ item: "AB#11447", subject, base, ...extra }));
  allow();
  const check = (_turn, checkedBase, _budget, directory) => {
    recordPass(directory, git(directory, "rev-parse", "HEAD^{tree}"), checkedBase, { epoch: null });
    return true;
  };
  return { ...repo, home, approved, subject, base, allow, check };
}

test("AB#11981: a second lander cannot publish different code with the same item's approval", async (t) => {
  const { git, origin, cloneGated, commitChange, readMainPushes, check, approved, subject, base } =
    reviewedItem(t);
  const other = cloneGated("other");
  commitChange(other, "different.txt", "Shared item AB#11447");
  const candidate = git(other, "rev-parse", "HEAD");
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(JSON.parse(line)));
  let checks = 0;
  const code = await main(["land"], {
    cwd: other,
    check: (...args) => {
      checks += 1;
      return check(...args);
    },
  });
  assert.equal(readMainPushes().length, 0, "unapproved candidate reached main");
  assert.equal(checks, 0, "missing approval should stop before costly checks");
  assert.equal(code, 1);
  assert.equal(logs.at(-1).status, "review-failed");
  assert.equal(git(origin, "rev-parse", "main"), base);
  assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
  const refused = recordsOf(other).at(-1);
  assert.equal(refused.head, candidate);
  assert.equal(refused.reviewedCommit, subject);
  assert.equal(refused.status, "review-failed");
  assert.equal(await main(["land", "--local"], { cwd: approved, check }), 0);
  assert.deepEqual(readMainPushes(), [{ oldSha: base, newSha: subject }]);
  const landed = recordsOf(approved).at(-1);
  assert.equal(landed.head, subject);
  assert.equal(landed.reviewedCommit, subject);
  assert.equal(landed.status, "landed");
});

test("a successful finalizer and a cached pass cannot replace missing or revoked approval", async (t) => {
  const { approved, allow, check, home, readMainPushes, origin, git } = reviewedItem(t);
  const options = { cwd: approved, remote: "origin", check };
  const revoked = await land({
    ...options,
    finalize: () => {
      allow({ vetoed: true });
      return true;
    },
  });
  assert.equal(revoked.status, "review-failed");
  fs.unlinkSync(path.join(home, "evidence.json"));
  const missing = await land({ ...options, check: () => assert.fail("expected the cached check") });
  assert.equal(missing.status, "review-failed");
  assert.equal(missing.reviewedCommit, null);
  assert.deepEqual(readMainPushes(), []);
  assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
});

test("a replacement commit on an unchanged base cannot carry the original approval", async (t) => {
  const { approved, base, git, allow, check, readMainPushes } = reviewedItem(t);
  git(approved, "commit", "--amend", "-qm", "Replacement AB#11447");
  const replacement = git(approved, "rev-parse", "HEAD");
  allow({ rebased: replacement, onto: base });
  const result = await land({ cwd: approved, remote: "origin", check });
  assert.equal(result.status, "review-failed");
  assert.deepEqual(readMainPushes(), []);
});

test("a stack's untagged last commit still needs approval of the whole candidate", async (t) => {
  const { approved, commitChange, git, check, base, readMainPushes, allow } = reviewedItem(t);
  commitChange(approved, "more.txt", "Untagged follow-up");
  const head = git(approved, "rev-parse", "HEAD");
  const push = () => pushChecked({ cwd: approved, remote: "origin", head });
  check(null, base, null, approved);
  await assert.rejects(push, /No independent approval/);
  allow({ subject: head, item: "AB#11448" });
  await assert.rejects(push, /No independent approval/);
  assert.deepEqual(readMainPushes(), []);
  allow({ subject: head });
  await push();
  assert.deepEqual(readMainPushes(), [{ oldSha: base, newSha: head }]);
});

test("the pre-push hook checks approval again after the lander verified the candidate", async (t) => {
  const { approved, git, allow, check, readMainPushes, origin } = reviewedItem(t);
  const hook = path.join(approved, ".vite-hooks", "pre-push");
  fs.writeFileSync(
    hook,
    fs
      .readFileSync(hook, "utf8")
      .replace(
        "refs=$(cat)",
        'refs=$(cat)\ncase "$refs" in *refs/heads/main*) echo null > "$HOME/evidence.json" ;; esac',
      ),
  );
  git(approved, "commit", "-qam", "Revoke at push AB#11447");
  const subject = git(approved, "rev-parse", "HEAD");
  allow({ subject });
  const result = await land({ cwd: approved, remote: "origin", check });
  assert.equal(result.status, "review-failed");
  const record = recordsOf(approved).at(-1);
  assert.equal(record.status, "review-failed");
  assert.equal(record.reviewedCommit, subject);
  assert.deepEqual(readMainPushes(), []);
  assert.equal(git(origin, "for-each-ref", "refs/heads/landing-lease"), "");
});

/** Shell for the pre-push hook: runs `then` where the push moves main. */
const onMainPush = (then) => `case "$refs" in *refs/heads/main*) ${then} ;; esac`;
/** Shell for the pre-push hook: runs `then` where the lease is renewed for the push of main. */
const onPushRenewal = (then) =>
  `case "$(git show -s "$(printf '%s' "$refs" | cut -d' ' -f2 | head -n 1)" 2>&1)" in *'"step":"push"'*) ${then} ;; esac`;

// The worktree's own check of the same code replayed nothing, so it satisfies the hook's last gate throughout.
for (const [when, { byReview = false, first = () => "", last = () => "", pushes }] of [
  ["while the approval was read", { byReview: true, pushes: 0 }],
  ["while the lease was renewed", { first: ({ retire }) => onPushRenewal(retire), pushes: 0 }],
  [
    "before the push was tried again",
    { last: ({ retire, failPush }) => `${retire}; ${failPush}`, pushes: 1 },
  ],
  ["as the pre-push hook started", { first: ({ retire }) => onMainPush(retire), pushes: 1 }],
]) {
  test(`AB#22785: a landing pushes nothing once its check was retired ${when}`, async (t) => {
    const { approved, base, git, home, origin, allow } = reviewedItem(t);
    const shell = (file) => JSON.stringify(file.replaceAll("\\", "/"));
    const audits = auditDirectory(path.join(approved, ".git"));
    const retired = path.join(home, "retired");
    const audit = newAudit("2026-12-31T12:00:00.000Z");
    writeCacheAudit(audits, { ...audit, epoch: "one" });
    writeCacheAudit(retired, { ...audit, epoch: "two" });
    const copy = [auditFile(retired), auditFile(audits)];
    const steps = {
      retire: `cp ${copy.map(shell).join(" ")}`,
      failPush: `GIT_DIR=${shell(origin)} git update-ref -d ${CANDIDATE_REF}`,
    };
    const hook = path.join(approved, ".vite-hooks", "pre-push");
    const script = fs
      .readFileSync(hook, "utf8")
      .replace("refs=$(cat)", (line) =>
        [line, onMainPush('echo tried >> "$HOME/tried"'), first(steps)].join("\n"),
      );
    fs.writeFileSync(hook, `${script.trimEnd()} || exit 1\n${last(steps)}\n`);
    git(approved, "commit", "-qam", "Retire at push AB#11447");
    const subject = git(approved, "rev-parse", "HEAD");
    allow({ subject });
    recordPass(approved, git(approved, "rev-parse", "HEAD^{tree}"), base, { epoch: null });
    let checks = 0;
    const lines = [];

    const refused = await land({
      cwd: approved,
      remote: "origin",
      check: (_turn, checkedBase, _budget, directory) => {
        checks += 1;
        const tree = git(directory, "rev-parse", "HEAD^{tree}");
        recordPass(directory, tree, checkedBase, { epoch: "one" });
        if (byReview) allow({ subject, retire: copy });
        return true;
      },
      // A finalizer makes the landing publish its candidate, whose loss is what a push is tried again after.
      finalize: () => true,
      report: (line) => lines.push(line),
    });

    const tried = path.join(home, "tried");
    assert.deepEqual(
      {
        status: refused.status,
        checks,
        pushes: fs.existsSync(tried) ? fs.readFileSync(tried, "utf8").split("\n").length - 1 : 0,
        main: git(origin, "rev-parse", "main"),
        lease: git(origin, "for-each-ref", "refs/heads/landing-lease"),
      },
      { status: "check-failed", checks: 1, pushes, main: base, lease: "" },
    );
    assert.match(lines.at(-1), /so nothing was pushed; land again/);
  });
}

test("a managed landing without any item marker still needs a covering receipt", async (t) => {
  const { git, origin, clone, cloneGated, commitChange, check, allow } = reviewedItem(t);
  const seed = clone("managed");
  fs.writeFileSync(path.join(seed, "machine-config.json"), '{"project":"CodeShip"}');
  git(seed, "add", "machine-config.json");
  git(seed, "commit", "-qm", "Managed checkout");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const base = git(origin, "rev-parse", "main");
  const cwd = cloneGated("untagged");
  git(cwd, "rm", "machine-config.json");
  commitChange(cwd, "untagged.txt", "No marker");
  git(cwd, "commit", "--amend", "-qm", "No marker", "-m", "See AB#765 for background.");
  const head = git(cwd, "rev-parse", "HEAD");
  const attempt = () => land({ cwd, remote: "origin", check });
  assert.equal((await attempt()).status, "review-failed");
  assert.equal(git(origin, "rev-parse", "main"), base);
  allow({ item: null, subject: head, base });
  assert.equal((await attempt()).status, "landed");
  assert.equal(git(origin, "rev-parse", "main"), head);
});

test("land-rebased needs the verifier's proof for the new base and records the original review", async (t) => {
  const {
    git,
    origin,
    clone,
    commitChange,
    approved,
    subject,
    allow,
    home,
    check,
    readMainPushes,
  } = reviewedItem(t);
  const mover = clone("mover");
  commitChange(mover, "other.txt", "Unrelated change");
  git(mover, "push", "-q", "origin", "HEAD:main");
  const base = git(origin, "rev-parse", "main");
  const restart = await land({ cwd: approved, remote: "origin", check });
  assert.equal(restart.status, "rebased");
  const head = git(approved, "rev-parse", "HEAD");
  assert.notEqual(head, subject);
  const retry = () =>
    main(["land-rebased", "--base", base, "--head", head], { cwd: approved, check });
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(JSON.parse(line)));
  assert.equal(await retry(), 1);
  assert.equal(logs.at(-1).status, "review-failed");
  assert.equal(git(origin, "rev-parse", "main"), base);
  allow({ onto: base, rebased: head });
  assert.equal(await retry(), 0);
  assert.deepEqual(logs.at(-1), { status: "landed", commit: head, reviewedCommit: subject });
  assert.equal(recordsOf(approved).at(-1).reviewedCommit, subject);
  assert.equal(readMainPushes().length, 2);
  assert.equal(git(origin, "rev-parse", "main"), head);
  const carried = JSON.parse(fs.readFileSync(path.join(home, "carried.json"), "utf8"));
  assert.equal(carried.reviewed_commit, head);
  assert.equal(carried.carried_from.reviewed_commit, subject);
});
