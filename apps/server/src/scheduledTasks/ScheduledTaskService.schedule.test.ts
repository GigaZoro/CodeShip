import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MemoryShortage } from "@t3tools/contracts/hostMemory";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hasIncludedUsage } from "@t3tools/shared/usageLimits";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import * as AutoQuotaRoutingModule from "../orchestration-v2/AutoQuotaRouting.ts";
import { quotaEvidenceKey } from "../orchestration-v2/AutoQuotaShadow.ts";
import { codexWorkspaceFunding } from "../provider/CodexProvider.ts";
import { AutoQuotaRouting } from "../orchestration-v2/AutoQuotaRouting.ts";
import { OrchestratorAutoRouteUnavailableError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { vi } from "vite-plus/test";
import { originalDemandId } from "../orchestration-v2/demandId.ts";
import {
  HERE_ENVIRONMENT_ID,
  layerSharedTaskDependencies,
  finishedRuns,
} from "./sharedTaskTestLayers.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as RunConditionCheck from "./RunConditionCheck.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import { refuseNewWorktree } from "../peer/RepoConcurrencyAdmission.testkit.ts";
import { UpdateDrain } from "../cloud/updateDrain.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect("rejects a stale form save after deletion while preserving explicit-id creates", () =>
  Effect.gen(function* () {
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ServerSettings.layerTest(),
      MemoryAdmission.layerTest(),
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      layerSharedTaskDependencies(),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        id: "scheduled-task:edit-after-delete",
        title: "Review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-stale-schedule",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const created = yield* service.upsert(input, ScheduledTaskService.CHANGED_IN_APP);
      const edit = yield* decodeUpsertInput({
        ...input,
        requireExisting: true,
        expectedRevision: created.task.revision,
        title: "Edited",
      });
      expect((yield* service.upsert(edit, ScheduledTaskService.CHANGED_IN_APP)).task.title).toBe(
        "Edited",
      );
      yield* service.delete({ id: created.task.id });

      const failure = yield* service
        .upsert(edit, ScheduledTaskService.CHANGED_IN_APP)
        .pipe(Effect.flip);
      expect(failure.message).toBe("Schedule task not found.");
      expect((yield* service.list()).tasks).toEqual([]);

      expect((yield* service.upsert(input, ScheduledTaskService.CHANGED_IN_APP)).task.id).toBe(
        created.task.id,
      );
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("preserves a due run when a save only pads the scheduled hour", () =>
  Effect.gen(function* () {
    const dueAt = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) - 1_000);

    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ServerSettings.layerTest(),
      MemoryAdmission.layerTest(),
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      layerSharedTaskDependencies(),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        commandId: "schedule-time-format",
        title: "Morning review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "9:00" },
        projectId: "project-schedule-time-format",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        creationSource: "mcp",
      });
      const created = yield* service.upsert(input, ScheduledTaskService.CHANGED_IN_APP);
      const expectedDueAt = DateTime.formatIso(DateTime.toUtc(dueAt));
      expect(created.task.nextRunAt).toBe(expectedDueAt);

      yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) + 1_000);
      const update = yield* decodeUpsertInput({
        ...input,
        id: created.task.id,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const updated = yield* service.upsert(update, ScheduledTaskService.CHANGED_IN_APP);
      expect(updated.task.nextRunAt).toBe(expectedDueAt);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expectedDueAt);

      const rescheduled = yield* service.upsert(
        {
          ...update,
          schedule: { type: "fixed_time", timeOfDay: "09:30" },
        },
        ScheduledTaskService.CHANGED_IN_APP,
      );
      expect(rescheduled.task.nextRunAt).toBe(
        DateTime.formatIso(DateTime.toUtc(DateTime.add(dueAt, { minutes: 30 }))),
      );
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps the task list order when a toggle or edit rewrites updated_at", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ServerSettings.layerTest(),
      MemoryAdmission.layerTest(),
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      layerSharedTaskDependencies(),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = (id: string) => ({
        id,
        title: id,
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-stable-order",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const listedIds = service
        .list()
        .pipe(Effect.map(({ tasks }) => tasks.map((task) => String(task.id))));

      const older = yield* service.upsert(
        yield* decodeUpsertInput(input("scheduled-task:older")),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* TestClock.adjust("1 second");
      yield* service.upsert(
        yield* decodeUpsertInput(input("scheduled-task:newer")),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const order = ["scheduled-task:newer", "scheduled-task:older"];
      expect(yield* listedIds).toEqual(order);

      yield* TestClock.adjust("1 second");
      const toggled = yield* service.setEnabled(
        { id: older.task.id, enabled: false },
        ScheduledTaskService.CHANGED_IN_APP,
      );
      expect(toggled.task.updatedAt > older.task.updatedAt).toBe(true);
      expect(yield* listedIds).toEqual(order);

      yield* TestClock.adjust("1 second");
      const edit = {
        ...input(older.task.id),
        requireExisting: true,
        expectedRevision: toggled.task.revision,
        title: "Edited",
      };
      yield* service.upsert(
        yield* decodeUpsertInput({ ...edit, enabled: false }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      expect(yield* listedIds).toEqual(order);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps one queued occurrence of a recurring task while its bound thread is busy", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    // The bound thread's own run never finishes, so every scheduled send lands
    // in its queue and stays there.
    const activeRun = {
      id: RunId.make("run:busy"),
      status: "running",
      userMessageId: MessageId.make("message:busy"),
    } as OrchestrationV2Run;
    const thread = yield* Ref.make<{
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    }>({ runs: [activeRun], messages: [] });
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const sql = yield* SqlClient.SqlClient;
    const outcomeDuringLookup = yield* Ref.make(false);
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ServerSettings.layerTest(),
      MemoryAdmission.layerTest(),
      layerSharedTaskDependencies(),
      ManagedPolicy.layerTest(),
      // Capture the poll pass so the test drives each due interval directly.
      Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.modify(thread, (current) => {
            const run = {
              id: RunId.make(`run:${input.messageId}`),
              status: "queued",
              userMessageId: input.messageId,
            } as OrchestrationV2Run;
            const message = {
              id: input.messageId,
              threadId: input.threadId,
              runId: run.id,
              role: "user",
              text: input.text,
              ...(input.scheduledTaskId === undefined
                ? {}
                : { scheduledTaskId: input.scheduledTaskId }),
            } as OrchestrationV2ConversationMessage;
            return [
              {
                delivery: "queued",
                run,
                message,
              } as ThreadManagementService.ThreadManagementSendResult,
              { runs: [...current.runs, run], messages: [...current.messages, message] },
            ];
          }),
        getThreadRecords: (_id, fields) =>
          Effect.gen(function* () {
            if (
              fields.some((field) => field === "messages") &&
              (yield* Ref.get(outcomeDuringLookup))
            ) {
              yield* Ref.set(outcomeDuringLookup, false);
              yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
                last_run_error = 'Provider failed' WHERE task_id = 'scheduled-task:busy-thread'`;
            }
            return (yield* Ref.get(thread)) as never;
          }).pipe(Effect.orDie),
        getThreadShell: () =>
          Effect.succeed({
            projectId: "project-busy-thread",
            deletedAt: null,
            archivedAt: null,
          } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeUpsertInput({
          id: "scheduled-task:busy-thread",
          title: "Check progress",
          prompt: "Check progress",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project-busy-thread",
          threadId: "thread:busy",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      // One live subscription for the whole test: each state below must reach it as it happens.
      const emissions = yield* Queue.unbounded<ScheduledTask | undefined>();
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) =>
          Queue.offer(
            emissions,
            tasks.find((candidate) => candidate.id === task.id),
          ),
        ),
        Effect.forkChild,
      );
      const emitted = (matches: (current: ScheduledTask) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const current = yield* Queue.take(emissions);
            if (current !== undefined && matches(current)) return current;
          }
        });

      for (let interval = 0; interval < 3; interval++) {
        yield* TestClock.adjust("61 seconds");
        yield* Effect.flatten(Ref.get(runDueWork));
      }
      // A skip without an error is routine.
      const [afterQuietSkips] = (yield* service.list()).tasks;
      const quiet = yield* emitted((current) => current.nextRunAt === afterQuietSkips?.nextRunAt);
      expect(quiet.runCount).toBe(1);
      expect(quiet.lastOccurrenceSkippedWithError).toBeUndefined();
      expect(quiet.lastActualRunFailed).toBe(false);

      const queuedOccurrencesOf = (taskId: typeof task.id) =>
        Ref.get(thread).pipe(
          Effect.map(
            ({ runs, messages }) =>
              runs
                .filter((run) => run.status === "queued")
                .map((run) => messages.find((message) => message.id === run.userMessageId))
                .filter((message) => message?.scheduledTaskId === taskId).length,
          ),
        );
      const queuedOccurrences = queuedOccurrencesOf(task.id);
      expect(yield* queuedOccurrences).toBe(1);
      // Skipped intervals still move the schedule forward.
      const [listed] = (yield* service.list()).tasks;
      expect(Date.parse(listed?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse("2026-07-01T09:03:03.000Z"),
      );

      yield* Ref.update(thread, (current) => ({
        ...current,
        runs: current.runs.map((run) =>
          run.status === "queued" ? { ...run, queueHeld: true } : run,
        ),
      }));
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      const [blocked] = (yield* service.list()).tasks;
      expect(blocked?.lastRunStatus).toBe("failed");
      expect(blocked?.lastRunError).toBe(
        "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.",
      );
      // The skip's own error follows a run that succeeded, so the task is not failing.
      const skippedAfterSuccess = yield* emitted(
        (current) => current.lastOccurrenceSkippedWithError === true,
      );
      expect(skippedAfterSuccess.lastActualRunFailed).toBe(false);
      expect(skippedAfterSuccess.runSummary?.outcomes[0]).toBe("skipped");
      expect(skippedAfterSuccess.runSummary?.lastSucceededAt).toBe(quiet.lastRunAt);

      // Released but still queued behind the busy run: the next skip is quiet and the row keeps
      // the held error, which is still not a failed run.
      yield* Ref.update(thread, (current) => ({
        ...current,
        runs: current.runs.map((run) =>
          run.status === "queued" ? { ...run, queueHeld: false } : run,
        ),
      }));
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      const [quietAfterHeld] = (yield* service.list()).tasks;
      const released = yield* emitted((current) => current.nextRunAt === quietAfterHeld?.nextRunAt);
      expect(released.lastOccurrenceSkippedWithError).toBeUndefined();
      expect(released.lastRunStatus).toBe("failed");
      expect(released.lastActualRunFailed).toBe(false);
      yield* Ref.update(thread, (current) => ({
        ...current,
        runs: current.runs.map((run) =>
          run.status === "queued" ? { ...run, queueHeld: true } : run,
        ),
      }));
      expect(yield* queuedOccurrences).toBe(1);

      // The prior run can finish while the poll is looking up its held occurrence.
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL
        WHERE task_id = ${task.id}`;
      yield* Ref.set(outcomeDuringLookup, true);
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      const [raced] = (yield* service.list()).tasks;
      expect(raced?.lastRunStatus).toBe("failed");
      expect(raced?.lastRunError).toBe("Provider failed");
      expect(Date.parse(raced?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse(blocked?.nextRunAt ?? ""),
      );
      const failedBeforeSkip = yield* emitted(
        (current) => current.lastRunError === "Provider failed",
      );
      expect(failedBeforeSkip.lastOccurrenceSkippedWithError).toBe(true);
      expect(failedBeforeSkip.lastActualRunFailed).toBe(true);

      // A later error skip keeps the real failure's error instead of writing its own over it.
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      const skippedAgain = yield* emitted(
        (current) => Date.parse(current.nextRunAt ?? "") > Date.parse(raced?.nextRunAt ?? ""),
      );
      expect(skippedAgain.lastRunError).toBe("Provider failed");
      expect(skippedAgain.lastOccurrenceSkippedWithError).toBe(true);
      expect(skippedAgain.lastActualRunFailed).toBe(true);

      // Run now is an explicit request, so it still queues behind the held one.
      yield* service.runNow({ id: task.id });
      expect(yield* queuedOccurrences).toBe(2);

      // Once the queued copies start, the next interval sends again.
      yield* Ref.update(thread, (current) => ({
        ...current,
        runs: current.runs.map((run) =>
          run.status === "queued" ? ({ ...run, status: "running" } as OrchestrationV2Run) : run,
        ),
      }));
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* queuedOccurrences).toBe(1);
      const [resumed] = (yield* service.list()).tasks;
      expect(resumed?.lastRunStatus).toBe("succeeded");
      expect(resumed?.lastRunError).toBeNull();

      // A one-time task's only scheduled occurrence still sends behind a queued Run now.
      const { task: once } = yield* service.upsert(
        yield* decodeUpsertInput({
          id: "scheduled-task:busy-thread-once",
          title: "Check once",
          prompt: "Check once",
          enabled: true,
          schedule: { type: "once", runAt: "2026-07-01T09:09:00.000Z" },
          projectId: "project-busy-thread",
          threadId: "thread:busy",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* service.runNow({ id: once.id });
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* queuedOccurrencesOf(once.id)).toBe(2);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "idle polls still wake for tasks saved later, recorded due times, and beside far-future tasks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const launched = yield* Deferred.make<string>();
      const layerDependencies = Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        ServerSettings.layerTest(),
        MemoryAdmission.layerTest(),
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Deferred.succeed(launched, input.title).pipe(
              Effect.as({ threadId: "thread-idle-poll", resumed: false } as never),
            ),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        layerSharedTaskDependencies(),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        // The first poll finds no tasks and remembers that nothing is due.
        yield* TestClock.adjust("6 seconds");
        // Its year-10000+ next run sorts first as text; it must not hide the task below.
        yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Far future",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 3e14 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const created = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Idle poll",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        // This poll records the new task's due time; the later ones must still fire it.
        yield* TestClock.adjust("6 seconds");
        yield* TestClock.adjust("60 seconds");
        expect(yield* Deferred.await(launched)).toBe(created.task.title);
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { drain: "90 minutes", launches: 1, run: { outcome: "succeeded" } },
  { drain: "6 hours", launches: 1, run: { outcome: "succeeded" } },
  { drain: "14 hours", launches: 0, run: { outcome: "skipped", skipReason: "next_run_sooner" } },
] as const)(
  "never counts a fixed-time run an update's drain held for $drain as missed",
  ({ drain, launches, run }) =>
    Effect.gen(function* () {
      const at = (day: number, hour: number) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 7, day, hour, minute: 0, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      const isoAt = (day: number, hour: number) =>
        DateTime.formatIso(DateTime.toUtc(at(day, hour)));
      yield* TestClock.setTime(DateTime.toEpochMillis(at(1, 6)));
      const launched = yield* Ref.make(0);
      const layer = runHistoryLayer(() =>
        Ref.update(launched, (count) => count + 1).pipe(
          Effect.as({ threadId: ThreadId.make("thread-held"), resumed: false } as never),
        ),
      );
      // The update drains running turns past the task's time, then installs and restarts.
      const task = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* historyTask("Held by drain", { catchUpMissedRun: false }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* TestClock.adjust(drain);
        expect(yield* Ref.get(launched)).toBe(0);
        return task;
      }).pipe(
        Effect.provide(layer),
        Effect.provideServiceEffect(
          UpdateDrain,
          SubscriptionRef.make({ holders: 1, peopleHolders: 1, admitting: 0 }),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const settled = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some(
              (entry) => entry.nextRunAt === isoAt(2, 7) && entry.lastRunStatus !== "running",
            ),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("6 seconds");
        yield* Fiber.join(settled);
        expect(yield* Ref.get(launched)).toBe(launches);
        expect((yield* service.listRuns({ id: task.id })).runs).toMatchObject([
          { ...run, scheduledFor: isoAt(1, 7) },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("runs a fixed-time run an update held once a restart cut its run condition", () =>
  Effect.gen(function* () {
    const at = (day: number, hour: number) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day, hour, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const isoAt = (day: number, hour: number) => DateTime.formatIso(DateTime.toUtc(at(day, hour)));
    yield* TestClock.setTime(DateTime.toEpochMillis(at(1, 6)));
    const launched = yield* Ref.make(0);
    const firstCheck = yield* Deferred.make<void>();
    const layer = runHistoryLayer(
      () =>
        Ref.update(launched, (count) => count + 1).pipe(
          Effect.as({ threadId: ThreadId.make("thread-held"), resumed: false } as never),
        ),
      Layer.empty,
      MemoryAdmission.layerTest(),
      layerSharedTaskDependencies(
        [
          {
            id: "project-run-history",
            title: "Run history",
            workspaceRoot: "/work/run-history",
            canonicalKey: null,
          },
        ],
        undefined,
        // The first check never answers: a restart cuts it.
        Layer.mock(RunConditionCheck.RunConditionCheck)({
          run: () =>
            Deferred.succeed(firstCheck, undefined).pipe(
              Effect.flatMap((first) =>
                first
                  ? Effect.never
                  : Effect.succeed({ outcome: "run", failure: null, exitCode: 0, detail: null }),
              ),
            ),
        }),
      ),
    );
    const task = yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* historyTask("Held, then cut", {
          catchUpMissedRun: false,
          runCondition: { command: "node ~/check.mjs" },
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* TestClock.adjust("90 minutes");
      return task;
    }).pipe(
      Effect.provide(layer),
      Effect.provideServiceEffect(
        UpdateDrain,
        SubscriptionRef.make({ holders: 1, peopleHolders: 1, admitting: 0 }),
      ),
    );

    yield* Effect.gen(function* () {
      yield* TestClock.adjust("6 seconds");
      yield* Deferred.await(firstCheck);
    }).pipe(Effect.provide(layer));

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const settled = yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) =>
          tasks.some(
            (entry) => entry.nextRunAt === isoAt(2, 7) && entry.lastRunStatus !== "running",
          ),
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("6 seconds");
      yield* Fiber.join(settled);
      expect(yield* Ref.get(launched)).toBe(1);
      expect((yield* service.listRuns({ id: task.id })).runs).toMatchObject([
        { outcome: "succeeded", scheduledFor: isoAt(1, 7) },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const runHistoryLayer = (
  launch: ThreadLaunchService.ThreadLaunchService["Service"]["launch"],
  accountRouting: Layer.Layer<never> = Layer.empty,
  memory: Layer.Layer<MemoryAdmission.MemoryAdmission> = MemoryAdmission.layerTest(),
  sharedDependencies: ReturnType<
    typeof layerSharedTaskDependencies
  > = layerSharedTaskDependencies(),
  threads = Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  repoAdmission: Layer.Layer<RepoConcurrencyAdmission.RepoConcurrencyAdmission> = RepoConcurrencyAdmission.layerTest(),
) =>
  ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        ServerSettings.layerTest(),
        memory,
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch,
          isNonGitProject: () => Effect.succeed(false),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        threads,
        sharedDependencies,
        Layer.mock(SecretRequests.SecretRequests)({}),
        accountRouting,
        repoAdmission,
      ),
    ),
  );

const historyTask = (title: string, overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    title,
    prompt: "Publish today's lessons.",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "07:00" },
    projectId: "project-run-history",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "claude_primary", model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

it.effect(
  "catches up a daily run missed while the app was off once, and records skipped fires",
  () =>
    Effect.gen(function* () {
      const at = (day: number, hour: number) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 11, day, hour, minute: 0, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      const isoAt = (day: number, hour: number) =>
        DateTime.formatIso(DateTime.toUtc(at(day, hour)));
      yield* TestClock.setTime(DateTime.toEpochMillis(at(10, 12)));
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const prompts = yield* Ref.make<ReadonlyArray<string | null | undefined>>([]);
      const layer = runHistoryLayer((input) =>
        Ref.update(launched, (titles) => [...titles, input.title]).pipe(
          Effect.andThen(Ref.update(prompts, (ids) => [...ids, input.initialMessage?.messageId])),
          Effect.as({ threadId: ThreadId.make("thread-caught-up"), resumed: false } as never),
        ),
      );
      const { daily, off, weekly } = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const daily = (yield* service.upsert(
          yield* historyTask("Daily"),
          ScheduledTaskService.CHANGED_IN_APP,
        )).task;
        const off = (yield* service.upsert(
          yield* historyTask("No catch-up", { catchUpMissedRun: false }),
          ScheduledTaskService.CHANGED_IN_APP,
        )).task;
        const weekly = (yield* service.upsert(
          yield* historyTask("Mondays", {
            schedule: { type: "fixed_time", timeOfDay: "07:00", weekdays: [1] },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        )).task;
        return { daily, off, weekly };
      }).pipe(Effect.provide(layer));
      expect([daily, off, weekly].map((task) => task.catchUpMissedRun)).toEqual([
        true,
        false,
        true,
      ]);

      // The app is off from the 10th until 09:00 on the 13th: three daily times pass.
      yield* TestClock.setTime(DateTime.toEpochMillis(at(13, 9)));
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const settled = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.every(
              (task) =>
                task.id === weekly.id ||
                (task.nextRunAt === isoAt(14, 7) && task.lastRunStatus !== "running"),
            ),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("6 seconds");
        yield* Fiber.join(settled);

        expect(yield* Ref.get(launched)).toEqual(["Daily"]);
        const [caughtUp] = (yield* service.listRuns({ id: daily.id })).runs;
        expect(caughtUp).toMatchObject({
          trigger: "catch_up",
          scheduledFor: isoAt(13, 7),
          outcome: "succeeded",
          threadId: "thread-caught-up",
          failover: null,
        });
        // It launches under its scheduled fire's key, where startup recovery looks for its prompt.
        expect(yield* Ref.get(prompts)).toEqual([
          `scheduled-task-message:${caughtUp?.id.replace(/:catch_up$/, ":scheduled")}`,
        ]);
        expect((yield* service.listRuns({ id: off.id })).runs).toMatchObject([
          { outcome: "skipped", skipReason: "missed", scheduledFor: isoAt(13, 7) },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "catches up a weekly or weekday run missed while the app was off once, unless the next run is sooner",
  () =>
    Effect.gen(function* () {
      const at = (day: number, hour: number) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 11, day, hour, minute: 0, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      const isoAt = (day: number, hour: number) =>
        DateTime.formatIso(DateTime.toUtc(at(day, hour)));
      // Sunday 2026-11-08.
      yield* TestClock.setTime(DateTime.toEpochMillis(at(8, 12)));
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = runHistoryLayer((input) =>
        Ref.update(launched, (titles) => [...titles, input.title]).pipe(
          Effect.as({ threadId: ThreadId.make("thread-caught-up"), resumed: false } as never),
        ),
      );
      const { weekly, weekdays } = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const weekly = (yield* service.upsert(
          yield* historyTask("Mondays", {
            schedule: { type: "fixed_time", timeOfDay: "07:00", weekdays: [1] },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        )).task;
        const weekdays = (yield* service.upsert(
          yield* historyTask("Weekdays", {
            schedule: { type: "fixed_time", timeOfDay: "07:00", weekdays: [1, 2, 3, 4, 5] },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        )).task;
        return { weekly, weekdays };
      }).pipe(Effect.provide(layer));
      expect([weekly.catchUpMissedRun, weekdays.catchUpMissedRun]).toEqual([true, true]);

      // The app is off until `day` `hour`, then settles until both tasks wait for their next runs.
      // The clock moves before the service starts: a running scheduler would fire on time.
      const backAt = (day: number, hour: number, next: { weekly: string; weekdays: string }) =>
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const settled = yield* service.subscribeList().pipe(
            Stream.filter(({ tasks }) =>
              tasks.every(
                (task) =>
                  task.nextRunAt === (task.id === weekly.id ? next.weekly : next.weekdays) &&
                  task.lastRunStatus !== "running",
              ),
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* TestClock.adjust("6 seconds");
          yield* Fiber.join(settled);
          const [weeklyRun] = (yield* service.listRuns({ id: weekly.id })).runs;
          const [weekdaysRun] = (yield* service.listRuns({ id: weekdays.id })).runs;
          return { weeklyRun, weekdaysRun };
        }).pipe(Effect.provide(layer), (started) =>
          TestClock.setTime(DateTime.toEpochMillis(at(day, hour))).pipe(Effect.andThen(started)),
        );

      // Monday 20:00: Monday's run is 13 hours late, and the weekly task's next is a week off;
      // the weekday task's next run, Tuesday 07:00, is sooner.
      const monday = yield* backAt(9, 20, { weekly: isoAt(16, 7), weekdays: isoAt(10, 7) });
      expect(yield* Ref.get(launched)).toEqual(["Mondays"]);
      expect(monday.weeklyRun).toMatchObject({
        trigger: "catch_up",
        scheduledFor: isoAt(9, 7),
        outcome: "succeeded",
      });
      expect(monday.weekdaysRun).toMatchObject({
        outcome: "skipped",
        skipReason: "next_run_sooner",
        scheduledFor: isoAt(9, 7),
      });

      // Saturday 12:00: Friday's run is 29 hours late and the next one is Monday, 43 hours off.
      const saturday = yield* backAt(14, 12, { weekly: isoAt(16, 7), weekdays: isoAt(16, 7) });
      expect(yield* Ref.get(launched)).toEqual(["Mondays", "Weekdays"]);
      expect(saturday.weekdaysRun).toMatchObject({
        trigger: "catch_up",
        scheduledFor: isoAt(13, 7),
        outcome: "succeeded",
      });

      // Sunday 2026-11-22 20:00: both missed runs are days old and Monday 07:00 is 11 hours off.
      const sunday = yield* backAt(22, 20, { weekly: isoAt(23, 7), weekdays: isoAt(23, 7) });
      expect(yield* Ref.get(launched)).toEqual(["Mondays", "Weekdays"]);
      expect(sunday.weeklyRun).toMatchObject({
        outcome: "skipped",
        skipReason: "next_run_sooner",
        scheduledFor: isoAt(16, 7),
      });
      expect(sunday.weekdaysRun).toMatchObject({
        outcome: "skipped",
        skipReason: "next_run_sooner",
        scheduledFor: isoAt(20, 7),
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps a run that failed before it had a thread, next to the run after it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
    const attempts = yield* Ref.make(0);
    const layer = runHistoryLayer(() =>
      Ref.updateAndGet(attempts, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 1
            ? Effect.die(new Error("Claude is out of usage until Friday."))
            : Effect.succeed({ threadId: ThreadId.make("thread-second"), resumed: false } as never),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* historyTask("Flaky"),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      expect((yield* service.runNow({ id: task.id })).task.lastRunStatus).toBe("failed");
      yield* TestClock.adjust("1 minute");
      expect((yield* service.runNow({ id: task.id })).task.lastRunStatus).toBe("succeeded");

      const runs = (yield* service.listRuns({ id: task.id })).runs;
      expect(runs).toMatchObject([
        { trigger: "manual", outcome: "succeeded", threadId: "thread-second", error: null },
        { trigger: "manual", outcome: "failed", threadId: null },
      ]);
      expect(runs[1]?.error).toContain("Claude is out of usage until Friday.");

      // The list has room for 50 runs and ten skips in each of eleven quiet skip buckets.
      const listLimit = 50 + 11 * 10;
      const sql = yield* SqlClient.SqlClient;
      const insertRun = (runId: string, startedAt: string) =>
        sql`INSERT INTO scheduled_task_runs (run_id, task_id, trigger, started_at, outcome)
          VALUES (${runId}, ${task.id}, 'scheduled', ${startedAt}, 'succeeded')`;
      yield* insertRun("expired", "2026-08-01T00:00:00.000Z");
      yield* insertRun("in-window", "2026-08-13T00:00:00.000Z");
      for (let index = 0; index < listLimit; index += 1) {
        yield* insertRun(
          `recent-${index}`,
          DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-11-01T00:00:00.000Z") + index * 1000),
          ),
        );
      }
      yield* TestClock.adjust("1 minute");
      yield* service.runNow({ id: task.id });
      const kept = (yield* service.listRuns({ id: task.id })).runs;
      expect(kept).toHaveLength(listLimit);
      expect(kept[0]?.threadId).toBe("thread-second");
      const stored = yield* sql<{ run_id: string }>`
        SELECT run_id FROM scheduled_task_runs WHERE run_id IN ('expired', 'in-window')`;
      expect(stored).toEqual([{ run_id: "in-window" }]);
      const counted = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM scheduled_task_runs WHERE task_id = ${task.id}`;
      expect(counted).toEqual([{ count: listLimit + 4 }]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { why: "out of usage", failover: { reason: "usageLimit" } },
  {
    why: "must sign in to an MCP server again",
    failover: { reason: "mcpSignIn", mcpServers: ["threadpage"] },
  },
] as const)(
  "starts a new thread on another account when the task's account is $why",
  ({ failover }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const launchedOn = yield* Ref.make<ReadonlyArray<string>>([]);
      const spare = ProviderInstanceId.make("claude_spare");
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launchedOn, (ids) => [...ids, input.modelSelection.instanceId]).pipe(
            Effect.as({ threadId: ThreadId.make("thread-spare"), resumed: false } as never),
          ),
        Layer.mock(AccountRouting.AccountRouting)({
          accountsWithRoom: () => Effect.succeed([]),
          scheduledRunBlock: () => Effect.succeed(null),
          releaseAllowedHolds: Effect.succeed(false),
          threadLimitStand: () => Effect.succeed(null),
          route: (input) => Effect.succeed(input.selection),
          failoverLaunch: (input) =>
            Effect.succeed({
              selection: { ...input.selection, instanceId: spare },
              failover,
            }),
          limits: () =>
            Effect.succeed({
              accounts: new Map(),
              estimated: new Set<never>(),
              models: new Map(),
              credits: new Map(),
              grants: new Map(),
            }),
          retryAccount: () => Effect.succeed({}),
          creditRefusal: () => Effect.succeed(null),
          creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
          creditOverruns: Effect.succeed([]),
          holds: Effect.succeed([]),
          launchLimit: () => Effect.succeed(null),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* historyTask("Limited"),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* service.runNow({ id: task.id });
        expect(yield* Ref.get(launchedOn)).toEqual([spare]);
        expect((yield* service.listRuns({ id: task.id })).runs).toMatchObject([
          { outcome: "succeeded", failover: { from: "claude_primary", to: spare, ...failover } },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "skips a scheduled run while every account it needs is out of usage, and runs the next once one has room",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const until = "2026-11-10T17:00:00.000Z";
      const codex = ProviderDriverKind.make("codex");
      const block = yield* Ref.make<AccountRouting.UsageBlock | null>({
        driver: codex,
        until,
        accounts: [ProviderInstanceId.make("codex_main")],
      });
      const asked = yield* Ref.make<
        ReadonlyArray<Parameters<AccountRouting.AccountRouting["Service"]["scheduledRunBlock"]>[0]>
      >([]);
      const snapshots = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const cachedChecks = yield* Queue.unbounded<void>();
      const snapshot = (status: ServerProvider["status"]): ReadonlyArray<ServerProvider> => [
        {
          instanceId: ProviderInstanceId.make("codex_main"),
          driver: codex,
          enabled: true,
          installed: true,
          version: null,
          status,
          auth: { status: "authenticated" },
          checkedAt: "2026-11-10T12:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ];
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.as({ threadId: ThreadId.make("thread-room"), resumed: false } as never),
          ),
        Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
            streamChanges: Stream.fromQueue(snapshots),
          }),
          Layer.mock(AccountRouting.AccountRouting)({
            scheduledRunBlock: (input) =>
              Ref.update(asked, (inputs) => [...inputs, input]).pipe(
                Effect.andThen(
                  input.selection?.quotaAwareAuto ? Effect.succeed(null) : Ref.get(block),
                ),
              ),
            failoverLaunch: (input) =>
              Effect.succeed({ selection: input.selection, failover: null }),
          }),
          Layer.mock(AutoQuotaRouting)({
            availability: (input) =>
              (input.cachedOnly ? Queue.offer(cachedChecks, undefined) : Effect.void).pipe(
                Effect.as({
                  kind: "measured" as const,
                  selection: {
                    instanceId: ProviderInstanceId.make("codex_main"),
                    model: "available-at-reset",
                  },
                  driver: codex,
                  atMs: Date.parse(until),
                }),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* historyTask("Autopilot", {
            schedule: { type: "interval", everyMs: 60_000 },
            delegateProviders: ["codex"],
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        // Its only occurrence would be lost, so a one-time task waits for the room instead.
        const { task: once } = yield* service.upsert(
          yield* historyTask("Once", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            modelSelection: { instanceId: "carrier", model: "placeholder", quotaAwareAuto: true },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect(task.delegateProviders).toEqual(["codex"]);
        const settled = (done: (tasks: ReadonlyArray<ScheduledTask>) => boolean) =>
          service.subscribeList().pipe(
            Stream.filter(({ tasks }) => done(tasks)),
            Stream.runHead,
            Effect.forkChild,
          );
        const byId = (tasks: ReadonlyArray<ScheduledTask>, id: string) =>
          tasks.find((entry) => entry.id === id);

        const skipped = yield* settled(
          (tasks) =>
            byId(tasks, task.id)?.nextRunAt !== task.nextRunAt &&
            byId(tasks, once.id)?.nextRunAt === until,
        );
        yield* TestClock.adjust("65 seconds");
        yield* Fiber.join(skipped);

        expect(yield* Ref.get(launched)).toEqual([]);
        expect((yield* Ref.get(asked)).find((input) => input.delegates.length > 0)).toMatchObject({
          selection: { instanceId: "claude_primary" },
          delegates: ["codex"],
        });
        expect((yield* service.listRuns({ id: task.id })).runs).toEqual([
          expect.objectContaining({
            trigger: "scheduled",
            scheduledFor: task.nextRunAt,
            outcome: "skipped",
            skipReason: "usage_limited",
            threadId: null,
            usageLimit: { driver: "codex", until },
          }),
        ]);
        const listed = (yield* service.list()).tasks;
        expect(byId(listed, task.id)).toMatchObject({ runCount: 0, lastRunAt: null });

        // A provider change re-judges the waiting Auto task as its run would, from cached readings.
        const deferred = byId(listed, once.id)!;
        const readmitted = service.subscribeList().pipe(
          Stream.filter(({ tasks }) => byId(tasks, once.id)?.nextRunAt !== until),
          Stream.runHead,
          Effect.as("readmitted" as const),
        );
        yield* Queue.offer(snapshots, snapshot("ready"));
        expect(
          yield* Effect.raceFirst(
            Queue.take(cachedChecks).pipe(Effect.as("checked" as const)),
            readmitted,
          ),
        ).toBe("checked");
        yield* Queue.offer(snapshots, snapshot("warning"));
        yield* Queue.take(cachedChecks);
        expect(byId((yield* service.list()).tasks, once.id)).toMatchObject({
          nextRunAt: until,
          updatedAt: deferred.updatedAt,
        });
        expect((yield* service.listRuns({ id: once.id })).runs).toHaveLength(1);

        // Peers read the occurrence from the task row, which history writes may not have reached.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER no_run_history BEFORE INSERT ON scheduled_task_runs
          BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`;
        yield* Ref.set(block, null);
        const ran = yield* settled((tasks) => byId(tasks, task.id)?.lastRunStatus === "succeeded");
        yield* TestClock.adjust("65 seconds");
        yield* Fiber.join(ran);
        expect(yield* Ref.get(launched)).toContain("Autopilot");
        expect(byId((yield* service.list()).tasks, task.id)).toMatchObject({
          runCount: 1,
          lastRunScheduledFor: "2026-11-10T12:02:00.000Z",
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { scenario: "configured alternative", explicit: true, codexLimited: false },
  { scenario: "the other provider's default model", explicit: false, codexLimited: false },
  {
    scenario: "fresh Auto with an exhausted placeholder",
    explicit: false,
    codexLimited: false,
    fresh: true,
  },
  { scenario: "all providers limited", explicit: true, codexLimited: true },
])("routes a scheduled occurrence with $scenario", ({ explicit, codexLimited, fresh }) =>
  Effect.gen(function* () {
    const start = "2026-11-10T12:00:00.000Z";
    const codexReset = "2026-11-10T14:00:00.000Z";
    const claudeReset = "2026-11-11T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(start));
    const codex = ProviderInstanceId.make("codex_test");
    const claude = ProviderInstanceId.make("claude_primary");
    const freshSelection = { instanceId: claude, model: "claude-opus-5-5", quotaAwareAuto: true };
    const alternative = {
      instanceId: codex,
      model: "gpt-alternative",
      options: [{ id: "reasoningEffort", value: "high" }],
    } satisfies ModelSelection;
    const provider = (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      models: ReadonlyArray<string>,
    ): ServerProvider => ({
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: start,
      models: models.map((slug) => ({
        slug,
        name: slug,
        aliases: [],
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    });
    const refusals = new Map([
      [claude, [{ resetAt: claudeReset, refusedAt: start }]],
      ...(codexLimited ? [[codex, [{ resetAt: codexReset, refusedAt: start }]] as const] : []),
    ]);
    const routing = AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({
            failoverLimitedThreads: true,
            providerInstances: {
              [codex]: { driver: ProviderDriverKind.make("codex"), enabled: true },
              [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
            },
          }).pipe(Layer.orDie),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(claude, ProviderDriverKind.make("claudeAgent"), ["claude-opus-5-5"]),
              provider(codex, ProviderDriverKind.make("codex"), [DEFAULT_MODEL, alternative.model]),
            ]),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(refusals),
          }),
          Layer.mock(ProviderMcp.ProviderMcp)({
            listLoaded: () => Effect.succeedNone,
            discover: () => Effect.succeedNone,
          }),
        ),
      ),
    );
    const launches = yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]);
    const layer = runHistoryLayer(
      (input) =>
        Ref.update(launches, (seen) => [...seen, input]).pipe(
          Effect.as({ threadId: ThreadId.make("thread-codex"), resumed: false } as never),
        ),
      Layer.merge(
        routing,
        Layer.mock(AutoQuotaRouting)({
          availability: () =>
            Effect.succeed({
              kind: "ready",
              selection: alternative,
              driver: ProviderDriverKind.make("codex"),
              entitlement: "included-workspace",
              onCredits: false,
            }),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* historyTask("Routed occurrence", {
          schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
          ...(fresh ? { modelSelection: freshSelection } : {}),
          ...(explicit ? { fallbackModelSelections: [alternative] } : {}),
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      if (explicit) expect(task.fallbackModelSelections).toEqual([alternative]);
      const done = yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) =>
          tasks.some(
            (row) =>
              row.id === task.id &&
              (codexLimited ? row.nextRunAt === codexReset : row.lastRunStatus === "succeeded"),
          ),
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("35 seconds");
      yield* Fiber.join(done);
      const { runs } = yield* service.listRuns({ id: task.id });
      const sent = yield* Ref.get(launches);
      if (codexLimited) {
        expect(sent).toEqual([]);
        expect(runs).toMatchObject([
          {
            outcome: "skipped",
            skipReason: "usage_limited",
            usageLimit: { driver: "codex", until: codexReset },
          },
        ]);
      } else if (fresh) {
        expect(sent).toMatchObject([{ modelSelection: freshSelection }]);
        expect(runs).toMatchObject([{ outcome: "succeeded" }]);
      } else {
        expect(sent).toMatchObject([
          {
            modelSelection: explicit ? alternative : { instanceId: codex, model: DEFAULT_MODEL },
            initialMessage: { crossProviderFailoverFrom: claude },
          },
        ]);
        expect(runs).toMatchObject([
          { outcome: "succeeded", failover: { from: claude, to: codex, reason: "usageLimit" } },
        ]);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a scheduled run resolves a disabled fallback account to an enabled Antigravity Gemini account and records unresolved fallbacks on both started and skipped runs (AB#10747)",
  () =>
    Effect.gen(function* () {
      const start = "2026-11-10T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(start));
      const claude = ProviderInstanceId.make("claudeAgent");
      const codex = ProviderInstanceId.make("codex");
      const agDisabled = ProviderInstanceId.make("antigravity");
      const agEnabled = ProviderInstanceId.make("antigravity_akucheri");
      const missingFallback = ProviderInstanceId.make("removed_provider");
      const claudeReset = "2026-11-10T18:00:00.000Z";
      const codexReset = "2026-11-10T16:00:00.000Z";
      const tpReset = "2026-11-12T00:00:00.000Z";
      const geminiReset = "2026-11-11T00:00:00.000Z";
      const thoughtDescriptors = [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select" as const,
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ];
      const makeProvider = (
        instanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
        models: ReadonlyArray<{
          readonly slug: string;
          readonly capabilities?: { readonly optionDescriptors: typeof thoughtDescriptors } | null;
        }>,
        extra: Partial<ServerProvider> = {},
      ): ServerProvider => ({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: start,
        models: models.map((model, index) => ({
          slug: model.slug,
          name: model.slug,
          isCustom: false,
          isDefault: index === 0,
          capabilities: model.capabilities ?? null,
        })),
        slashCommands: [],
        skills: [],
        ...extra,
      });

      const refusalsRef = yield* Ref.make(
        new Map([
          [claude, [{ resetAt: claudeReset, refusedAt: start }]],
          [codex, [{ resetAt: codexReset, refusedAt: start }]],
        ]),
      );
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(claude, ProviderDriverKind.make("claudeAgent"), [{ slug: "claude-opus-5-5" }]),
        makeProvider(codex, ProviderDriverKind.make("codex"), [{ slug: "gpt-6.2-sol" }]),
        makeProvider(agDisabled, ProviderDriverKind.make("antigravity"), [], { enabled: false }),
        makeProvider(
          agEnabled,
          ProviderDriverKind.make("antigravity"),
          [
            { slug: "claude-opus-5-5" },
            { slug: "gemini-4-neon", capabilities: { optionDescriptors: thoughtDescriptors } },
          ],
          {
            usageLimits: {
              checkedAt: start,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  scope: "gemini-default",
                  usedPercent: 35,
                  resetsAt: geminiReset,
                },
                {
                  id: "3p-weekly",
                  kind: "weekly",
                  label: "Claude & GPT · Weekly",
                  scope: "third-party",
                  usedPercent: 100,
                  resetsAt: tpReset,
                },
              ],
            },
          },
        ),
      ]);
      const routing = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              failoverLimitedThreads: true,
              providerInstances: {
                [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                [codex]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                [agDisabled]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
                [agEnabled]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
              },
            }).pipe(Layer.orDie),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Ref.get(providersRef),
              refreshInstance: () => Ref.get(providersRef),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () => Ref.get(refusalsRef),
            }),
            Layer.mock(ProviderMcp.ProviderMcp)({
              listLoaded: () => Effect.succeedNone,
              discover: () => Effect.succeedNone,
            }),
          ),
        ),
      );
      const launches = yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]);
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launches, (seen) => [...seen, input]).pipe(
            Effect.as({ threadId: ThreadId.make("thread-gemini"), resumed: false } as never),
          ),
        routing,
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* historyTask("Antigravity fallback recovery", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            modelSelection: { instanceId: claude, model: "claude-opus-5-5" },
            fallbackModelSelections: [
              { instanceId: codex, model: "gpt-6.2-sol" },
              {
                instanceId: agDisabled,
                model: "gemini-4-neon",
                options: [{ id: "thinking_level", value: "xhigh" }],
              },
              { instanceId: missingFallback, model: "stale-model" },
            ],
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const done = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some((row) => row.id === task.id && row.lastRunStatus === "succeeded"),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("35 seconds");
        yield* Fiber.join(done);

        expect(yield* Ref.get(launches)).toMatchObject([
          {
            modelSelection: {
              instanceId: agEnabled,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "xhigh" }],
            },
            initialMessage: { crossProviderFailoverFrom: claude },
          },
        ]);
        const { runs } = yield* service.listRuns({ id: task.id });
        expect(runs).toMatchObject([
          {
            outcome: "succeeded",
            failover: { from: claude, to: agEnabled, reason: "usageLimit" },
            unresolvedFallbacks: [
              {
                instanceId: missingFallback,
                model: "stale-model",
                reason: "account_not_found",
              },
            ],
          },
        ]);

        // Also record unresolved fallbacks on a usage_limited skipped run when no fallback has room.
        yield* Ref.update(providersRef, (rows) =>
          rows.map((row) =>
            row.instanceId === agEnabled
              ? {
                  ...row,
                  usageLimits: {
                    checkedAt: start,
                    windows: [
                      {
                        id: "gemini-5h",
                        kind: "session" as const,
                        label: "Gemini · 5-hour",
                        scope: "gemini-default" as const,
                        usedPercent: 100,
                        resetsAt: geminiReset,
                      },
                      {
                        id: "3p-weekly",
                        kind: "weekly" as const,
                        label: "Claude & GPT · Weekly",
                        scope: "third-party" as const,
                        usedPercent: 100,
                        resetsAt: tpReset,
                      },
                    ],
                  },
                }
              : row,
          ),
        );
        const { task: skippedTask } = yield* service.upsert(
          yield* historyTask("Skipped unresolved fallback", {
            schedule: { type: "once", runAt: "2026-11-10T12:01:00.000Z" },
            modelSelection: { instanceId: claude, model: "claude-opus-5-5" },
            fallbackModelSelections: [
              { instanceId: agDisabled, model: "gemini-4-argon" },
              { instanceId: missingFallback, model: "stale-model" },
            ],
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const skippedDone = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some((row) => row.id === skippedTask.id && row.nextRunAt === claudeReset),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(skippedDone);
        const { runs: skippedRuns } = yield* service.listRuns({ id: skippedTask.id });
        expect(skippedRuns).toMatchObject([
          {
            outcome: "skipped",
            skipReason: "usage_limited",
            usageLimit: { driver: "claudeAgent", until: claudeReset },
            unresolvedFallbacks: [
              {
                instanceId: agDisabled,
                driver: "antigravity",
                model: "gemini-4-argon",
                reason: "model_unavailable",
              },
              {
                instanceId: missingFallback,
                model: "stale-model",
                reason: "account_not_found",
              },
            ],
          },
        ]);

        // Even when the primary account has room (no failover), record broken fallbacks immediately.
        yield* Ref.set(refusalsRef, new Map());
        const { task: healthyTask } = yield* service.upsert(
          yield* historyTask("Healthy primary with broken fallback", {
            schedule: { type: "once", runAt: "2026-11-10T12:01:30.000Z" },
            modelSelection: { instanceId: claude, model: "claude-opus-5-5" },
            fallbackModelSelections: [{ instanceId: missingFallback, model: "stale-model" }],
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const healthyDone = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some((row) => row.id === healthyTask.id && row.lastRunStatus === "succeeded"),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(healthyDone);
        const { runs: healthyRuns } = yield* service.listRuns({ id: healthyTask.id });
        expect(healthyRuns).toMatchObject([
          {
            outcome: "succeeded",
            failover: null,
            unresolvedFallbacks: [
              {
                instanceId: missingFallback,
                model: "stale-model",
                reason: "account_not_found",
              },
            ],
          },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { why: "returns before its next time", untilAt: [10, 12], nextAt: [10, 12] },
  { why: "returns after its next time", untilAt: [11, 9], nextAt: [11, 7] },
  { why: "has no known reset time", untilAt: null, nextAt: [11, 7] },
] as const)(
  "a fixed-time run skipped for usage waits once for the room when it $why",
  ({ untilAt, nextAt }) =>
    Effect.gen(function* () {
      const at = (day: number, hour: number, minute = 0) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 11, day, hour, minute, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      const isoAt = (day: number, hour: number) =>
        DateTime.formatIso(DateTime.toUtc(at(day, hour)));
      yield* TestClock.setTime(DateTime.toEpochMillis(at(10, 6, 59)));
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const until = untilAt === null ? null : isoAt(untilAt[0], untilAt[1]);
      const block = yield* Ref.make<AccountRouting.UsageBlock | null>({
        driver: ProviderDriverKind.make("claude"),
        until,
        accounts: [ProviderInstanceId.make("claude_primary")],
      });
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.as({ threadId: ThreadId.make("thread-room"), resumed: false } as never),
          ),
        Layer.mock(AccountRouting.AccountRouting)({
          scheduledRunBlock: () => Ref.get(block),
          failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* historyTask("Daily"),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const waiting = yield* service.subscribeList().pipe(
          Stream.filter(
            ({ tasks }) => tasks.find((t) => t.id === task.id)?.nextRunAt !== task.nextRunAt,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("90 seconds");
        yield* Fiber.join(waiting);
        expect((yield* service.list()).tasks.find((t) => t.id === task.id)?.nextRunAt).toBe(
          isoAt(nextAt[0], nextAt[1]),
        );

        yield* Ref.set(block, null);
        const ran = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some((entry) => entry.id === task.id && entry.lastRunStatus === "succeeded"),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.setTime(Date.parse(isoAt(nextAt[0], nextAt[1])) + 5_000);
        yield* TestClock.adjust("6 seconds");
        yield* Fiber.join(ran);
        expect(yield* Ref.get(launched)).toEqual(["Daily"]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const FOUND_NO_WORK = {
  outcome: "skip",
  failure: null,
  exitCode: 10,
  detail: "Nothing new",
} as const;
const FOUND_WORK = { outcome: "run", failure: null, exitCode: 0, detail: null } as const;

/** Lets a daily task with a check come due once, on a machine short of accounts or memory. */
const checkedTaskComesDue = (
  check: typeof FOUND_NO_WORK | typeof FOUND_WORK,
  short: {
    readonly intent?: ScheduledTask["intent"];
    readonly accounts?: Layer.Layer<never>;
    readonly memory?: Layer.Layer<MemoryAdmission.MemoryAdmission>;
  },
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(
      DateTime.toEpochMillis(
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 11, day: 10, hour: 6, minute: 59, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        ),
      ),
    );
    const launched = yield* Ref.make(0);
    const checks = yield* Ref.make(0);
    const layer = runHistoryLayer(
      () =>
        Ref.update(launched, (count) => count + 1).pipe(
          Effect.as({ threadId: ThreadId.make("thread-checked"), resumed: false } as never),
        ),
      short.accounts,
      short.memory,
      layerSharedTaskDependencies(
        [
          {
            id: "project-run-history",
            title: "Run history",
            workspaceRoot: "/work/run-history",
            canonicalKey: null,
          },
        ],
        undefined,
        Layer.mock(RunConditionCheck.RunConditionCheck)({
          run: () => Ref.update(checks, (count) => count + 1).pipe(Effect.as(check)),
        }),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* historyTask("Checked", {
          intent: short.intent,
          runCondition: { command: "node ~/check.mjs" },
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const movedOn = yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) =>
          tasks.some(
            (entry) =>
              entry.id === task.id &&
              entry.nextRunAt !== task.nextRunAt &&
              entry.runCheckStartedAt == null,
          ),
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("90 seconds");
      yield* Fiber.join(movedOn);
      return {
        runs: (yield* service.listRuns({ id: task.id })).runs,
        checks: yield* Ref.get(checks),
        launched: yield* Ref.get(launched),
      };
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

// The check needs no model, so a task out of usage still answers it and is judged by it.
it.effect.each([
  { answer: "found no work", check: FOUND_NO_WORK, skipReason: "no_work" },
  { answer: "found work", check: FOUND_WORK, skipReason: "usage_limited" },
  {
    answer: "found research work",
    check: FOUND_WORK,
    skipReason: "usage_limited",
    intent: "research",
  },
] as const)(
  "a task out of usage still runs its check and records the check that $answer",
  (scenario) =>
    Effect.gen(function* () {
      const { check, skipReason } = scenario;
      const { runs, checks, launched } = yield* checkedTaskComesDue(check, {
        intent: "intent" in scenario ? scenario.intent : undefined,
        accounts: Layer.mock(AccountRouting.AccountRouting)({
          scheduledRunBlock: () =>
            Effect.succeed({
              driver: ProviderDriverKind.make("claude"),
              until: null,
              accounts: [ProviderInstanceId.make("claude_primary")],
            }),
          failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
        }),
      });
      expect(runs).toMatchObject([{ outcome: "skipped", skipReason, check }]);
      expect([checks, launched]).toEqual([1, 0]);
    }),
);

const macMemory = (pressure: "warn" | "critical") =>
  ({ kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure }) as const;
const fullCompressor = (pressure: "normal" | "critical") =>
  ({
    kind: "compressor",
    totalBytes: 24 * 1024 ** 3,
    compressorBytes: 10 * 1024 ** 3,
    compressorShareLimit: 0.35,
    pressure,
  }) as const;
const linuxMemory = {
  kind: "available",
  totalBytes: 8 * 1024 ** 3,
  availableBytes: 1024 ** 3,
  reserveBytes: 2 * 1024 ** 3,
} as const;

// The check may be what frees the machine, as Machine health's is, so only the chat waits.
it.effect.each([
  { reading: "a pressure warning", memory: macMemory("warn") },
  { reading: "a full compressor", memory: fullCompressor("normal") },
  { reading: "little available memory", memory: linuxMemory },
])("a task still runs its check under $reading, and only its chat is refused", ({ memory }) =>
  Effect.gen(function* () {
    const short = { memory: MemoryAdmission.layerTest(memory) };
    const idle = yield* checkedTaskComesDue(FOUND_NO_WORK, short);
    expect(idle.runs).toMatchObject([
      { outcome: "skipped", skipReason: "no_work", check: FOUND_NO_WORK },
    ]);
    expect([idle.checks, idle.launched]).toEqual([1, 0]);

    const needed = yield* checkedTaskComesDue(FOUND_WORK, short);
    expect(needed.runs).toMatchObject([
      { outcome: "skipped", skipReason: "memory", check: FOUND_WORK, memory },
    ]);
    expect([needed.checks, needed.launched]).toEqual([1, 0]);
  }),
);

it.effect.each([
  { reading: "pressure alone", memory: macMemory("critical") },
  { reading: "a full compressor", memory: fullCompressor("critical") },
])("critical memory pressure, read as $reading, holds the check back too", ({ memory }) =>
  Effect.gen(function* () {
    const { runs, checks, launched } = yield* checkedTaskComesDue(FOUND_WORK, {
      memory: MemoryAdmission.layerTest(memory),
    });
    expect(runs).toMatchObject([{ outcome: "skipped", skipReason: "memory", check: null, memory }]);
    expect([checks, launched]).toEqual([0, 0]);
  }),
);

it.effect.each([
  {
    from: "Europe/Kyiv",
    to: "Europe/London",
    first: "2026-11-10T05:00Z",
    retry: "2026-11-10T07:00Z",
    last: "2026-11-10T07:30Z",
    next: "2026-11-11T07:00Z",
    legacy: "",
    late: true,
  },
  ...[false, true].map((late) => ({
    from: "Europe/Kyiv",
    to: "Europe/London",
    first: "2026-11-10T05:00Z",
    retry: "2026-11-10T07:25Z",
    last: "2026-11-10T08:00Z",
    next: "2026-11-11T07:00Z",
    legacy: "",
    late,
    probe: "move-after-slot",
  })),
  {
    from: "Europe/Kyiv",
    to: "Europe/London",
    first: "2026-11-10T05:00Z",
    retry: "2026-11-10T06:50Z",
    last: "2026-11-10T08:00Z",
    next: "2026-11-11T07:00Z",
    legacy: "",
    late: true,
    probe: "superseded",
  },
  {
    from: "UTC",
    to: "UTC",
    first: "2026-11-10T07:00Z",
    retry: "2026-11-10T09:00Z",
    last: "2026-11-10T09:30Z",
    next: "2026-11-11T09:00Z",
    legacy: "",
    late: false,
    probe: "reschedule",
  },
  {
    from: "Europe/Kyiv",
    to: "Europe/London",
    first: "2026-11-10T05:00Z",
    retry: "2026-11-10T07:00Z",
    last: "2026-11-10T07:30Z",
    next: "2026-11-11T07:00Z",
    legacy: "migrate",
    late: true,
    probe: "migrate",
  },
  {
    from: "Europe/London",
    to: "UTC",
    first: "2026-03-28T07:00Z",
    retry: "2026-03-29T05:55Z",
    last: "2026-03-29T06:30Z",
    next: "2026-03-29T07:00Z",
    legacy: "",
    late: false,
  },
  ...[true, false].map((late) => ({
    from: "Europe/Kyiv",
    to: "Europe/London",
    first: "2026-11-10T05:00Z",
    retry: "2026-11-10T05:05Z",
    last: "2026-11-10T05:30Z",
    next: "2026-11-10T07:00Z",
    legacy: "",
    late,
  })),
  {
    from: "Europe/Kyiv",
    to: "Europe/London",
    first: "2026-11-10T05:00Z",
    retry: "2026-11-10T07:00Z",
    last: "2026-11-10T07:30Z",
    next: "2026-11-11T07:00Z",
    legacy: "history",
    late: true,
  },
  ...["history", "no zone"].map((legacy) => ({
    from: "America/Los_Angeles",
    to: "Europe/Kyiv",
    first: "2026-11-10T15:00Z",
    retry: "2026-11-10T15:05Z",
    last: "2026-11-10T15:30Z",
    next: "2026-11-11T05:00Z",
    legacy,
    late: true,
  })),
])(
  "admits the held fixed time from $from after restart in $to (retry=$retry, legacy=$legacy, late=$late)",
  (scenario) =>
    Effect.gen(function* () {
      const { from, to, first, retry, last, next, legacy, late } = scenario;
      const probe = "probe" in scenario ? scenario.probe : undefined;
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("TZ", from)),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const iso = (at: string) => DateTime.formatIso(DateTime.makeUnsafe(at));
      yield* TestClock.setTime(
        Date.parse(first) - (legacy === "history" ? 23 * 3_600_000 : 60_000),
      );
      const demands: Array<string | null | undefined> = [];
      let until: string | null = iso(retry);
      const layer = runHistoryLayer(
        (input) =>
          Effect.sync(() => {
            demands.push(input.initialMessage?.demandId);
            return { threadId: ThreadId.make("held"), resumed: false } as never;
          }),
        Layer.mock(AccountRouting.AccountRouting)({
          scheduledRunBlock: () =>
            Effect.succeed(
              until === null
                ? null
                : {
                    driver: ProviderDriverKind.make("claude"),
                    until,
                    accounts: [ProviderInstanceId.make("claude_primary")],
                  },
            ),
          failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
        }),
      );
      const input = yield* historyTask("Held fixed time");
      const task = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        return (yield* service.upsert(input, ScheduledTaskService.CHANGED_IN_APP)).task;
      }).pipe(Effect.provide(layer));
      expect(task.nextRunAt).toBe(iso(first));
      const poll = (when: number) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(when);
          return yield* Effect.gen(function* () {
            const service = yield* ScheduledTaskService.ScheduledTaskService;
            yield* TestClock.adjust("6 seconds");
            return (yield* service.list()).tasks[0]!;
          }).pipe(Effect.provide(layer));
        });
      expect((yield* poll(Date.parse(first))).nextRunAt).toBe(iso(retry));
      const sql = yield* SqlClient.SqlClient;
      if (probe === "move-after-slot") yield* TestClock.setTime(Date.parse("2026-11-10T07:22Z"));
      if (probe === "reschedule") {
        yield* TestClock.setTime(Date.parse("2026-11-10T07:05Z"));
        yield* Effect.gen(function* () {
          const svc = yield* ScheduledTaskService.ScheduledTaskService;
          const edited = yield* svc.upsert(
            { ...input, id: task.id, schedule: { type: "fixed_time", timeOfDay: "09:00" } },
            ScheduledTaskService.CHANGED_IN_APP,
          );
          expect(edited.task.nextRunAt).toBe(iso(retry));
        }).pipe(Effect.provide(layer));
      }
      if (legacy === "migrate") {
        yield* sql`DROP TRIGGER scheduled_task_clear_usage_hold`;
        yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN incarnation_id`;
        yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN usage_hold_json`;
      } else if (legacy) {
        yield* sql`UPDATE scheduled_tasks SET usage_hold_json = ${legacy === "history" ? sql`NULL` : sql`json_remove(usage_hold_json, '$.heldOccurrence.timeZone')`} WHERE task_id = ${task.id}`;
      }
      vi.stubEnv("TZ", to);
      until = iso(last);
      expect((yield* poll(Date.parse(retry) + (late ? 15 * 60_000 : 0))).nextRunAt).toBe(iso(last));
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const edit = yield* service.upsert(
          {
            ...input,
            id: task.id,
            schedule: { type: "fixed_time", timeOfDay: probe === "reschedule" ? "9:00" : "7:00" },
          },
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect(edit.task.nextRunAt).toBe(iso(last));
      }).pipe(Effect.provide(layer));
      until = null;
      expect((yield* poll(Date.parse(last))).nextRunAt).toBe(iso(next));
      yield* poll(Date.parse(next));
      const [row] = yield* sql<{
        incarnation_id: string;
      }>`SELECT incarnation_id FROM scheduled_tasks WHERE task_id = ${task.id}`;
      const demand = (at: string) =>
        originalDemandId(
          "scheduled-task",
          HERE_ENVIRONMENT_ID,
          task.id,
          row!.incarnation_id ?? task.createdAt,
          "scheduled",
          iso(at),
        );
      // An occurrence whose origin is lost still serves a demand: the one its launch key names.
      const [lost] = yield* sql<{ run_id: string }>`
        SELECT run_id FROM scheduled_task_runs WHERE task_id = ${task.id} AND outcome <> 'skipped'
        ORDER BY started_at LIMIT 1`;
      expect(demands).toEqual([
        legacy
          ? originalDemandId(
              "scheduled-task",
              HERE_ENVIRONMENT_ID,
              task.id,
              lost!.run_id.replace(/:catch_up$/, ":scheduled"),
            )
          : demand(
              probe === "reschedule" ? retry : probe === "superseded" ? "2026-11-10T07:00Z" : first,
            ),
        demand(next),
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("separates bound fixed-time runs of tasks recreated in the same clock tick", () =>
  Effect.gen(function* () {
    const demands: Array<string | null | undefined> = [];
    const layer = runHistoryLayer(
      () => Effect.die("expected a bound send"),
      undefined,
      undefined,
      undefined,
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Effect.sync(() => {
            demands.push(input.demandId);
            return {} as never;
          }),
        getThreadShell: () =>
          Effect.succeed({
            projectId: "project-run-history",
            deletedAt: null,
            archivedAt: null,
          } as never),
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
      }),
    );
    const due = DateTime.makeZonedUnsafe(
      { year: 2026, month: 11, day: 10, hour: 7 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    const dueMs = DateTime.toEpochMillis(due);
    const input = yield* historyTask("Bound", { id: "recreated", threadId: "bound" });
    for (const replace of [false, true]) {
      yield* TestClock.setTime(dueMs - 60_000);
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        if (replace) yield* service.delete({ id: input.id! });
        const { task } = yield* service.upsert(input, ScheduledTaskService.CHANGED_IN_APP);
        expect(task.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(due)));
        yield* TestClock.adjust("65 seconds");
        expect((yield* service.listRuns({ id: task.id })).runs).toMatchObject([
          { outcome: "succeeded", scheduledFor: task.nextRunAt },
        ]);
      }).pipe(Effect.provide(layer));
    }
    expect(demands).toEqual([expect.stringMatching(/^demand:/), expect.stringMatching(/^demand:/)]);
    expect(demands[0]).not.toBe(demands[1]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { change: "plan", restart: false, until: null },
  { change: "plan", restart: true, until: null },
  { change: "balance", restart: false, until: "2026-12-01T00:00:00.000Z" },
  { change: "balance", restart: true, until: "2026-12-01T00:00:00.000Z" },
  { change: "meter", restart: false, until: null },
  { change: "confirmation", restart: false, until: null },
  { change: "renewal", restart: false, until: null },
] as const)(
  "readmits a once usage wait when capacity returns ($change, restart: $restart, until: $until)",
  ({ change, restart, until }) =>
    Effect.gen(function* () {
      const now = Date.parse("2026-11-10T12:00:00.000Z");
      yield* TestClock.setTime(now);
      const snapshots = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const account = (
        state: "waiting" | "ready",
        auth: "authenticated" | "unauthenticated" = "authenticated",
      ): ServerProvider => ({
        instanceId: ProviderInstanceId.make("claude_api"),
        driver: ProviderDriverKind.make("claudeAgent"),
        billingKind: change === "plan" ? "plan" : "payPerUse",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: auth },
        checkedAt: "2026-11-10T12:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-11-10T12:00:00.000Z",
          windows: [],
          usageAllowed: change === "plan" && state === "ready",
        },
        payPerUse:
          change === "plan"
            ? undefined
            : {
                linkedPlanInstanceId: ProviderInstanceId.make("claude_plan"),
                grantUsd: 50,
                meteringStartedAt: "2026-09-01T00:00:00.000Z",
                unpricedUsage: false,
                cycleStart: "2026-09-01T00:00:00.000Z",
                cycleEnd: "2026-12-01T00:00:00.000Z",
                ...(change === "confirmation" && state === "waiting"
                  ? { unattested: true as const }
                  : {
                      billingConfirmedUntil:
                        change === "renewal" && state === "waiting"
                          ? "2026-11-10T12:00:10.000Z"
                          : "2026-12-01T00:00:00.000Z",
                    }),
                estimatedRemainingUsd: null,
                balanceState:
                  change === "balance" && state === "waiting" ? "exhausted" : "available",
                checkedAt: "2026-11-10T12:00:00.000Z",
                spendSource: "metered",
                spendUsd: change === "meter" && state === "waiting" ? null : 2,
              },
      });
      const provider = yield* Ref.make(account("waiting"));
      const launches = yield* Ref.make<ReadonlyArray<string>>([]);
      const dependencies = Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Ref.get(provider).pipe(Effect.map((value) => [value])),
          streamChanges: Stream.fromQueue(snapshots),
        }),
        Layer.mock(AccountRouting.AccountRouting)({
          scheduledRunBlock: () =>
            Effect.gen(function* () {
              const value = yield* Ref.get(provider);
              return hasIncludedUsage(value, DateTime.toEpochMillis(yield* DateTime.now))
                ? null
                : { driver: value.driver, until, accounts: [value.instanceId] };
            }),
          failoverLaunch: (input) => Effect.succeed({ selection: input.selection, failover: null }),
        }),
      );
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launches, (titles) => [...titles, input.title]).pipe(
            Effect.as({ threadId: ThreadId.make("thread-recredited"), resumed: false } as never),
          ),
        dependencies,
      );
      const awaitTask = (
        service: ScheduledTaskService.ScheduledTaskService["Service"],
        title: string,
        done: (task: ScheduledTask) => boolean,
      ) =>
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks.some((task) => task.title === title && done(task))),
          Stream.runHead,
        );
      const resumed = Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const ran = yield* awaitTask(
          service,
          "Waiting",
          (task) => task.lastRunStatus === "succeeded",
        ).pipe(Effect.timeout("5 seconds"), Effect.forkChild);
        yield* TestClock.adjust("6 seconds");
        yield* Fiber.join(ran);
        expect(yield* Ref.get(launches)).toEqual(["Waiting"]);
        expect((yield* service.list()).tasks.find((task) => task.title === "Paused")?.enabled).toBe(
          false,
        );
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const waiting = yield* service.upsert(
          yield* historyTask("Waiting", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const paused = yield* service.upsert(
          yield* historyTask("Paused", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const skipped = yield* awaitTask(
          service,
          "Waiting",
          (task) => task.nextRunAt === until,
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("35 seconds");
        yield* Fiber.join(skipped);
        yield* service.setEnabled(
          { id: paused.task.id, enabled: false },
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect((yield* service.listRuns({ id: waiting.task.id })).runs[0]).toMatchObject({
          skipReason: "usage_limited",
          usageLimit: { until },
        });
        // For a restored meter or confirmation, only the effective credit eligibility changes.
        if (change === "plan" || change === "balance") {
          yield* Queue.offer(snapshots, [account("waiting", "unauthenticated")]);
          yield* Queue.offer(snapshots, [account("waiting")]);
        }
        expect(yield* Ref.get(launches)).toEqual([]);
        if (!restart) {
          yield* Ref.set(provider, account("ready"));
          yield* Queue.offer(snapshots, [account("ready")]);
          yield* resumed;
        }
      }).pipe(Effect.provide(layer));
      if (restart) {
        yield* Ref.set(provider, account("ready"));
        yield* resumed.pipe(Effect.provide(layer));
      }
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("gives every interval, one-time, run-now and bound occurrence a demand of its own", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
    const sent: Array<{
      readonly title: string;
      readonly messageId: string;
      readonly demandId: string | null | undefined;
    }> = [];
    const layer = runHistoryLayer(
      (input) =>
        Effect.sync(() => {
          sent.push({
            title: input.title,
            messageId: input.initialMessage?.messageId ?? "",
            demandId: input.initialMessage?.demandId,
          });
          return { threadId: ThreadId.make("thread-demand"), resumed: false } as never;
        }),
      undefined,
      undefined,
      undefined,
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Effect.sync(() => {
            sent.push({ title: "Bound", messageId: input.messageId, demandId: input.demandId });
            return {} as never;
          }),
        getThreadShell: () =>
          Effect.succeed({
            projectId: "project-run-history",
            deletedAt: null,
            archivedAt: null,
          } as never),
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const upsert = (title: string, overrides: Record<string, unknown>) =>
        Effect.flatMap(historyTask(title, overrides), (input) =>
          service.upsert(input, ScheduledTaskService.CHANGED_IN_APP),
        ).pipe(Effect.map(({ task }) => task));
      const interval = yield* upsert("Interval", {
        schedule: { type: "interval", everyMs: 60_000 },
      });
      const once = yield* upsert("Once", {
        schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
      });
      const bound = yield* upsert("Bound", {
        schedule: { type: "interval", everyMs: 60_000 },
        threadId: "bound",
      });
      const ran = yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) =>
          [interval, once, bound].every(
            (task) => tasks.find((entry) => entry.id === task.id)?.lastRunStatus === "succeeded",
          ),
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("65 seconds");
      yield* Fiber.join(ran);
      yield* service.runNow({ id: interval.id });

      const ids = new Map([
        ["Interval", interval.id],
        ["Once", once.id],
        ["Bound", bound.id],
      ]);
      expect(sent.map((entry) => entry.title).toSorted()).toEqual([
        "Bound",
        "Interval",
        "Interval",
        "Once",
      ]);
      // A replayed command names the same message, so it serves the same demand.
      for (const entry of sent) {
        expect(entry.demandId).toBe(
          originalDemandId(
            "scheduled-task",
            HERE_ENVIRONMENT_ID,
            ids.get(entry.title)!,
            entry.messageId.replace(/^scheduled-task-message:/, ""),
          ),
        );
      }
      expect(new Set(sent.map((entry) => entry.demandId)).size).toBe(sent.length);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "skips a scheduled run while memory is short, names the reading, and runs the next once it frees",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      // The reading at the 2026-11-13 kernel panic: pressure still normal, compressor at 0.56.
      const panic = {
        kind: "compressor",
        totalBytes: 24 * 1024 ** 3,
        compressorBytes: 873_905 * 16_384,
        compressorShareLimit: 0.35,
        pressure: "normal",
      } as const;
      const shortage = yield* Ref.make<MemoryShortage | null>(panic);
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.as({ threadId: ThreadId.make("thread-memory"), resumed: false } as never),
          ),
        Layer.empty,
        Layer.mock(MemoryAdmission.MemoryAdmission)({ shortage: Ref.get(shortage) }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* historyTask("Autopilot", { schedule: { type: "interval", everyMs: 60_000 } }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        // Its only occurrence would be lost, so a one-time task tries again a little later.
        const { task: once } = yield* service.upsert(
          yield* historyTask("Once", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const settled = (done: (tasks: ReadonlyArray<ScheduledTask>) => boolean) =>
          service.subscribeList().pipe(
            Stream.filter(({ tasks }) => done(tasks)),
            Stream.runHead,
            Effect.forkChild,
          );
        const byId = (tasks: ReadonlyArray<ScheduledTask>, id: string) =>
          tasks.find((entry) => entry.id === id);

        const skipped = yield* settled(
          (tasks) =>
            byId(tasks, task.id)?.nextRunAt !== task.nextRunAt &&
            byId(tasks, once.id)?.nextRunAt !== once.nextRunAt,
        );
        yield* TestClock.adjust("65 seconds");
        yield* Fiber.join(skipped);

        expect(yield* Ref.get(launched)).toEqual([]);
        const memorySkip = expect.objectContaining({
          trigger: "scheduled",
          outcome: "skipped",
          skipReason: "memory",
          threadId: null,
          memory: panic,
        });
        expect((yield* service.listRuns({ id: task.id })).runs).toEqual([memorySkip]);
        expect((yield* service.listRuns({ id: once.id })).runs).toEqual([memorySkip]);
        const retry = byId((yield* service.list()).tasks, once.id);
        expect(retry).toMatchObject({ enabled: true, runCount: 0 });
        expect(Date.parse(retry!.nextRunAt!)).toBeGreaterThanOrEqual(
          Date.parse("2026-11-10T12:05:30.000Z"),
        );

        yield* Ref.set(shortage, null);
        const ran = yield* settled((tasks) => byId(tasks, task.id)?.lastRunStatus === "succeeded");
        yield* TestClock.adjust("65 seconds");
        yield* Fiber.join(ran);
        expect(yield* Ref.get(launched)).toEqual(["Autopilot"]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["memory", "disk_full"] as const)(
  "a daily run refused a seat and then for %s starts the same day, in its first place",
  (second) =>
    Effect.gen(function* () {
      const due = DateTime.makeZonedUnsafe(
        { year: 2026, month: 11, day: 10, hour: 7, minute: 0, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      yield* TestClock.setTime(DateTime.toEpochMillis(due) - 60_000);
      const refusal = yield* Ref.make<"repo_capacity" | "memory" | "disk_full" | null>(
        "repo_capacity",
      );
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.as({ threadId: ThreadId.make("thread-seat"), resumed: false } as never),
          ),
        Layer.empty,
        Layer.mock(MemoryAdmission.MemoryAdmission)({
          shortage: Ref.get(refusal).pipe(
            Effect.map((reason) =>
              reason === "memory"
                ? ({ kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" } as const)
                : null,
            ),
          ),
          largestHolder: Effect.succeed(null),
        }),
        layerSharedTaskDependencies(),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        RepoConcurrencyAdmission.layerTest(({ projectId }) =>
          Ref.get(refusal).pipe(
            Effect.map((reason) => ({
              allowed: reason === null,
              activeCount: 0,
              requestedCount: 1,
              limit: 1,
              repoKey: projectId,
              breakdown: [],
              ...(reason === "disk_full" && {
                diskShortage: { volume: "worktree" as const, freeBytes: 1234 },
              }),
            })),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const sql = yield* SqlClient.SqlClient;
        const {
          task: { id },
        } = yield* service.upsert(
          yield* historyTask("Daily", { threadMode: "new_thread" }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const wait = sql`SELECT repo_wait_since, repo_wait_key FROM scheduled_tasks WHERE task_id = ${id}`;

        yield* TestClock.adjust("65 seconds");
        expect((yield* service.listRuns({ id })).runs[0]?.skipReason).toBe("repo_capacity");
        yield* Ref.set(refusal, second);
        yield* TestClock.adjust("125 seconds");
        expect((yield* service.listRuns({ id })).runs[0]?.skipReason).toBe(second);
        // It keeps its place in line, but holds no seat it could not use.
        expect(yield* wait).toEqual([
          { repo_wait_since: DateTime.formatIso(DateTime.toUtc(due)), repo_wait_key: null },
        ]);

        yield* Ref.set(refusal, null);
        yield* service.upsert(
          yield* historyTask("Newer", {
            schedule: { type: "interval", everyMs: 60_000 },
            threadMode: "new_thread",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* TestClock.adjust("70 seconds");
        expect(yield* Ref.get(launched)).toContain("Newer");

        yield* TestClock.adjust("5 minutes");
        expect((yield* Ref.get(launched)).filter((title) => title === "Daily")).toEqual(["Daily"]);
        expect(yield* wait).toEqual([{ repo_wait_since: null, repo_wait_key: null }]);
        expect((yield* service.list()).tasks.find((task) => task.id === id)?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.toUtc(DateTime.add(due, { days: 1 }))),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  {
    name: "a daily task",
    schedule: { type: "fixed_time", timeOfDay: "07:00" },
    retryMs: 5 * 60_000,
  },
  {
    name: "a 3-hour interval",
    schedule: { type: "interval", everyMs: 3 * 60 * 60_000 },
    retryMs: 5 * 60_000,
  },
  {
    name: "a 1-minute interval",
    schedule: { type: "interval", everyMs: 60_000 },
    retryMs: 60_000,
  },
])("$name refused for memory tries again at the sooner of a retry and its next time", (example) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-07T12:00:00.000Z"));
    const shortage = yield* Ref.make<MemoryShortage | null>({
      kind: "pressure",
      totalBytes: 24 * 1024 ** 3,
      pressure: "warn",
    });
    const launched = yield* Ref.make(0);
    const layer = runHistoryLayer(
      () =>
        Ref.update(launched, (count) => count + 1).pipe(
          Effect.as({ threadId: ThreadId.make("thread-retried"), resumed: false } as never),
        ),
      Layer.empty,
      Layer.mock(MemoryAdmission.MemoryAdmission)({
        shortage: Ref.get(shortage),
        largestHolder: Effect.succeed(null),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* historyTask("Refused", { schedule: example.schedule }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const current = Effect.map(service.list(), ({ tasks }) =>
        tasks.find((entry) => entry.id === task.id),
      );
      yield* TestClock.setTime(Date.parse(task.nextRunAt!));
      yield* TestClock.adjust("5 seconds");
      const [refused] = (yield* service.listRuns({ id: task.id })).runs;
      expect(refused).toMatchObject({ outcome: "skipped", skipReason: "memory" });
      const retry = (yield* current)!.nextRunAt!;
      expect(Date.parse(retry) - Date.parse(refused!.startedAt)).toBe(example.retryMs);

      yield* Ref.set(shortage, null);
      yield* TestClock.setTime(Date.parse(retry));
      yield* TestClock.adjust("5 seconds");
      expect(yield* Ref.get(launched)).toBe(1);
      expect(yield* current).toMatchObject({ lastRunStatus: "succeeded", runCount: 1 });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "an hour of memory-refused runs raises a notice naming the largest holder, until a run starts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-07T12:00:00.000Z"));
      // EPUAVINW04C6 on 2026-12-07: pressure warn, the compressor past its limit, fseventsd at 9.9 GB.
      const starved = {
        kind: "compressor",
        totalBytes: 24 * 1024 ** 3,
        compressorBytes: Math.round(0.4 * 24 * 1024 ** 3),
        compressorShareLimit: 0.35,
        pressure: "warn",
      } as const;
      const fseventsd = { name: "fseventsd", pid: 282, bytes: 9907 * 1024 ** 2 };
      const shortage = yield* Ref.make<MemoryShortage | null>(starved);
      const layer = runHistoryLayer(
        () => Effect.succeed({ threadId: ThreadId.make("thread-freed"), resumed: false } as never),
        Layer.empty,
        Layer.mock(MemoryAdmission.MemoryAdmission)({
          shortage: Ref.get(shortage),
          largestHolder: Effect.succeed(fseventsd),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* historyTask("Machine health", { schedule: { type: "interval", everyMs: 60_000 } }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const current = Effect.map(service.list(), ({ tasks }) =>
          tasks.find((entry) => entry.id === task.id),
        );
        const nextFire = Effect.gen(function* () {
          const before = (yield* current)?.nextRunAt;
          const moved = yield* service.subscribeList().pipe(
            Stream.filter(({ tasks }) =>
              tasks.some((entry) => entry.id === task.id && entry.nextRunAt !== before),
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 minute");
          yield* Fiber.join(moved);
        });

        yield* nextFire;
        const [firstRefusal] = (yield* service.listRuns({ id: task.id })).runs;
        expect(firstRefusal).toMatchObject({ outcome: "skipped", skipReason: "memory" });
        for (let minute = 1; minute < 59; minute++) yield* nextFire;
        expect(yield* service.memoryStarvation).toBeNull();

        for (let minute = 59; minute < 61; minute++) yield* nextFire;
        const runs = (yield* service.listRuns({ id: task.id })).runs;
        // History keeps the newest refusals and the first of the streak, which dates the notice.
        expect(runs.length).toBeLessThan(15);
        expect(yield* service.memoryStarvation).toEqual({
          since: firstRefusal!.startedAt,
          latestAt: runs[0]!.startedAt,
          shortage: starved,
          holder: fseventsd,
        });

        yield* Ref.set(shortage, null);
        yield* nextFire;
        expect((yield* service.listRuns({ id: task.id })).runs[0]).toMatchObject({
          outcome: "succeeded",
          trigger: "scheduled",
        });
        expect(yield* service.memoryStarvation).toBeNull();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task refused once and then paused raises no memory notice", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-07T12:00:00.000Z"));
    const short = { kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" } as const;
    const layer = runHistoryLayer(
      () => Effect.succeed({ threadId: ThreadId.make("thread-sparse"), resumed: false } as never),
      Layer.empty,
      Layer.mock(MemoryAdmission.MemoryAdmission)({
        shortage: Effect.succeed(short),
        largestHolder: Effect.succeed(null),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* historyTask("Weekly digest", {
          schedule: { type: "interval", everyMs: 3 * 60 * 60_000 },
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const refusals = Effect.map(service.listRuns({ id: task.id }), ({ runs }) =>
        runs.filter((run) => run.skipReason === "memory"),
      );

      yield* TestClock.adjust("3 hours");
      const [only] = yield* refusals;
      expect(only).toMatchObject({ outcome: "skipped", skipReason: "memory" });
      yield* service.setEnabled(
        { id: task.id, enabled: false },
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* TestClock.adjust("2 hours");
      expect(yield* refusals).toHaveLength(1);
      expect(yield* service.memoryStarvation).toBeNull();

      yield* service.setEnabled(
        { id: task.id, enabled: true },
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* TestClock.adjust("3 hours");
      expect(yield* service.memoryStarvation).toMatchObject({ since: only!.startedAt });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("two tasks refused on the same tick are one refusal, not a streak", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-07T12:00:00.000Z"));
    const short = { kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" } as const;
    const layer = runHistoryLayer(
      () =>
        Effect.succeed({ threadId: ThreadId.make("thread-same-tick"), resumed: false } as never),
      Layer.empty,
      Layer.mock(MemoryAdmission.MemoryAdmission)({
        shortage: Effect.succeed(short),
        largestHolder: Effect.succeed(null),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const everyThreeHours = { schedule: { type: "interval", everyMs: 3 * 60 * 60_000 } } as const;
      const tasks = yield* Effect.forEach(["Morning digest", "Morning backup"], (name) =>
        Effect.flatMap(historyTask(name, everyThreeHours), (input) =>
          service.upsert(input, ScheduledTaskService.CHANGED_IN_APP),
        ),
      );
      const refusalTimes = Effect.map(
        Effect.forEach(tasks, ({ task }) => service.listRuns({ id: task.id })),
        (lists) =>
          lists.flatMap(({ runs }) =>
            runs.filter((run) => run.skipReason === "memory").map((run) => run.startedAt),
          ),
      );

      yield* TestClock.adjust("3 hours");
      const [first, second] = yield* refusalTimes;
      expect(second).toBe(first);
      const setAllEnabled = (enabled: boolean) =>
        Effect.forEach(tasks, ({ task }) =>
          service.setEnabled({ id: task.id, enabled }, ScheduledTaskService.CHANGED_IN_APP),
        );
      yield* setAllEnabled(false);
      yield* TestClock.adjust("2 hours");
      expect(yield* service.memoryStarvation).toBeNull();

      yield* setAllEnabled(true);
      yield* TestClock.adjust("3 hours");
      expect(yield* service.memoryStarvation).toMatchObject({ since: first });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the server warns once per memory streak, even when memory was free at first", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-07T12:00:00.000Z"));
    const short = { kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" } as const;
    const shortage = yield* Ref.make<MemoryShortage | null>(short);
    const warnings: Array<unknown> = [];
    const layer = runHistoryLayer(
      () => Effect.succeed({ threadId: ThreadId.make("thread-warned"), resumed: false } as never),
      Layer.empty,
      Layer.mock(MemoryAdmission.MemoryAdmission)({
        shortage: Ref.get(shortage),
        largestHolder: Effect.succeed(null),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* historyTask("Machine health", {
          schedule: { type: "interval", everyMs: 4.5 * 60_000 },
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const starvationWarnings = () =>
        warnings.filter(
          (message) =>
            Array.isArray(message) &&
            message[0] === "Memory has refused every scheduled run here for an hour",
        );

      // Fourteen refusals, the first 58.5 minutes ago; then memory frees before any run starts.
      yield* TestClock.adjust("63 minutes");
      yield* Ref.set(shortage, null);
      yield* TestClock.adjust("3 minutes");
      expect(yield* service.memoryStarvation).toBeNull();

      yield* Ref.set(shortage, short);
      yield* TestClock.adjust("30 minutes");
      expect(yield* service.memoryStarvation).not.toBeNull();
      expect(starvationWarnings()).toHaveLength(1);
    }).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provideMerge(
            Logger.layer([
              Logger.make(({ message }) => {
                warnings.push(message);
              }),
            ]),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fixed-time slot missed while the server was off shows on the task", () =>
  Effect.gen(function* () {
    const at = (hour: number, minute = 0, day = 1) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    yield* TestClock.setTime(DateTime.toEpochMillis(at(8)));
    const launches = yield* Ref.make(0);
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ServerSettings.layerTest(),
      MemoryAdmission.layerTest(),
      layerSharedTaskDependencies(),
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: () =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.as({ threadId: "thread-missed-slot", resumed: false } as never),
          ),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    const withServer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))),
      );

    const taskId = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Morning bookkeeping",
            prompt: "Update yesterday's notes.",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            // Fixed-time tasks catch up by default; this one skips the missed slot.
            catchUpMissedRun: false,
            projectId: "project-missed-slot",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* service.runNow({ id: task.id });
        return task.id;
      }),
    );

    // The server is off across the 09:00 slot and comes back at 09:30.
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 30)));
    const [listed] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(listed?.id).toBe(taskId);
    expect(yield* Ref.get(launches)).toBe(1);
    expect(listed?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 2))));
    // The skipped slot must not read as the earlier manual run's clean success.
    expect({ status: listed?.lastRunStatus, error: listed?.lastRunError }).not.toEqual({
      status: "succeeded",
      error: null,
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a run made while the scheduler was busy is not overwritten by its stale missed slot",
  () =>
    Effect.gen(function* () {
      const at = (hour: number, minute = 0, day = 1) =>
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        );
      yield* TestClock.setTime(DateTime.toEpochMillis(at(6)));
      const slowStarted = yield* Deferred.make<void>();
      const releaseSlow = yield* Deferred.make<void>();
      const lastProcessed = yield* Deferred.make<void>();
      const layerDependencies = Layer.mergeAll(
        NodeCrypto.layer,
        ServerSettings.layerTest(),
        MemoryAdmission.layerTest(),
        layerSharedTaskDependencies(),
        Scheduler.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            (input.title === "Slow"
              ? Deferred.succeed(slowStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseSlow)),
                )
              : input.title === "Last"
                ? Deferred.succeed(lastProcessed, undefined)
                : Effect.void
            ).pipe(Effect.as({ threadId: `thread-${input.title}`, resumed: false } as never)),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      const withServer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))),
        );
      const upsert = (
        title: string,
        schedule: { type: "interval"; everyMs: number } | { type: "fixed_time"; timeOfDay: string },
      ) =>
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          const { task } = yield* service.upsert(
            yield* decodeUpsertInput({
              title,
              prompt: "Update the notes.",
              enabled: true,
              schedule,
              projectId: "project-stale-slot",
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: "codex", model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          return task.id;
        });

      // Due at 07:00, 08:00 and 08:30; the server is off until 09:30.
      const morningId = yield* withServer(
        Effect.gen(function* () {
          yield* upsert("Slow", { type: "interval", everyMs: 60 * 60 * 1000 });
          const id = yield* upsert("Morning", { type: "fixed_time", timeOfDay: "08:00" });
          yield* upsert("Last", { type: "interval", everyMs: 150 * 60 * 1000 });
          return id;
        }),
      );
      yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 30)));
      const morning = yield* withServer(
        Effect.gen(function* () {
          const service = yield* ScheduledTaskService.ScheduledTaskService;
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(slowStarted);
          yield* service.runNow({ id: morningId });
          yield* Deferred.succeed(releaseSlow, undefined);
          yield* Deferred.await(lastProcessed);
          return (yield* service.list()).tasks.find((task) => task.id === morningId);
        }),
      );

      expect({ status: morning?.lastRunStatus, error: morning?.lastRunError }).toEqual({
        status: "succeeded",
        error: null,
      });
      expect(morning?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(8, 0, 2))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a passive schedule's bound thread on save and again after retagging", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
    const tags = yield* Ref.make<string[]>([]);
    const layer = runHistoryLayer(
      () => Effect.die("a bound run never launches"),
      Layer.empty,
      MemoryAdmission.layerTest(),
      layerSharedTaskDependencies(),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () =>
          Ref.get(tags).pipe(
            Effect.map(
              (current) =>
                ({
                  projectId: "project-run-history",
                  deletedAt: null,
                  archivedAt: null,
                  tags: current,
                }) as never,
            ),
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* historyTask("Research", {
        schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
        threadId: "thread:bound",
        intent: "research",
      });
      const save = service.upsert(input, ScheduledTaskService.CHANGED_IN_APP);
      expect((yield* save.pipe(Effect.flip)).message).toContain("different intent");
      yield* Ref.set(tags, ["research"]);
      const { task } = yield* save;
      yield* Ref.set(tags, []);
      yield* TestClock.adjust("35 seconds");
      expect(yield* finishedRuns(service, task.id)).toMatchObject([
        { outcome: "failed", error: expect.stringContaining("different intent") },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses a manual worktree start on a full disk without consuming the request key", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
    let full = true;
    let launches = 0;
    const layer = runHistoryLayer(
      () =>
        Effect.sync(() => {
          launches++;
          return { threadId: ThreadId.make("thread-retry"), resumed: false } as never;
        }),
      Layer.empty,
      MemoryAdmission.layerTest(),
      layerSharedTaskDependencies(),
      undefined,
      RepoConcurrencyAdmission.layerTest({
        checkDisk: (input) => (full ? refuseNewWorktree(input) : Effect.undefined),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* historyTask("Fresh", { workspaceStrategy: { type: "worktree", baseRef: "main" } }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const input = { id: task.id, requestKey: "try-again" };
      const result = yield* service.runNow(input).pipe(Effect.result);
      expect(launches).toBe(0);
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "disk_full" } });
      expect((yield* service.listRuns({ id: task.id })).runs).toHaveLength(0);
      full = false;
      const accepted = yield* service.runNow(input);
      full = true;
      expect((yield* service.runNow(input)).threadId).toBe(accepted.threadId);
      expect(launches).toBe(1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("admits a run bound to a thread as a wake of that thread", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
    const checked = yield* Ref.make<
      ReadonlyArray<RepoConcurrencyAdmission.RepoConcurrencyCheckInput>
    >([]);
    const layer = runHistoryLayer(
      () => Effect.die("a refused run never launches"),
      Layer.empty,
      MemoryAdmission.layerTest(),
      layerSharedTaskDependencies(),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({
            projectId: "project-run-history",
            deletedAt: null,
            archivedAt: null,
          } as never),
      }),
      RepoConcurrencyAdmission.layerTest((input) =>
        Ref.update(checked, (inputs) => [...inputs, input]).pipe(
          Effect.as({
            allowed: false,
            ...(input.checkoutPath && { gateFailure: "main_red" as const }),
            ...(input.createsWorktree
              ? { diskShortage: { volume: "worktree" as const, freeBytes: 1234 } }
              : {}),
            activeCount: 4,
            requestedCount: 1,
            limit: 4,
            repoKey: "github.com/pingdotgg/t3code",
            breakdown: [{ environmentId: "local" as const, label: "local", count: 4 }],
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const runAt = { type: "once", runAt: "2026-11-10T12:00:30.000Z" };
      const { task: bound } = yield* service.upsert(
        yield* historyTask("Bound", { schedule: runAt, threadId: "thread:bound" }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const { task: fresh } = yield* service.upsert(
        yield* historyTask("Fresh", {
          schedule: runAt,
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const { task: inWorktree } = yield* service.upsert(
        yield* historyTask("In worktree", {
          schedule: runAt,
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/wt/existing" },
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const { task: boundInWorktree } = yield* service.upsert(
        yield* historyTask("Bound in worktree", {
          schedule: runAt,
          threadId: "thread:bound-in-worktree",
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/wt/elsewhere" },
        }),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const deferred = yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) =>
          [bound, fresh, inWorktree, boundInWorktree].every(
            (task) => tasks.find((entry) => entry.id === task.id)?.nextRunAt !== task.nextRunAt,
          ),
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* TestClock.adjust("35 seconds");
      yield* Fiber.join(deferred);

      expect((yield* service.listRuns({ id: fresh.id })).runs[0]).toMatchObject({
        skipReason: "disk_full",
        error: expect.stringContaining("1234 bytes"),
        threadId: null,
      });

      expect((yield* service.listRuns({ id: inWorktree.id })).runs[0]?.skipReason).toBe("main_red");

      // A bound run wakes its thread where it already works, whatever worktree the task names; a
      // run that starts a new thread has none to wake, and one in an existing worktree is checked
      // against that worktree's repository.
      const inputs = yield* Ref.get(checked);
      expect(
        new Set(
          inputs.map((input) => `${input.wakeThreadId ?? "-"} in ${input.checkoutPath ?? "-"}`),
        ),
      ).toEqual(
        new Set([
          "thread:bound in -",
          "thread:bound-in-worktree in -",
          "- in -",
          "- in /wt/existing",
        ]),
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "defers scheduled implementation runs when the repo is at cap, honors exemptions and manual runNow, and runs once a slot frees",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const blocked = yield* Ref.make(true);
      const tags = new Map<string, ReadonlyArray<string> | undefined>();
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.tap(() => Effect.sync(() => tags.set(input.title, input.tags))),
            Effect.as({
              threadId: ThreadId.make(`thread-${input.title}`),
              resumed: false,
            } as never),
          ),
        Layer.empty,
        MemoryAdmission.layerTest(),
        layerSharedTaskDependencies(),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        RepoConcurrencyAdmission.layerTest(({ requestedCount }) =>
          Ref.get(blocked).pipe(
            Effect.map((isBlocked) => ({
              allowed: !isBlocked,
              activeCount: isBlocked ? 4 : 3,
              requestedCount: requestedCount ?? 1,
              limit: 4,
              repoKey: "github.com/pingdotgg/t3code",
              breakdown: [
                { environmentId: "local" as const, label: "local", count: isBlocked ? 4 : 3 },
              ],
            })),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: autopilot } = yield* service.upsert(
          yield* historyTask("Autopilot", { schedule: { type: "interval", everyMs: 600_000 } }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: once } = yield* service.upsert(
          yield* historyTask("Once", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: planTask } = yield* service.upsert(
          yield* historyTask("Plan", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            interactionMode: "plan",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: brokenMainTask } = yield* service.upsert(
          yield* historyTask("BrokenMain", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            capExemption: "broken_main",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: incidentTask } = yield* service.upsert(
          yield* historyTask("Incident", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            capExemption: "incident",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );

        const intents = ["research", "review", "plan", "design", "brainstorm"];
        const passive = yield* Effect.forEach(intents, (intent) =>
          historyTask(intent, {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            intent,
          }).pipe(
            Effect.flatMap((input) => service.upsert(input, ScheduledTaskService.CHANGED_IN_APP)),
          ),
        );
        const listed = (yield* service.list()).tasks;
        const byId = (tasks: ReadonlyArray<ScheduledTask>, id: string) =>
          tasks.find((entry) => entry.id === id);
        expect(byId(listed, autopilot.id)?.capExemption).toBeNull();
        expect(byId(listed, brokenMainTask.id)?.capExemption).toBe("broken_main");
        expect(byId(listed, incidentTask.id)?.capExemption).toBe("incident");

        const settled = (done: (tasks: ReadonlyArray<ScheduledTask>) => boolean) =>
          service.subscribeList().pipe(
            Stream.filter(({ tasks }) => done(tasks)),
            Stream.runHead,
            Effect.forkChild,
          );

        const firstTick = yield* settled(
          (tasks) =>
            byId(tasks, once.id)?.nextRunAt !== once.nextRunAt &&
            passive.every(({ task }) => byId(tasks, task.id)?.nextRunAt !== task.nextRunAt) &&
            byId(tasks, planTask.id)?.lastRunStatus === "succeeded" &&
            byId(tasks, brokenMainTask.id)?.lastRunStatus === "succeeded" &&
            byId(tasks, incidentTask.id)?.lastRunStatus === "succeeded",
        );
        yield* TestClock.adjust("35 seconds");
        yield* Fiber.join(firstTick);

        expect(yield* Ref.get(launched)).toEqual(
          expect.arrayContaining(["Plan", "BrokenMain", "Incident"]),
        );
        expect(yield* Ref.get(launched)).not.toContain("Once");
        expect(intents.map((intent) => tags.get(intent))).toEqual(
          intents.map((intent) => [intent]),
        );
        expect((yield* service.listRuns({ id: once.id })).runs).toEqual([
          expect.objectContaining({
            trigger: "scheduled",
            outcome: "skipped",
            skipReason: "repo_capacity",
            threadId: null,
          }),
        ]);
        const postponedOnce = byId((yield* service.list()).tasks, once.id);
        expect(postponedOnce).toMatchObject({ enabled: true, runCount: 0 });
        expect(Date.parse(postponedOnce!.nextRunAt!)).toBeGreaterThanOrEqual(
          Date.parse("2026-11-10T12:02:30.000Z"),
        );

        // Manual runNow bypasses the repo concurrency cap even while at 4/4.
        yield* service.runNow({ id: autopilot.id });
        expect(yield* Ref.get(launched)).toContain("Autopilot");

        // Free a slot and verify the postponed one-time task runs on its 2-minute retry.
        yield* Ref.set(blocked, false);
        const onceRan = yield* settled(
          (tasks) => byId(tasks, once.id)?.lastRunStatus === "succeeded",
        );
        yield* TestClock.adjust("130 seconds");
        yield* Fiber.join(onceRan);
        expect(yield* Ref.get(launched)).toContain("Once");

        // Clearing capExemption: null re-enables cap enforcement on a previously exempted task.
        yield* Ref.set(blocked, true);
        const { task: unexempted } = yield* service.upsert(
          yield* historyTask("BrokenMain", {
            id: brokenMainTask.id,
            schedule: { type: "once", runAt: "2026-11-10T12:03:30.000Z" },
            capExemption: null,
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect(unexempted.capExemption).toBeNull();
        const unexemptedDeferred = yield* settled(
          (tasks) => byId(tasks, brokenMainTask.id)?.nextRunAt !== unexempted.nextRunAt,
        );
        yield* TestClock.adjust("60 seconds");
        yield* Fiber.join(unexemptedDeferred);
        expect((yield* service.listRuns({ id: brokenMainTask.id })).runs[0]).toMatchObject({
          trigger: "scheduled",
          outcome: "skipped",
          skipReason: "repo_capacity",
          threadId: null,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["repo_capacity", "machine_full", "main_red"] as const)(
  "gives a %s retry the next slot before a recently run schedule can take it again",
  (skipReason) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const holder = yield* Ref.make<string | null>(null);
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const releaseCheck = yield* Deferred.make<void>();
      const layer = runHistoryLayer(
        (input) =>
          Effect.gen(function* () {
            yield* Ref.update(launched, (titles) => [...titles, input.title]);
            if (input.projectId === "project-run-history") yield* Ref.set(holder, input.title);
            return { threadId: ThreadId.make(`thread:${input.title}`), resumed: false } as never;
          }),
        Layer.empty,
        MemoryAdmission.layerTest(),
        layerSharedTaskDependencies(
          [
            {
              id: "project-run-history",
              title: "Repo",
              workspaceRoot: "/work/repo",
              canonicalKey: null,
            },
          ],
          undefined,
          Layer.mock(RunConditionCheck.RunConditionCheck)({
            run: () =>
              Ref.get(holder).pipe(
                Effect.flatMap((active) =>
                  active === null ? Deferred.await(releaseCheck) : Effect.void,
                ),
                Effect.as({ outcome: "run", failure: null, exitCode: 0, detail: null }),
              ),
          }),
        ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        RepoConcurrencyAdmission.layerTest(({ projectId }) =>
          Ref.get(holder).pipe(
            Effect.map((active) => {
              const full = projectId === "project-run-history" && active !== null;
              return {
                allowed: !full,
                ...(full && skipReason !== "repo_capacity" && { gateFailure: skipReason }),
                activeCount: full ? 1 : 0,
                requestedCount: 1,
                limit: 1,
                repoKey: projectId,
                breakdown: [],
              };
            }),
          ),
        ),
      );

      const { recoveryId, coordinatorId } = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: coordinator } = yield* service.upsert(
          yield* historyTask("Coordinator", {
            schedule: { type: "interval", everyMs: 180_000 },
            threadMode: "new_thread",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: recovery } = yield* service.upsert(
          yield* historyTask("Recovery", {
            schedule: { type: "once", runAt: "2026-11-10T12:03:30.000Z" },
            runCondition: { command: "check" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* service.upsert(
          yield* historyTask("Independent", {
            projectId: "project-other",
            schedule: { type: "once", runAt: "2026-11-10T12:08:00.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );

        // Both tasks have now been refused. The coordinator retries first at 12:08,
        // but recovery has been waiting longer, even after another refusal at 12:07:30.
        yield* TestClock.adjust("465 seconds");
        expect(yield* Ref.get(holder)).toBe("Coordinator");
        expect((yield* service.listRuns({ id: recovery.id })).runs).toMatchObject([
          { skipReason },
          { skipReason },
          { skipReason },
        ]);
        return { recoveryId: recovery.id, coordinatorId: coordinator.id };
      }).pipe(Effect.provide(layer));

      // Restart between retries. Keep the check open across another coordinator attempt.
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* Ref.set(holder, null);
        yield* TestClock.adjust("140 seconds");
        expect(yield* Ref.get(launched)).toEqual(["Coordinator", "Independent"]);
        // Only the 12:06 attempt hit the cap. The next two gave way to recovery.
        expect((yield* service.listRuns({ id: coordinatorId })).runs).toMatchObject([
          { skipReason, scheduledFor: "2026-11-10T12:06:00.000Z" },
          { outcome: "succeeded" },
        ]);
        expect(
          (yield* service.list()).tasks.find((task) => task.id === recoveryId)?.runCheckStartedAt,
        ).toBe("2026-11-10T12:09:30.000Z");
        yield* Deferred.succeed(releaseCheck, undefined);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Ref.get(holder)).toBe("Recovery");
        expect((yield* service.listRuns({ id: recoveryId })).runs[0]).toMatchObject({
          outcome: "succeeded",
          check: { outcome: "run" },
        });

        yield* Ref.set(holder, null);
        yield* TestClock.adjust("125 seconds");
        expect(yield* Ref.get(launched)).toEqual([
          "Coordinator",
          "Independent",
          "Recovery",
          "Coordinator",
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const capacityWaitChanges = [
  "sharing change",
  "project change",
  "passive intent",
  "pause",
  "no work",
  "successful run",
] as const;
it.effect.each(capacityWaitChanges)(
  "ends a capacity wait on %s and leaves the next opening available",
  (change) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const full = yield* Ref.make(true);
      const layer = runHistoryLayer(
        (input) =>
          Effect.succeed({
            threadId: ThreadId.make(`thread:${input.title}`),
            resumed: false,
          } as never),
        Layer.empty,
        MemoryAdmission.layerTest(),
        layerSharedTaskDependencies(
          [
            {
              id: "project-run-history",
              title: "Repo",
              workspaceRoot: "/work/repo",
              canonicalKey: "github.com/acme/repo",
            },
          ],
          undefined,
          Layer.mock(RunConditionCheck.RunConditionCheck)({
            run: () =>
              Ref.get(full).pipe(
                Effect.map((blocked) =>
                  blocked
                    ? { outcome: "run" as const, failure: null, exitCode: 0, detail: null }
                    : { outcome: "skip" as const, failure: null, exitCode: 10, detail: null },
                ),
              ),
          }),
        ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        RepoConcurrencyAdmission.layerTest(({ projectId }) =>
          Ref.get(full).pipe(
            Effect.map((blocked) => ({
              allowed: !blocked,
              activeCount: blocked ? 1 : 0,
              requestedCount: 1,
              limit: 1,
              repoKey: projectId,
              breakdown: [],
            })),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const sql = yield* SqlClient.SqlClient;
        const save = (title: string, overrides: Record<string, unknown> = {}) =>
          historyTask(title, {
            schedule: { type: "interval", everyMs: 600_000 },
            threadMode: "new_thread",
            ...(change === "no work" ? { runCondition: { command: "check" } } : {}),
            ...overrides,
          }).pipe(
            Effect.flatMap((input) => service.upsert(input, ScheduledTaskService.CHANGED_IN_APP)),
          );
        const {
          task: { id },
        } = yield* save("Waiting");
        yield* TestClock.adjust("605 seconds");
        expect((yield* service.listRuns({ id })).runs[0]?.skipReason).toBe("repo_capacity");
        const wait = sql`SELECT repo_wait_since, repo_wait_key FROM scheduled_tasks WHERE task_id = ${id}`;
        yield* save("Renamed", { id });
        expect(yield* wait).toEqual([
          { repo_wait_since: "2026-11-10T12:10:00.000Z", repo_wait_key: "project-run-history" },
        ]);
        yield* Ref.set(full, false);
        if (change === "sharing change") {
          const { task } = yield* save("Renamed", {
            id,
            shared: { excludedEnvironmentIds: [], runOn: "one" },
          });
          expect(task.nextRunAt).toBe("2026-11-10T12:20:00.000Z");
        } else if (change === "project change") {
          const { task } = yield* save("Renamed", { id, projectId: "project-other" });
          expect(task.nextRunAt).toBe("2026-11-10T12:12:00.000Z");
        } else if (change === "passive intent") {
          yield* save("Research", { id, intent: "research" });
        } else if (change === "pause") {
          yield* service.setEnabled({ id, enabled: false }, ScheduledTaskService.CHANGED_IN_APP);
        } else {
          yield* TestClock.adjust("120 seconds");
          expect((yield* service.listRuns({ id })).runs[0]).toMatchObject(
            change === "no work" ? { skipReason: "no_work" } : { outcome: "succeeded" },
          );
        }
        const { task: next } = yield* service.upsert(
          yield* historyTask("Next", { schedule: { type: "interval", everyMs: 60_000 } }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* TestClock.adjust("65 seconds");
        expect((yield* service.listRuns({ id: next.id })).runs[0]?.outcome).toBe("succeeded");
        expect(yield* wait).toEqual([{ repo_wait_since: null, repo_wait_key: null }]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  {
    name: "a previously blocked drain rechecking work on the last shadow seat",
    mode: "shadow",
    seats: 1,
    shortage: null,
    reviewOutcome: "skipped",
    reviewSkip: "no_work",
    slowCheck: true,
  },
  {
    name: "changes waiting to land",
    seats: 4,
    shortage: null,
    reviewOutcome: "succeeded",
    reviewSkip: null,
  },
  {
    name: "no work on a full machine",
    seats: 0,
    shortage: null,
    reviewOutcome: "skipped",
    reviewSkip: "no_work",
  },
  {
    name: "full machine",
    seats: 0,
    shortage: null,
    reviewOutcome: "skipped",
    reviewSkip: "machine_full",
  },
  {
    name: "memory pressure",
    mode: "enforce",
    seats: 4,
    shortage: {
      kind: "available",
      totalBytes: 24 * 1024 ** 3,
      availableBytes: 1024,
      reserveBytes: 2 * 1024 ** 3,
    } as const,
    reviewOutcome: "skipped",
    reviewSkip: "memory",
  },
  {
    name: "late memory pressure in shadow",
    mode: "shadow",
    seats: 4,
    shortage: {
      kind: "available",
      totalBytes: 24 * 1024 ** 3,
      availableBytes: 1024,
      reserveBytes: 2 * 1024 ** 3,
    } as const,
    reviewOutcome: "skipped",
    reviewSkip: "memory",
  },
  {
    name: "passive intent under late memory pressure",
    mode: "shadow",
    seats: 4,
    shortage: linuxMemory,
    intent: "research",
    reviewOutcome: "skipped",
    reviewSkip: "memory",
  },
  {
    name: "passive intent on a full machine",
    seats: 0,
    shortage: null,
    intent: "review",
    reviewOutcome: "succeeded",
    reviewSkip: null,
  },
  {
    name: "passive intent on a full disk",
    seats: 4,
    shortage: null,
    intent: "review",
    reviewOutcome: "skipped",
    reviewSkip: "disk_full",
  },
  {
    name: "plan mode on a full disk",
    seats: 4,
    shortage: null,
    interactionMode: "plan",
    reviewOutcome: "skipped",
    reviewSkip: "disk_full",
  },
  {
    name: "incident exemption on a full disk",
    seats: 4,
    shortage: null,
    capExemption: "incident",
    reviewOutcome: "skipped",
    reviewSkip: "disk_full",
  },
  {
    name: "plan mode on a full machine",
    seats: 0,
    shortage: null,
    interactionMode: "plan",
    reviewOutcome: "succeeded",
    reviewSkip: null,
  },
])(
  "admits scheduled review work according to its purpose with $name",
  ({
    seats,
    shortage,
    reviewOutcome,
    reviewSkip,
    mode,
    interactionMode,
    intent,
    slowCheck,
    capExemption,
  }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const projectId = ProjectId.make("project-run-history");
      const releaseCondition = yield* Deferred.make<void>();
      const beginReservation = yield* Ref.make(mode !== "shadow");
      const admissionMemory = Layer.mock(MemoryAdmission.MemoryAdmission)({
        shortage: Ref.get(beginReservation).pipe(Effect.map((begun) => (begun ? shortage : null))),
      });
      const repoAdmission = RepoConcurrencyAdmission.layerLive().pipe(
        Layer.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_IMPLEMENTATION_ADMISSION: mode ?? "enforce",
                  T3CODE_MACHINE_IMPLEMENTATION_SLOTS: String(seats),
                },
              }),
            ),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostResources.WorkspaceStatFs, async () => ({
              blocks: 4 * 1024 ** 3,
              bsize: 1,
              bavail: reviewSkip === "disk_full" ? 1234 : 3 * 1024 ** 3,
            })),
            admissionMemory,
            Layer.mock(ProjectService.ProjectService)({
              getWithRepositoryIdentity: () =>
                Effect.succeedSome({
                  id: projectId,
                  workspaceRoot: "/work/run-history",
                  repositoryIdentity: {
                    canonicalKey: "dev.azure.com/diamonddogtrade/polybot/_git/polybot",
                    locator: {
                      source: "git-remote",
                      remoteName: "origin",
                      remoteUrl: "https://dev.azure.com/diamonddogtrade/PolyBot/_git/PolyBot",
                    },
                  },
                } as Project).pipe(Effect.tap(() => Ref.set(beginReservation, true))),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getActiveTurnWorkspaces: () => Effect.succeed([]),
              getOpenCommandTasks: Effect.succeed([]),
              getRepoCapacityWorktrees: () => Effect.succeed([]),
              getThreadsAwaitingLanding: Effect.succeed(
                shortage
                  ? []
                  : [ThreadId.make("finished-change-1"), ThreadId.make("finished-change-2")],
              ),
              countThreadsWithHeldResults: () => Effect.succeed(0),
              getBlockedResultValidationStates: () => Effect.succeed(new Map()),
              getThread: () => Effect.succeed({ projectId } as OrchestrationV2AppThread),
            }),
          ),
        ),
      );
      const warnings: unknown[] = [];
      const layer = runHistoryLayer(
        (input) =>
          Effect.succeed({
            threadId: ThreadId.make(`thread:${input.title}`),
            resumed: false,
          } as never),
        Layer.empty,
        mode === "shadow" ? admissionMemory : MemoryAdmission.layerTest(),
        layerSharedTaskDependencies(
          [
            {
              id: projectId,
              title: "PolyBot",
              workspaceRoot: "/work/run-history",
              canonicalKey: null,
            },
          ],
          undefined,
          Layer.mock(RunConditionCheck.RunConditionCheck)({
            run: () =>
              reviewSkip === "no_work"
                ? (slowCheck ? Deferred.await(releaseCondition) : Effect.void).pipe(
                    Effect.as({
                      outcome: "skip" as const,
                      failure: null,
                      exitCode: 10,
                      detail: null,
                    }),
                  )
                : Effect.succeed({ outcome: "run", failure: null, exitCode: 0, detail: null }),
          }),
        ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        repoAdmission,
      );

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const schedule = { type: "once", runAt: "2026-11-10T12:00:30.000Z" };
        const { task: reviewer } = yield* service.upsert(
          yield* historyTask("PolyBot PR Reviewer", {
            schedule,
            ...(reviewSkip === "disk_full" &&
              intent === undefined && {
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              }),
            ...(mode === "shadow" && !slowCheck
              ? {}
              : { runCondition: { command: "node review.mjs needs-run" } }),
            ...(interactionMode === undefined ? {} : { interactionMode }),
            ...(intent === undefined ? { capExemption: capExemption ?? "drain" } : { intent }),
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const implementation =
          mode === "shadow" && !slowCheck
            ? null
            : (yield* service.upsert(
                yield* historyTask("New implementation", { schedule }),
                ScheduledTaskService.CHANGED_IN_APP,
              )).task;

        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        if (slowCheck) {
          const busy = yield* admission.withReservation({ projectId }, () =>
            admission.check({ projectId, scheduledPurpose: "drain", drainTaskId: reviewer.id }),
          );
          expect(busy).toMatchObject({ admitted: true, value: { gateFailure: "machine_full" } });
        }
        yield* TestClock.adjust("35 seconds");
        if (slowCheck) {
          expect(
            (yield* admission.withReservation({ projectId }, () => Effect.void)).admitted,
          ).toBe(false);
          yield* Deferred.succeed(releaseCondition, undefined);
          yield* service.subscribeList().pipe(
            Stream.filter(
              ({ tasks }) =>
                tasks.find((task) => task.id === reviewer.id)?.runCheckStartedAt === null,
            ),
            Stream.runHead,
          );
          expect((yield* admission.check({ projectId })).allowed).toBe(true);
        }
        expect(yield* finishedRuns(service, reviewer.id)).toMatchObject([
          {
            outcome: reviewOutcome,
            skipReason: reviewSkip,
            ...(reviewSkip === "no_work"
              ? { check: { outcome: "skip" } }
              : reviewSkip === "machine_full"
                ? { check: { outcome: "run" } }
                : {}),
          },
        ]);
        // Only a drain that already found work protects a seat across a recheck.
        if (implementation !== null)
          expect(yield* finishedRuns(service, implementation.id)).toMatchObject([
            reviewSkip === "disk_full" || reviewSkip === "memory"
              ? { outcome: "skipped", skipReason: reviewSkip }
              : seats === 0 || slowCheck
                ? { outcome: "skipped", skipReason: slowCheck ? "drain_priority" : "machine_full" }
                : { outcome: "succeeded", skipReason: null },
          ]);
        if (reviewSkip === "machine_full") {
          const drainWarnings = () =>
            warnings.filter(
              (message) =>
                Array.isArray(message) &&
                message[0] === "Scheduled drain is waiting for a machine seat",
            );
          // Its retries would hold up the scheduler pass that has to start the reviewer's.
          if (implementation !== null)
            yield* service.setEnabled(
              { id: implementation.id, enabled: false },
              ScheduledTaskService.CHANGED_IN_APP,
            );
          // Each retry is timed from its own admission decision, on a five-second scheduler tick.
          for (const count of [2, 3, 4]) {
            yield* TestClock.adjust("130 seconds");
            const reasons = (yield* finishedRuns(service, reviewer.id, count)).map(
              (run) => run.skipReason,
            );
            expect(reasons).toEqual(Array.from({ length: count }, () => "machine_full"));
            expect(drainWarnings()).toHaveLength(count < 3 ? 0 : 1);
          }
        }
      }).pipe(
        Effect.provide(
          Layer.merge(layer, repoAdmission).pipe(
            Layer.provideMerge(
              Logger.layer([
                Logger.make(({ message }) => {
                  warnings.push(message);
                }),
              ]),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["shadow", "enforce"] as const)(
  "starts a reviewer at repository capacity before another repository takes the freed seat (%s)",
  (mode) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-10T12:00:00.000Z"));
      const projectId = ProjectId.make("project-run-history");
      const other = ProjectId.make("project-other");
      const threadId = ThreadId.make("thread:parked");
      const worktreePath = "/work/review";
      const busy = yield* Ref.make(true);
      const projects = [projectId, other].map((id) => ({
        id,
        title: id,
        workspaceRoot: `/work/${id}`,
        canonicalKey: `github.com/acme/${id}`,
      }));
      const repoAdmission = RepoConcurrencyAdmission.layerLive({ limit: 1 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_IMPLEMENTATION_ADMISSION: mode,
                  T3CODE_MACHINE_IMPLEMENTATION_SLOTS: "1",
                },
              }),
            ),
            Layer.succeed(HostProcess.Platform, "linux"),
            MemoryAdmission.layerTest(),
            Layer.mock(ProjectService.ProjectService)({
              getWithRepositoryIdentity: (id) => {
                const project = projects.find((candidate) => candidate.id === id);
                return Effect.succeed(
                  project === undefined
                    ? Option.none()
                    : Option.some<Project>({
                        ...project,
                        defaultModelSelection: null,
                        scripts: [],
                        createdAt: "2026-11-10T12:00:00.000Z",
                        updatedAt: "2026-11-10T12:00:00.000Z",
                        deletedAt: null,
                        repositoryIdentity: {
                          canonicalKey: project.canonicalKey,
                          locator: {
                            source: "git-remote",
                            remoteName: "origin",
                            remoteUrl: `https://${project.canonicalKey}.git`,
                          },
                        },
                      }),
                );
              },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getActiveTurnWorkspaces: () =>
                Ref.get(busy).pipe(
                  Effect.map((active) => (active ? [{ threadId, projectId, worktreePath }] : [])),
                ),
              getOpenCommandTasks: Effect.succeed([]),
              getRepoCapacityWorktrees: () =>
                Effect.succeed([
                  { threadId, projectId, revision: "r1", wakeReason: "watched pull request" },
                ]),
              getThreadsAwaitingLanding: Effect.succeed([]),
              countThreadsWithHeldResults: () => Effect.succeed(0),
              getBlockedResultValidationStates: () => Effect.succeed(new Map()),
              getThread: () =>
                Effect.succeed({
                  id: threadId,
                  projectId,
                  worktreePath,
                } as OrchestrationV2AppThread),
              isBlockedOnThreadWait: () => Effect.succeed(false),
            }),
          ),
        ),
      );
      const launched: string[] = [];
      const layer = runHistoryLayer(
        (input) =>
          Effect.sync(() => {
            launched.push(input.title);
            return { threadId: ThreadId.make(`thread:${input.title}`), resumed: false } as never;
          }),
        Layer.empty,
        MemoryAdmission.layerTest(),
        layerSharedTaskDependencies(
          projects,
          undefined,
          Layer.mock(RunConditionCheck.RunConditionCheck)({
            run: () => Effect.succeed({ outcome: "run", failure: null, exitCode: 0, detail: null }),
          }),
        ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        repoAdmission,
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: reviewer } = yield* service.upsert(
          yield* historyTask("Reviewer", {
            schedule: { type: "interval", everyMs: 120_000 },
            runCondition: { command: "node review.mjs needs-run" },
            capExemption: "drain",
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const { task: writer } = yield* service.upsert(
          yield* historyTask("Writer", {
            projectId: other,
            schedule: { type: "once", runAt: "2026-11-10T12:03:00.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* TestClock.adjust("125 seconds");
        expect(yield* finishedRuns(service, reviewer.id)).toMatchObject([
          { outcome: "skipped", skipReason: "machine_full", check: { outcome: "run" } },
        ]);
        // The checkout keeps the only repository slot after its turn frees the machine seat.
        yield* Ref.set(busy, false);
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;
        expect((yield* admission.check({ projectId })).breakdown).toMatchObject([{ count: 1 }]);
        yield* TestClock.adjust("60 seconds");
        expect(yield* finishedRuns(service, writer.id)).toMatchObject([
          { outcome: "skipped", skipReason: "drain_priority" },
        ]);
        expect(launched).toEqual([]);
        yield* TestClock.adjust("65 seconds");
        yield* finishedRuns(service, reviewer.id, 2);
        expect(launched).toEqual(["Reviewer"]);
        yield* TestClock.adjust("65 seconds");
        yield* finishedRuns(service, writer.id, 2);
        expect(launched).toEqual(["Reviewer", "Writer"]);
      }).pipe(Effect.provide(Layer.merge(layer, repoAdmission)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { before: undefined, after: undefined },
  { before: "research", after: "implementation" },
  { before: "implementation", after: "research" },
] as const)(
  "rechecks capacity after a run condition ($before to $after) and reserves a slot across scheduled launches",
  ({ before, after }) =>
    Effect.gen(function* () {
      const start = Date.parse("2026-11-10T12:00:00.000Z");
      yield* TestClock.setTime(start);

      const projectId = ProjectId.make("project-run-history");
      const activeCount = yield* Ref.make(3);
      const checkEntered = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const launchEntered = yield* Deferred.make<void>();
      const releaseLaunch = yield* Deferred.make<void>();
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const checkedTags = yield* Ref.make<ReadonlyArray<string> | undefined>(undefined);

      const existingThreads = new Map<ThreadId, OrchestrationV2AppThread>(
        (["thread:sched-1", "thread:sched-2", "thread:sched-3", "thread:sched-4"] as const).map(
          (id) => [
            ThreadId.make(id),
            {
              projectId,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ],
        ),
      );
      const allThreadIds = [...existingThreads.keys()];
      const admissionDeps = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
        MemoryAdmission.layerTest(),
        Layer.succeed(HostResources.HostResources, {
          read: Effect.succeed({
            sampledAt: 1_000,
            cpuUtilization: 0.1,
            cpuCount: 8,
            availableMemoryBytes: 24 * 1024 ** 3,
            totalMemoryBytes: 32 * 1024 ** 3,
            loadAverage: [1, 1, 1] as const,
          }),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getWithRepositoryIdentity: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({
                    id,
                    workspaceRoot: "/work/run-history",
                    repositoryIdentity: {
                      canonicalKey: "github.com/pingdotgg/t3code",
                      locator: {
                        source: "git-remote",
                        remoteName: "origin",
                        remoteUrl: "https://github.com/pingdotgg/t3code.git",
                      },
                    },
                  } as unknown as Project)
                : Option.none(),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getActiveTurnWorkspaces: () =>
            Ref.get(activeCount).pipe(
              Effect.map((count) =>
                allThreadIds.slice(0, count).map((threadId) => ({
                  threadId,
                  projectId,
                  worktreePath: null,
                })),
              ),
            ),
          getOpenCommandTasks: Effect.succeed([]),
          getRepoCapacityWorktrees: () => Effect.succeed([]),
          countThreadsWithHeldResults: () => Effect.succeed(0),
          getBlockedResultValidationStates: () => Effect.succeed(new Map()),
          getThread: (threadId) => {
            const found = existingThreads.get(threadId);
            return found === undefined
              ? Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }))
              : Effect.succeed(found);
          },
        }),
      );

      const liveAdmissionLayer = RepoConcurrencyAdmission.layerLive().pipe(
        Layer.provide(admissionDeps),
        Layer.provide(
          ConfigProvider.layerAdd(
            ConfigProvider.fromEnv({ env: { T3CODE_IMPLEMENTATION_ADMISSION: "shadow" } }),
            { asPrimary: true },
          ),
        ),
      );
      const serviceLayer = runHistoryLayer(
        (input) =>
          Effect.gen(function* () {
            yield* Ref.update(launched, (titles) => [...titles, input.title]);
            if (input.title === "Checked") {
              yield* Ref.set(checkedTags, input.tags);
            } else {
              yield* Deferred.succeed(launchEntered, undefined);
              yield* Deferred.await(releaseLaunch);
            }
            return { threadId: ThreadId.make(`thread:${input.title}`), resumed: false } as never;
          }),
        Layer.empty,
        MemoryAdmission.layerTest(),
        layerSharedTaskDependencies(
          [
            {
              id: "project-run-history",
              title: "Run history",
              workspaceRoot: "/work/run-history",
              canonicalKey: null,
            },
          ],
          undefined,
          Layer.mock(RunConditionCheck.RunConditionCheck)({
            run: () =>
              Deferred.succeed(checkEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCheck)),
                Effect.as({ outcome: "run" as const, failure: null, exitCode: 0, detail: null }),
              ),
          }),
        ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        liveAdmissionLayer,
      );
      const combinedLayer = Layer.merge(serviceLayer, liveAdmissionLayer);

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const admission = yield* RepoConcurrencyAdmission.RepoConcurrencyAdmission;

        const checkedInput = yield* historyTask("Checked", {
          intent: before,
          schedule: { type: "once", runAt: "2026-11-10T12:00:20.000Z" },
          runCondition: { command: "node ~/check.mjs" },
        });
        const { task: checkedTask } = yield* service.upsert(
          checkedInput,
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const checkedDeferred = yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) => {
            const current = tasks.find((entry) => entry.id === checkedTask.id);
            return current !== undefined && current.nextRunAt !== checkedTask.nextRunAt;
          }),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("25 seconds");
        yield* Deferred.await(checkEntered);
        // Repo fills to 4/4 while runCondition is running.
        yield* Ref.set(activeCount, 4);
        if (after !== undefined) {
          yield* service.upsert(
            { ...checkedInput, id: checkedTask.id, intent: after },
            ScheduledTaskService.CHANGED_IN_APP,
          );
        }
        yield* Deferred.succeed(releaseCheck, undefined);
        if (after !== undefined) {
          yield* service.subscribeList().pipe(
            Stream.filter(
              ({ tasks }) => tasks.find((t) => t.id === checkedTask.id)?.runCheckStartedAt === null,
            ),
            Stream.runHead,
          );
          expect((yield* service.listRuns({ id: checkedTask.id })).runs).toEqual([]);
          yield* TestClock.adjust("5 seconds");
        }
        yield* Fiber.join(checkedDeferred);

        if (after === "research") {
          expect(yield* finishedRuns(service, checkedTask.id)).toMatchObject([
            { outcome: "succeeded", skipReason: null },
          ]);
          expect(yield* Ref.get(checkedTags)).toEqual(["research"]);
        } else {
          expect(yield* Ref.get(launched)).not.toContain("Checked");
          expect((yield* service.listRuns({ id: checkedTask.id })).runs).toMatchObject([
            {
              trigger: "scheduled",
              outcome: "skipped",
              skipReason: "repo_capacity",
              check: { outcome: "run", exitCode: 0 },
              threadId: null,
            },
          ]);
        }

        // Two slots free up. Reserved can use the spare even if Checked has the first retry.
        yield* Ref.set(activeCount, 2);
        const { task: reservedTask } = yield* service.upsert(
          yield* historyTask("Reserved", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:50.000Z" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const tickFiber = yield* TestClock.adjust("30 seconds").pipe(Effect.forkChild);
        yield* Deferred.await(launchEntered);

        expect(yield* admission.check({ projectId })).toMatchObject({
          allowed: true,
          activeCount: 3,
        });
        // A third thread becomes active while the scheduled launch still holds its reservation.
        yield* Ref.set(activeCount, 3);
        const concurrentCheck = yield* admission.withReservation({ projectId }, () =>
          Effect.succeed("should-not-admit"),
        );
        expect(concurrentCheck.admitted).toBe(false);
        expect(concurrentCheck.decision.activeCount).toBe(4);

        yield* Deferred.succeed(releaseLaunch, undefined);
        yield* Fiber.join(tickFiber);
        expect(yield* Ref.get(launched)).toContain("Reserved");
        expect(
          (yield* service.list()).tasks.find((entry) => entry.id === reservedTask.id)
            ?.lastRunStatus,
        ).toBe("succeeded");
      }).pipe(Effect.provide(combinedLayer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "persists routingConstraints and forwards them with the Auto selection to each launch",
  () =>
    Effect.gen(function* () {
      const start = "2026-11-10T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(start));
      const claude = ProviderInstanceId.make("claude_primary");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const routing = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: { [claude]: { driver: claudeDriver, enabled: true } },
            }).pipe(Layer.orDie),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: claude,
                  driver: claudeDriver,
                  enabled: true,
                  installed: true,
                  version: null,
                  status: "ready",
                  auth: { status: "authenticated" },
                  checkedAt: start,
                  models: [
                    {
                      slug: "claude-opus-5-5",
                      name: "Claude Opus 5.5",
                      aliases: [],
                      isCustom: false,
                      capabilities: null,
                    },
                  ],
                  slashCommands: [],
                  skills: [],
                },
              ]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            }),
            Layer.mock(ProviderMcp.ProviderMcp)({
              listLoaded: () => Effect.succeedNone,
              discover: () => Effect.succeedNone,
            }),
          ),
        ),
      );
      const launches = yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]);
      const layer = runHistoryLayer(
        (input) =>
          Ref.update(launches, (seen) => [...seen, input]).pipe(
            Effect.as({
              threadId: ThreadId.make(`thread-${input.title}`),
              resumed: false,
            } as never),
          ),
        routing,
      );
      const autoSelection: ModelSelection = {
        instanceId: claude,
        model: "claude-opus-5-5",
        quotaAwareAuto: true,
      };

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Omitting keeps the saved constraints, and null clears them.
        const initialConstraints = {
          capabilityTier: "frontier" as const,
          minTier: "deep" as const,
          excludeVendorFamily: "anthropic",
        };
        const { task: constrained } = yield* service.upsert(
          yield* historyTask("Constrained", {
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            modelSelection: autoSelection,
            routingConstraints: initialConstraints,
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect(constrained.routingConstraints).toEqual(initialConstraints);

        const { task: kept } = yield* service.upsert(
          yield* historyTask("Constrained", {
            id: constrained.id,
            schedule: { type: "once", runAt: "2026-11-10T12:00:30.000Z" },
            modelSelection: autoSelection,
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect(kept.routingConstraints).toEqual(initialConstraints);

        // Auto picks the account when the launch dispatches, so the constraints travel with it.
        yield* service.runNow({ id: constrained.id });
        const constrainedLaunch = (yield* Ref.get(launches))[0];
        expect(constrainedLaunch?.modelSelection).toEqual(autoSelection);
        expect(constrainedLaunch?.initialMessage?.routingConstraints).toEqual(initialConstraints);

        const { task: cleared } = yield* service.upsert(
          yield* historyTask("Constrained", {
            id: constrained.id,
            schedule: { type: "once", runAt: "2026-11-10T12:05:00.000Z" },
            modelSelection: autoSelection,
            routingConstraints: null,
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect(cleared.routingConstraints).toBeNull();

        const { task: plain } = yield* service.upsert(
          yield* historyTask("PlainAuto", {
            schedule: { type: "once", runAt: "2026-11-10T12:05:00.000Z" },
            modelSelection: autoSelection,
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        expect(plain.routingConstraints).toBeNull();
        yield* service.runNow({ id: plain.id });
        const plainLaunch = (yield* Ref.get(launches))[1];
        expect(plainLaunch?.modelSelection).toEqual(autoSelection);
        expect(plainLaunch?.initialMessage?.routingConstraints).toBeUndefined();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { name: "AB#12057 readmits a one-time task", scenario: "once" },
  {
    name: "AB#22246 preserves and readmits a one-time task when all models are hidden",
    scenario: "hidden_once",
  },
  { name: "AB#22246 readmits after an early Run now", scenario: "hidden_after_manual" },
  { name: "AB#22246 readmits past a refused Run now", scenario: "manual_while_hidden" },
  { name: "AB#22246 readmits if shown mid-check", scenario: "shown_during_check" },
  { name: "AB#22246 readmits if shown mid-launch", scenario: "shown_during_launch" },
  { name: "AB#12057 checks the bound owner", scenario: "bound" },
  { name: "keeps the assignment of a bound research thread", scenario: "research" },
  { name: "AB#21592 checks a waiting task without starting a provider", scenario: "recheck" },
  { name: "AB#12057 rejects excluded routes", scenario: "excluded" },
  { name: "AB#12057 refreshes stale inventory", scenario: "refresh" },
  { name: "keeps scheduled Auto routing quota-aware", scenario: "auto" },
  { name: "dispatches the scheduled continuation on the sibling with room", scenario: "sibling" },
  { name: "keeps the hourly cadence while the continuation is limited", scenario: "cadence" },
] as const)(
  "scheduled provider usage admission preserves routing and cadence (AB#10745): $name",
  ({ scenario }) =>
    Effect.gen(function* () {
      const start = "2026-11-10T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(start));
      const projectId = ProjectId.make("project-run-history");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const codexDriver = ProviderDriverKind.make("codex");
      const codex = ProviderInstanceId.make("codex");
      const redirected = ProviderInstanceId.make("codex_redirected");
      const mismatched = ProviderInstanceId.make("codex_mismatched");
      const agDriver = ProviderDriverKind.make("antigravity");
      const claudeA = ProviderInstanceId.make("claudeAgent_akucheri");
      const claudeB = ProviderInstanceId.make("claudeAgent_school_acc");
      const agA = ProviderInstanceId.make("antigravity_akucheri");
      const agB = ProviderInstanceId.make("antigravity_asd");

      const effortDescriptors = [
        {
          id: "effort",
          label: "Effort",
          type: "select" as const,
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ];
      const thoughtDescriptors = [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select" as const,
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ];
      const makeClaude = (
        instanceId: ProviderInstanceId,
        usageLimits?: ServerProvider["usageLimits"],
      ): ServerProvider => ({
        instanceId,
        driver: claudeDriver,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated", funding: "included" },
        checkedAt: start,
        ...(usageLimits === undefined ? {} : { usageLimits }),
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            aliases: [],
            isCustom: false,
            funding: "included",
            capabilities: { optionDescriptors: effortDescriptors },
          },
        ],
        slashCommands: [],
        skills: [],
      });
      const makeAntigravity = (
        instanceId: ProviderInstanceId,
        usageLimits?: ServerProvider["usageLimits"],
      ): ServerProvider => ({
        instanceId,
        driver: agDriver,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated", funding: "included" },
        checkedAt: start,
        ...(usageLimits === undefined ? {} : { usageLimits }),
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            aliases: [],
            isCustom: false,
            funding: "included",
            capabilities: { optionDescriptors: thoughtDescriptors },
          },
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            aliases: [],
            isCustom: false,
            funding: "included",
            capabilities: { optionDescriptors: thoughtDescriptors },
          },
        ],
        slashCommands: [],
        skills: [],
      });

      const makeCodex = (
        instanceId: ProviderInstanceId,
        model = "gpt-6.2-astra",
      ): ServerProvider => ({
        ...makeClaude(instanceId, {
          checkedAt: start,
          plan: "pro",
          usageAllowed: true,
          windows: [],
        }),
        driver: codexDriver,
        auth: {
          status: "authenticated",
          type: "chatgpt",
          funding: "unknown",
          ...(instanceId === redirected ? {} : { fundingScope: "workspace" }),
          workspaceId: instanceId,
          email: "member@example.test",
        },
        models: [
          {
            slug: model,
            name: model,
            aliases: [],
            isCustom: false,
            capabilities: {
              optionDescriptors: effortDescriptors.map((option) => ({
                ...option,
                id: "reasoningEffort",
              })),
            },
          },
        ],
      });
      const autoSelection = {
        instanceId: claudeA,
        model: "claude-opus-5-5",
        quotaAwareAuto: true,
      };
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeClaude(claudeA),
        makeClaude(claudeB),
      ]);
      const boundThreadId = ThreadId.make("thread:bound-auto-ab10745");
      const boundSends = yield* Ref.make<
        ReadonlyArray<ThreadManagementService.ThreadManagementSendInput>
      >([]);
      const boundChoices = Ref.get(boundSends).pipe(
        Effect.map((sends) =>
          sends.map((sent) => [sent.modelSelection, sent.scheduledContinuation]),
        ),
      );
      const boundSelection = yield* Ref.make<ModelSelection>(autoSelection);
      /** Where a silent compaction moved the thread, behind the run it still presents. */
      const compactionRoute = yield* Ref.make<ModelSelection | null>(null);
      const pickedRoutes = yield* Ref.make<ReadonlyArray<ModelSelection>>([]);
      const weeklyReading = yield* Ref.make<ServerProvider["usageLimits"]>(undefined);
      const snapshots = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();

      const settingsSnapshots =
        yield* PubSub.unbounded<
          Effect.Success<ServerSettings.ServerSettingsService["Service"]["getSettings"]>
        >();
      const baseSettingsLayer = ServerSettings.layerTest({
        failoverLimitedThreads: true,
        scheduledTaskModelSelection: autoSelection,
        providerInstanceFailoverOrder: [claudeA, claudeB, agA, agB],
        providerInstances: {
          [codex]: { driver: codexDriver, enabled: true },
          [redirected]: { driver: codexDriver, enabled: true },
          [mismatched]: { driver: codexDriver, enabled: true },
          [claudeA]: { driver: claudeDriver, enabled: true },
          [claudeB]: { driver: claudeDriver, enabled: true },
          [agA]: { driver: agDriver, enabled: true },
          [agB]: { driver: agDriver, enabled: true },
        },
      }).pipe(Layer.orDie);
      const settingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const base = yield* ServerSettings.ServerSettingsService;
          return ServerSettings.ServerSettingsService.of({
            ...base,
            updateSettings: (patch, hooks) =>
              base
                .updateSettings(patch, hooks)
                .pipe(Effect.tap((next) => PubSub.publish(settingsSnapshots, next))),
            streamChanges: Stream.fromPubSub(settingsSnapshots),
          });
        }),
      ).pipe(Layer.provide(baseSettingsLayer));

      const registryLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Ref.get(providersRef),
        streamChanges: Stream.fromPubSub(snapshots),
        observeAutoStartAccount: (id) =>
          Ref.modify(providersRef, (all) => {
            const current = all.find((p) => p.instanceId === id);
            if (id !== codex || current?.availability !== "unavailable") return [null, all];
            const ready = { ...current, availability: "available" as const };
            return [ready, all.map((p) => (p === current ? ready : p))];
          }),
        refreshUsageIfStale: ({ instanceIds, staleObservations, waitMs }) =>
          Effect.gen(function* () {
            const usageLimits = yield* Ref.get(weeklyReading);
            if (usageLimits !== undefined && waitMs >= 1_000 && instanceIds.includes(codex)) {
              yield* Ref.update(providersRef, (all) =>
                all.map((provider) =>
                  provider.instanceId === codex && staleObservations(provider).length > 0
                    ? { ...provider, usageLimits }
                    : provider,
                ),
              );
            }
            return yield* Ref.get(providersRef);
          }),
        autoWorkspaceModels: () => Effect.undefined,
        fundingForWorkspace: (input) => {
          const provider = input.provider;
          if (provider.driver !== codexDriver) return Effect.succeed("unknown");
          const client = {
            request: (method: string) => {
              switch (method) {
                case "config/read":
                  return Effect.succeed({
                    config: { chatgpt_base_url: "https://chatgpt.com/backend-api/" },
                  });
                case "account/read":
                  return Effect.succeed({
                    account: { type: "chatgpt", email: provider.auth.email, planType: "pro" },
                    requiresOpenaiAuth: true,
                  });
                default:
                  return Effect.succeed({
                    accountId: provider.instanceId === codex ? codex : "another-workspace",
                    rateLimits: { planType: "pro" },
                  });
              }
            },
          } as unknown as Parameters<typeof codexWorkspaceFunding>[0];
          return codexWorkspaceFunding(client, input, {}).pipe(
            Effect.orElseSucceed(() => "unknown" as const),
          );
        },
        observedWorkspaceFunding: () => Effect.succeed("included"),
      });
      const instancesLayer = Layer.mock(ProviderInstanceRegistry)({
        listInstances: Ref.get(providersRef).pipe(
          Effect.map(
            (list) =>
              list.map((p) => ({
                instanceId: p.instanceId,
                driver: p.driver,
                enabled: p.enabled,
              })) as never,
          ),
        ),
      });
      const projectsLayer = Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeedSome({
            id,
            workspaceRoot: "/tmp/ab10745-workspace",
          } as Project),
      });
      const mcpLayer = Layer.mock(ProviderMcp.ProviderMcp)({
        listLoaded: () => Effect.succeedNone,
        discover: () => Effect.succeedNone,
      });

      const projectionLayer = ProjectionStore.layer;
      const accountRoutingLayer = AccountRouting.layer.pipe(
        Layer.provide(Layer.mergeAll(settingsLayer, registryLayer, projectionLayer, mcpLayer)),
      );
      const autoQuotaLayer = AutoQuotaRoutingModule.layer.pipe(
        Layer.provide(Layer.mergeAll(accountRoutingLayer, projectsLayer, instancesLayer)),
      );
      const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.all([Ref.get(boundSelection), Ref.get(compactionRoute)]).pipe(
            Effect.map(([selection, compactedOn]) =>
              id === boundThreadId
                ? ({
                    id: boundThreadId,
                    projectId,
                    ...(scenario === "research" && {
                      lineage: { relationshipToParent: "subagent" },
                    }),
                    providerInstanceId: (compactedOn ?? selection).instanceId,
                    modelSelection: compactedOn
                      ? { ...compactedOn, quotaAwareAuto: true }
                      : selection,
                    latestRunModelSelection: selection,
                    activeProviderThreadId: "provider-thread:bound-auto" as never,
                    latestRunId: RunId.make("run:bound-auto:1"),
                    runtimeMode: "full-access",
                    worktreePath: null,
                    deletedAt: null,
                    archivedAt: null,
                  } as never)
                : null,
            ),
          ),
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              deletedAt: null,
              ...(scenario === "research" && {
                reviewAssignment: { handle: "research-1", planOnly: true },
              }),
            },
            runs: [],
            subagents: [],
            providerThreads: [],
          } as never),
        sendToThread: (input) =>
          Ref.update(boundSends, (sent) => [...sent, input]).pipe(
            Effect.as({ commandId: "cmd", threadId: boundThreadId } as never),
          ),
      });

      const launchLayer = Layer.effect(
        ThreadLaunchService.ThreadLaunchService,
        Effect.gen(function* () {
          const autoQuota = yield* AutoQuotaRouting;
          return ThreadLaunchService.ThreadLaunchService.of({
            launch: (input: ThreadLaunchService.ThreadLaunchInput) =>
              Effect.gen(function* () {
                const route = yield* autoQuota
                  .select({
                    requestId: input.commandId,
                    projectId: input.projectId,
                    workClass: "scheduled",
                    planOnly: undefined,
                    runtimeMode: input.runtimeMode,
                    ...(input.initialMessage?.routingConstraints === undefined
                      ? {}
                      : { routingConstraints: input.initialMessage.routingConstraints }),
                    accepts: (provider) =>
                      !provider.supportedRuntimeModes?.length ||
                      provider.supportedRuntimeModes.includes(input.runtimeMode),
                  })
                  .pipe(
                    Effect.catchTags({
                      QuotaRouteUnavailable: (error) =>
                        Effect.fail(
                          new ThreadLaunchService.ThreadLaunchError({
                            operation: "create-thread",
                            commandId: input.commandId,
                            projectId: input.projectId,
                            cause: new OrchestratorAutoRouteUnavailableError({
                              commandId: input.commandId,
                              detail: error.message,
                              ...(error.hiddenModelsBlocked
                                ? { hiddenModelsBlocked: true as const }
                                : {}),
                            }),
                          }),
                        ),
                    }),
                  );
                yield* Ref.update(pickedRoutes, (seen) => [...seen, route.selection]);
                return {
                  threadId: ThreadId.make(`thread-${input.commandId}`),
                  resumed: false,
                } as never;
              }),
          } as never);
        }),
      ).pipe(Layer.provide(autoQuotaLayer));

      const fullLayer = Layer.mergeAll(
        projectionLayer,
        settingsLayer,
        accountRoutingLayer,
        autoQuotaLayer,
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Scheduler.layer,
              settingsLayer,
              MemoryAdmission.layerTest(),
              ManagedPolicy.layerTest(),
              launchLayer,
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              threadsLayer,
              registryLayer,
              layerSharedTaskDependencies(),
              Layer.mock(SecretRequests.SecretRequests)({}),
              accountRoutingLayer,
              autoQuotaLayer,
              RepoConcurrencyAdmission.layerTest(),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const store = yield* ProjectionStore.ProjectionStoreV2;

        const waitRuns = (taskId: ScheduledTask["id"], count: number) =>
          service.subscribeList().pipe(
            Stream.filterEffect(() =>
              service.listRuns({ id: taskId }).pipe(Effect.map((r) => r.runs.length >= count)),
            ),
            Stream.runHead,
            Effect.forkChild,
          );

        if (scenario === "recheck") {
          const until = "2026-11-10T18:00:00.000Z";
          const accounts = yield* AccountRouting.AccountRouting;
          using _limits = vi.spyOn(accounts, "scheduledRunBlock").mockReturnValue(
            Effect.succeed({
              driver: ProviderDriverKind.make("claudeAgent"),
              until,
              accounts: [claudeA],
            }),
          );
          using owners = vi.spyOn(accounts, "routeStartedAuto");
          const { task } = yield* service.upsert(
            yield* historyTask("Wait for room", {
              schedule: { type: "once", runAt: "2026-11-10T12:10:00.000Z" },
              threadId: boundThreadId,
              threadMode: "continue",
              modelSelection: autoSelection,
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const skipped = yield* waitRuns(task.id, 1);
          yield* TestClock.adjust("10 minutes");
          yield* Fiber.join(skipped);
          yield* PubSub.publish(snapshots, [
            makeClaude(claudeB),
            makeCodex(codex, "gpt-6.1-terra"),
          ]);
          yield* TestClock.adjust("1 minute");
          expect(owners.mock.calls.map(([check]) => check.cachedModelsOnly)).toEqual([false, true]);
          return;
        }

        if (scenario === "hidden_once") {
          yield* Ref.set(providersRef, [makeClaude(claudeB)]);
          const settingsSvc = yield* ServerSettings.ServerSettingsService;
          yield* settingsSvc.updateSettings({
            providerModelPreferences: {
              [claudeB]: {
                hiddenModels: ["claude-sonnet-5-5", "claude-opus-5-5"],
                modelOrder: [],
              },
            },
          });
          const { task: hiddenTask } = yield* service.upsert(
            yield* historyTask("One-time Auto with all models hidden", {
              schedule: { type: "once", runAt: "2026-11-10T12:10:00.000Z" },
              modelSelection: { ...autoSelection, model: "claude-sonnet-5-5" },
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const first = yield* waitRuns(hiddenTask.id, 1);
          yield* TestClock.adjust("10 minutes");
          yield* Fiber.join(first);

          expect((yield* service.listRuns({ id: hiddenTask.id })).runs[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "auto_route_unavailable",
          });
          expect((yield* service.listRuns({ id: hiddenTask.id })).runs[0]?.error).toContain(
            "hidden in Settings",
          );
          expect(yield* Ref.get(pickedRoutes)).toEqual([]);
          expect((yield* service.list()).tasks[0]).toMatchObject({
            lastRunAt: null,
            nextRunAt: null,
          });

          // Unhiding an eligible model re-admits the one-time task automatically.
          yield* settingsSvc.updateSettings({
            providerModelPreferences: {
              [claudeB]: {
                hiddenModels: ["claude-sonnet-5-5"],
                modelOrder: [],
              },
            },
          });
          const second = yield* waitRuns(hiddenTask.id, 2);
          yield* TestClock.adjust("1 minute");
          yield* Fiber.join(second);
          expect((yield* service.listRuns({ id: hiddenTask.id })).runs).toMatchObject([
            { outcome: "succeeded" },
            { outcome: "skipped" },
          ]);
          expect(yield* Ref.get(pickedRoutes)).toMatchObject([
            { instanceId: claudeB, model: "claude-opus-5-5" },
          ]);
          return;
        }

        if (scenario === "hidden_after_manual" || scenario === "manual_while_hidden") {
          yield* Ref.set(providersRef, [makeClaude(claudeB)]);
          const settingsSvc = yield* ServerSettings.ServerSettingsService;
          const hide = (hiddenModels: ReadonlyArray<string>) =>
            settingsSvc.updateSettings({
              providerModelPreferences: {
                [claudeB]: { hiddenModels: [...hiddenModels], modelOrder: [] },
              },
            });
          const { task } = yield* service.upsert(
            yield* historyTask("One-time Auto that is also run by hand", {
              schedule: { type: "once", runAt: "2026-11-10T12:10:00.000Z" },
              modelSelection: autoSelection,
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const outcomes = service
            .listRuns({ id: task.id })
            .pipe(
              Effect.map(({ runs }) =>
                runs.map(({ trigger, outcome }) => `${trigger} ${outcome}`).toReversed(),
              ),
            );
          const runs: Array<string> = [];
          yield* TestClock.adjust("1 minute");
          if (scenario === "hidden_after_manual") {
            yield* service.runNow({ id: task.id });
            runs.push("manual succeeded");
          }
          yield* hide(["claude-opus-5-5"]);
          runs.push("scheduled skipped");
          const waiting = yield* waitRuns(task.id, runs.length);
          yield* TestClock.adjust("9 minutes");
          yield* Fiber.join(waiting);
          if (scenario === "manual_while_hidden") {
            yield* TestClock.adjust("1 minute");
            yield* service.runNow({ id: task.id });
            runs.push("manual skipped");
          }
          expect(yield* outcomes).toEqual(runs);

          yield* hide([]);
          runs.push("scheduled succeeded");
          const readmitted = yield* waitRuns(task.id, runs.length);
          yield* TestClock.adjust("1 minute");
          yield* Fiber.join(readmitted);
          // The occurrence ran, so later changes never start it again.
          yield* hide(["claude-sonnet-5-5"]);
          yield* PubSub.publish(snapshots, [makeClaude(claudeA), makeClaude(claudeB)]);
          yield* TestClock.adjust("2 minutes");
          expect(yield* outcomes).toEqual(runs);
          return;
        }

        if (scenario === "shown_during_check" || scenario === "shown_during_launch") {
          const terra = "gpt-6.1-terra";
          const opus = "claude-opus-5-5";
          yield* Ref.set(providersRef, [makeClaude(claudeB), makeCodex(codex, terra)]);
          const settingsSvc = yield* ServerSettings.ServerSettingsService;
          const hide = (hidden: {
            readonly claude: ReadonlyArray<string>;
            readonly codex: ReadonlyArray<string>;
          }) =>
            settingsSvc.updateSettings({
              providerModelPreferences: {
                [claudeB]: { hiddenModels: [...hidden.claude], modelOrder: [] },
                [codex]: { hiddenModels: [...hidden.codex], modelOrder: [] },
              },
            });
          const onceWithout = Effect.fn(function* (
            name: string,
            runAt: string,
            excludeVendorFamily: "anthropic" | "openai",
          ) {
            const { task } = yield* service.upsert(
              yield* historyTask(name, {
                schedule: { type: "once", runAt },
                modelSelection: autoSelection,
                routingConstraints: { capabilityTier: "standard", excludeVendorFamily },
              }),
              ScheduledTaskService.CHANGED_IN_APP,
            );
            return task;
          });
          yield* hide({ claude: [], codex: [terra] });
          // Its readmission shows that the scheduler is done with the settings change.
          const marker = yield* onceWithout("Marker", "2026-11-10T12:05:00.000Z", "anthropic");
          const task = yield* onceWithout("Raced", "2026-11-10T12:10:00.000Z", "openai");
          const markerWaits = yield* waitRuns(marker.id, 1);
          yield* TestClock.adjust("5 minutes");
          yield* Fiber.join(markerWaits);

          const showAll = hide({ claude: [], codex: [] }).pipe(
            Effect.andThen(
              service.subscribeList().pipe(
                Stream.filter(({ tasks }) =>
                  tasks.some(({ id, nextRunAt }) => id === marker.id && nextRunAt !== null),
                ),
                Stream.runHead,
              ),
            ),
          );
          const routing = yield* AutoQuotaRouting;
          const { availability, select } = routing;
          using checks = vi.spyOn(routing, "availability");
          using launches = vi.spyOn(routing, "select");
          if (scenario === "shown_during_check") {
            yield* hide({ claude: [opus], codex: [terra] });
            checks.mockImplementationOnce((request) =>
              availability(request).pipe(Effect.tap(() => Effect.orDie(showAll))),
            );
          } else {
            launches.mockImplementationOnce((request) =>
              Effect.orDie(hide({ claude: [opus], codex: [terra] })).pipe(
                Effect.andThen(select(request)),
                Effect.tapError(() => Effect.orDie(showAll)),
              ),
            );
          }
          const readmitted = yield* waitRuns(task.id, 2);
          yield* TestClock.adjust("5 minutes");
          yield* TestClock.adjust("1 minute");
          yield* Fiber.join(readmitted);
          expect((yield* service.listRuns({ id: task.id })).runs).toMatchObject([
            { trigger: "scheduled", outcome: "succeeded" },
            { trigger: "scheduled", outcome: "skipped", skipReason: "auto_route_unavailable" },
          ]);
          return;
        }

        if (
          scenario === "excluded" ||
          scenario === "refresh" ||
          scenario === "bound" ||
          scenario === "research" ||
          scenario === "once"
        ) {
          yield* Ref.set(providersRef, [makeClaude(claudeB)]);
          const routing = yield* AutoQuotaRouting;
          using previews = vi.spyOn(routing, "availability");
          const control = yield* routing.select({
            requestId: CommandId.make("ab12057-control"),
            projectId,
            workClass: "scheduled",
            planOnly: undefined,
            routingConstraints: { capabilityTier: "standard" },
            accepts: () => true,
          });
          expect(control).toMatchObject({
            reason: "only_available",
            selection: { model: "claude-opus-5-5" },
          });
          const terra = "gpt-6.1-terra";
          if (scenario === "refresh") {
            const observedAt = DateTime.formatIso(
              DateTime.add(yield* DateTime.now, { minutes: 10 }),
            );
            const weekly = {
              checkedAt: observedAt,
              plan: "pro",
              usageAllowed: true,
              windows: [
                {
                  id: "weekly",
                  kind: "weekly" as const,
                  label: "Weekly",
                  usedPercent: 17,
                  windowDurationMins: 10_080,
                },
              ],
            };
            const stale = makeCodex(codex, terra);
            yield* Ref.set(weeklyReading, weekly);
            yield* Ref.set(providersRef, [
              makeClaude(claudeB),
              {
                ...stale,
                availability: "unavailable",
                checkedAt: "2026-11-10T11:00:00.000Z",
                usageLimits: {
                  ...weekly,
                  checkedAt: "2026-11-10T11:00:00.000Z",
                  usageAllowed: false,
                  windows: [],
                },
              },
            ]);
          }
          const { task: guardedTask } = yield* service.upsert(
            yield* historyTask("Auto excludes Anthropic", {
              schedule:
                scenario === "once"
                  ? { type: "once", runAt: "2026-11-10T12:10:00.000Z" }
                  : { type: "interval", everyMs: 10 * 60_000 },
              ...(scenario === "bound" || scenario === "research"
                ? { threadId: boundThreadId, threadMode: "continue" }
                : {}),
              modelSelection: { ...autoSelection, model: "claude-sonnet-5-5" },
              routingConstraints: {
                capabilityTier: "standard",
                excludeVendorFamily: ["anthropic"],
              },
              fallbackModelSelections: [{ instanceId: codex, model: terra }],
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          const first = yield* waitRuns(guardedTask.id, 1);
          yield* TestClock.adjust("10 minutes");
          yield* Fiber.join(first);
          if (scenario === "refresh") {
            const allowed = { instanceId: codex, model: terra };
            expect(yield* Ref.get(pickedRoutes)).toMatchObject([allowed]);
            yield* service.runNow({ id: guardedTask.id });
            expect(yield* Ref.get(pickedRoutes)).toMatchObject([allowed, allowed]);
            return;
          }
          expect((yield* service.listRuns({ id: guardedTask.id })).runs[0]).toMatchObject({
            outcome: "skipped",
            skipReason: "auto_route_unavailable",
          });
          expect(yield* Ref.get(pickedRoutes)).toEqual([]);
          expect(yield* Ref.get(boundSends)).toEqual([]);
          if (scenario === "bound" || scenario === "research") {
            const preview = previews.mock.calls.find(
              ([input]) => input.requesterThreadId === boundThreadId,
            )?.[0];
            expect(preview).toBeDefined();
            expect(preview?.planOnly).toBe(scenario === "research" ? true : undefined);
            expect(
              preview?.accepts(makeCodex(codex, terra), { instanceId: codex, model: terra }),
            ).toBe(scenario === "bound");
            expect(preview?.accepts(makeClaude(claudeA), autoSelection)).toBe(true);
            // Without a vendor exclusion the scheduler checks the current owner before rerouting.
            const accounts = yield* AccountRouting.AccountRouting;
            using limits = vi.spyOn(accounts, "scheduledRunBlock");
            using owners = vi.spyOn(accounts, "routeStartedAuto");
            const { task: continued } = yield* service.upsert(
              yield* historyTask("Check the current owner", {
                schedule: { type: "interval", everyMs: 60_000 },
                threadId: boundThreadId,
                threadMode: "continue",
                modelSelection: autoSelection,
              }),
              ScheduledTaskService.CHANGED_IN_APP,
            );
            // Manual runs bypass the scheduled usage check. Fire before the guarded task recurs.
            const occurrence = yield* waitRuns(continued.id, 1);
            yield* TestClock.adjust("1 minute");
            yield* Fiber.join(occurrence);
            const scope = {
              requesterThreadId: boundThreadId,
              planOnly: scenario === "research" ? true : undefined,
            };
            expect(limits).toHaveBeenCalledWith(expect.objectContaining(scope));
            expect(owners).toHaveBeenCalledWith(expect.objectContaining(scope));
            return;
          }
          if (scenario === "once") {
            const recovered = [makeClaude(claudeB), makeCodex(codex, terra)];
            expect((yield* service.list()).tasks[0]).toMatchObject({
              lastRunAt: null,
              nextRunAt: null,
            });
            yield* Ref.set(providersRef, recovered);
            yield* PubSub.publish(snapshots, recovered);
            yield* TestClock.adjust("1 minute");
            expect((yield* service.listRuns({ id: guardedTask.id })).runs).toMatchObject([
              { outcome: "succeeded" },
              { outcome: "skipped" },
            ]);
            expect(yield* Ref.get(pickedRoutes)).toMatchObject([
              { instanceId: codex, model: terra },
            ]);
            return;
          }
          const manual = yield* service.runNow({ id: guardedTask.id });
          expect(manual.task).toMatchObject({
            lastRunAt: null,
            runCount: 0,
            nextRunAt: "2026-11-10T12:20:00.000Z",
          });
          expect(manual.task?.lastRunScheduledFor).toBeUndefined();
          expect((yield* service.listRuns({ id: guardedTask.id })).runs).toContainEqual(
            expect.objectContaining({
              trigger: "manual",
              outcome: "skipped",
              skipReason: "auto_route_unavailable",
            }),
          );
          expect(yield* Ref.get(pickedRoutes)).toEqual([]);

          return;
        }

        if (scenario !== "auto") {
          const pinned = { instanceId: agB, model: "gemini-4-neon" };
          const saved =
            scenario === "sibling"
              ? { fallbackModelSelections: [{ instanceId: codex, model: "gpt-6.1-terra" }] }
              : {};
          yield* Ref.set(boundSelection, pinned);
          yield* Ref.set(providersRef, [makeAntigravity(agB), makeAntigravity(agA)]);
          const refusedAt = yield* DateTime.now;
          const resetAt = DateTime.formatIso(DateTime.add(refusedAt, { hours: 6, minutes: 30 }));
          const refuse = (providerInstanceId: ProviderInstanceId) =>
            store.recordUsageLimitRefusal({
              providerInstanceId,
              refusedAt,
              resetAt,
              code: "RESOURCE_EXHAUSTED",
              modelScope: "gemini-default",
            });
          yield* refuse(agB);
          if (scenario === "cadence") yield* refuse(agA);
          const { task } = yield* service.upsert(
            yield* historyTask("Pinned continuation following the default", {
              schedule: { type: "interval", everyMs: 60 * 60_000 },
              followsDefaultModel: true,
              threadId: boundThreadId,
              placement: "pinned",
              threadMode: "continue",
              modelSelection: pinned,
              ...saved,
            }),
            ScheduledTaskService.CHANGED_IN_APP,
          );
          expect(task.modelSelection).toEqual(autoSelection);
          const first = yield* waitRuns(task.id, 1);
          yield* TestClock.adjust("1 hour");
          yield* Fiber.join(first);
          if (scenario === "sibling") {
            // The send names no account: only thread routing sees a turn the limit stopped, which
            // goes first.
            expect(yield* boundChoices).toEqual([[undefined, saved]]);
            expect((yield* service.listRuns({ id: task.id })).runs).toMatchObject([
              { outcome: "succeeded", scheduledFor: task.nextRunAt },
            ]);
            return;
          }

          const slot = (hours: number) => DateTime.formatIso(DateTime.add(refusedAt, { hours }));
          const next = Effect.map(
            service.list(),
            ({ tasks }) => tasks.find((row) => row.id === task.id)?.nextRunAt,
          );
          expect(yield* next).toBe(slot(2));
          const skipped = yield* waitRuns(task.id, 6);
          yield* TestClock.adjust("5 hours");
          yield* Fiber.join(skipped);
          expect(yield* Ref.get(boundSends)).toEqual([]);
          expect((yield* service.listRuns({ id: task.id })).runs).toMatchObject(
            [6, 5, 4, 3, 2, 1].map((hours) => ({
              outcome: "skipped",
              skipReason: "usage_limited",
              scheduledFor: slot(hours),
              usageLimit: { until: resetAt },
            })),
          );
          expect(yield* next).toBe(slot(7));
          const resumed = yield* waitRuns(task.id, 7);
          yield* TestClock.adjust("1 hour");
          yield* Fiber.join(resumed);
          expect(yield* boundChoices).toEqual([[undefined, saved]]);
          expect((yield* service.listRuns({ id: task.id })).runs[0]).toMatchObject({
            outcome: "succeeded",
            scheduledFor: slot(7),
          });
          return;
        }

        // 1. Claude account cooldown across two consecutive scheduled Auto occurrences:
        // claudeA rejects with a zero-token usage_limit (stale resetAt <= refusedAt -> bounded hold).
        const refusedAt = yield* DateTime.now;
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: claudeA,
          refusedAt,
          resetAt: DateTime.formatIso(DateTime.subtract(refusedAt, { minutes: 1 })),
          code: "api_error_429",
        });

        const { task: claudeTask } = yield* service.upsert(
          yield* historyTask("Claude Auto", {
            schedule: { type: "interval", everyMs: 10 * 60_000 },
            modelSelection: {
              instanceId: claudeA,
              model: "claude-opus-5-5",
              quotaAwareAuto: true,
            },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );

        // Two consecutive scheduled occurrences (10 min apart) both pick claudeB, never claudeA.
        const twoClaudeStarts = yield* waitRuns(claudeTask.id, 2);
        yield* TestClock.adjust("21 minutes");
        yield* Fiber.join(twoClaudeStarts);
        expect((yield* service.listRuns({ id: claudeTask.id })).runs).toMatchObject([
          { outcome: "succeeded", error: null },
          { outcome: "succeeded", error: null },
        ]);
        expect((yield* Ref.get(pickedRoutes)).map((s) => s.instanceId)).toEqual([claudeB, claudeB]);

        // Now claudeB is also usage-limited with an unknown reset (usageAllowed: false, missing meters).
        // The next two scheduled occurrences must BOTH skip with skipReason: "usage_limited" (never fail).
        yield* Ref.set(providersRef, [
          makeClaude(claudeA),
          makeClaude(claudeB, {
            checkedAt: DateTime.formatIso(yield* DateTime.now),
            usageAllowed: false,
            windows: [],
          }),
        ]);
        const twoClaudeSkips = yield* waitRuns(claudeTask.id, 4);
        yield* TestClock.adjust("20 minutes");
        yield* Fiber.join(twoClaudeSkips);
        const claudeRuns = (yield* service.listRuns({ id: claudeTask.id })).runs;
        const exclusions = [claudeA, claudeB].map((instanceId) => ({
          instanceId,
          model: "claude-opus-5-5",
          reason: "usage_limited",
          fundingSource: "model",
        }));
        expect(claudeRuns.slice(0, 2)).toMatchObject([
          {
            outcome: "skipped",
            skipReason: "usage_limited",
            usageLimit: { until: "2026-11-10T17:00:00.000Z", exclusions },
          },
          {
            outcome: "skipped",
            skipReason: "usage_limited",
            usageLimit: { until: "2026-11-10T17:00:00.000Z", exclusions },
          },
        ]);
        expect((yield* Ref.get(pickedRoutes)).length).toBe(2);

        // 2. Bound Auto thread (`continue` mode) when all Auto accounts are limited:
        // skips both occurrences with skipReason: "usage_limited" instead of dispatching onto claudeA.
        const { task: boundTask } = yield* service.upsert(
          yield* historyTask("Bound Auto", {
            schedule: { type: "interval", everyMs: 10 * 60_000 },
            threadId: boundThreadId,
            threadMode: "continue",
            modelSelection: {
              instanceId: claudeA,
              model: "claude-opus-5-5",
              quotaAwareAuto: true,
            },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const twoBoundSkips = yield* waitRuns(boundTask.id, 2);
        yield* TestClock.adjust("21 minutes");
        yield* Fiber.join(twoBoundSkips);
        expect(yield* Ref.get(boundSends)).toEqual([]);
        expect((yield* service.listRuns({ id: boundTask.id })).runs).toMatchObject([
          { outcome: "skipped", skipReason: "usage_limited" },
          { outcome: "skipped", skipReason: "usage_limited" },
        ]);

        // Disable prior tasks before testing the bound thread alone and Antigravity cooldowns.
        yield* service.setEnabled(
          { id: claudeTask.id, enabled: false },
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* service.setEnabled(
          { id: boundTask.id, enabled: false },
          ScheduledTaskService.CHANGED_IN_APP,
        );

        // 2b. claudeA has run out, and a silent compaction moved the thread to claudeB, which has
        // room but no model a new Auto route would pick. The task runs where the thread is instead
        // of waiting for claudeA, which the thread still presents (AB#20440).
        yield* Ref.set(providersRef, [
          makeClaude(claudeA),
          {
            ...makeClaude(claudeB),
            models: makeClaude(claudeB).models.map((model) => ({
              ...model,
              slug: "claude-sonnet-5-5",
              name: "Claude Sonnet 5.5",
            })),
          },
        ]);
        yield* Ref.set(compactionRoute, { instanceId: claudeB, model: "claude-sonnet-5-5" });
        const { task: compactedTask } = yield* service.upsert(
          yield* historyTask("Bound Auto after a silent compaction", {
            schedule: { type: "interval", everyMs: 10 * 60_000 },
            threadId: boundThreadId,
            threadMode: "continue",
            modelSelection: autoSelection,
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* TestClock.adjust("11 minutes");
        expect(yield* finishedRuns(service, compactedTask.id)).toMatchObject([
          { outcome: "succeeded", skipReason: null },
        ]);
        expect(yield* Ref.get(boundSends)).toHaveLength(1);
        yield* service.setEnabled(
          { id: compactedTask.id, enabled: false },
          ScheduledTaskService.CHANGED_IN_APP,
        );
        yield* Ref.set(compactionRoute, null);

        // 3. Antigravity model-pool cooldown across two consecutive scheduled Auto occurrences:
        // agA's third-party (Claude) pool rejects with stale/null reset while agB's third-party pool has room.
        const agRefusedAt = yield* DateTime.now;
        yield* Ref.set(providersRef, [makeAntigravity(agA), makeAntigravity(agB)]);
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: agA,
          refusedAt: agRefusedAt,
          resetAt: null,
          code: "RESOURCE_EXHAUSTED",
          modelScope: "third-party",
        });

        const { task: agTask } = yield* service.upsert(
          yield* historyTask("Antigravity Claude Pool Auto", {
            schedule: { type: "interval", everyMs: 10 * 60_000 },
            modelSelection: {
              instanceId: agA,
              model: "claude-opus-5-5",
              quotaAwareAuto: true,
            },
            routingConstraints: { excludeVendorFamily: "google" },
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );

        // Next two occurrences both pick agB's Claude pool, never agA's exhausted third-party pool.
        const twoAgStarts = yield* waitRuns(agTask.id, 2);
        yield* TestClock.adjust("21 minutes");
        yield* Fiber.join(twoAgStarts);
        const agPicks = (yield* Ref.get(pickedRoutes)).slice(2);
        expect(agPicks.map((s) => `${s.instanceId}:${s.model}`)).toEqual([
          `${agB}:claude-opus-5-5`,
          `${agB}:claude-opus-5-5`,
        ]);

        // When BOTH Antigravity accounts exhaust third-party AND gemini-default (unknown reset),
        // the next two occurrences skip cleanly with skipReason: "usage_limited".
        const agNowIso = DateTime.formatIso(yield* DateTime.now);
        yield* Ref.set(providersRef, [
          makeAntigravity(agA, { checkedAt: agNowIso, usageAllowed: false, windows: [] }),
          makeAntigravity(agB, { checkedAt: agNowIso, usageAllowed: false, windows: [] }),
        ]);
        const twoAgSkips = yield* waitRuns(agTask.id, 4);
        yield* TestClock.adjust("20 minutes");
        yield* Fiber.join(twoAgSkips);
        const agRuns = (yield* service.listRuns({ id: agTask.id })).runs;
        expect(agRuns.slice(0, 2)).toMatchObject([
          { outcome: "skipped", skipReason: "usage_limited", usageLimit: { until: null } },
          { outcome: "skipped", skipReason: "usage_limited", usageLimit: { until: null } },
        ]);

        yield* service.setEnabled(
          { id: agTask.id, enabled: false },
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const exhausted = makeAntigravity(agA, {
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          usageAllowed: false,
          windows: [],
        });
        const unverified = [makeCodex(redirected), makeCodex(mismatched), exhausted];
        yield* Ref.set(providersRef, [makeCodex(codex), ...unverified]);
        const { task: codexTask } = yield* service.upsert(
          yield* historyTask("Auto follows the scheduled default", {
            schedule: { type: "interval", everyMs: 10 * 60_000 },
            followsDefaultModel: true,
          }),
          ScheduledTaskService.CHANGED_IN_APP,
        );
        const scheduledStart = yield* waitRuns(codexTask.id, 1);
        yield* TestClock.adjust("11 minutes");
        yield* Fiber.join(scheduledStart);
        expect((yield* service.listRuns({ id: codexTask.id })).runs[0]).toMatchObject({
          outcome: "succeeded",
        });
        yield* service.runNow({ id: codexTask.id });
        expect((yield* Ref.get(pickedRoutes)).slice(-2).map((pick) => pick.instanceId)).toEqual([
          codex,
          codex,
        ]);

        yield* Ref.set(providersRef, unverified);
        const scheduledSkip = yield* waitRuns(codexTask.id, 3);
        yield* TestClock.adjust("10 minutes");
        yield* Fiber.join(scheduledSkip);
        const exclusionsAfterLoss = [
          {
            instanceId: redirected,
            model: "gpt-6.2-astra",
            reason: "funding_unverified",
            fundingSource: "snapshot",
          },
          {
            instanceId: mismatched,
            model: "gpt-6.2-astra",
            reason: "funding_unverified",
            fundingSource: "workspace",
          },
          {
            instanceId: agA,
            model: "gemini-4-neon",
            reason: "usage_limited",
            fundingSource: "model",
          },
        ];
        expect((yield* service.listRuns({ id: codexTask.id })).runs[0]).toMatchObject({
          outcome: "skipped",
          skipReason: "usage_limited",
          usageLimit: { exclusions: exclusionsAfterLoss },
        });

        const routing = yield* AutoQuotaRouting;
        const requestId = CommandId.make("ab12046-no-route");
        const decision = yield* routing
          .select({
            requestId,
            projectId,
            workClass: "scheduled",
            planOnly: undefined,
            accepts: () => true,
          })
          .pipe(Effect.flip);
        expect(decision).toMatchObject({
          _tag: "QuotaRouteUnavailable",
          exclusions: exclusionsAfterLoss,
        });
        const sql = yield* SqlClient.SqlClient;
        const [shadow] = yield* sql<{ exclusions_json: string; funding_evidence: string }>`
          SELECT exclusions_json, funding_evidence FROM auto_quota_shadow
          WHERE request_key = ${quotaEvidenceKey("request", requestId)}`;
        expect(shadow?.funding_evidence).toBe("unknown");
        expect(JSON.parse(shadow!.exclusions_json)).toEqual(exclusionsAfterLoss);
      }).pipe(Effect.provide(fullLayer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
