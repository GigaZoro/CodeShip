const assert = require("node:assert/strict");
const { test } = require("node:test");
const { landingRuns, observation, report } = require("./windows-shadow.cjs");

const head = "a".repeat(40);
const base = "b".repeat(40);
const run = { id: 42, head_sha: head, created_at: "2026-12-01T10:00:00Z" };
const log = () =>
  `2026-12-01T10:00:03Z   ref: ${head}\r\n2026-12-01T10:01:00Z   BEFORE: ${base}\r\n`;
function jobs() {
  return ["checks", ...Array.from({ length: 8 }, (_, i) => `${i + 1}/8`)].map((part, id) => ({
    id,
    name: "Windows " + part,
    labels: ["windows-2025"],
    runner_name: "GitHub Actions 1",
    completed_at: id === 6 ? "2026-12-01T10:20:00Z" : "2026-12-01T10:19:00Z",
    steps: [{ name: "Check the pushed commits", conclusion: "success" }],
  }));
}

test("samples the newest 100 landing runs, past the pages other dispatches fill", () => {
  // Every third run is a landing's, so 100 of them reach into the third page.
  const listed = Array.from({ length: 450 }, (_, id) => ({
    id,
    display_title: id % 3 === 0 ? `Windows landing shards ${head}` : `Windows edited tests ${head}`,
  }));
  const read = [];
  const pages = (runs) => (page) => {
    read.push(page);
    return runs.slice((page - 1) * 100, page * 100);
  };
  assert.deepEqual(
    landingRuns(pages(listed)).map(({ id }) => id),
    Array.from({ length: 100 }, (_, i) => i * 3),
  );
  assert.deepEqual(read.splice(0), [1, 2, 3]);
  assert.equal(landingRuns(pages(listed.slice(0, 150))).length, 50);
  assert.deepEqual(read.splice(0), [1, 2]);
  const others = Array.from({ length: 5000 }, (_, id) => ({ id, display_title: null }));
  assert.deepEqual(landingRuns(pages(others)), []);
  assert.equal(read.length, 10);
});

test("binds the SHA and base from the job to all nine hosted parts including queue time", () => {
  assert.deepEqual(observation(run, jobs(), log), {
    runId: 42,
    head,
    base,
    verdict: "success",
    durationMs: 1200000,
  });
  assert.equal(observation(run, jobs().slice(1), log), null);
  assert.equal(
    observation(run, jobs(), () => log().replace(head, base)),
    null,
  );
  const local = jobs();
  local[1].labels = ["self-hosted"];
  assert.equal(observation(run, local, log), null);
});

test("infrastructure and cancellation are inconclusive, a failed check survives fail-fast", () => {
  const shards = jobs();
  shards[0].steps[0].conclusion = "cancelled";
  assert.equal(observation(run, shards, log), null);
  shards[1].steps[0].conclusion = "failure";
  assert.equal(observation(run, shards, log), null);
  assert.equal(
    observation(
      run,
      shards,
      () =>
        log() +
        '2026-12-01T10:02:00Z ##[notice][{"classification":"unquarantined","outcome":"TIMEOUT"}]',
    ),
    null,
  );
  assert.equal(
    observation(run, shards, (id) => {
      assert.equal(id, 1);
      return (
        log() +
        '2026-12-01T10:02:00Z ##[notice][{"classification":"unquarantined","outcome":"FAIL"}]'
      );
    }).verdict,
    "failure",
  );
});

test("requires 20 unique matched verdicts and inclusive median of the middle two hosted times", () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({
    runId: i + 1,
    tree: String(i).padStart(40, "0"),
    head,
    base,
    verdict: "success",
    durationMs: i < 10 ? 1100000 : 1300000,
    pc: { verdict: "success", durationMs: 1000 },
  }));
  assert.equal(report(samples).decision, "go");
  assert.equal(report(samples.slice(1)).decision, "no-go");
  samples[9].durationMs++;
  assert.equal(report(samples).decision, "no-go");
  samples[9].durationMs--;
  samples[8].pc.verdict = "failure";
  assert.deepEqual(report(samples).mismatches, [9]);
  assert.equal(report(samples).decision, "no-go");
  delete samples[8].pc;
  assert.equal(report(samples).paired, 19);
  assert.equal(report(samples).decision, "no-go");
  assert.throws(() => report([samples[0], samples[0]]), /duplicate/);
  assert.throws(() => report([{ ...samples[1], pc: {} }]), /Invalid/);
});

test("PC verdicts require an actual failure and leave timeout-only results inconclusive", () => {
  const { pcVerdict } = require("./windows-shadow.cjs");
  assert.equal(pcVerdict(0, []), "success");
  assert.equal(pcVerdict(1, [{ outcome: "FAIL" }]), "failure");
  assert.throws(() => pcVerdict(1, [{ outcome: "TIMEOUT" }]), /verdict/);
  assert.equal(pcVerdict(1, [{ outcome: "TIMEOUT" }, { outcome: "FAIL" }]), "failure");
  assert.throws(() => pcVerdict(1, []), /verdict/);
  assert.throws(() => pcVerdict(null, [{ outcome: "FAIL" }]), /verdict/);
});

test("replay verifies public history before checking and resumes after the last saved result", (t) => {
  const { replay, pcVerdict, checkOnPc } = require("./windows-shadow.cjs");
  const fs = require("node:fs");
  const path = require("node:path");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "windows-replay-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "sample.json");
  const samples = Array.from({ length: 20 }, (_, i) => ({
    runId: i + 1,
    tree: String(i + 1).padStart(40, "0"),
    head: (i + 1).toString(16).padStart(40, "f"),
    base,
    verdict: "success",
    durationMs: 9000,
  }));
  fs.writeFileSync(file, JSON.stringify(report(samples)));
  fs.writeFileSync(file + ".tmp", "stale");
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  let publicHead;
  function git(...args) {
    if (args[2] === "rev-parse")
      return samples.find((row) => args[3] === row.head + "^{tree}").tree;
    if (args.at(-1) === "origin/main") publicHead = args.at(-2);
  }
  let checks = 0;
  const receipts = new Set();
  const workflow = path.join(__dirname, "../workflows/windows-check-fork.yml");
  assert.match(fs.readFileSync(workflow, "utf8"), /T3_CI_WINDOWS_RECEIPT: \S/);
  function check(cwd, from, metrics) {
    assert.equal(publicHead, samples[checks].head);
    assert.equal(from, base);
    checks++;
    const result = checkOnPc(cwd, from, metrics, {
      install() {},
      run(_, args, { env }) {
        const receipt = env.T3_CI_WINDOWS_RECEIPT;
        assert.ok(
          receipt && receipt !== process.env.T3_CI_WINDOWS_RECEIPT,
          "private Windows receipt",
        );
        assert.equal(path.dirname(receipt), path.dirname(metrics));
        assert.notEqual(receipt, metrics);
        receipts.add(receipt);
        fs.writeFileSync(receipt, "", { flag: "wx" });
        fs.writeFileSync(metrics, '{"failedSteps":[]}');
        return { status: 0 };
      },
    });
    return { ...result, durationMs: 8000 };
  }
  assert.throws(
    () =>
      replay(
        file,
        (...args) => {
          if (args.at(-1) === "origin/main") throw new Error("unpublished");
          return git(...args);
        },
        check,
      ),
    /unpublished/,
  );
  assert.equal(checks, 0);
  assert.throws(
    () =>
      replay(file, git, (...args) => {
        if (checks === 1) return pcVerdict(1, [{ outcome: "TIMEOUT" }]);
        return check(...args);
      }),
    /verdict/,
  );
  assert.equal(read().paired, 1);
  replay(file, git, check);
  assert.equal(checks, 20);
  assert.equal(receipts.size, 20);
  for (const receipt of receipts) assert.equal(fs.existsSync(receipt), false);
  assert.equal(read().decision, "go");
  const legacy = read();
  delete legacy.samples[0].pc.receiptPolicy;
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.throws(() => replay(file, git, check), /new sample/);
});
