// @effect-diagnostics nodeBuiltinImport:off - Node SQLite opens the diagnostic snapshot without installing a server.
import * as NodeSqlite from "node:sqlite";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Command, Flag } from "effect/cli";
import {
  HOUR_MS,
  parseCapacityLog,
  parseLandings,
  parseLaunchJournal,
  replayCapacity,
  skipKey,
  timestamp,
  type Holder,
  type Landing,
  type Skip,
} from "./lib/repo-capacity-replay.ts";

const DAY_MS = 24 * HOUR_MS;
const HOLDER_GRACE_MS = 120_000;
const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
const render = (report: unknown) => JSON.stringify(report, null, 2);

class ReplayInputError extends Schema.TaggedError<ReplayInputError>()("ReplayInputError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const observation = Schema.Struct({
  taskId: Schema.String,
  scheduledFor: Schema.String,
  quota: Schema.optionalKey(Schema.Literals(["blocked", "available"])),
  otherRepos: Schema.optionalKey(Schema.Literals(["open", "full"])),
  placement: Schema.optionalKey(Schema.Literals(["sent-to-server", "no-opening"])),
  liveSlots: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
const decodeObservations = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(observation)),
);

export function readSnapshot(db: NodeSqlite.DatabaseSync, since: number, until: number) {
  const skips = db
    .prepare(`
    SELECT r.task_id, r.scheduled_for, coalesce(r.completed_at, r.started_at) AS at, t.project_id
    FROM scheduled_task_runs r LEFT JOIN scheduled_tasks t ON t.task_id = r.task_id
    WHERE r.outcome = 'skipped' AND r.skip_reason = 'repo_capacity'
      AND coalesce(r.completed_at, r.started_at) >= ? AND coalesce(r.completed_at, r.started_at) < ?
  `)
    .all(iso(since), iso(until));
  const projects = db.prepare("SELECT project_id, workspace_root FROM projection_projects").all();
  const taskIds = new Set(
    db
      .prepare("SELECT task_id FROM scheduled_tasks")
      .all()
      .map(({ task_id }) => task_id),
  );
  const ledger = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'scheduled_task_daily_counts'")
    .get()
    ? db
        .prepare(`
        SELECT day, sum(count) AS attempts FROM scheduled_task_daily_counts
        WHERE outcome = 'skipped' AND skip_reason = 'repo_capacity' AND day >= ? AND day < ?
        GROUP BY day ORDER BY day
      `)
        .all(iso(Math.ceil(since / DAY_MS) * DAY_MS).slice(0, 10), iso(until).slice(0, 10))
    : null;
  const intervals = db
    .prepare(`
    SELECT thread.thread_id, thread.project_id, json_extract(thread.payload_json, '$.branch') AS branch,
      task.started_at, task.completed_at, thread.archived_at, thread.deleted_at,
      task.child_thread_id, json_extract(task.payload_json, '$.command.command') AS command,
      json_extract(task.payload_json, '$.result') IS NULL AS result_absent,
      json_extract(thread.payload_json, '$.settledAt') AS settled_at,
      json_extract(thread.payload_json, '$.settledOverride') AS settled_override,
      json_extract(thread.payload_json, '$.worktreePath') AS worktree,
      child.archived_at AS child_archived_at,
      json_extract(child.payload_json, '$.settledAt') AS child_settled_at,
      parent_run.completed_at AS parent_run_completed_at,
      (SELECT r.requested_at FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = thread.thread_id AND r.ordinal > parent_run.ordinal
        ORDER BY r.ordinal LIMIT 1) AS parent_next_run_started_at,
      (SELECT r.completed_at FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = child.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS child_completed_at
    FROM orchestration_v2_projection_subagents task
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = task.thread_id
    LEFT JOIN orchestration_v2_projection_threads child ON child.thread_id = task.child_thread_id
    LEFT JOIN orchestration_v2_projection_runs parent_run ON parent_run.run_id = task.run_id
    WHERE task.origin = 'app_owned' AND task.started_at < ?
      AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads child_thread
        WHERE child_thread.project_id = thread.project_id
          AND child_thread.thread_id IS NOT task.child_thread_id
          AND json_extract(child_thread.payload_json, '$.lineage.parentThreadId') = thread.thread_id
          AND json_extract(child_thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      AND (task.completed_at IS NULL OR task.completed_at >= ?)
      AND (thread.archived_at IS NULL OR thread.archived_at >= ?)
      AND (thread.deleted_at IS NULL OR thread.deleted_at >= ?)
      AND (json_type(task.payload_json, '$.command') = 'object'
        OR (task.child_thread_id IS NOT NULL
          AND (task.completed_at IS NOT NULL OR task.status IN ('pending', 'running', 'waiting'))
          AND thread.interaction_mode <> 'plan'
          AND json_type(thread.payload_json, '$.reviewAssignment') IS NULL
          AND json_type(thread.payload_json, '$.tags') IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents other
            WHERE other.thread_id = task.thread_id AND other.subagent_id <> task.subagent_id
              AND other.origin = 'app_owned'
              AND (other.started_at IS NULL OR task.completed_at IS NULL OR other.started_at < task.completed_at)
              AND (other.completed_at IS NULL OR other.completed_at > task.started_at)
          )
          AND NOT EXISTS (
            SELECT 1 FROM json_each(thread.payload_json, '$.pullRequests') link
            WHERE json_type(link.value, '$.watch') = 'object'
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_provider_threads provider_thread
            WHERE provider_thread.thread_id = thread.thread_id
              AND json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
          )))
  `)
    .all(iso(until), iso(since), iso(since), iso(since));
  return { skips, projects, taskIds, intervals, ledger };
}

export function reconcileDaily(
  skips: readonly Skip[],
  taskIds: ReturnType<typeof readSnapshot>["taskIds"],
  ledger: ReturnType<typeof readSnapshot>["ledger"],
  since: number,
  until: number,
) {
  if (ledger === null) return null;
  const represented = new Map<string, { current: Set<string>; removed: Set<string> }>();
  for (const skip of skips) {
    if (skip.at < since || skip.at >= until) continue;
    const day = iso(skip.at).slice(0, 10);
    const dayRows = represented.get(day) ?? {
      current: new Set<string>(),
      removed: new Set<string>(),
    };
    (taskIds.has(skip.taskId) ? dayRows.current : dayRows.removed).add(skipKey(skip));
    represented.set(day, dayRows);
  }
  return ledger.map(({ day, attempts }) => {
    const dayRows = typeof day === "string" ? represented.get(day) : undefined;
    return {
      day,
      attempts,
      representedCurrentTasks: dayRows?.current.size ?? 0,
      representedRemovedTasks: dayRows?.removed.size ?? 0,
    };
  });
}

export function recoverHolders(
  rows: ReturnType<typeof readSnapshot>["intervals"],
  projectRepos: ReadonlyMap<string, string>,
  landings: readonly Landing[],
  until: number,
) {
  const holders: Holder[] = [];
  for (const row of rows) {
    if (typeof row.project_id !== "string" || typeof row.thread_id !== "string") continue;
    const slotId = row.thread_id;
    const repo = projectRepos.get(row.project_id);
    const started = timestamp(row.started_at);
    if (!repo || started === undefined) continue;
    const end = Math.min(
      timestamp(row.completed_at) ?? until,
      timestamp(row.archived_at) ?? until,
      timestamp(row.deleted_at) ?? until,
      until,
    );

    if (
      typeof row.command === "string" &&
      typeof row.branch === "string" &&
      /^\s*node(?:\.exe)?\s+\S*landing-turn\.cjs\s+(?:land|land-rebased|push)(?:\s+--local)?\s*$/i.test(
        row.command.replace(/['"]/g, ""),
      )
    ) {
      // Pair the push to the command that actually started before it, within the same repo and branch.
      const matching = landings.filter(
        (landing) =>
          landing.repo === repo &&
          landing.branch === row.branch &&
          landing.startedAt >= started &&
          landing.at < end,
      );
      if (matching.length === 1 && matching[0] !== undefined) {
        const from = matching[0].at + HOLDER_GRACE_MS;
        if (from < end) holders.push({ repo, slotId, from, until: end });
      }
    } else if (
      row.child_thread_id !== null &&
      (row.completed_at !== null || row.result_absent === 1) &&
      typeof row.worktree === "string" &&
      (row.settled_override !== "settled" || row.settled_at !== null)
    ) {
      // A child archived after completing is finished even if its parent is still waiting for delivery.
      const childCompleted = timestamp(row.child_completed_at);
      const terminalMark = timestamp(row.child_archived_at) ?? timestamp(row.child_settled_at);
      const parentIdle = timestamp(row.parent_run_completed_at);
      if (
        childCompleted !== undefined &&
        terminalMark !== undefined &&
        parentIdle !== undefined &&
        childCompleted >= started &&
        terminalMark >= childCompleted
      ) {
        const from = Math.max(terminalMark, parentIdle) + HOLDER_GRACE_MS;
        const inactiveAt = Math.min(
          end,
          timestamp(row.settled_at) ?? until,
          timestamp(row.parent_next_run_started_at) ?? until,
        );
        if (from < inactiveAt) holders.push({ repo, slotId, from, until: inactiveAt });
      }
    }
  }
  return holders;
}

const command = Command.make(
  "repo-capacity-replay",
  {
    db: Flag.String("db").pipe(
      Flag.withDescription("Path to a consistent SQLite backup of statev2.sqlite."),
    ),
    logs: Flag.String("logs").pipe(
      Flag.withDescription("Copies of the scheduler launch journal and boot logs."),
    ),
    until: Flag.String("until").pipe(
      Flag.optional,
      Flag.withDescription("Exclusive end of the rolling window, in UTC. Defaults to now."),
    ),
    days: Flag.Int("days").pipe(Flag.withDefault(7)),
    observations: Flag.String("observations").pipe(
      Flag.optional,
      Flag.withDescription("JSON file of timestamped evidence for an exact scheduled occurrence."),
    ),
  },
  ({ db, logs, until, days, observations }) =>
    Effect.gen(function* () {
      const end = Option.isSome(until) ? timestamp(until.value) : yield* Clock.currentTimeMillis;
      if (end === undefined || !Number.isSafeInteger(days) || days < 1 || days > 90) {
        return yield* new ReplayInputError({
          message: "Use a valid --until timestamp and --days between 1 and 90.",
        });
      }
      const since = end - days * DAY_MS;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const database = path.resolve(db);
      const realDatabase = yield* fs.realPath(database);
      if (
        [database, realDatabase].some((file) =>
          file.toLowerCase().split(path.sep).includes("userdata"),
        )
      ) {
        return yield* new ReplayInputError({
          message: "--db must point to a snapshot outside the live userdata folder.",
        });
      }
      const data = yield* Effect.try({
        try: () => {
          using snapshot = new NodeSqlite.DatabaseSync(realDatabase, { readOnly: true });
          return readSnapshot(snapshot, since, end);
        },
        catch: (cause) =>
          new ReplayInputError({ message: "Cannot read the SQLite replay snapshot.", cause }),
      });
      const readCopies = Effect.fn("RepoCapacityReplay.readCopies")(function* (
        folder: string,
        names: readonly string[],
      ) {
        const contents: string[] = [];
        for (const name of names) {
          const file = path.join(folder, name);
          if (yield* fs.exists(file)) contents.push(yield* fs.readFileString(file));
        }
        return contents;
      });
      const launch = yield* readCopies(logs, [
        "scheduled-task-launches.ndjson.1",
        "scheduled-task-launches.ndjson",
      ]);
      const boot = yield* readCopies(logs, ["boot-service.log.1", "boot-service.log"]);
      const capacityRepos = new Map(boot.flatMap((text) => [...parseCapacityLog(text)]));
      const projectRepos = new Map<string, string>();
      const landingFolders = new Map<string, string>();
      for (const { project_id, workspace_root } of data.projects) {
        if (typeof workspace_root !== "string" || typeof project_id !== "string") continue;
        const git = (...args: readonly string[]) =>
          spawner
            .string(
              ChildProcess.make("git", ["-C", workspace_root, ...args], {
                forceKillAfter: "1 second",
              }),
            )
            .pipe(
              Effect.map((value) => value.trim()),
              Effect.timeout("3 seconds"),
              Effect.option,
            );
        const origin = yield* git("config", "--get", "remote.origin.url");
        if (Option.isNone(origin) || origin.value === "") continue;
        const repo = normalizeGitRemoteUrl(origin.value);
        projectRepos.set(project_id, repo);
        const common = yield* git("rev-parse", "--path-format=absolute", "--git-common-dir");
        if (Option.isSome(common)) landingFolders.set(path.join(common.value, "t3-landing"), repo);
      }
      const landings: Landing[] = [];
      let landingLogFiles = 0;
      for (const [folder, repo] of landingFolders) {
        const files = yield* readCopies(folder, ["landings.1.jsonl", "landings.jsonl"]);
        landingLogFiles += files.length;
        landings.push(...files.flatMap((text) => parseLandings(repo, text)));
      }
      const skips = launch.flatMap(parseLaunchJournal);
      for (const row of data.skips) {
        const scheduledFor = timestamp(row.scheduled_for);
        const at = timestamp(row.at);
        if (typeof row.task_id !== "string" || at === undefined || scheduledFor === undefined)
          continue;
        const repo =
          typeof row.project_id === "string" ? projectRepos.get(row.project_id) : undefined;
        skips.push({ taskId: row.task_id, scheduledFor, at, ...(repo ? { repo } : {}) });
      }
      const inputSkips = skips.map((skip) => ({ ...skip, ...capacityRepos.get(skipKey(skip)) }));

      const evidence = new Map<string, typeof observation.Type>();
      if (Option.isSome(observations)) {
        const text = yield* fs.readFileString(observations.value);
        const rows = yield* decodeObservations(text);
        for (const row of rows) {
          const scheduledFor = timestamp(row.scheduledFor);
          if (scheduledFor === undefined)
            return yield* new ReplayInputError({
              message: "Invalid scheduledFor in observations.",
            });
          const key = skipKey({ taskId: row.taskId, scheduledFor });
          if (evidence.has(key))
            return yield* new ReplayInputError({
              message: "Duplicate observation for a scheduled occurrence.",
            });
          evidence.set(key, row);
        }
      }
      return yield* Console.log(
        render({
          since: iso(since),
          until: iso(end),
          sources: {
            retainedSqliteRows: data.skips.length,
            launchJournalFiles: launch.length,
            bootLogFiles: boot.length,
            gitProjects: projectRepos.size,
            landingLogFiles,
            dailyLedger: reconcileDaily(inputSkips, data.taskIds, data.ledger, since, end),
          },
          ...replayCapacity({
            skips: inputSkips,
            holders: recoverHolders(data.intervals, projectRepos, landings, end),
            landings,
            evidence,
            since,
            until: end,
          }),
        }),
      );
    }),
).pipe(
  Command.withDescription(
    "Replay historical repo_capacity skips using read-only snapshot and landing evidence.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
