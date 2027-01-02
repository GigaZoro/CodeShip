import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import { printJson } from "./printJson.ts";
import { askServer, jsonFlag, reportThreadErrors } from "./thread.ts";

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

const machinesCommand = Command.make("machines", { ...projectLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription(
    "Show which machines each one-machine scheduled task depends on, from the votes that decide who runs it. Changes nothing.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { request } = yield* Effect.promise(() => import("./scheduleMachines.ts"));
      const { machine, tasks } = yield* askServer(flags, request, (error) =>
        error._tag === "EnvironmentAuthorizationError"
          ? error.message
          : "Could not read the scheduled tasks. Check that the server is running and up to date.",
      );
      if (flags.json) return yield* printJson({ machine, tasks });
      if (tasks.length === 0) {
        return yield* Console.log("No scheduled task here runs on one machine at a time.");
      }
      yield* Console.log(
        `Tasks that run on one machine at a time: ${tasks.length}. Votes are as ${machine.name} counts them.`,
      );
      yield* Console.log(
        "A case is one combination of the other machines being on or off. A machine decides a case when the task runs in it only while that machine is on.",
      );
      for (const task of tasks) {
        yield* Console.log(`\n${task.title}${task.enabled ? "" : "  [paused]"}`);
        if (task.joinsOrder) {
          yield* Console.log(
            `  ${machine.name} is not in the project's machine order. Its next run adds it and its linked machines.`,
          );
        }
        const width = Math.max(...task.machines.map(({ name }) => name.length));
        for (const { name, environmentId, runs, votes, required, decides } of task.machines) {
          const facts = [
            runs ? "runs it" : "only votes",
            environmentId === task.witness?.environmentId
              ? `${plural(votes, "vote")} as witness`
              : plural(votes, "vote"),
            ...(decides === null
              ? []
              : [`decides ${decides} of ${plural(task.cases ?? 0, "case")}`]),
            ...(required ? ["nothing runs without it"] : []),
          ];
          yield* Console.log(`  ${name.padEnd(width)}  ${facts.join(", ")}`);
        }
        if (task.excluded.length > 0) {
          yield* Console.log(
            `  Left out of this task: ${task.excluded.map(({ name }) => name).join(", ")}`,
          );
        }
      }
    }).pipe(reportThreadErrors),
  ),
);

export const scheduleCommand = Command.make("schedule").pipe(
  Command.withDescription("Inspect scheduled tasks on the running server."),
  Command.withSubcommands([machinesCommand]),
);
