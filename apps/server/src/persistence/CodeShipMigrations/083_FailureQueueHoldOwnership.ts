import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isProviderInstanceDisabledForQueue } from "../../serverSettings.ts";

export const FailureQueueMigrationSettings = Context.Reference<
  Effect.Effect<Pick<ServerSettings, "projectSettingsOverrides" | "providerInstances">>
>("t3/migrations/FailureQueueMigrationSettings", {
  defaultValue: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
});

const encodeOwners = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        queuedId: Schema.String,
        failedId: Schema.String,
      }),
    ),
  ),
);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A later Stop owns the hold even if a different turn subsequently failed.
  const owners = yield* sql<{
    readonly queuedId: string;
    readonly failedId: string;
    readonly projectId: string;
    readonly providerInstanceId: string;
  }>`
    WITH owners AS MATERIALIZED (
      SELECT queued.thread_id, queued.run_id AS queued_id, failed.run_id AS failed_id,
        COALESCE(failed.provider_instance_id, failed.provider) AS failed_provider
      FROM orchestration_v2_projection_runs queued
      JOIN orchestration_v2_projection_threads thread ON thread.thread_id = queued.thread_id
      JOIN orchestration_v2_projection_runs failed ON failed.run_id = (
        SELECT latest.run_id
        FROM orchestration_v2_projection_runs latest
        WHERE latest.thread_id = queued.thread_id
          AND latest.status <> 'queued'
          AND NOT (
            latest.status = 'cancelled'
            AND json_extract(latest.payload_json, '$.startedAt') IS NULL
          )
        ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
          latest.ordinal DESC, latest.run_id DESC
        LIMIT 1
      )
      JOIN orchestration_v2_projection_turn_items error ON error.turn_item_id = (
        SELECT item.turn_item_id
        FROM orchestration_v2_projection_turn_items item
        WHERE item.run_id = failed.run_id AND item.type = 'error' AND item.status = 'failed'
          AND item.node_id IS json_extract(failed.payload_json, '$.rootNodeId')
        ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
        LIMIT 1
      )
      WHERE queued.status = 'queued'
        AND json_extract(queued.payload_json, '$.queueHeld') IS 1
        AND json_extract(queued.payload_json, '$.queueHeldByFailure') IS NULL
        AND json_extract(queued.payload_json, '$.queueHeldByRestart') IS NOT 1
        AND json_extract(queued.payload_json, '$.queueHeldByRepoCap') IS NOT 1
        AND json_extract(queued.payload_json, '$.queueHeldByUpdateDrain') IS NOT 1
        AND failed.status = 'failed'
        AND NOT (
          json_extract(failed.payload_json, '$.workspacePreparation.type') IS 'worktree'
          AND json_extract(failed.payload_json, '$.startedAt') IS NULL
          AND json_extract(thread.payload_json, '$.worktreePath') IS NULL
        )
        AND julianday(failed.completed_at) >= julianday(queued.requested_at)
        AND (
          json_extract(error.payload_json, '$.failure.class') = 'transport_error'
          OR (
            json_extract(error.payload_json, '$.failure.class') = 'provider_error'
            AND json_extract(error.payload_json, '$.failure.code')
              IN ('api_error_529', 'overloaded', 'serverOverloaded', 'provider.overloaded')
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items stop
          WHERE stop.thread_id = queued.thread_id AND stop.type = 'run_interrupt_request'
            AND julianday(COALESCE(json_extract(stop.payload_json, '$.startedAt'), stop.updated_at))
              >= julianday(queued.requested_at)
        )
    ), queued_providers AS (
      SELECT run.thread_id, thread.project_id, run.requested_at, run.ordinal,
        COALESCE(json_extract(run.payload_json, '$.queuePosition'), run.ordinal) AS position,
        json_type(message.payload_json, '$.delegatedCompletion') IS 'object' AS is_completion,
        COALESCE(
          CASE
            WHEN json_type(run.payload_json, '$.autoRoute') IS 'object'
              AND (
                json_extract(thread.payload_json, '$.modelSelection.quotaAwareAuto') IS 1
                OR json_type(thread.payload_json, '$.autoRouteOwnerRunId') IS 'text'
              )
              THEN json_extract(run.payload_json, '$.modelSelection.instanceId')
            WHEN json_type(message.payload_json, '$.delegatedCompletion') IS 'object'
              OR json_extract(message.payload_json, '$.followsThreadSelection') IS 1
              OR (json_extract(message.payload_json, '$.notification.source.kind') IS 'monitor'
                AND NOT (
                  json_extract(message.payload_json, '$.createdBy') IS 'agent'
                  AND json_extract(message.payload_json, '$.creationSource') IS 'provider'
                ))
              THEN json_extract(thread.payload_json, '$.modelSelection.instanceId')
            ELSE json_extract(run.payload_json, '$.modelSelection.instanceId')
          END, run.provider_instance_id, run.provider
        ) AS provider
      FROM orchestration_v2_projection_runs run
      JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
      LEFT JOIN orchestration_v2_projection_messages message
        ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
      WHERE run.status = 'queued' AND run.thread_id IN (SELECT thread_id FROM owners)
    ), class_heads AS (
      SELECT *, row_number() OVER (
        PARTITION BY thread_id, is_completion ORDER BY position, ordinal
      ) AS place
      FROM queued_providers
    ), heads AS (
      SELECT *, row_number() OVER (
        PARTITION BY thread_id ORDER BY requested_at, is_completion DESC
      ) AS first_to_deliver
      FROM class_heads WHERE place = 1
    )
    SELECT owners.queued_id AS queuedId, owners.failed_id AS failedId,
      heads.project_id AS projectId, heads.provider AS providerInstanceId
    FROM owners JOIN heads ON heads.thread_id = owners.thread_id
    WHERE heads.first_to_deliver = 1 AND heads.provider = owners.failed_provider
  `;
  if (owners.length === 0) return;

  const settings = yield* yield* FailureQueueMigrationSettings;
  const recoverable = owners.filter(
    ({ projectId, providerInstanceId }) =>
      !isProviderInstanceDisabledForQueue(
        settings,
        ProjectId.make(projectId),
        ProviderInstanceId.make(providerInstanceId),
      ),
  );
  if (recoverable.length === 0) return;
  const encoded = yield* encodeOwners(recoverable).pipe(Effect.orDie);
  yield* sql`
    UPDATE orchestration_v2_projection_runs AS queued
    SET payload_json = json_set(queued.payload_json, '$.queueHeldByFailure', json_extract(owner.value, '$.failedId'))
    FROM json_each(${encoded}) owner
    WHERE queued.run_id = json_extract(owner.value, '$.queuedId')
  `;
});
