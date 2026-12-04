import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { layerSharedTaskDependencies } from "./sharedTaskTestLayers.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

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

const taskInput = (id: string, enabled: boolean) =>
  decodeUpsertInput({
    id,
    title: id,
    prompt: "Back up the research notes.",
    enabled,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: "project-fleet-pause",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });

const run = <A, E>(effect: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService>) =>
  effect.pipe(
    Effect.provide(
      ScheduledTaskService.layer.pipe(
        Layer.provide(layerDependencies),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  );

it.effect("a held fleet pause turns off every task, a repeat leaves a task switched on since", () =>
  run(
    Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* taskInput("scheduled-task:a", true),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* service.upsert(
        yield* taskInput("scheduled-task:b", true),
        ScheduledTaskService.CHANGED_IN_APP,
      );

      const held = yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
      expect(held.enabledTasks).toBe(0);

      yield* service.setEnabled(
        { id: "scheduled-task:a" as never, enabled: true },
        ScheduledTaskService.CHANGED_IN_APP,
      );
      const repeated = yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
      expect(repeated.enabledTasks).toBe(1);
    }),
  ),
);

it.effect("releasing a fleet pause turns back on only the tasks it turned off", () =>
  run(
    Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(
        yield* taskInput("scheduled-task:a", true),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* service.upsert(
        yield* taskInput("scheduled-task:off", false),
        ScheduledTaskService.CHANGED_IN_APP,
      );
      yield* service.holdFleetPause({ pauseId: "pause-1", held: true });
      expect(yield* service.heldFleetPauses).toEqual(["pause-1"]);

      const released = yield* service.holdFleetPause({ pauseId: "pause-1", held: false });
      const enabled = (yield* service.list()).tasks
        .filter((task) => task.enabled)
        .map((task) => task.id);
      expect({
        count: released.enabledTasks,
        enabled,
        held: yield* service.heldFleetPauses,
      }).toEqual({ count: 1, enabled: ["scheduled-task:a"], held: [] });
    }),
  ),
);
