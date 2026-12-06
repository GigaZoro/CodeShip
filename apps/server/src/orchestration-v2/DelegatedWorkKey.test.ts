import { assert, describe, it } from "@effect/vitest";
import { NodeId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";

import { runningTaskForScopeKey, tasksReplacedBy } from "./DelegatedWorkKey.ts";

type Task = Pick<
  OrchestrationV2Subagent,
  "id" | "origin" | "scopeKey" | "status" | "replacedByTaskId"
>;

const task = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
  id: NodeId.make(id),
  origin: "app_owned",
  scopeKey: "work",
  status,
  ...extra,
});

describe("DelegatedWorkKey", () => {
  it("hands back only the app-owned task still doing the key's work", () => {
    const tasks = [
      task("done", "completed"),
      task("native", "running", { origin: "provider_native" }),
      task("other", "running", { scopeKey: "other" }),
      task("current", "waiting"),
    ];
    assert.equal(runningTaskForScopeKey(tasks, "work")?.id, "current");
    assert.isUndefined(runningTaskForScopeKey(tasks.slice(0, 3), "work"));
  });

  it("replaces the key's stopped tasks that nothing replaced yet", () => {
    const tasks = [
      task("failed", "failed"),
      task("cancelled", "cancelled"),
      task("earlier", "completed", { replacedByTaskId: NodeId.make("failed") }),
      task("other", "failed", { scopeKey: "other" }),
      task("unkeyed", "failed", { scopeKey: undefined }),
      task("new", "pending"),
    ];
    assert.deepEqual(
      tasksReplacedBy(tasks, "work", NodeId.make("new")).map((entry) => entry.id),
      ["failed", "cancelled"],
    );
  });

  // Delegations, stops and resumes (another agent's or a usage-limit reset's) in any order never
  // leave two live tasks for one key, and no resume revives a task a newer one replaced.
  it("keeps at most one live task per key across random delegations, stops and resumes", () => {
    let seed = 0x7952;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <A>(items: ReadonlyArray<A>) => items[Math.floor(random() * items.length)]!;
    const keys = ["a", "b", "c"];
    let resumesRefused = 0;
    for (let sequence = 0; sequence < 200; sequence++) {
      let tasks: Array<Task> = [];
      for (let step = 0; step < 40; step++) {
        const action = pick(["delegate", "stop", "resume"] as const);
        if (action === "delegate") {
          const key = pick(keys);
          if (runningTaskForScopeKey(tasks, key) !== undefined) continue;
          const id = NodeId.make(`task:${sequence}:${step}`);
          const replaced = new Set(tasksReplacedBy(tasks, key, id).map((entry) => entry.id));
          tasks = [
            ...tasks.map((entry) =>
              replaced.has(entry.id) ? { ...entry, replacedByTaskId: id } : entry,
            ),
            task(id, "running", { scopeKey: key }),
          ];
          continue;
        }
        const target = tasks.length === 0 ? undefined : pick(tasks);
        if (target === undefined) continue;
        if (action === "stop") {
          tasks = tasks.map((entry) =>
            entry.id === target.id ? { ...entry, status: pick(["failed", "completed"]) } : entry,
          );
          continue;
        }
        if (target.status === "running") continue;
        if (target.replacedByTaskId !== undefined) {
          resumesRefused++;
          continue;
        }
        tasks = tasks.map((entry) =>
          entry.id === target.id ? { ...entry, status: "running" } : entry,
        );
      }
      for (const key of keys) {
        const live = tasks.filter(
          (entry) => entry.scopeKey === key && runningTaskForScopeKey([entry], key) !== undefined,
        );
        assert.isAtMost(live.length, 1, `sequence ${sequence}, key ${key}`);
        assert.isTrue(live.every((entry) => entry.replacedByTaskId === undefined));
      }
    }
    assert.isAbove(resumesRefused, 0);
  });
});
