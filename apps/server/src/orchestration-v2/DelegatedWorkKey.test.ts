import { assert, describe, it } from "@effect/vitest";
import { NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import {
  delegatedItemKey,
  runningTaskForScopeKey,
  supersedingTaskId,
  tasksReplacedBy,
} from "./DelegatedWorkKey.ts";

type Task = Pick<
  OrchestrationV2Subagent,
  "id" | "origin" | "scopeKey" | "status" | "replacedByTaskId" | "startedAt" | "childThreadId"
>;

const t0 = DateTime.makeUnsafe("2026-12-06T00:00:00.000Z");

const task = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
  id: NodeId.make(id),
  origin: "app_owned",
  scopeKey: "work",
  status,
  startedAt: t0,
  childThreadId: ThreadId.make(`thread:${id}`),
  ...extra,
});

describe("DelegatedWorkKey", () => {
  it("identifies the delegated item without guessing between references in a brief", () => {
    const parent = { workKey: "AB#11" };
    const task = "Review AB#12 with its parent AB#13";
    assert.equal(delegatedItemKey({ task, workKey: "AB#12", title: "AB#13" }, parent), "AB#12");
    assert.equal(delegatedItemKey({ task, title: "Review AB#12" }, parent), "AB#12");
    assert.equal(delegatedItemKey({ task, scopeKey: "AB#12-review-r2" }, parent), "AB#12");
    assert.equal(delegatedItemKey({ task: "Check the fix" }, parent), "AB#11");
    assert.equal(delegatedItemKey({ task: "Review AB#12." }, parent), "AB#12");
    assert.isUndefined(delegatedItemKey({ task }, {}));
    assert.isUndefined(delegatedItemKey({ task, title: "Review AB#12 and AB#13" }, parent));
    assert.isUndefined(delegatedItemKey({ task, title: "AB#12..." }, {}));
  });

  it("takes the item from a unique review heading with related issues in the brief", () => {
    const heading = "Independent read-only closed rebase review AB#23315 round 2, cause rebase.";
    const task =
      "Act as the review sub-agent for this task.\n\n" +
      heading +
      " Also check AB#23328 and AB#23245.";
    assert.equal(delegatedItemKey({ task }, {}), "AB#23315");
    assert.isUndefined(delegatedItemKey({ task: task + "\nReview AB#23245 round 1" }, {}));
  });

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

  it("derives supersession from same-key history when replacedByTaskId is absent", () => {
    const t1 = DateTime.add(t0, { minutes: 1 });
    const earlier = task("earlier", "failed", { startedAt: t0 });
    const newerStopped = task("newer-stopped", "completed", { startedAt: t1 });
    const sameTimeActive = task("same-time-active", "running", { startedAt: t0 });
    const otherKey = task("other-key", "completed", { scopeKey: "other", startedAt: t1 });
    const native = task("native", "completed", { origin: "provider_native", startedAt: t1 });

    assert.equal(supersedingTaskId([earlier, newerStopped], earlier), "newer-stopped");
    assert.isUndefined(supersedingTaskId([earlier, newerStopped], newerStopped));
    assert.equal(supersedingTaskId([earlier, sameTimeActive], earlier), "same-time-active");
    assert.isUndefined(supersedingTaskId([earlier, sameTimeActive], sameTimeActive));
    assert.isUndefined(supersedingTaskId([earlier, otherKey, native], earlier));
    assert.equal(
      supersedingTaskId([], task("marked", "failed", { replacedByTaskId: NodeId.make("next") })),
      "next",
    );
  });

  it("orders active tasks strictly above stopped tasks and ignores pre-upgrade follow-ups", () => {
    const t1 = DateTime.add(t0, { minutes: 1 });
    const t2 = DateTime.add(t0, { minutes: 2 });

    // An active earlier task supersedes a newer stopped task, never the reverse.
    const activeEarlier = task("active-earlier", "running", { startedAt: t0 });
    const stoppedNewer = task("stopped-newer", "failed", { startedAt: t1 });
    assert.equal(
      runningTaskForScopeKey([activeEarlier, stoppedNewer], "work")?.id,
      "active-earlier",
    );
    assert.equal(supersedingTaskId([activeEarlier, stoppedNewer], stoppedNewer), "active-earlier");
    assert.isUndefined(supersedingTaskId([activeEarlier, stoppedNewer], activeEarlier));

    // A pre-upgrade follow-up sharing childA's childThreadId is not a keyed epoch.
    const childA = ThreadId.make("thread:child-a");
    const taskA = task("task-a", "completed", { startedAt: t0, childThreadId: childA });
    const taskB = task("task-b", "failed", { startedAt: t1 });
    const preUpgradeFollowup = task("task-f", "running", { startedAt: t2, childThreadId: childA });
    const all = [taskA, taskB, preUpgradeFollowup];
    assert.isUndefined(runningTaskForScopeKey(all, "work"));
    assert.isUndefined(supersedingTaskId(all, taskB));
    assert.isUndefined(supersedingTaskId(all, preUpgradeFollowup));
    assert.equal(supersedingTaskId(all, taskA), "task-b");
    assert.deepEqual(
      tasksReplacedBy(
        [taskA, taskB, task("task-f-done", "completed", { startedAt: t2, childThreadId: childA })],
        "work",
        NodeId.make("task-c"),
      ).map((entry) => entry.id),
      ["task-a", "task-b"],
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
