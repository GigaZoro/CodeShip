// Grades a workflow file the way the server would use it: loaded by the real loader, registered
// in the real engine on a throwaway database, and driven with a stand-in for agents.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { runMigrations } from "../../apps/server/src/persistence/Migrations.ts";
import type { WorkflowDefinition } from "../../apps/server/src/workflows/workflow.ts";
import {
  type AgentResult,
  WorkflowAgents,
} from "../../apps/server/src/workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../apps/server/src/workflows/WorkflowEngine.ts";
import { loadDefinitions } from "../../apps/server/src/workflows/WorkflowRuntime.ts";
import * as Workflows from "../../apps/server/src/workflows/Workflows.ts";
import type { WorkflowRun } from "../../apps/server/src/workflows/WorkflowStore.ts";

export type AgentTurnInput = Parameters<WorkflowAgents["Service"]["start"]>[0];

/** How long an answer that hangs may hold the grading. */
export interface Limits {
  /** For the file to load, in milliseconds. Without it, as long as the server gives one. */
  readonly loadMs?: number;
  /** For a run to reach a state or ask its question. */
  readonly wait: Duration.Duration;
}

const EVAL_LIMITS: Limits = { wait: Duration.seconds(10) };

/**
 * For a caller with a deadline of its own, such as a test: on a slow machine a limit here fails a
 * correct answer. The load limit feeds `setTimeout`, which takes no more than this.
 */
export const NO_LIMITS: Limits = { loadMs: 2 ** 31 - 1, wait: Duration.infinity };

/**
 * One server holding the file's workflows. Each `server` call is one lifetime of it: the file
 * loaded afresh and a new engine on the same database, as after a restart.
 */
export interface World {
  readonly definitions: ReadonlyArray<WorkflowDefinition>;
  /** Every agent turn the workflows asked for, in order. */
  readonly turns: ReadonlyArray<AgentTurnInput>;
  readonly server: <A>(
    use: (workflows: Workflows.Workflows["Service"]) => Effect.Effect<A, Workflows.WorkflowError>,
  ) => Effect.Effect<A, Workflows.WorkflowError>;
  /** The run once it is in one of these states, or nothing once {@link Limits.wait} is over. */
  readonly reaches: (
    workflows: Workflows.Workflows["Service"],
    runId: string,
    ...statuses: ReadonlyArray<WorkflowRun["status"]>
  ) => Effect.Effect<Option.Option<WorkflowRun>>;
  /** The name of the question the run asks a person, or nothing once {@link Limits.wait} is over. */
  readonly asks: (
    workflows: Workflows.Workflows["Service"],
    runId: string,
  ) => Effect.Effect<Option.Option<string>>;
}

export interface Case {
  readonly id: string;
  readonly source: string;
  /** What the model is asked to write. */
  readonly task: string;
  /** What a fake agent answers. Each scenario of the case sets its own. */
  readonly scenarios: ReadonlyArray<{
    readonly name: string;
    readonly agent: (turn: AgentTurnInput) => Partial<AgentResult>;
    /** The problems found. None is a pass. */
    readonly check: (world: World) => Effect.Effect<ReadonlyArray<string>, Workflows.WorkflowError>;
  }>;
}

// Across every grade in the process: a load under an address used before would get that module.
let lifetimes = 0;

const world = Effect.fn("gradeWorkflow.world")(function* (
  file: string,
  definitions: ReadonlyArray<WorkflowDefinition>,
  agent: (turn: AgentTurnInput) => Partial<AgentResult>,
  limits: Limits,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-eval-" });
  const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
  yield* runMigrations().pipe(
    Effect.provide(database),
    // It lists every migration it runs, for each scenario graded.
    Effect.provideService(References.MinimumLogLevel, "Warn"),
  );
  const turns: Array<AgentTurnInput> = [];
  const asked = new Map<string, AgentTurnInput>();
  const agents = WorkflowAgents.of({
    start: Effect.fn("gradeWorkflow.agents.start")(function* (input) {
      if (!asked.has(input.key)) {
        asked.set(input.key, input);
        turns.push(input);
      }
      return yield* Effect.succeed({
        threadId: input.thread ?? `thread-${input.key}`,
        turnId: input.key,
      });
    }),
    result: Effect.fn("gradeWorkflow.agents.result")(function* (turn) {
      return yield* Effect.succeed({
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...agent(asked.get(turn.turnId)!),
      });
    }),
    // Every turn here has already completed, so there is nothing to stop.
    interrupt: Effect.fn("gradeWorkflow.agents.interrupt")(function* () {
      return yield* Effect.succeed("ended" as const);
    }),
  });
  const engine = (loaded: ReadonlyArray<WorkflowDefinition>) =>
    WorkflowEngine.layer(loaded).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agents)),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
      Layer.orDie,
    );
  return {
    definitions,
    turns,
    server: (use) =>
      loadDefinitions(file, ++lifetimes, limits.loadMs).pipe(
        Effect.orDie,
        Effect.provideService(Path.Path, path),
        Effect.flatMap((loaded) =>
          Effect.scoped(Effect.provide(Effect.flatMap(Workflows.Workflows, use), engine(loaded))),
        ),
      ),
    reaches: (workflows, runId, ...statuses) =>
      workflows
        .waitFor(runId, (run) => statuses.includes(run.status))
        .pipe(Effect.timeoutOption(limits.wait)),
    asks: (workflows, runId) =>
      workflows.watch.pipe(
        // A question comes in the first list, or in the update where it is asked.
        Stream.filterMap((update) => {
          const question = update.questions.find((asked) => asked.runId === runId);
          return question === undefined ? Result.failVoid : Result.succeed(question.name);
        }),
        Stream.runHead,
        Effect.timeoutOption(limits.wait),
        Effect.map(Option.flatten),
      ),
  } satisfies World;
});

const problemsWith = Effect.fn("gradeWorkflow.problemsWith")(function* (
  file: string,
  entry: Case,
  limits: Limits,
) {
  const loaded = yield* Effect.result(loadDefinitions(file, 0, limits.loadMs));
  if (loaded._tag === "Failure") {
    return [`The file does not load: ${String(loaded.failure.cause)}`];
  }
  const problems: Array<string> = [];
  for (const scenario of entry.scenarios) {
    const found = yield* world(file, loaded.success, scenario.agent, limits).pipe(
      Effect.flatMap(scenario.check),
      Effect.scoped,
      Effect.catch((error) => Effect.succeed([error.message])),
      Effect.catchDefect((defect) => Effect.succeed([`It crashed: ${String(defect)}`])),
    );
    problems.push(...found.map((problem) => `${scenario.name}: ${problem}`));
  }
  return problems;
});

/** The problems with the workflow file at `file` as an answer to `entry`. None is a pass. */
export const grade = (
  file: string,
  entry: Case,
  limits = EVAL_LIMITS,
): Promise<ReadonlyArray<string>> =>
  Effect.runPromise(Effect.provide(problemsWith(file, entry, limits), NodeServices.layer));
