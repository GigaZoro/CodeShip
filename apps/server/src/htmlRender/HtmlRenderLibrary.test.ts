import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as HtmlRenderLibrary from "./HtmlRenderLibrary.ts";

// Each test builds its own database.
const testLayer = HtmlRenderLibrary.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const pageId = (threadId: string, n: number) =>
  `${threadId}-00000000-0000-4000-8000-${String(n).padStart(12, "0")}-html`;

const seed = Effect.fn("seedHtmlRenderLibrary")(function* (newerPages = 0) {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
    VALUES ('project-a', 'Alpha', '/work/alpha', '[]', '2026-01-01', '2026-01-01', NULL)
  `;
  const thread = (
    threadId: string,
    title: string,
    extra: { archived?: boolean; deleted?: boolean },
  ) =>
    sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${threadId}, 'project-a', ${title}, 'codex', 'full-access', 'default',
        '2026-01-01', '2026-01-01', ${extra.archived ? "2026-01-09" : null},
        ${extra.deleted ? "2026-01-09" : null}, '{"providerInstanceId":"codex"}')
    `;
  yield* thread("thread-a", "Charts", {});
  yield* thread("thread-b", "Mockups", { archived: true });
  yield* thread("thread-fork", "Charts (fork)", {});
  yield* thread("thread-gone", "Deleted", { deleted: true });
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES ('run-undone', 'thread-a', 9, 'codex', 'rolled_back', '2026-01-01', '{}')
  `;
  const item = (input: {
    readonly itemId: string;
    readonly threadId: string;
    readonly completedAt: string;
    readonly htmlRender: Record<string, unknown>;
    readonly toolName?: string;
    readonly runId?: string;
  }) =>
    sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${input.itemId}, ${input.threadId}, ${input.runId ?? null}, 0, 'dynamic_tool',
        'completed', ${input.completedAt}, ${JSON.stringify({
          toolName: input.toolName ?? "mcp__t3-code__html_render",
          completedAt: input.completedAt,
          output: { structuredContent: { htmlRender: input.htmlRender } },
        })})
    `;
  const render = (threadId: string, n: number, title: string, revises?: number) => ({
    attachmentId: pageId(threadId, n),
    title,
    height: 400,
    ...(revises === undefined ? {} : { revises: pageId(threadId, revises) }),
  });
  yield* item({
    itemId: "a1",
    threadId: "thread-a",
    completedAt: "2026-01-02",
    htmlRender: render("thread-a", 1, "Revenue v1"),
  });
  yield* item({
    itemId: "b1",
    threadId: "thread-b",
    completedAt: "2026-01-03",
    htmlRender: render("thread-b", 1, "Settings mockup"),
  });
  yield* item({
    itemId: "a2",
    threadId: "thread-a",
    completedAt: "2026-01-04",
    htmlRender: render("thread-a", 2, "Revenue v2", 1),
  });
  // A fork repeats its source's page, which still belongs to thread-a.
  yield* item({
    itemId: "fork-a2",
    threadId: "thread-fork",
    completedAt: "2026-01-05",
    htmlRender: render("thread-a", 2, "Revenue v2", 1),
  });
  yield* item({
    itemId: "gone1",
    threadId: "thread-gone",
    completedAt: "2026-01-06",
    htmlRender: render("thread-gone", 1, "Deleted page"),
  });
  yield* item({
    itemId: "undone1",
    threadId: "thread-a",
    runId: "run-undone",
    completedAt: "2026-01-07",
    htmlRender: render("thread-a", 3, "Rolled back"),
  });
  yield* item({
    itemId: "other-tool",
    threadId: "thread-a",
    toolName: "mcp__t3-code__preview_snapshot",
    completedAt: "2026-01-08",
    htmlRender: render("thread-a", 4, "Not a page"),
  });
  for (let index = 0; index < newerPages; index++) {
    yield* item({
      itemId: `new-${index}`,
      threadId: "thread-b",
      completedAt: "2026-01-10",
      htmlRender: render("thread-b", index + 2, "Newer page"),
    });
  }
});

const listAfterSeed = (limit: number) =>
  Effect.gen(function* () {
    yield* seed();
    const library = yield* HtmlRenderLibrary.HtmlRenderLibrary;
    return yield* library.list({ limit });
  }).pipe(Effect.provide(testLayer));

it.effect("lists each live thread's newest page version, newest first", () =>
  Effect.gen(function* () {
    const result = yield* listAfterSeed(10);
    assert.deepStrictEqual(result, {
      renders: [
        {
          attachmentId: pageId("thread-a", 2),
          title: "Revenue v2",
          height: 400,
          versions: 2,
          threadId: ThreadId.make("thread-a"),
          threadTitle: "Charts",
          archived: false,
          projectId: ProjectId.make("project-a"),
          projectTitle: "Alpha",
          providerInstanceId: ProviderInstanceId.make("codex"),
          publishedAt: "2026-01-04",
        },
        {
          attachmentId: pageId("thread-b", 1),
          title: "Settings mockup",
          height: 400,
          versions: 1,
          threadId: ThreadId.make("thread-b"),
          threadTitle: "Mockups",
          archived: true,
          projectId: ProjectId.make("project-a"),
          projectTitle: "Alpha",
          providerInstanceId: ProviderInstanceId.make("codex"),
          publishedAt: "2026-01-03",
        },
      ],
      truncated: false,
    });
  }),
);

it.effect("marks the list truncated when more pages exist than the limit", () =>
  Effect.gen(function* () {
    const result = yield* listAfterSeed(1);
    assert.deepStrictEqual(
      result.renders.map((page) => page.attachmentId),
      [pageId("thread-a", 2)],
    );
    assert.isTrue(result.truncated);
  }),
);

it.effect("filters by thread before applying the page limit and scan cap", () =>
  Effect.gen(function* () {
    yield* seed(1_000);
    const library = yield* HtmlRenderLibrary.HtmlRenderLibrary;
    const input = { limit: 1, threadId: ThreadId.make("thread-a") };
    const result = yield* library.list(input);
    assert.deepStrictEqual(
      result.renders.map((page) => page.attachmentId),
      [pageId("thread-a", 2)],
    );
    assert.isFalse(result.truncated);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("leaves out pages their thread hid from the gallery", () =>
  Effect.gen(function* () {
    yield* seed();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = ${JSON.stringify({
        providerInstanceId: "codex",
        hiddenArtifacts: [pageId("thread-a", 2)],
      })}
      WHERE thread_id = 'thread-a'
    `;
    const library = yield* HtmlRenderLibrary.HtmlRenderLibrary;
    const result = yield* library.list({ limit: 10 });
    assert.deepStrictEqual(
      result.renders.map((page) => page.attachmentId),
      [pageId("thread-b", 1)],
    );
  }).pipe(Effect.provide(testLayer)),
);

const hideInThreadA = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = ${JSON.stringify({
        providerInstanceId: "codex",
        hiddenArtifacts: ids,
      })}
      WHERE thread_id = 'thread-a'
    `;
  });

it.effect("keeps a hidden page hidden when a later revision builds on it", () =>
  Effect.gen(function* () {
    yield* seed();
    const sql = yield* SqlClient.SqlClient;
    yield* hideInThreadA([pageId("thread-a", 2)]);
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('a5', 'thread-a', NULL, 0, 'dynamic_tool', 'completed', '2026-01-10', ${JSON.stringify(
        {
          toolName: "mcp__t3-code__html_render",
          completedAt: "2026-01-10",
          output: {
            structuredContent: {
              htmlRender: {
                attachmentId: pageId("thread-a", 5),
                title: "Revenue v3",
                height: 400,
                revises: pageId("thread-a", 2),
              },
            },
          },
        },
      )})
    `;
    const library = yield* HtmlRenderLibrary.HtmlRenderLibrary;
    const result = yield* library.list({ limit: 10 });
    assert.deepStrictEqual(
      result.renders.map((page) => page.attachmentId),
      [pageId("thread-b", 1)],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps a hidden page hidden when a rollback makes an older version the newest", () =>
  Effect.gen(function* () {
    yield* seed();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run-undone-v2', 'thread-a', 10, 'codex', 'rolled_back', '2026-01-01', '{}')
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET run_id = 'run-undone-v2'
      WHERE turn_item_id = 'a2'
    `;
    yield* hideInThreadA([pageId("thread-a", 2)]);
    const library = yield* HtmlRenderLibrary.HtmlRenderLibrary;
    const result = yield* library.list({ limit: 10 });
    assert.deepStrictEqual(
      result.renders.map((page) => page.attachmentId),
      [pageId("thread-b", 1)],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("hides both sibling revisions of a page when one of them is hidden", () =>
  Effect.gen(function* () {
    yield* seed();
    const sql = yield* SqlClient.SqlClient;
    // Hiding is by shared ancestry, so a sibling that revises the same page goes with it.
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('a6', 'thread-a', NULL, 0, 'dynamic_tool', 'completed', '2026-01-11', ${JSON.stringify(
        {
          toolName: "mcp__t3-code__html_render",
          completedAt: "2026-01-11",
          output: {
            structuredContent: {
              htmlRender: {
                attachmentId: pageId("thread-a", 6),
                title: "Revenue v2 alt",
                height: 400,
                revises: pageId("thread-a", 1),
              },
            },
          },
        },
      )})
    `;
    yield* hideInThreadA([pageId("thread-a", 2)]);
    const library = yield* HtmlRenderLibrary.HtmlRenderLibrary;
    const result = yield* library.list({ limit: 10 });
    assert.deepStrictEqual(
      result.renders.map((page) => page.attachmentId),
      [pageId("thread-b", 1)],
    );
  }).pipe(Effect.provide(testLayer)),
);
