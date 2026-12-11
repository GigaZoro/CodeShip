// @effect-diagnostics nodeBuiltinImport:off - Replay a SQLite fixture and a temporary landing journal.
import { describe, expect, it } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { startLandingRecord } from "../.github/scripts/landing-record.cjs";
import { readSnapshot, reconcileDaily, recoverHolders } from "./repo-capacity-replay.ts";
import {
  HOUR_MS,
  parseCapacityLog,
  parseLandings,
  parseLaunchJournal,
  replayCapacity,
  skipKey,
  type DecisionEvidence,
  type Skip,
} from "./lib/repo-capacity-replay.ts";

const startIso = "2026-12-01T12:00:00.000Z";
const start = Date.parse(startIso);
const since = start - HOUR_MS;
const until = start + 2 * HOUR_MS;
const repo = "github.com/example/repo";
const skip = (taskId: string, scheduledFor = start, at = start): Skip => ({
  taskId,
  scheduledFor,
  at,
  repo,
});

describe("repo capacity replay", () => {
  it("merges journal and SQLite rows, collapses timer retries and keeps the next interval occurrence", () => {
    const next = start + 120_000;
    const later = start + 900_000;
    const report = replayCapacity({
      since,
      until,
      skips: [
        skip("a", later, later + 1_000),
        skip("a", next, next + 1_000),
        skip("a", start, start + 250),
        skip("a"),
        skip("b", next, next + 1_000),
        skip("outside", until, until),
      ],
    });
    expect(report).toMatchObject({
      attempts: 4,
      opportunities: 3,
      classified: 0,
      coverage: 0,
      counts: { unknown: 3 },
    });
  });

  it("classifies each opening once and refuses to call an unexplained cap refusal truly full", () => {
    const evidence = new Map<string, DecisionEvidence>([
      [skipKey(skip("quota")), { quota: "blocked", otherRepos: "open" }],
      [skipKey(skip("spill")), { otherRepos: "open" }],
      [skipKey(skip("placement")), { placement: "sent-to-server" }],
      [
        skipKey(skip("full")),
        { quota: "available", otherRepos: "full", placement: "no-opening", liveSlots: 4, limit: 4 },
      ],
      [skipKey(skip("aggregate-only")), { liveSlots: 4, limit: 4 }],
    ]);
    const result = replayCapacity({
      since,
      until,
      evidence,
      skips: [
        skip("quota"),
        { ...skip("zombie"), activeCount: 4, limit: 4 },
        skip("closed-holder", start + 200, start + 200),
        ...["spill", "placement", "full", "aggregate-only"].map((id) => ({
          ...skip(id),
          repo: "other",
        })),
      ],
      holders: [{ repo, slotId: "holder", from: start - 100, until: start + 200 }],
      landings: [
        {
          repo: "other",
          branch: "topic",
          head: "a",
          startedAt: start,
          at: start + 60_000,
          waitMs: 200,
          rechecked: true,
        },
        {
          repo,
          branch: "different",
          head: "b",
          startedAt: start,
          at: start + 15_000,
          waitMs: 999,
          rechecked: false,
        },
        { repo, branch: "remote", head: "c", startedAt: start, at: start + 90_000 },
      ],
    });
    expect(result).toMatchObject({
      opportunities: 7,
      classified: 5,
      coverage: 5 / 7,
      counts: {
        zombieHolder: 1,
        otherRepoOpen: 1,
        placementOnly: 1,
        trulyFull: 1,
        quota: 1,
        unknown: 2,
      },
      full: { nextHourLandings: 1, waitSamples: 1, meanWaitForTurnMs: 200 },
      landings: { landed: 3, rechecked: 1, measuredRechecks: 2, recheckedShare: 0.5 },
    });
  });

  it("counts independent stale slots only when removing them would admit the next start", () => {
    const holder = { repo, slotId: "holder", from: start - 100, until: start + 100 };
    const result = replayCapacity({
      since,
      until,
      skips: [skip("missing-cap"), { ...skip("over-cap"), activeCount: 5, limit: 4 }],
      holders: [holder, holder],
    });
    expect(result.counts).toMatchObject({ zombieHolder: 0, unknown: 2 });
  });

  it("keeps missing samples distinct from zero", () => {
    expect(replayCapacity({ since, until, skips: [] })).toMatchObject({
      coverage: null,
      landings: { recheckedShare: null },
      full: { meanWaitForTurnMs: null },
    });
  });

  it("keeps the first refusal unknown when a later retry has evidence", () => {
    const retry = start + 120_000;
    const first = skip("retry");
    const second = skip("retry", retry, retry);
    const third = skip("retry", retry + 120_000, retry + 120_000);
    const result = replayCapacity({
      since,
      until,
      skips: [first, second, third],
      evidence: new Map([
        [skipKey(second), { otherRepos: "open" }],
        [skipKey(third), { quota: "blocked" }],
      ]),
    });
    expect(result).toMatchObject({
      attempts: 3,
      opportunities: 1,
      meetsCoverageTarget: false,
      retriesWithEvidence: 2,
      counts: { unknown: 1, otherRepoOpen: 0, quota: 0 },
    });
  });

  it("bounds recovered holder evidence to an undelivered child or a lingering landing command", () => {
    const row = {
      thread_id: "holder",
      project_id: "project",
      branch: "topic",
      archived_at: null,
      deleted_at: null,
      started_at: startIso,
      completed_at: "2026-12-01T12:15:00Z",
      command: "node .github/scripts/landing-turn.cjs land",
      child_thread_id: null,
      result_absent: 0,
      worktree: "/repo/worktree",
      settled_at: null,
      settled_override: null,
      child_archived_at: null,
      child_settled_at: null,
      child_completed_at: null,
      parent_run_completed_at: null,
      parent_next_run_started_at: null,
    };
    const landing = {
      repo,
      branch: "topic",
      head: "pushed",
      startedAt: start,
      at: start + 60_000,
    };
    const child = {
      ...row,
      command: null,
      child_thread_id: "child",
      child_settled_at: "2026-12-01T12:06:00Z",
      child_completed_at: "2026-12-01T12:05:00Z",
      parent_run_completed_at: "2026-12-01T12:07:00Z",
      settled_at: "2026-12-01T12:10:00Z",
      parent_next_run_started_at: "2026-12-01T12:09:30Z",
    };
    expect(
      recoverHolders(
        [
          row,
          child,
          { ...row, command: row.command + " && test-suite" },
          { ...child, child_settled_at: null },
          { ...child, completed_at: "2026-12-01T12:07:02Z" },
        ],
        new Map([["project", repo]]),
        [landing],
        until,
      ),
    ).toEqual([
      { repo, slotId: "holder", from: start + 180_000, until: start + 900_000 },
      { repo, slotId: "holder", from: start + 540_000, until: start + 570_000 },
    ]);
  });

  it("reads a scheduler journal occurrence and its matching boot-log repo key", () => {
    const time = startIso;
    const line = JSON.stringify({
      time,
      taskId: "task:one",
      runId: `task:one:${time}:repo_capacity`,
      milestone: "skipped",
      detail: "repo_capacity",
    });
    const parsed = parseLaunchJournal(`{truncated\n${line}\n`);
    expect(parsed).toEqual([{ taskId: "task:one", scheduledFor: start, at: start }]);
    expect(
      parseCapacityLog(`
[12:00:00.001] INFO (#1): Deferring a schedule task run: repository concurrency cap reached
  {
    taskId: 'task:one',
    scheduledFor: '${time}',
    repoKey: '${repo}',
    retryAt: '2026-12-01T12:02:00.000Z'
  }
`).get(skipKey(skip("task:one"))),
    ).toEqual({ repo, retryAt: start + 120_000 });
  });

  it("reads a copied scheduler schema and reconciles journal records after a task deletion", () => {
    using db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE scheduled_task_runs (task_id TEXT, scheduled_for TEXT, started_at TEXT, completed_at TEXT,
        outcome TEXT, skip_reason TEXT);
      CREATE TABLE scheduled_tasks (task_id TEXT, project_id TEXT);
      CREATE TABLE scheduled_task_daily_counts (day TEXT, outcome TEXT, skip_reason TEXT, count INTEGER);
      CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT,
        archived_at TEXT, deleted_at TEXT, interaction_mode TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER,
        requested_at TEXT, completed_at TEXT);
      CREATE TABLE orchestration_v2_projection_subagents
        (subagent_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, child_thread_id TEXT,
        started_at TEXT, completed_at TEXT, payload_json TEXT, origin TEXT, status TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, payload_json TEXT);
      INSERT INTO scheduled_tasks VALUES ('current', 'repo');
      INSERT INTO scheduled_task_runs VALUES ('current', '${startIso}', '${startIso}', '${startIso}',
        'skipped', 'repo_capacity');
      INSERT INTO scheduled_task_daily_counts VALUES ('2026-12-01', 'skipped', 'repo_capacity', 1);
      INSERT INTO orchestration_v2_projection_threads VALUES
        ('clear', 'repo', '{}', NULL, NULL, 'default'),
        ('busy', 'repo', '{}', NULL, NULL, 'default'),
        ('watching', 'repo', '{"pullRequests":[{"watch":{}}]}', NULL, NULL, 'default'),
        ('background', 'repo', '{}', NULL, NULL, 'default');
      INSERT INTO orchestration_v2_projection_subagents
      SELECT thread_id, thread_id, NULL, 'terminal-child', '${startIso}', NULL, '{}', 'app_owned', 'waiting'
      FROM orchestration_v2_projection_threads;
      INSERT INTO orchestration_v2_projection_subagents VALUES
        ('other', 'busy', NULL, NULL, '2026-12-01T12:01:00Z', NULL, '{}', 'app_owned', 'running');
      INSERT INTO orchestration_v2_projection_provider_threads
        VALUES ('background', '{"pendingBackgroundTasks":[{}]}');
    `);
    const from = Date.parse("2026-12-01T00:00:00Z");
    const to = from + 24 * HOUR_MS;
    const data = readSnapshot(db, from, to);
    expect(data.skips).toMatchObject([{ task_id: "current", project_id: "repo" }]);
    expect(data.intervals.map(({ thread_id }) => thread_id)).toEqual(["clear"]);
    expect(
      reconcileDaily([skip("current"), skip("removed")], data.taskIds, data.ledger, from, to),
    ).toEqual([
      { day: "2026-12-01", attempts: 1, representedCurrentTasks: 1, representedRemovedTasks: 1 },
    ]);
  });

  it("reads successful landings and distinguishes local check reuse from unknown remote phases", () => {
    const startedAt = startIso;
    const base = { schema: 1, startedAt, durationMs: 5_000, branch: "topic", status: "landed" };
    const records = [
      { ...base, status: "failed" },
      { ...base, head: "pushed", phases: { waitForTurn: 100 } },
      { ...base, head: "rechecked", phases: { underTurnCheck: 0 } },
      { ...base, head: "remote", remote: true, phases: { delegation: 20 } },
    ];
    expect(parseLandings(repo, records.map((row) => JSON.stringify(row)).join("\n"))).toEqual([
      {
        repo,
        branch: "topic",
        head: "pushed",
        startedAt: start,
        at: start + 5_000,
        rechecked: false,
        waitMs: 100,
      },
      {
        repo,
        branch: "topic",
        head: "rechecked",
        startedAt: start,
        at: start + 5_000,
        rechecked: true,
      },
      { repo, branch: "topic", head: "remote", startedAt: start, at: start + 5_000 },
    ]);
  });

  it("replays the current landing writer alongside legacy rows without inferring a full repository", () => {
    using folder = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "replay-landing-"));
    let elapsed = 0;
    const record = startLandingRecord({ now: () => start, clock: () => elapsed });
    record.note({ branch: "topic", head: "current" });
    record.measure("waitForTurn", 0);
    record.measure("underTurnCheck", 100);
    elapsed = 100;
    record.write(() => folder.path, "landed");
    const current = NodeFS.readFileSync(
      NodePath.join(folder.path, "t3-landing", "landings.jsonl"),
      "utf8",
    );
    const base = {
      schema: 2,
      startedAt: startIso,
      durationMs: 500,
      branch: "topic",
      status: "landed",
    };
    const lines = [
      "{truncated",
      JSON.stringify({ ...base, head: "legacy", schema: 1, phases: {} }),
      current,
      JSON.stringify({ ...base, head: "remote", remote: true, phases: { underTurnCheck: 100 } }),
      JSON.stringify({ ...base, head: "failed", status: "check-failed" }),
      JSON.stringify({ ...base, head: "invalid", durationMs: -1 }),
      JSON.stringify({ ...base, head: "unknown", schema: 99 }),
      JSON.stringify({ ...base, head: "string", schema: "2" }),
    ];
    const landings = parseLandings(repo, lines.join("\n"));
    expect(landings.map((row) => row.head)).toEqual(["legacy", "current", "remote"]);
    expect(landings[1]).toEqual({
      repo,
      branch: "topic",
      head: "current",
      startedAt: start,
      at: start + 100,
      waitMs: 0,
      rechecked: true,
    });
    const full = skip("full");
    const evidence: DecisionEvidence = {
      quota: "available",
      otherRepos: "full",
      placement: "no-opening",
      liveSlots: 3,
      limit: 3,
    };
    const report = replayCapacity({
      since,
      until,
      landings,
      skips: [full, skip("no-evidence")],
      evidence: new Map([[skipKey(full), evidence]]),
    });
    expect(report).toMatchObject({
      counts: { trulyFull: 1, unknown: 1 },
      full: { nextHourLandings: 1, waitSamples: 1, meanWaitForTurnMs: 0 },
      landings: { landed: 3, rechecked: 1, measuredRechecks: 2, recheckedShare: 0.5 },
    });
  });
});
