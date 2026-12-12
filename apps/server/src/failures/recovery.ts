// A recovery is its own receipt. A completed retry must never erase the failure or create a new repair.
function recordHeal(source: string, copyTemplate = false) {
  return `INSERT INTO failure_events(attempt_id,retry_of,producer,stage,class,code,occurred_at,facets,environment,evidence${copyTemplate ? ",masked_template" : ""})
    ${source} ON CONFLICT(attempt_id) DO NOTHING`;
}

export const retryRecoveryTrigger = `CREATE TRIGGER failure_retry_recovered AFTER UPDATE OF status ON orchestration_v2_projection_turn_items
    WHEN NEW.type='error' AND NEW.status='completed' AND OLD.status<>'completed'
    AND CASE WHEN json_valid(NEW.payload_json) THEN json_type(NEW.payload_json,'$.retry.attempt')='integer' END
    BEGIN ${recordHeal(
      `SELECT 'heal:'||attempt_id,attempt_id,producer,stage,
      CASE WHEN class='usage_limit' THEN 'rotation' ELSE 'heal' END,
      code,NEW.updated_at,facets,environment,evidence,masked_template FROM failure_events
      WHERE attempt_id='turn-retry:'||json_array(NEW.turn_item_id,json_extract(NEW.payload_json,'$.retry.attempt'))`,
      true,
    )}; END`;

export const recoverySchema = [
  retryRecoveryTrigger,
  `CREATE TRIGGER failure_schedule_recovered AFTER UPDATE OF outcome ON scheduled_task_runs
    WHEN NEW.outcome='succeeded' AND OLD.outcome<>'succeeded' AND NEW.failover_from IS NOT NULL
    BEGIN ${recordHeal(`SELECT 'heal:schedule:'||NEW.run_id,NULL,'codeship','scheduled_final',
      CASE WHEN NEW.failover_reason='usageLimit' THEN 'rotation' ELSE 'heal' END,
      'schedule_failover',coalesce(NEW.completed_at,NEW.started_at),
      json_object('accountAlias',NEW.failover_from),json_object('codeshipSha',codeship_sha),
      json_object('runId',NEW.run_id,'threadId',NEW.thread_id) FROM failure_runtime WHERE id=1`)}; END`,
  `CREATE TRIGGER failure_quota_reroute AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status='completed' AND OLD.status<>'completed'
      AND CASE WHEN json_valid(NEW.payload_json) THEN json_array_length(NEW.payload_json,'$.autoRouteRefusals')>0 END
    BEGIN ${recordHeal(`SELECT 'heal:quota:'||NEW.run_id,NULL,'codeship','auto_route','rotation',
      'quota_rotation',coalesce(NEW.completed_at,NEW.requested_at),
      json_object('accountAlias',NEW.provider_instance_id),json_object('codeshipSha',codeship_sha),
      json_object('runId',NEW.run_id,'threadId',NEW.thread_id) FROM failure_runtime WHERE id=1`)}; END`,
];
