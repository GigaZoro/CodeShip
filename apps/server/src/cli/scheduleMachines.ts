import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import {
  scheduledTaskMachineOrderWitness,
  scheduledTaskSharedProjectKey,
  type ScheduledTask,
  type ScheduledTaskListResult,
} from "@t3tools/contracts/scheduledTask";
import { WS_METHODS } from "@t3tools/contracts/wsMethods";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { claimDependence, claimRoster, policyRoster } from "../scheduledTasks/claimQuorum.ts";
import * as RunningServer from "./runningServer.ts";

/** What each one-machine task's runs depend on, as the server at `here` counts its votes. */
export const machineDependence = (
  here: PeerLinkName,
  links: ReadonlyArray<PeerLinkName>,
  list: Pick<ScheduledTaskListResult, "projectMachineOrders" | "peerLinks" | "claimPolicies"> & {
    readonly tasks: ReadonlyArray<Pick<ScheduledTask, "id" | "title" | "enabled" | "shared">>;
  },
) => {
  const names = new Map([...links, here].map((link) => [link.environmentId, link.label]));
  const named = (environmentId: EnvironmentId) => ({
    environmentId,
    name: names.get(environmentId) ?? environmentId,
  });
  const orders = new Map(
    list.projectMachineOrders?.map((row) => [scheduledTaskSharedProjectKey(row.project), row]),
  );
  const policies = new Map(list.claimPolicies?.map((policy) => [policy.taskId, policy]));
  return {
    machine: named(here.environmentId),
    // Only these are claimed: a task of this machine, or of every machine, runs without a vote.
    tasks: list.tasks.flatMap((task) => {
      const { shared } = task;
      if (shared?.runOn !== "one") return [];
      const stored = orders.get(scheduledTaskSharedProjectKey(shared.project));
      const policy = policies.get(task.id);
      const roster =
        policy === undefined
          ? claimRoster({
              here: here.environmentId,
              linked: list.peerLinks?.links.map((link) => link.environmentId) ?? [],
              stored: {
                order: stored?.order ?? [],
                witness: scheduledTaskMachineOrderWitness(stored),
              },
              excluded: shared.excludedEnvironmentIds,
            })
          : { ...policyRoster(policy, shared.excludedEnvironmentIds), joinedOrder: null };
      const { cases, machines } = claimDependence(roster);
      return [
        {
          id: task.id,
          title: task.title,
          enabled: task.enabled,
          /** This machine is not in the stored order, so its next run there adds these voters. */
          joinsOrder: roster.joinedOrder !== null,
          witness: roster.witness === null ? null : named(roster.witness),
          excluded: shared.excludedEnvironmentIds.map(named),
          cases,
          machines: machines.map(({ environmentId, ...machine }) => ({
            ...named(environmentId),
            ...machine,
          })),
        },
      ];
    }),
  };
};

/** Reads only: the server's tasks, orders and link names, and nothing from the linked machines. */
export const request = Effect.fn("cli.scheduleMachines.request")(function* (origin: string) {
  const client = yield* RunningServer.serverClient(origin, [AuthOrchestrationReadScope]);
  const rpc = yield* RunningServer.rpcClient(client, origin);
  const [here, { links }, list] = yield* Effect.all(
    [
      client.metadata.descriptor(),
      rpc[WS_METHODS.peerLinksNames]({}),
      rpc[WS_METHODS.scheduledTasksSubscribe]({}).pipe(
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      ),
    ],
    { concurrency: "unbounded" },
  );
  return machineDependence(here, links, list);
});
