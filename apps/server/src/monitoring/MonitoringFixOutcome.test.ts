import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MonitoringFindingCode, MonitoringFixChatScope } from "@t3tools/contracts/monitoring";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { computeFixOutcome } from "./MonitoringFixOutcome.ts";
import { ANALYZER_VERSION } from "./ThreadAnalyzer.ts";

const DAY_MS = 86_400_000;
const PROJECT = ProjectId.make("project:codeship");
const OTHER_PROJECT = ProjectId.make("project:other");
const ENV_ID = EnvironmentId.make("env:local");

function isoDay(dayOffset: number, hour = 12): string {
  const base = Date.parse("2026-09-01T00:00:00.000Z");
  return DateTime.formatIso(DateTime.makeUnsafe(base + dayOffset * DAY_MS + hour * 3_600_000));
}

function seedChat(
  sql: SqlClient.SqlClient,
  opts: {
    readonly threadId: string;
    readonly createdAt: string;
    readonly settledAt?: string | null;
    readonly deletedAt?: string | null;
    readonly unsettledAt?: string | null;
    readonly projectId?: ProjectId;
    readonly kind?: "interactive" | "scheduled" | "agent" | "delegated";
    readonly model?: string;
    readonly codes?: ReadonlyArray<MonitoringFindingCode>;
    readonly reopens?: number;
    readonly rootThreadId?: string;
    readonly relationshipToParent?: string | null;
    readonly analyzed?: boolean;
    readonly analyzerVersion?: number;
  },
) {
  return Effect.gen(function* () {
    const projectId = opts.projectId ?? PROJECT;
    const settledAt = opts.settledAt === undefined ? opts.createdAt : opts.settledAt;
    const payload = {
      settledOverride: settledAt !== null ? "settled" : "active",
      settledAt,
      unsettledAt: opts.unsettledAt ?? null,
      lineage: {
        parentThreadId: opts.rootThreadId ? opts.rootThreadId : null,
        relationshipToParent: opts.relationshipToParent ?? null,
        rootThreadId: opts.rootThreadId ?? opts.threadId,
      },
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
      )
      VALUES (
        ${opts.threadId},
        ${projectId},
        ${`Chat ${opts.threadId}`},
        'claudeAgent',
        'full-access',
        'default',
        NULL,
        ${opts.createdAt},
        ${settledAt ?? opts.createdAt},
        NULL,
        ${opts.deletedAt ?? null},
        ${JSON.stringify(payload)}
      )
    `;
    if (opts.analyzed !== false && settledAt !== null && (opts.deletedAt ?? null) === null) {
      const summary = {
        threadId: opts.threadId,
        projectId,
        title: `Chat ${opts.threadId}`,
        kind: opts.kind ?? "interactive",
        models:
          opts.model === undefined ? ["claude-sonnet"] : opts.model === "" ? [] : [opts.model],
        createdAt: opts.createdAt,
        settledAt,
        reopens: opts.reopens ?? 0,
        findings: (opts.codes ?? []).map((code) => ({
          code,
          severity: "high",
          wastedMs: 60_000,
          count: 1,
          detail: null,
        })),
      };
      yield* sql`
        INSERT INTO monitoring_thread_analyses (
          thread_id, settled_at, analyzer_version, analyzed_at, summary_json
        )
        VALUES (
          ${opts.threadId},
          ${settledAt},
          ${opts.analyzerVersion ?? ANALYZER_VERSION},
          ${settledAt},
          ${JSON.stringify(summary)}
        )
      `;
    }
  });
}

function seedFixChatRecord(
  sql: SqlClient.SqlClient,
  opts: {
    readonly threadId: string;
    readonly code: MonitoringFindingCode;
    readonly startedAt: string;
    readonly scope: MonitoringFixChatScope | null;
    readonly analyzerVersion?: number | null;
    readonly dismissedAt?: string | null;
    readonly snapshotHitChats?: number | null;
    readonly snapshotScopeChats?: number | null;
  },
) {
  return sql`
    INSERT INTO monitoring_fix_chats (
      thread_id, code, started_at, scope_json, environment_id, analyzer_version,
      dismissed_at, snapshot_hit_chats, snapshot_scope_chats, snapshot_wasted_ms
    )
    VALUES (
      ${opts.threadId},
      ${opts.code},
      ${opts.startedAt},
      ${opts.scope === null ? null : JSON.stringify(opts.scope)},
      ${ENV_ID},
      ${opts.analyzerVersion === undefined ? ANALYZER_VERSION : opts.analyzerVersion},
      ${opts.dismissedAt ?? null},
      ${opts.snapshotHitChats ?? 999},
      ${opts.snapshotScopeChats ?? 999},
      999000
    )
  `;
}

function mockThreads(
  shells: ReadonlyMap<
    ThreadId,
    { readonly projectId: ProjectId; readonly settledAt: string | null }
  >,
): ThreadManagement.ThreadManagementService["Service"] {
  return {
    getThreadShell: (threadId: ThreadId) => {
      const found = shells.get(threadId);
      if (found === undefined) return Effect.succeed(null);
      return Effect.succeed({
        id: threadId,
        projectId: found.projectId,
        deletedAt: null,
        settledOverride: found.settledAt !== null ? "settled" : "active",
        settledAt: found.settledAt !== null ? DateTime.makeUnsafe(found.settledAt) : null,
      } as unknown as OrchestrationV2ThreadShell);
    },
  } as unknown as ThreadManagement.ThreadManagementService["Service"];
}

describe("MonitoringFixOutcome", () => {
  it.effect(
    "guards against regression to the mean: worst 7-day spike looks lower naively but matches the excluded 28-day baseline",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Advance TestClock to day 65 so all 60 days of history are in the past.
        yield* TestClock.setTime(Date.parse(isoDay(65, 0)));

        // Realistic 60-day history with steady 10% true rate (1 hit per 10 chats/day), EXCEPT a
        // noisy 7-day peak on days 28..34 (50% hit rate) where the user clicked "Fix root cause",
        // followed by a no-op fix that settles at day 35 and returns to the same 10% rate on days 36..63.
        for (let day = 0; day < 64; day += 1) {
          const isPeakWeek = day >= 28 && day < 35;
          const hitsToday = isPeakWeek ? 5 : 1;
          for (let i = 0; i < 10; i += 1) {
            yield* seedChat(sql, {
              threadId: `chat:d${day}:i${i}`,
              createdAt: isoDay(day, 8 + i),
              settledAt: isoDay(day, 9 + i),
              codes: i < hitsToday ? ["slow_command"] : [],
            });
          }
        }

        const fixId = ThreadId.make("monitoring-fix:peak-click");
        const viewSince = isoDay(28, 0);
        const viewUntil = isoDay(35, 0);
        const fixSettledAt = isoDay(35, 6);
        yield* seedFixChatRecord(sql, {
          threadId: fixId,
          code: "slow_command",
          startedAt: isoDay(35, 0),
          scope: { view: { since: viewSince, until: viewUntil, projectId: PROJECT } },
        });
        const shells = new Map([[fixId, { projectId: PROJECT, settledAt: fixSettledAt }]]);

        const outcome = yield* computeFixOutcome(sql, mockThreads(shells), { threadId: fixId });
        expect(outcome.status).toBe("ready");
        expect(outcome.baseline).not.toBeNull();
        expect(outcome.after).not.toBeNull();

        // Naive rate during the clicked 7-day peak week was 35/70 = 50%, so comparing after (10%)
        // against the clicked week would falsely claim an 80% drop!
        const naivePeakRate = 35 / 70;
        const afterRate = outcome.after!.chatsHit / outcome.after!.chats;
        expect(naivePeakRate - afterRate).toBeGreaterThan(0.35);

        // Comparing against the excluded 28-day baseline (days 0..27) sees 28/280 = 10% before and
        // 29/290 = 10% after (days 35..63, since day 35's chats started after 06:00 settle) — no
        // fake improvement, and the display snapshot (999) is ignored.
        expect(outcome.baseline!.chats).toBe(280);
        expect(outcome.baseline!.chatsHit).toBe(28);
        expect(outcome.after!.chats).toBe(290);
        expect(outcome.after!.chatsHit).toBe(29);
        expect(
          Math.abs(outcome.baseline!.chatsHit / outcome.baseline!.chats - afterRate),
        ).toBeLessThan(0.001);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory.pipe(Layer.orDie))),
  );

  it.effect(
    "excludes fix chats and delegated children, straddling chats, honors prior fix cutoffs, and tracks integrity and analyzer version",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse(isoDay(60, 0)));

        // Earlier fix chat settled at day 10; cuts off baseline for the second fix so baseline is
        // days 10..28 (18 days >= 14 days).
        const prevFixId = ThreadId.make("monitoring-fix:prev");
        yield* seedChat(sql, {
          threadId: prevFixId,
          createdAt: isoDay(9, 12),
          settledAt: isoDay(10, 0),
          codes: ["run_failures"],
        });
        yield* seedFixChatRecord(sql, {
          threadId: prevFixId,
          code: "run_failures",
          startedAt: isoDay(9, 12),
          scope: null,
        });

        // Chats before the prior fix cutoff (day 5) must NOT count in baseline.
        yield* seedChat(sql, {
          threadId: "chat:before-cutoff",
          createdAt: isoDay(5, 12),
          codes: ["run_failures"],
        });

        // Baseline chats between day 10 and day 28 (2 normal chats, 1 hit, 1 reopened).
        yield* seedChat(sql, {
          threadId: "chat:base-hit",
          createdAt: isoDay(11, 12),
          codes: ["run_failures"],
          reopens: 1,
        });
        yield* seedChat(sql, {
          threadId: "chat:base-clean",
          createdAt: isoDay(20, 12),
          codes: [],
        });
        // Chat in another project is excluded by projectId scope.
        yield* seedChat(sql, {
          threadId: "chat:other-project",
          createdAt: isoDay(15, 12),
          projectId: OTHER_PROJECT,
          codes: ["run_failures"],
        });

        // The second fix chat itself + its delegated child (lineage root = fixId) must be excluded.
        const fixId = ThreadId.make("monitoring-fix:second");
        const fixSettledAt = isoDay(35, 12);
        yield* seedChat(sql, {
          threadId: fixId,
          createdAt: isoDay(35, 0),
          settledAt: fixSettledAt,
          codes: ["run_failures"],
        });
        yield* seedFixChatRecord(sql, {
          threadId: fixId,
          code: "run_failures",
          startedAt: isoDay(35, 0),
          scope: { view: { since: isoDay(28, 0), until: isoDay(35, 0), projectId: PROJECT } },
          analyzerVersion: ANALYZER_VERSION - 1,
        });
        yield* seedChat(sql, {
          threadId: "chat:delegated-from-fix",
          createdAt: isoDay(36, 0),
          rootThreadId: fixId,
          codes: ["run_failures"],
        });

        // Chat created BEFORE fixMoment (day 34) that settled AFTER fixMoment (day 37): counts in
        // NEITHER window!
        yield* seedChat(sql, {
          threadId: "chat:straddling",
          createdAt: isoDay(34, 12),
          settledAt: isoDay(37, 12),
          codes: ["run_failures"],
        });

        // After-window chats created strictly after fixMoment (day 35 12:00):
        yield* seedChat(sql, {
          threadId: "chat:after-clean",
          createdAt: isoDay(38, 12),
          codes: [],
        });
        yield* seedChat(sql, {
          threadId: "chat:after-deleted",
          createdAt: isoDay(39, 12),
          deletedAt: isoDay(40, 0),
        });
        // Unanalyzed settled chat holds the outcome until analyzed.
        yield* seedChat(sql, {
          threadId: "chat:after-unanalyzed",
          createdAt: isoDay(41, 12),
          analyzed: false,
        });

        const shells = new Map([[fixId, { projectId: PROJECT, settledAt: fixSettledAt }]]);
        const held = yield* computeFixOutcome(sql, mockThreads(shells), { threadId: fixId });
        expect(held).toMatchObject({
          status: "held_unanalyzed",
          analyzerVersionChanged: true,
          baseline: { chats: 2, chatsHit: 1 },
          after: { chats: 1, chatsHit: 0 },
          integrity: { unanalyzed: 1, reopened: 1, deleted: 1 },
        });

        // Once the unanalyzed chat is analyzed, recomputing on read moves status to "ready".
        yield* sql`
          INSERT INTO monitoring_thread_analyses (
            thread_id, settled_at, analyzer_version, analyzed_at, summary_json
          )
          VALUES (
            'chat:after-unanalyzed',
            ${isoDay(41, 12)},
            ${ANALYZER_VERSION},
            ${isoDay(41, 12)},
            ${JSON.stringify({
              threadId: "chat:after-unanalyzed",
              projectId: PROJECT,
              title: "Chat after-unanalyzed",
              kind: "interactive",
              models: ["claude-sonnet"],
              createdAt: isoDay(41, 12),
              settledAt: isoDay(41, 12),
              reopens: 0,
              findings: [],
            })}
          )
        `;
        const ready = yield* computeFixOutcome(sql, mockThreads(shells), { threadId: fixId });
        expect(ready).toMatchObject({
          status: "ready",
          baseline: { chats: 2, chatsHit: 1 },
          after: { chats: 2, chatsHit: 0 },
          integrity: { unanalyzed: 0, reopened: 1, deleted: 1 },
        });
      }).pipe(Effect.provide(SqlitePersistence.layerMemory.pipe(Layer.orDie))),
  );

  it.effect(
    "answers too_early when fewer than 14 days of history exist before the clicked window",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.setTime(Date.parse(isoDay(30, 0)));

        // Only 8 days of history before day 20.
        yield* seedChat(sql, { threadId: "chat:recent-1", createdAt: isoDay(12, 0) });
        yield* seedChat(sql, { threadId: "chat:after-1", createdAt: isoDay(28, 0) });

        const fixId = ThreadId.make("monitoring-fix:short-history");
        yield* seedFixChatRecord(sql, {
          threadId: fixId,
          code: "slow_command",
          startedAt: isoDay(27, 0),
          scope: { view: { since: isoDay(20, 0), until: isoDay(27, 0), projectId: PROJECT } },
        });
        const shells = new Map([[fixId, { projectId: PROJECT, settledAt: isoDay(27, 6) }]]);

        const outcome = yield* computeFixOutcome(sql, mockThreads(shells), { threadId: fixId });
        expect(outcome.status).toBe("too_early");
        expect(outcome.baselineTooEarly).toBe(true);
        expect(outcome.baselineHistoryDays).toBeLessThan(14);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory.pipe(Layer.orDie))),
  );
});
