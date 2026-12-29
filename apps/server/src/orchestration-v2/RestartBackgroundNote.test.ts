import {
  MessageId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RestartCancelledBackgroundWork as Work,
  OrchestrationV2Run,
  OrchestrationV2RunAbort,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  type BackgroundWorkStop,
  backgroundWorkStoppedNotice,
  backgroundWorkStoppedNoticeId,
  compactionDelegatedTasksNote,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  continuationSource,
  conversationProviderThreadIds,
  delegatedWorkSource,
  indexContinuations,
  isAwaitedWork,
  isRestartNoteContinuation,
  lostBackgroundWorkRecord,
  pendingLoopGuardAbort,
  pendingRestartCancelledBackgroundWork,
  promptBackgroundWorkNote,
  restartCancelledBackgroundWorkNote,
  restartContinuationNote,
  restartDelegatedTasksNote,
  runAbortNextTurnNote,
  mergeRestartCancelledBackgroundWork,
  pendingStoppedDelegatedTasks,
  stoppedDelegatedTasksNote,
} from "./RestartBackgroundNote.ts";

const claudeThread = ProviderThreadId.make("provider-thread:claude");
const codexThread = ProviderThreadId.make("provider-thread:codex");
const lost = [{ kind: "subagent" as const, label: "Background subagent test" }];

function run(
  ordinal: number,
  providerThreadId: ProviderThreadId,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    providerThreadId,
    userMessageId: MessageId.make(`message:${ordinal}`),
    activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
    status: "completed",
    ...extra,
  } as OrchestrationV2Run;
}

const turnFor = (source: OrchestrationV2Run) => ({
  runAttemptId: source.activeAttemptId,
  providerThreadId: source.providerThreadId!,
  status: "completed" as const,
});

const attemptFor = (source: OrchestrationV2Run) => ({
  id: source.activeAttemptId!,
  runId: source.id,
});

/** The owed work as one list, as a prompt's note names it. */
const pendingWork = (input: Parameters<typeof pendingRestartCancelledBackgroundWork>[0]) =>
  pendingRestartCancelledBackgroundWork(input).flatMap((source) => source.work);

it("keeps the note for the provider thread that lost the work across a provider switch", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const onCodex = run(2, codexThread);
  const backOnClaude = run(3, claudeThread);
  const pending = (target: OrchestrationV2Run, runs: ReadonlyArray<OrchestrationV2Run>) =>
    pendingWork({
      runs,
      providerTurns: runs.filter((source) => source.id !== target.id).map(turnFor),
      compactionMessageIds: () => new Set(),
      run: target,
      attempts: runs.map(attemptFor),
    });

  assert.deepEqual(pending(onCodex, [root, onCodex]), []);
  assert.deepEqual(pending(backOnClaude, [root, onCodex, backOnClaude]), lost);
  const later = run(4, claudeThread);
  assert.deepEqual(pending(later, [root, onCodex, backOnClaude, later]), []);
});

it("owes lost work until a prompt that carried it completes a turn", () => {
  const build: Work = { kind: "shell", label: "vp run build", id: "build" };
  const tests: Work = { kind: "shell", label: "vp test", id: "tests" };
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: [build] });
  // Its session was still closing when this turn built its prompt, so the record came later.
  const startedMeanwhile = run(2, claudeThread);
  const next = run(3, claudeThread);
  const later = run(4, claudeThread);
  const carried = [{ runId: root.id, work: ["id:build"] }];
  const pending = (input: {
    readonly target: OrchestrationV2Run;
    readonly lost?: ReadonlyArray<Work>;
    readonly nextTurn?: "completed" | "interrupted";
  }) =>
    pendingRestartCancelledBackgroundWork({
      runs: [
        { ...root, restartCancelledBackgroundWork: input.lost ?? [build] },
        startedMeanwhile,
        next,
        later,
      ],
      providerTurns: [
        turnFor(root),
        turnFor(startedMeanwhile),
        ...(input.nextTurn === undefined ? [] : [{ ...turnFor(next), status: input.nextTurn }]),
      ],
      compactionMessageIds: new Set(),
      run: input.target,
      attempts: [
        attemptFor(root),
        { ...attemptFor(startedMeanwhile), backgroundWorkNote: [] },
        { ...attemptFor(next), backgroundWorkNote: carried },
      ],
    });

  assert.deepEqual(pending({ target: next }), [{ runId: root.id, work: [build] }]);
  // A prompt the agent may not have read does not settle it either.
  assert.deepEqual(pending({ target: later, nextTurn: "interrupted" }), [
    { runId: root.id, work: [build] },
  ]);
  assert.deepEqual(pending({ target: later, nextTurn: "completed" }), []);
  // A run started again owes what was recorded on it, until a prompt that named it completes.
  const steered = { ...startedMeanwhile, restartCancelledBackgroundWork: [tests] };
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs: [root, steered],
      providerTurns: [turnFor(root)],
      compactionMessageIds: new Set(),
      run: steered,
      attempts: [attemptFor(root), { ...attemptFor(steered), backgroundWorkNote: [] }],
    }),
    [
      { runId: root.id, work: [build] },
      { runId: steered.id, work: [tests] },
    ],
  );
  // Work a retried release recorded on the same run later is owed by itself.
  assert.deepEqual(pending({ target: later, nextTurn: "completed", lost: [build, tests] }), [
    { runId: root.id, work: [tests] },
  ]);

  // A wake's text lists what was known when it was queued; its note adds the rest.
  const owed = [{ runId: root.id, work: [build, tests] }];
  assert.deepEqual(promptBackgroundWorkNote(owed, restartCancelledBackgroundWorkNote([build])), {
    text: restartCancelledBackgroundWorkNote([tests]),
    told: [{ runId: root.id, work: ["id:build", "id:tests"] }],
  });
  assert.deepEqual(promptBackgroundWorkNote(owed, "- shell: vp run build --watch").told, [
    { runId: root.id, work: ["id:build", "id:tests"] },
  ]);
  // One line of the wake stands for one entry, also when a later one reads the same.
  const rerun: Work = { ...build, id: "build-2" };
  assert.deepEqual(
    promptBackgroundWorkNote(
      [{ runId: root.id, work: [build, rerun] }],
      restartCancelledBackgroundWorkNote([build]),
    ),
    {
      text: restartCancelledBackgroundWorkNote([rerun]),
      told: [{ runId: root.id, work: ["id:build", "id:build-2"] }],
    },
  );
  // What the note does not name is not told: it stays owed for the next prompt.
  const many = Array.from({ length: 12 }, (_, index): Work => {
    return { kind: "task", label: `task ${index}`, id: `task-${index}` };
  });
  const capped = promptBackgroundWorkNote([{ runId: root.id, work: many }]);
  assert.isTrue(capped.text.endsWith("- task: task 9\n- and 2 more"));
  assert.deepEqual(
    capped.told[0]?.work,
    many.slice(0, 10).map((entry) => `id:${entry.id}`),
  );
});

it("delivers the note to the account that resumes the same native conversation", () => {
  const otherAccountThread = ProviderThreadId.make("provider-thread:claude-other-account");
  const row = (id: ProviderThreadId, nativeId: string, driver = "claudeAgent") =>
    ({ id, driver, nativeThreadRef: { nativeId } }) as Parameters<
      typeof conversationProviderThreadIds
    >[0];
  const conversation = conversationProviderThreadIds(row(otherAccountThread, "native-1"), [
    row(claudeThread, "native-1"),
    row(otherAccountThread, "native-1"),
    row(codexThread, "native-1", "codex"),
    row(ProviderThreadId.make("provider-thread:claude-fork"), "native-2"),
  ]);
  assert.deepEqual([...conversation].sort(), [claudeThread, otherAccountThread].sort());

  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const moved = run(2, otherAccountThread);
  const later = run(3, otherAccountThread);
  const pending = (target: OrchestrationV2Run, runs: ReadonlyArray<OrchestrationV2Run>) =>
    pendingWork({
      runs,
      providerTurns: runs.filter((source) => source.id !== target.id).map(turnFor),
      compactionMessageIds: new Set(),
      run: target,
      attempts: runs.map(attemptFor),
      conversation,
    });
  assert.deepEqual(pending(moved, [root, moved]), lost);
  assert.deepEqual(pending(later, [root, moved, later]), []);
});

it("delivers a resumed queued run's note even after a higher-ordinal run", () => {
  const ranFirst = run(3, claudeThread, {
    completedAt: DateTime.makeUnsafe("2026-10-03T10:00:00.000Z"),
  });
  const resumed = run(2, claudeThread, {
    completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00.000Z"),
    restartCancelledBackgroundWork: lost,
  });
  const next = run(4, claudeThread);
  const runs = [resumed, ranFirst, next];
  assert.deepEqual(
    pendingWork({
      runs,
      providerTurns: [resumed, ranFirst].map(turnFor),
      compactionMessageIds: () => new Set(),
      run: next,
      attempts: runs.map(attemptFor),
    }),
    lost,
  );
});

// regression: #19750 wake threads whose subagents' background work a restart cut
it("names a lost subagent by the id the agent resumes it with", () => {
  const ownShell = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    description: "sleep 150",
    parentTaskId: "agent-1",
  });
  assert.deepEqual(ownShell, {
    kind: "subagent",
    label: "sleep 150 (subagent agent-1)",
    id: "agent-1",
  });
  assert.isTrue(isAwaitedWork(ownShell));
  const long = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    description: "d".repeat(400),
    parentTaskId: "agent-1",
  }).label;
  assert.lengthOf(long, 160);
  assert.isTrue(long.endsWith("(subagent agent-1)"));
  const longId = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    parentTaskId: "a".repeat(400),
  }).label;
  assert.lengthOf(longId, 160);
  assert.isTrue(
    cancelledRosterTaskWork({
      kind: "command",
      taskId: "shell-1",
      description: `${"d".repeat(158)}🚀 deploy`,
    }).label.isWellFormed(),
  );
  assert.isFalse(isAwaitedWork(cancelledRosterTaskWork({ kind: "command", taskId: "shell-2" })));
  assert.isFalse(isAwaitedWork(cancelledRosterTaskWork({ kind: "monitor", taskId: "watchdog" })));
  assert.isTrue(
    isAwaitedWork(cancelledRosterTaskWork({ kind: "command", taskId: "build", awaited: true })),
  );
  assert.isTrue(
    isAwaitedWork(cancelledRosterTaskWork({ kind: "background_task", taskId: "tests" })),
  );
  const codexCommand = { id: "item-2", type: "command_execution", input: "sleep 180" };
  assert.isFalse(isAwaitedWork(cancelledTurnItemWork(codexCommand as never)!));
  assert.equal(
    cancelledTurnItemWork({
      id: "item-1",
      type: "subagent",
      origin: "provider_native",
      title: "Review",
      nativeItemRef: { driver: "claudeAgent", nativeId: "agent-1", strength: "strong" },
    } as never)?.label,
    "Review (id agent-1; resume it with SendMessage to 'agent-1')",
  );
  assert.equal(
    cancelledTurnItemWork(
      {
        id: "item-2",
        type: "subagent",
        origin: "provider_native",
        title: "Audit",
        nativeItemRef: { driver: "codex", nativeId: "call_1:agent", strength: "strong" },
      } as never,
      "agent-thread",
    )?.label,
    "Audit (id agent-thread)",
  );
  assert.equal(
    cancelledTurnItemWork({
      id: "item-3",
      type: "subagent",
      origin: "provider_native",
      title: "Lost",
      nativeItemRef: { driver: "claudeAgent", nativeId: null, strength: "strong" },
    } as never)?.label,
    "Lost",
  );
});

it("keeps separate cancelled tasks that share a kind and label", () => {
  const first = { kind: "shell" as const, label: "sleep 20", id: "item-1" };
  const second = { kind: "shell" as const, label: "sleep 20", id: "item-2" };
  const merged = mergeRestartCancelledBackgroundWork([first], [second, first]);
  assert.deepEqual(merged, [first, second]);
  const legacy = { kind: "shell" as const, label: "sleep 20" };
  assert.lengthOf(mergeRestartCancelledBackgroundWork([legacy], [legacy]), 1);
});

it("lists the unfinished delegated task a restart cut, however many finished before it", () => {
  const task = (index: number, status: "completed" | "running") => ({
    id: NodeId.make(`node:delegated-task:${index}`),
    childThreadId: ThreadId.make(`thread:delegated-task:${index}`),
    title: `Task ${index}`,
    prompt: `Task ${index}`,
    status,
  });
  const finished = Array.from({ length: 10 }, (_, index) => task(index, "completed"));
  const note = restartDelegatedTasksNote([...finished, task(10, "running")])!.split("\n");

  assert.equal(
    note[1],
    "- Task 10: taskId node:delegated-task:10, childThreadId thread:delegated-task:10, running",
  );
  assert.equal(
    note[2],
    "- Task 9: taskId node:delegated-task:9, childThreadId thread:delegated-task:9, completed",
  );
  assert.equal(note.at(-1), "- and 1 more");
});

it("tells the agent a command it started still runs and will wake it", () => {
  const note = restartDelegatedTasksNote([
    {
      id: NodeId.make("node:delegated-task:command"),
      childThreadId: null,
      title: "Checks",
      prompt: "vp run check:changed",
      status: "running",
      command: {
        command: "vp run check:changed",
        cwd: "/work",
        logPath: "/state/logs/commands/a/output.log",
        timeoutMinutes: 60,
      },
    },
  ])!.split("\n");

  assert.match(
    note[0]!,
    /t3_command_run\. The restart did not stop them, and each one's end wakes you/,
  );
  assert.equal(note[1], "- Checks: taskId node:delegated-task:command, running");
});

it("lists only open delegated tasks and commands after compaction, newest first and bounded", () => {
  const delegated = (
    index: number,
    status: "running" | "pending" | "waiting" | "completed" | "failed",
  ) => ({
    id: NodeId.make(`node:delegated-task:${index}`),
    childThreadId: ThreadId.make(`thread:delegated-task:${index}`),
    title: `Task ${index}`,
    prompt: `Prompt ${index}`,
    status,
  });
  const command = (index: number, status: "running" | "completed") => ({
    id: NodeId.make(`node:command:${index}`),
    childThreadId: null,
    title: `Cmd ${index}`,
    prompt: `vp test ${index}`,
    status,
    command: {
      command: `vp test ${index}`,
      cwd: "/work",
      logPath: `/state/logs/commands/${index}/output.log`,
      timeoutMinutes: 30,
    },
  });

  assert.isUndefined(
    compactionDelegatedTasksNote([
      delegated(1, "completed"),
      delegated(2, "failed"),
      command(1, "completed"),
    ]),
  );

  const manyOpen = Array.from({ length: 11 }, (_, index) =>
    delegated(index, index % 2 === 0 ? "running" : "pending"),
  );
  const note = compactionDelegatedTasksNote([
    delegated(99, "completed"),
    ...manyOpen,
    command(1, "completed"),
    command(2, "running"),
  ]);
  assert.isDefined(note);
  const sections = note!.split("\n\n");
  assert.lengthOf(sections, 2);

  const taskLines = sections[0]!.split("\n");
  assert.match(taskLines[0]!, /open delegated tasks.*task_status or task_cancel/);
  assert.equal(
    taskLines[1],
    "- Task 10: taskId node:delegated-task:10, childThreadId thread:delegated-task:10, running",
  );
  assert.equal(taskLines.at(-1), "- and 1 more");
  assert.notInclude(sections[0]!, "node:delegated-task:99");

  const commandLines = sections[1]!.split("\n");
  assert.match(
    commandLines[0]!,
    /open commands started with t3_command_run.*task_status or task_cancel/,
  );
  assert.equal(commandLines[1], "- Cmd 2: taskId node:command:2, running");
  assert.notInclude(sections[1]!, "node:command:1");
});

it("gives each loss on a run its own notice, listing only the work it adds", () => {
  const now = DateTime.makeUnsafe("2026-11-12T10:00:00.000Z");
  const shell = { kind: "shell" as const, label: "sleep 20", id: "task-1" };
  const monitor = { kind: "monitor" as const, label: "tail -f log", id: "task-2" };
  const record = (
    current: OrchestrationV2Run,
    work: ReadonlyArray<typeof shell | typeof monitor>,
  ) => lostBackgroundWorkRecord({ run: current, cause: "process-ended", work, now });

  const first = record(run(1, claudeThread), [shell]);
  const lostOnce = run(1, claudeThread, {
    restartCancelledBackgroundWork: first.restartCancelledBackgroundWork,
  });
  const repeated = record(lostOnce, [shell]);
  const second = record(lostOnce, [shell, monitor]);

  assert.equal(first.notice?.id, backgroundWorkStoppedNoticeId(lostOnce.id));
  assert.isUndefined(repeated.notice, "work the run already holds adds no notice");
  assert.notEqual(second.notice?.id, first.notice?.id);
  assert.deepEqual(second.restartCancelledBackgroundWork, [shell, monitor]);
  assert.notInclude(second.notice?.message ?? "", "sleep 20");
});

it("does not repeat the note when a steer restarts the run on a new attempt", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const steered = run(2, claudeThread, {
    activeAttemptId: RunAttemptId.make("attempt:2b"),
  });
  const firstAttempt = RunAttemptId.make("attempt:2a");
  const pending = (runAttemptIds: ReadonlyArray<RunAttemptId>, delivered: boolean) =>
    pendingWork({
      runs: [root, steered],
      providerTurns: [
        turnFor(root),
        ...(delivered
          ? [
              {
                runAttemptId: firstAttempt,
                providerThreadId: claudeThread,
                status: "completed" as const,
              },
            ]
          : []),
      ],
      compactionMessageIds: () => new Set(),
      run: steered,
      attempts: runAttemptIds.map((id) => ({ id, runId: steered.id })),
    });

  assert.deepEqual(pending([firstAttempt, RunAttemptId.make("attempt:2b")], true), []);
  assert.deepEqual(pending([firstAttempt, RunAttemptId.make("attempt:2b")], false), lost);
});

it("counts a prompted mid-turn or chained continuation as delivering the note", () => {
  const cut = run(1, claudeThread, { status: "cancelled", restartCancelledBackgroundWork: lost });
  const cutTurn = { ...turnFor(cut), status: "cancelled" as const };
  const continuation = run(2, claudeThread, { restartContinuationOfRunId: cut.id });
  assert.isTrue(isRestartNoteContinuation(continuation, [cut, continuation], [cutTurn], []));
  assert.isFalse(
    isRestartNoteContinuation(
      continuation,
      [{ ...cut, restartCancelledBackgroundWork: [] }, continuation],
      [cutTurn],
      [],
    ),
  );
  const later = run(3, claudeThread);
  const pending = (delivered: boolean) =>
    pendingWork({
      runs: [cut, continuation, later],
      providerTurns: [cutTurn, ...(delivered ? [turnFor(continuation)] : [])],
      compactionMessageIds: () => new Set(),
      run: later,
      attempts: [cut, continuation, later].map(attemptFor),
    });
  assert.deepEqual(pending(true), []);
  assert.deepEqual(pending(false), lost);

  const unstarted = { ...continuation, status: "cancelled" as const };
  const chained = run(3, claudeThread, { restartContinuationOfRunId: unstarted.id });
  assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], [cutTurn], []), {
    work: lost,
    settled: false,
    runIds: [unstarted.id, cut.id],
  });
  assert.isTrue(isRestartNoteContinuation(chained, [cut, unstarted, chained], [cutTurn], []));
  for (const status of ["running", "cancelled"] as const) {
    const turns = [cutTurn, { ...turnFor(unstarted), status }];
    assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], turns, []), {
      work: lost,
      settled: false,
      runIds: [unstarted.id, cut.id],
    });
    assert.deepEqual(
      pendingWork({
        runs: [cut, unstarted, later],
        providerTurns: turns,
        compactionMessageIds: () => new Set(),
        run: later,
        attempts: [cut, unstarted, later].map(attemptFor),
      }),
      lost,
    );
  }

  const steered = { ...unstarted, activeAttemptId: RunAttemptId.make("attempt:replacement") };
  const attempts = [{ id: unstarted.activeAttemptId!, runId: steered.id }];
  const turns = [
    cutTurn,
    turnFor(unstarted),
    { ...turnFor(steered), status: "cancelled" as const },
  ];
  assert.deepEqual(restartContinuationNote(steered, [cut, steered], turns, attempts).work, []);
  assert.isFalse(isRestartNoteContinuation(chained, [cut, steered, chained], turns, attempts));
  assert.deepEqual(
    pendingWork({
      runs: [cut, steered, later],
      providerTurns: turns,
      compactionMessageIds: () => new Set(),
      run: later,
      attempts,
    }),
    [],
  );
});

// regression: #34401 Stop interrupted a parent's delegated tasks without telling its agent
it("tells the next completed turn about delegated tasks its Stop interrupted, once", () => {
  const at = (minute: number) => DateTime.makeUnsafe(`2026-10-03T10:0${minute}:00.000Z`);
  const spawning = run(1, claudeThread, {
    requestedAt: at(0),
    delegatedCompletion: { disposition: "stopped", nextGeneration: 1, delivery: null },
  });
  const task = (id: string, extra: Partial<OrchestrationV2Subagent> = {}) =>
    ({
      id: NodeId.make(id),
      runId: spawning.id,
      origin: "app_owned",
      prompt: `Run ${id}.`,
      title: null,
      status: "interrupted",
      completionDelivery: { state: "disposed", observedByRunId: null },
      completedAt: at(1),
      ...extra,
    }) as OrchestrationV2Subagent;
  const stopped = task("stopped", { title: "Build A" });
  const subagents = [
    stopped,
    task("cancelled", { cancelledRunId: RunId.make("run:child") }),
    task("finished", { status: "completed" }),
    task("delivered", { completionDelivery: { state: "delivered", observedByRunId: null } }),
  ];
  const pending = (runs: ReadonlyArray<OrchestrationV2Run>, providerThreadId = claudeThread) =>
    pendingStoppedDelegatedTasks({
      providerThreadId,
      runs,
      providerTurns: runs.map(turnFor),
      attempts: runs.map((source) => ({ id: source.activeAttemptId!, runId: source.id })),
      subagents,
      compactionMessageIds: new Set(),
    });

  assert.deepEqual(pending([spawning]), [stopped]);
  // A /clear turn starts a fresh provider thread that never saw the stopped tasks.
  assert.deepEqual(pending([spawning], codexThread), []);
  assert.equal(stoppedDelegatedTasksNote([stopped]).split("\n")[1], "- Build A (task stopped)");
  // Requested while the task was still settling, so its turn start could not see it.
  const racing = run(2, claudeThread, { requestedAt: at(0), startedAt: at(2) });
  assert.deepEqual(pending([spawning, racing]), [stopped]);
  assert.deepEqual(pending([spawning, racing, run(3, claudeThread, { requestedAt: at(2) })]), []);
  // A fresh-context turn on another provider thread never carried the note.
  assert.deepEqual(pending([spawning, run(3, codexThread, { requestedAt: at(2) })]), [stopped]);
});

it("traces a subagent's completion wake to the run that started it, past a later follow-up", () => {
  const original = run(1, claudeThread);
  const followUp = run(2, claudeThread, { delegatedTaskId: NodeId.make("node:follow-up") });
  const wake = run(3, claudeThread);
  const resumed = run(4, claudeThread, { automaticContinuationOfRunId: wake.id });
  const projection = {
    runs: [original, followUp, wake, resumed],
    messages: [
      { id: original.userMessageId, creationSource: "mcp" },
      { id: followUp.userMessageId, creationSource: "mcp" },
      {
        id: wake.userMessageId,
        creationSource: "server",
        delegatedCompletion: { parentRunId: original.id },
      },
      { id: resumed.userMessageId, creationSource: "server" },
    ],
  } as unknown as Parameters<typeof continuationSource>[1];

  assert.deepEqual(
    {
      continuation: continuationSource(resumed, projection).id,
      delegatedWork: delegatedWorkSource(resumed, projection).id,
      followUp: delegatedWorkSource(followUp, projection).id,
    },
    { continuation: followUp.id, delegatedWork: original.id, followUp: followUp.id },
  );
});

it("keeps indexed continuation roots consistent for reordered wakes, missing links and cycles", () => {
  const first = run(1, claudeThread);
  const second = run(2, claudeThread);
  const queued = run(3, claudeThread, { status: "queued" });
  const wake = run(4, claudeThread);
  const restart = run(5, claudeThread, { restartContinuationOfRunId: wake.id });
  const missing = run(6, claudeThread, { automaticContinuationOfRunId: RunId.make("absent") });
  const left = run(7, claudeThread, { automaticContinuationOfRunId: RunId.make("run:8") });
  const right = run(8, claudeThread, { automaticContinuationOfRunId: left.id });
  const projection = {
    runs: [second, first, queued, wake, restart, missing, left, right],
    messages: [wake, missing].map((r) => ({
      id: r.userMessageId,
      creationSource: "server" as const,
    })),
  };
  const index = indexContinuations(projection);
  for (const target of [restart, wake, missing, left, right]) {
    assert.equal(
      continuationSource(target, projection, index).id,
      continuationSource(target, projection).id,
    );
  }
  assert.equal(continuationSource(restart, projection, index).id, first.id);
});

it("traces an older recovery run without a continuation link to the run it recovered", () => {
  const original = run(1, claudeThread);
  const recovery = run(2, claudeThread);
  const projection = {
    runs: [original, recovery],
    messages: [
      { id: original.userMessageId, creationSource: "mcp" },
      { id: recovery.userMessageId, creationSource: "server" },
    ],
  } as unknown as Parameters<typeof continuationSource>[1];

  assert.equal(delegatedWorkSource(recovery, projection).id, original.id);
});

it("traces recoveries that inherit a follow-up's task to the message that started it", () => {
  const task = NodeId.make("node:follow-up");
  const followUp = run(1, claudeThread, { delegatedTaskId: task });
  const firstRecovery = run(2, claudeThread, {
    delegatedTaskId: task,
    restartContinuationOfRunId: followUp.id,
  });
  const secondRecovery = run(3, claudeThread, {
    delegatedTaskId: task,
    restartContinuationOfRunId: firstRecovery.id,
  });
  const projection = {
    runs: [followUp, firstRecovery, secondRecovery],
    messages: [
      { id: followUp.userMessageId, creationSource: "web" },
      { id: firstRecovery.userMessageId, creationSource: "server" },
      { id: secondRecovery.userMessageId, creationSource: "server" },
    ],
  } as unknown as Parameters<typeof continuationSource>[1];

  assert.equal(delegatedWorkSource(secondRecovery, projection).id, followUp.id);
});

type LoopGuardAbortCode = Extract<
  OrchestrationV2RunAbort["cause"],
  { readonly kind: "loop_guard" }
>["code"];
type ProviderFaultAbortCode = Extract<
  OrchestrationV2RunAbort["cause"],
  { readonly kind: "provider_fault" }
>["code"];
type RunStopCause =
  | Exclude<BackgroundWorkStop, "loop-guard">
  | LoopGuardAbortCode
  | "loop_guard_resume_blocked"
  | ProviderFaultAbortCode;

const RUN_STOP_CAUSE_EXPECTATIONS = {
  stopped: {
    backgroundStop: "stopped",
    noticeTitle: "Chat stopped",
    noticeLead: "Stopping the chat ended the agent process",
    abort: undefined,
    nextTurn: null,
  },
  tool_call_cap_exceeded: {
    backgroundStop: "loop-guard",
    noticeTitle: "Stopped by loop guard",
    noticeLead: "CodeShip's loop guard ended the agent process",
    abort: {
      cause: {
        kind: "loop_guard",
        code: "tool_call_cap_exceeded",
        role: "scheduled",
        observedCount: 151,
        limit: 150,
      },
      inFlightAtAbort: 1,
      inFlightCalls: [{ tool: "command_execution", input: "execute" }],
      calls: [{ tool: "command_execution", input: "execute", status: "unknown" }],
    },
    nextTurn: {
      includes: [
        "CodeShip's loop guard stopped your previous run",
        "the user did not stop it",
        "tool-call cap exceeded (151 of 150 tool calls, role: scheduled)",
        "1 call was in flight at the stop (command_execution:execute)",
        "Continue with the work and do not wait for the user.",
      ],
    },
  },
  turn_cap_exceeded: {
    backgroundStop: "loop-guard",
    noticeTitle: "Stopped by loop guard",
    noticeLead: "CodeShip's loop guard ended the agent process",
    abort: {
      cause: {
        kind: "loop_guard",
        code: "turn_cap_exceeded",
        role: "scheduled",
        observedCount: 41,
        limit: 40,
      },
      inFlightAtAbort: 0,
    },
    nextTurn: {
      includes: [
        "CodeShip's loop guard stopped your previous run",
        "the user did not stop it",
        "turn cap exceeded (41 of 40 turns, role: scheduled)",
        "No tool calls were in flight at the stop.",
        "Continue with the work and do not wait for the user.",
      ],
    },
  },
  thrash_circuit_breaker: {
    backgroundStop: "loop-guard",
    noticeTitle: "Stopped by loop guard",
    noticeLead: "CodeShip's loop guard ended the agent process",
    abort: {
      cause: {
        kind: "loop_guard",
        code: "thrash_circuit_breaker",
        role: "interactive",
        observedCount: 6,
        limit: 6,
      },
      inFlightAtAbort: 0,
      calls: [
        { tool: "command_execution", input: "execute", status: "failed", error: "nonzero_exit" },
      ],
    },
    nextTurn: {
      includes: [
        "CodeShip's loop guard stopped your previous run",
        "the user did not stop it",
        "thrash circuit breaker (6 of 6 matching tool failures without progress, role: interactive)",
        "No tool calls were in flight at the stop.",
        "Change your approach for the repeated failure, continue with the work, and do not wait for the user.",
      ],
    },
  },
  loop_guard_resume_blocked: {
    backgroundStop: "loop-guard",
    noticeTitle: "Stopped by loop guard",
    noticeLead: "CodeShip's loop guard ended the agent process",
    abort: {
      cause: {
        kind: "loop_guard",
        code: "tool_call_cap_exceeded",
        role: "delegated",
        observedCount: 201,
        limit: 200,
      },
      inFlightAtAbort: 0,
      resumeBlocked: true,
    },
    nextTurn: {
      includes: [
        "CodeShip's loop guard stopped your previous run",
        "the user did not stop it",
        "tool-call cap exceeded (201 of 200 tool calls, role: delegated)",
        "No tool calls were in flight at the stop.",
        "The automatic resume budget is exhausted after repeated loop-guard stops. Do not retry the same loop; summarize your progress and blockers clearly for the user or parent instead of continuing automatically.",
      ],
      excludes: ["Continue with the work and do not wait for the user."],
    },
  },
  "turn-restarted": {
    backgroundStop: "turn-restarted",
    noticeTitle: "Turn restarted",
    noticeLead: "Restarting the turn ended the agent process",
    abort: undefined,
    nextTurn: null,
  },
  "rolled-back": {
    backgroundStop: "rolled-back",
    noticeTitle: "Conversation rewound",
    noticeLead: "Rewinding the conversation ended the agent process",
    abort: undefined,
    nextTurn: null,
  },
  "server-restarted": {
    backgroundStop: "server-restarted",
    noticeTitle: "Server restarted",
    noticeLead: "The server restarted",
    abort: undefined,
    nextTurn: null,
  },
  "server-shut-down": {
    backgroundStop: "server-shut-down",
    noticeTitle: "Server shut down",
    noticeLead: "The server shut down",
    abort: undefined,
    nextTurn: null,
  },
  "process-ended": {
    backgroundStop: "process-ended",
    noticeTitle: "Agent process ended",
    noticeLead: "The agent process ended",
    abort: undefined,
    nextTurn: null,
  },
  "session-idle": {
    backgroundStop: "session-idle",
    noticeTitle: "Agent session closed",
    noticeLead: "The agent's session was closed after too long without activity",
    abort: undefined,
    nextTurn: null,
  },
  "session-failed": {
    backgroundStop: "session-failed",
    noticeTitle: "Agent session failed",
    noticeLead: "The agent's session failed",
    abort: undefined,
    nextTurn: null,
  },
  "session-closed": {
    backgroundStop: "session-closed",
    noticeTitle: "Agent session closed",
    noticeLead: "The agent's session was closed",
    abort: undefined,
    nextTurn: null,
  },
  provider_error: {
    backgroundStop: "session-failed",
    noticeTitle: "Agent session failed",
    noticeLead: "The agent's session failed",
    abort: {
      cause: { kind: "provider_fault", code: "provider_error", detail: "502 Bad Gateway" },
      inFlightAtAbort: 0,
    },
    nextTurn: null,
  },
  transport_error: {
    backgroundStop: "process-ended",
    noticeTitle: "Agent process ended",
    noticeLead: "The agent process ended",
    abort: {
      cause: { kind: "provider_fault", code: "transport_error", detail: "socket closed" },
      inFlightAtAbort: 1,
    },
    nextTurn: null,
  },
  provider_interrupted: {
    backgroundStop: "process-ended",
    noticeTitle: "Agent process ended",
    noticeLead: "The agent process ended",
    abort: {
      cause: { kind: "provider_fault", code: "provider_interrupted" },
      inFlightAtAbort: 0,
    },
    nextTurn: null,
  },
  provider_stream_lost: {
    backgroundStop: "process-ended",
    noticeTitle: "Agent process ended",
    noticeLead: "The agent process ended",
    abort: {
      cause: { kind: "provider_fault", code: "provider_stream_lost" },
      inFlightAtAbort: 1,
    },
    nextTurn: null,
  },
} satisfies Record<
  RunStopCause,
  {
    readonly backgroundStop: BackgroundWorkStop;
    readonly noticeTitle: string;
    readonly noticeLead: string;
    readonly abort: OrchestrationV2RunAbort | undefined;
    readonly nextTurn: {
      readonly includes: ReadonlyArray<string>;
      readonly excludes?: ReadonlyArray<string>;
    } | null;
  }
>;

it.each(
  Object.entries(RUN_STOP_CAUSE_EXPECTATIONS) as Array<
    [RunStopCause, (typeof RUN_STOP_CAUSE_EXPECTATIONS)[RunStopCause]]
  >,
)(
  "gives every run-ending cause explicit background-work and next-turn wording: %s",
  (_cause, expected) => {
    const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
    const ended = run(1, claudeThread, {
      status: expected.abort?.cause.kind === "provider_fault" ? "failed" : "interrupted",
      startedAt: now,
      completedAt: now,
      ...(expected.abort === undefined ? {} : { abort: expected.abort }),
    });
    const notice = backgroundWorkStoppedNotice({
      run: {
        ...ended,
        threadId: ThreadId.make("thread:run-stop-table"),
        rootNodeId: NodeId.make("node:1"),
      },
      cause: expected.backgroundStop,
      work: [{ kind: "shell", label: "vp test", id: "shell-1" }],
      stoppedAt: now,
      now,
      ordinal: 1,
    });
    assert.isDefined(notice);
    assert.equal(notice?.title, expected.noticeTitle);
    assert.isTrue(
      notice?.message.startsWith(
        `${expected.noticeLead} and stopped background work before it finished:`,
      ),
      `Expected notice message to start with "${expected.noticeLead}", got "${notice?.message}"`,
    );

    const next = run(2, claudeThread, { status: "starting", startedAt: null, completedAt: null });
    const pendingAbort = pendingLoopGuardAbort({
      runs: [ended, next],
      providerTurns: [
        { ...turnFor(ended), status: ended.status === "failed" ? "failed" : "interrupted" },
      ],
      compactionMessageIds: new Set(),
      run: next,
      attempts: [attemptFor(ended), attemptFor(next)],
    });
    const note = pendingAbort === undefined ? undefined : runAbortNextTurnNote(pendingAbort);
    const directNote =
      expected.abort === undefined ? undefined : runAbortNextTurnNote(expected.abort);
    assert.equal(note, directNote);
    if (expected.nextTurn === null) {
      assert.isUndefined(note);
    } else {
      assert.isDefined(note);
      for (const fragment of expected.nextTurn.includes) {
        assert.include(note!, fragment);
      }
      if ("excludes" in expected.nextTurn) {
        for (const fragment of expected.nextTurn.excludes) {
          assert.notInclude(note!, fragment);
        }
      }
      assert.notInclude(notice?.message ?? "", "Stopping the chat");
    }
  },
);

it.each([
  {
    name: "zero in flight ignores completed and unknown calls",
    inFlightAtAbort: 0,
    calls: [
      { tool: "command_execution", input: "execute", status: "completed" as const },
      { tool: "command_execution", input: "execute", status: "unknown" as const },
    ],
    expected: "No tool calls were in flight at the stop.",
    excludes: ["command_execution:execute"],
  },
  {
    name: "legacy abort without inFlightCalls never guesses from unknown calls or subagents",
    inFlightAtAbort: 1,
    calls: [
      { tool: "command_execution", input: "execute", status: "unknown" as const },
      { tool: "subagent", input: "delegate", status: "unknown" as const },
    ],
    expected:
      "1 call was in flight at the stop; verify whether any state-changing action took effect before repeating it.",
    excludes: ["command_execution:execute", "subagent:delegate"],
  },
  {
    name: "declined command plus cut file change names only the cut file change",
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "file_change", input: "edit" }],
    calls: [
      { tool: "command_execution", input: "execute", status: "unknown" as const },
      { tool: "command_execution", input: "execute", status: "unknown" as const },
      { tool: "file_change", input: "edit", status: "unknown" as const },
    ],
    expected:
      "1 call was in flight at the stop (file_change:edit); verify whether any state-changing action took effect before repeating it.",
    excludes: ["command_execution:execute"],
  },
  {
    name: "running subagent plus cut command names only the command",
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "command_execution", input: "execute" }],
    calls: [
      { tool: "subagent", input: "delegate", status: "unknown" as const },
      { tool: "command_execution", input: "execute", status: "unknown" as const },
    ],
    expected:
      "1 call was in flight at the stop (command_execution:execute); verify whether any state-changing action took effect before repeating it.",
    excludes: ["subagent:delegate"],
  },
  {
    name: "running subagent in calls plus open command evicted from calls names only the command",
    inFlightAtAbort: 1,
    inFlightCalls: [{ tool: "command_execution", input: "execute" }],
    calls: [
      { tool: "subagent", input: "delegate", status: "unknown" as const },
      { tool: "file_change", input: "edit", status: "completed" as const },
      { tool: "file_search", input: "search", status: "completed" as const },
    ],
    expected:
      "1 call was in flight at the stop (command_execution:execute); verify whether any state-changing action took effect before repeating it.",
    excludes: ["subagent:delegate"],
  },
  {
    name: "exact example list matches count",
    inFlightAtAbort: 2,
    inFlightCalls: [
      { tool: "command_execution", input: "execute" },
      { tool: "file_change", input: "edit" },
    ],
    calls: [
      { tool: "command_execution", input: "execute", status: "unknown" as const },
      { tool: "file_change", input: "edit", status: "unknown" as const },
    ],
    expected:
      "2 calls were in flight at the stop (command_execution:execute, file_change:edit); verify whether any state-changing action took effect before repeating it.",
    excludes: [],
  },
  {
    name: "six parallel cut calls with 3-entry inFlightCalls sample says including",
    inFlightAtAbort: 6,
    inFlightCalls: [
      { tool: "command_execution", input: "execute" },
      { tool: "file_change", input: "edit" },
      { tool: "file_search", input: "search" },
    ],
    calls: [
      { tool: "command_execution", input: "execute", status: "unknown" as const },
      { tool: "file_change", input: "edit", status: "unknown" as const },
      { tool: "file_search", input: "search", status: "unknown" as const },
    ],
    expected:
      "6 calls were in flight at the stop (including command_execution:execute, file_change:edit, file_search:search); verify whether any state-changing action took effect before repeating it.",
    excludes: [],
  },
] as const)(
  "formats loop-guard in-flight counts from inFlightAtAbort and inFlightCalls: $name",
  (row) => {
    const note = runAbortNextTurnNote({
      cause: {
        kind: "loop_guard",
        code: "tool_call_cap_exceeded",
        role: "scheduled",
        observedCount: 151,
        limit: 150,
      },
      inFlightAtAbort: row.inFlightAtAbort,
      ...("inFlightCalls" in row ? { inFlightCalls: row.inFlightCalls } : {}),
      calls: row.calls,
    });
    assert.isDefined(note);
    assert.include(note!, row.expected);
    for (const fragment of row.excludes) {
      assert.notInclude(note!, fragment);
    }
  },
);

const loopGuardBoundaryCases = (): ReadonlyArray<{
  readonly name: string;
  readonly input: Parameters<typeof pendingLoopGuardAbort>[0];
  readonly expected: OrchestrationV2RunAbort | undefined;
}> => {
  const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
  const guardAbort: OrchestrationV2RunAbort = {
    cause: {
      kind: "loop_guard",
      code: "tool_call_cap_exceeded",
      role: "scheduled",
      observedCount: 151,
      limit: 150,
    },
    inFlightAtAbort: 2,
    calls: [
      { tool: "command_execution", input: "execute", status: "unknown" },
      { tool: "file_change", input: "edit", status: "unknown" },
    ],
  };
  const guarded = run(1, claudeThread, {
    status: "interrupted",
    startedAt: now,
    completedAt: now,
    abort: guardAbort,
  });
  const compact = run(2, claudeThread, { status: "completed", startedAt: now, completedAt: now });
  const failedBeforePrompt = run(3, claudeThread, {
    status: "failed",
    startedAt: now,
    completedAt: now,
  });
  const target = run(4, claudeThread, { status: "starting", startedAt: null, completedAt: null });
  const completedNext = {
    ...target,
    status: "completed" as const,
    startedAt: now,
    completedAt: now,
  };
  const userStoppedNext = {
    ...target,
    status: "interrupted" as const,
    startedAt: now,
    completedAt: now,
  };
  const third = run(5, claudeThread, { status: "starting", startedAt: null, completedAt: null });
  const cleared = run(2, codexThread, {
    freshContext: true,
    status: "starting",
    startedAt: null,
    completedAt: null,
  });
  const sideThread = ProviderThreadId.make("provider-thread:side-scheduled");
  const mainCompleted = run(1, claudeThread, {
    status: "completed",
    startedAt: now,
    completedAt: now,
  });
  const sideGuarded = run(2, sideThread, {
    freshContext: true,
    status: "interrupted",
    startedAt: now,
    completedAt: now,
    abort: guardAbort,
  });
  const mainNext = run(3, claudeThread, { status: "starting", startedAt: null, completedAt: null });
  const rolledBack = { ...guarded, status: "rolled_back" as const };
  const otherAccountThread = ProviderThreadId.make("provider-thread:claude-other");
  const failoverNext = run(2, otherAccountThread, {
    status: "starting",
    startedAt: null,
    completedAt: null,
  });
  const firstAttempt = RunAttemptId.make("attempt:4a");
  const secondAttempt = RunAttemptId.make("attempt:4b");
  const steered = run(4, claudeThread, {
    activeAttemptId: secondAttempt,
    status: "starting",
    startedAt: null,
    completedAt: null,
  });
  return [
    {
      name: "compaction itself does not receive the note",
      input: {
        runs: [guarded, compact],
        providerTurns: [{ ...turnFor(guarded), status: "interrupted" as const }],
        compactionMessageIds: new Set<string>([compact.userMessageId]),
        run: compact,
        attempts: [attemptFor(guarded), attemptFor(compact)],
      },
      expected: undefined,
    },
    {
      name: "compaction and prompt-dropped failed start do not consume the note",
      input: {
        runs: [guarded, compact, failedBeforePrompt, target],
        providerTurns: [
          { ...turnFor(guarded), status: "interrupted" as const },
          turnFor(compact),
          {
            ...turnFor(failedBeforePrompt),
            status: "failed" as const,
            promptDropped: true as const,
          },
        ],
        compactionMessageIds: new Set<string>([compact.userMessageId]),
        run: target,
        attempts: [guarded, compact, failedBeforePrompt, target].map(attemptFor),
      },
      expected: guardAbort,
    },
    {
      name: "completed follow-up run consumes the note so later runs do not repeat it",
      input: {
        runs: [guarded, completedNext, third],
        providerTurns: [
          { ...turnFor(guarded), status: "interrupted" as const },
          turnFor(completedNext),
        ],
        compactionMessageIds: new Set<string>(),
        run: third,
        attempts: [guarded, completedNext, third].map(attemptFor),
      },
      expected: undefined,
    },
    {
      name: "attempt marked loopGuardNoteSkipped does not consume the note before the next prompt",
      input: {
        runs: [guarded, completedNext, third],
        providerTurns: [
          { ...turnFor(guarded), status: "interrupted" as const },
          turnFor(completedNext),
        ],
        compactionMessageIds: new Set<string>(),
        run: third,
        attempts: [
          attemptFor(guarded),
          { ...attemptFor(completedNext), loopGuardNoteSkipped: true as const },
          attemptFor(third),
        ],
      },
      expected: guardAbort,
    },
    {
      name: "user Stop on a delivered skipped-note wake still clears the earlier guard note",
      input: {
        runs: [guarded, userStoppedNext, third],
        providerTurns: [
          { ...turnFor(guarded), status: "interrupted" as const },
          { ...turnFor(userStoppedNext), status: "interrupted" as const },
        ],
        compactionMessageIds: new Set<string>(),
        run: third,
        attempts: [
          attemptFor(guarded),
          { ...attemptFor(userStoppedNext), loopGuardNoteSkipped: true as const },
          attemptFor(third),
        ],
      },
      expected: undefined,
    },
    {
      name: "user-stopped follow-up run clears the prior guard note",
      input: {
        runs: [guarded, userStoppedNext, third],
        providerTurns: [
          { ...turnFor(guarded), status: "interrupted" as const },
          { ...turnFor(userStoppedNext), status: "interrupted" as const },
        ],
        compactionMessageIds: new Set<string>(),
        run: third,
        attempts: [guarded, userStoppedNext, third].map(attemptFor),
      },
      expected: undefined,
    },
    {
      name: "/clear fresh-context run starts clean without prior guard note",
      input: {
        runs: [guarded, cleared],
        providerTurns: [{ ...turnFor(guarded), status: "interrupted" as const }],
        compactionMessageIds: new Set<string>(),
        run: cleared,
        attempts: [guarded, cleared].map(attemptFor),
      },
      expected: undefined,
    },
    {
      name: "fresh-context side scheduled run does not leak onto the main conversation",
      input: {
        runs: [mainCompleted, sideGuarded, mainNext],
        providerTurns: [
          turnFor(mainCompleted),
          { ...turnFor(sideGuarded), status: "interrupted" as const },
        ],
        compactionMessageIds: new Set<string>(),
        run: mainNext,
        attempts: [mainCompleted, sideGuarded, mainNext].map(attemptFor),
      },
      expected: undefined,
    },
    {
      name: "rolled-back guard-aborted run produces no note",
      input: {
        runs: [rolledBack, target],
        providerTurns: [{ ...turnFor(rolledBack), status: "interrupted" as const }],
        compactionMessageIds: new Set<string>(),
        run: target,
        attempts: [rolledBack, target].map(attemptFor),
      },
      expected: undefined,
    },
    {
      name: "account failover on the same native conversation keeps the note",
      input: {
        runs: [guarded, failoverNext],
        providerTurns: [{ ...turnFor(guarded), status: "interrupted" as const }],
        compactionMessageIds: new Set<string>(),
        conversation: new Set([claudeThread, otherAccountThread]),
        run: failoverNext,
        attempts: [guarded, failoverNext].map(attemptFor),
      },
      expected: guardAbort,
    },
    {
      name: "broken-thread handoff bridges the note to the new provider thread",
      input: {
        runs: [guarded, failoverNext],
        providerTurns: [{ ...turnFor(guarded), status: "interrupted" as const }],
        compactionMessageIds: new Set<string>(),
        handoffSourceProviderThreadIds: new Set([claudeThread]),
        run: failoverNext,
        attempts: [guarded, failoverNext].map(attemptFor),
      },
      expected: guardAbort,
    },
    {
      name: "second attempt of a run whose first attempt delivered the prompt does not repeat the note",
      input: {
        runs: [guarded, steered],
        providerTurns: [
          { ...turnFor(guarded), status: "interrupted" as const },
          {
            runAttemptId: firstAttempt,
            providerThreadId: claudeThread,
            status: "completed" as const,
          },
        ],
        compactionMessageIds: new Set<string>(),
        run: steered,
        attempts: [
          attemptFor(guarded),
          { id: firstAttempt, runId: steered.id },
          { id: secondAttempt, runId: steered.id },
        ],
      },
      expected: undefined,
    },
  ];
};

it.each(loopGuardBoundaryCases())(
  "delivers the loop-guard note once and respects boundaries: $name",
  ({ input, expected }) => {
    assert.deepEqual(pendingLoopGuardAbort(input), expected);
  },
);
