const assert = require("node:assert/strict");
const { test } = require("node:test");
const { observation, report } = require("./windows-shadow.cjs");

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
