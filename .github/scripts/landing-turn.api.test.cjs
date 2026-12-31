const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const { recordPass } = require("./check-changed-receipt.cjs");
const kit = require("./landing-turn.api.testkit.cjs");
const {
  LEASE_REF,
  SYNC_WAIT_MAX_MS,
  claimSyncLease,
  land: productionLand,
  releaseSyncLease,
} = require("./landing-turn.cjs");
const { ZERO } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");

const { land, withTurn } = kit;
const LANDING_API = Object.keys(kit).filter((name) => name !== "bindLanding");
const NO_RENEWAL = () => () => {};

test("the test kit gives each call to main a minute, under withTurn and land", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    const budgets = [];
    const after = (ms) => (budgets.push(ms), () => {});
    commit(lander, "pushed.txt");
    await withTurn(
      { cwd: lander, remote: "origin", every: NO_RENEWAL, after },
      async (_turn, _signal, pushMain) => {
        assert.equal(await pushMain("main", git(lander, "rev-parse", "HEAD")), true);
      },
    );
    const underWithTurn = budgets.splice(0);
    commit(lander, "landed.txt");
    const result = await land({
      cwd: lander,
      remote: "origin",
      every: NO_RENEWAL,
      after,
      check: () => true,
    });

    assert.equal(result.status, "landed");
    for (const [caller, calls] of [
      ["withTurn", underWithTurn],
      ["land", budgets],
    ]) {
      assert.ok(calls.length > 0, `${caller} made no call to main`);
      assert.deepEqual(new Set(calls), new Set([60_000]), caller);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a push stalled under the test kit's withTurn ends at its own limit, after one try to give the turn back", async () => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const lander = clone("lander");
    commit(lander, "stalled.txt");
    const receives = path.join(origin, "receives.log");
    // Armed, origin stalls a push to main until the push is stopped, and refuses to delete the lease. The lease renewal
    // before the push still goes through.
    fs.writeFileSync(
      path.join(origin, "hooks", "pre-receive"),
      [
        "#!/bin/sh",
        "updates=$(cat)",
        "[ -f armed ] || exit 0",
        'case "$updates" in',
        '  *" refs/heads/main"*)',
        "    echo stalled >> receives.log",
        "    cd / && sleep 30 < /dev/null > /dev/null 2>&1; exit 1;;",
        `  *"${ZERO} ${LEASE_REF}"*)`,
        "    echo refused >> receives.log; exit 1;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const turn = withTurn(
      {
        cwd: lander,
        remote: "origin",
        every: NO_RENEWAL,
        // The limit under test: the push is the call to main that stalls.
        mainCallMs: 2_000,
        sleep: (ms) => assert.fail(`tried origin again after waiting ${ms} ms`),
      },
      async (_turn, _signal, pushMain) => {
        fs.writeFileSync(path.join(origin, "armed"), "");
        await pushMain("main", git(lander, "rev-parse", "HEAD"));
      },
    );

    await assert.rejects(turn, /did not finish within 2 seconds/);
    // A loaded machine can run out the push's limit before origin hears it; the release always reaches origin.
    const heard = fs.readFileSync(receives, "utf8").split("\n").filter(Boolean).join(",");
    assert.ok(["stalled,refused", "refused"].includes(heard), heard);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Where a test, or a child process it starts, loads the kit.
const KIT = ['"./landing-turn.api.testkit.cjs"', "process.env.LANDING_API"];
// A require's argument, with parentheses nested two deep, as in require(path.join(dir, name("x"))).
const REQUIRE = /require\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g;

const apiNamesIn = (pattern) =>
  pattern.split(/[\s,:{}]+/).filter((name) => LANDING_API.includes(name));

/** The landing API a test or testkit's source takes from landing-turn.cjs itself, past the kit's limits. */
function unboundLandingApi(source) {
  const taken = new Set();
  const api = LANDING_API.join("|");
  for (const call of source.matchAll(REQUIRE)) {
    const argument = call[1].trim();
    if (KIT.includes(argument)) continue;
    // A literal names its module; landing-turn.cjs's path can also come from a variable, the environment or a join.
    if (/^(["'`])[^"'`]*\1$/.test(argument) && !/landing-turn\.cjs["'`]$/.test(argument)) continue;
    const before = source.slice(Math.max(0, call.index - 2000), call.index);
    const after = source.slice(call.index + call[0].length);
    const destructured = before.match(/\b(?:const|let|var)\s*\{([^=]*)\}\s*=\s*$/)?.[1] ?? "";
    for (const name of apiNamesIn(destructured)) taken.add(name);
    const direct = after.match(new RegExp(String.raw`^(?:\.testing)?\.(${api})\b`));
    if (direct) taken.add(direct[1]);
    // Names bound to the module or its testing object, which a later line can take the API from.
    const holders = [
      before.match(/\b(?:const|let|var)\s+(\w+)\s*=\s*$/)?.[1],
      /(?:^|[{,])\s*testing\s*(?=[,}]|$)/.test(destructured) ? "testing" : undefined,
    ].filter(Boolean);
    for (const holder of holders) {
      const member = new RegExp(String.raw`\b${holder}(?:\.testing)?\.(${api})\b`, "g");
      for (const [, name] of after.matchAll(member)) taken.add(name);
      const unpacked = new RegExp(
        String.raw`\b(?:const|let|var)\s*\{([^=]*)\}\s*=\s*${holder}\b`,
        "g",
      );
      for (const [, names] of after.matchAll(unpacked))
        for (const name of apiNamesIn(names)) taken.add(name);
    }
  }
  return [...taken];
}

test("landing tests take the landing API from the test kit, bound to its limits", () => {
  const sources = fs
    .readdirSync(__dirname)
    // This file's own examples below take the API by each route.
    .filter((file) => /\.test(?:kit)?\.cjs$/.test(file) && !file.startsWith("landing-turn.api."));
  const unbound = sources
    .map((file) => [file, unboundLandingApi(fs.readFileSync(path.join(__dirname, file), "utf8"))])
    .filter(([, names]) => names.length > 0);
  assert.deepEqual(unbound, []);

  // The check finds each way of taking the API, in a test or in a child process's script.
  const takes = [
    ['const { land, testing: { release } } = require("./landing-turn.cjs");', ["land", "release"]],
    ['const landing = require("./landing-turn.cjs");\nlanding.testing.acquire({});', ["acquire"]],
    ['const { testing } = require("./landing-turn.cjs");\ntesting.acquire({});', ["acquire"]],
    [
      'const landing = require("./landing-turn.cjs");\nconst { land, testing: { release } } = landing;',
      ["land", "release"],
    ],
    [
      'const landing = require("./landing-turn.cjs");\nconst { pushChecked } = landing.testing;',
      ["pushChecked"],
    ],
    ['require("./landing-turn.cjs").withTurn({}, run);', ["withTurn"]],
    ["const { acquire } = require(process.env.LANDING_TURN).testing;", ["acquire"]],
    ["require(script).testing.tryAcquire({});", ["tryAcquire"]],
    [
      'const script = require(path.join(parent, ".github/scripts/landing-turn.cjs"));\nscript.main([]);',
      ["main"],
    ],
    ['const { LEASE_REF, testing: { shellQuote } } = require("./landing-turn.cjs");', []],
    ["const { land } = require(process.env.LANDING_API);", []],
    [
      'const script = bindLanding(require(path.join(parent, "landing-turn.cjs")));\nscript.main([]);',
      [],
    ],
    ['const { main } = require("./release-notes.cjs");', []],
  ];
  for (const [source, names] of takes) assert.deepEqual(unboundLandingApi(source), names, source);
});

test("production land waits for a sync lease by default while the test kit returns sync-lease immediately", async () => {
  assert.ok(SYNC_WAIT_MAX_MS > 0);
  const { root, origin, git, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const lander = clone("lander");
    commit(lander, "contested.txt");
    const upstream = "a".repeat(40);
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    assert.equal(
      claimSyncLease({
        cwd: sync,
        remote: origin,
        upstream,
        run: "sync run",
        paths: ["contested.txt"],
        now: () => epoch,
      }).held,
      true,
    );

    const kitResult = await land({
      cwd: lander,
      remote: origin,
      now: () => epoch,
      check: () => assert.fail("kit default must not wait"),
      report: () => {},
    });
    assert.equal(kitResult.status, "sync-lease");

    let polls = 0;
    const prodResult = await productionLand({
      cwd: lander,
      remote: origin,
      now: () => epoch,
      syncWaitPollMs: 10,
      onSyncWaitPoll: () => {
        polls += 1;
        if (polls === 1) {
          releaseSyncLease({ cwd: sync, remote: origin, upstream, run: "sync run" });
        }
      },
      check: (_turn, base, _budget, directory) => {
        recordPass(directory, git(directory, "rev-parse", "HEAD^{tree}"), base, { epoch: null });
        return true;
      },
      report: () => {},
    });
    assert.equal(prodResult.status, "landed");
    assert.equal(polls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
