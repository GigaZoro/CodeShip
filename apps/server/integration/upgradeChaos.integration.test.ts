// @effect-diagnostics nodeBuiltinImport:off - Drives real server processes from outside.
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { type AgentEvent, makeChaosEnvironment, type WireCapture } from "./upgradeChaos/harness.ts";
import {
  ADDED_TOOL_NAMES,
  DELEGATE_DIRECTIVE,
  HOLD_DIRECTIVE,
  INTERRUPT_DIRECTIVE,
  REWORDED_SUFFIX,
} from "./upgradeChaos/protocol.ts";

// Each scenario runs real servers once and its cases read the record it leaves; plain cases fail
// on a broken scenario, so an expected failure (`it.fails`) never passes on a broken harness.
// Disk full while staging lives in the desktop update tests (AB#8103); SQLITE_BUSY and a
// scheduler tick during the swap are not covered yet.

interface ScenarioRecord {
  readonly events: ReadonlyArray<AgentEvent>;
  readonly wire: ReadonlyArray<WireCapture>;
}

interface ListedTool {
  readonly name: string;
  readonly description?: string;
}

const once = <A>(run: () => Promise<A>) => {
  let result: Promise<A> | undefined;
  return () => (result ??= run());
};

/** Keeps a wait's timeout, with its log tail, for the case that asserts on it. */
const orError = <A>(wait: Promise<A>) => wait.catch((cause: Error) => cause);

const promptRequest = (event: AgentEvent) =>
  /<user_request>\s*([\s\S]*?)\s*<\/user_request>/.exec(event.text ?? "")?.[1] ?? "";
const instructionsPrefix = (event: AgentEvent) => (event.text ?? "").split("<user_request>")[0]!;
const capturesOf = (record: ScenarioRecord, sessionId: string, kind: WireCapture["kind"]) =>
  record.wire.filter((capture) => capture.sessionId === sessionId && capture.kind === kind);
/** The tool lists a session's agents got. An agent that got none recorded why, which fails here. */
const toolListsOf = (record: ScenarioRecord, { sessionId }: AgentEvent) => {
  const failures = record.events.filter(
    (e) => e.event === "mcp-failed" && e.sessionId === sessionId,
  );
  expect(failures).toEqual([]);
  return capturesOf(record, sessionId!, "tools/list").map((c) => c.bytes);
};
const indexOfEvent = (events: ReadonlyArray<AgentEvent>, target: AgentEvent) =>
  events.findIndex(
    (e) =>
      e.event === target.event &&
      e.sessionId === target.sessionId &&
      e.agentId === target.agentId &&
      e.text === target.text,
  );

/** A tools/list capture with what the "next" release changes taken out again. */
const withoutReleaseChange = (bytes: string) => {
  const { tools } = JSON.parse(bytes) as { tools: ReadonlyArray<ListedTool> };
  return JSON.stringify(
    tools
      .filter((tool) => !(ADDED_TOOL_NAMES as ReadonlyArray<string>).includes(tool.name))
      .map((tool) =>
        tool.description?.endsWith(REWORDED_SUFFIX)
          ? { ...tool, description: tool.description.slice(0, -REWORDED_SUFFIX.length) }
          : tool,
      ),
  );
};

/** A held turn swapped from "previous" to "next" by a desktop update, then one rolled back. */
const swapAndRollback = once(async () => {
  await using chaos = await makeChaosEnvironment();
  const previous = await chaos.startServer("previous");
  await chaos.startThread(`swap ${HOLD_DIRECTIVE}`);
  const swapHeld = await chaos.waitForEvent("the swap turn to hold", (e) => e.event === "holding");
  await previous.stop("update");
  const next = await chaos.startServer("next");
  const swapResumed = await chaos.waitForEvent(
    "the swapped turn to finish on next",
    (e) =>
      e.event === "done" && e.sessionId === swapHeld.sessionId && e.agentId !== swapHeld.agentId,
  );
  await chaos.startThread(`rollback ${HOLD_DIRECTIVE}`);
  const rollbackHeld = await chaos.waitForEvent(
    "the rollback turn to hold",
    (e) => e.event === "holding" && e.sessionId !== swapHeld.sessionId,
  );
  await next.stop("update");
  await chaos.startServer("previous");
  const rollbackResumed = await chaos.waitForEvent(
    "the rolled-back turn to finish on previous",
    (e) =>
      e.event === "done" &&
      e.sessionId === rollbackHeld.sessionId &&
      e.agentId !== rollbackHeld.agentId,
  );
  return {
    events: chaos.events(),
    wire: chaos.wire(),
    swapHeld,
    swapResumed,
    rollbackHeld,
    rollbackResumed,
  };
});

/** A crash (SIGKILL) while the parent waits in `delegate_task` on a child holding its turn. */
const crashDuringDelegate = once(async () => {
  await using chaos = await makeChaosEnvironment();
  const server = await chaos.startServer("previous");
  await chaos.startThread(`parent ${DELEGATE_DIRECTIVE}`);
  const call = await chaos.waitForEvent(
    "the parent's delegate_task",
    (e) => e.event === "tool-call",
  );
  const childHeld = await chaos.waitForEvent("the child to hold", (e) => e.event === "holding");
  const before = new Set(chaos.events().map((e) => e.agentId));
  await server.stop("crash");
  await chaos.startServer("previous");
  const parentResumed = await chaos.waitForEvent(
    "the parent to resume",
    (e) => e.event === "prompt" && e.sessionId === call.sessionId && !before.has(e.agentId),
  );
  const childDone = await chaos.waitForEvent(
    "the child to finish after the restart",
    (e) => e.event === "done" && e.sessionId === childHeld.sessionId && !before.has(e.agentId),
  );
  // `events()` re-reads the log, so events are found by position, not identity. The wake must
  // follow both the child's finish and the parent's own resume prompt, whichever came last.
  const settled = chaos.events();
  const after = Math.max(indexOfEvent(settled, childDone), indexOfEvent(settled, parentResumed));
  const parentWoken = await orError(
    chaos.waitForEvent(
      "the parent to wake with its child's result",
      (e, index) => e.event === "prompt" && e.sessionId === call.sessionId && index > after,
    ),
  );
  return {
    events: chaos.events(),
    wire: chaos.wire(),
    worktreesDir: chaos.worktreesDir,
    call,
    childHeld,
    parentResumed,
    parentWoken,
  };
});

/** The child's agent is SIGKILLed while the parent waits on it in `delegate_task`; the server lives. */
const childAgentKilled = once(async () => {
  await using chaos = await makeChaosEnvironment();
  await chaos.startServer("previous");
  await chaos.startThread(`parent ${DELEGATE_DIRECTIVE}`);
  const call = await chaos.waitForEvent(
    "the parent's delegate_task",
    (e) => e.event === "tool-call",
  );
  const childHeld = await chaos.waitForEvent("the child to hold", (e) => e.event === "holding");
  chaos.killAgent(childHeld.agentId);
  const parentWoken = await orError(
    chaos.waitForEvent(
      "the parent to learn its child died",
      (e) =>
        (e.event === "tool-result" || e.event === "tool-failed" || e.event === "prompt") &&
        e.sessionId === call.sessionId &&
        e.agentId === call.agentId,
    ),
  );
  return { parentWoken };
});

/**
 * One agent interrupts another thread's held turn through `t3_thread_interrupt`, and the server
 * crashes right after the call returns. A third held turn shows when the restart has resumed.
 */
const crashAfterInterrupt = once(async () => {
  await using chaos = await makeChaosEnvironment();
  const server = await chaos.startServer("previous");
  const { threadId: victimId, runId } = await chaos.startThread(`victim ${HOLD_DIRECTIVE}`);
  const victim = await chaos.waitForEvent("the victim to hold", (e) => e.event === "holding");
  await chaos.startThread(`sentinel ${HOLD_DIRECTIVE}`);
  const sentinel = await chaos.waitForEvent(
    "the sentinel to hold",
    (e) => e.event === "holding" && e.sessionId !== victim.sessionId,
  );
  await chaos.startThread(`interrupter ${INTERRUPT_DIRECTIVE} ${victimId}`);
  const interrupted = await chaos.waitForEvent(
    "the interrupt to return",
    (e) => e.event === "tool-result" || e.event === "tool-failed",
  );
  const before = new Set(chaos.events().map((e) => e.agentId));
  await server.stop("crash");
  await chaos.startServer("previous");
  await chaos.waitForEvent(
    "the sentinel to resume and finish",
    (e) => e.event === "done" && e.sessionId === sentinel.sessionId && !before.has(e.agentId),
  );
  await chaos.waitForRestartDecision(runId);
  // The server, not the timing of the agents' logs, says whether the victim has a turn again.
  const victimThread = await chaos.showThread(victimId);
  return { events: chaos.events(), victim, victimThread, interrupted, before };
});

describe("upgrade under load", () => {
  describe("a desktop update swaps the server mid-turn", () => {
    it("resumes the held turn on the next release and again after a rollback", async () => {
      const run = await swapAndRollback();
      for (const [held, resumed] of [
        [run.swapHeld, run.swapResumed],
        [run.rollbackHeld, run.rollbackResumed],
      ] as const) {
        const prompt = run.events.find(
          (e) =>
            e.event === "prompt" && e.sessionId === held.sessionId && e.agentId === resumed.agentId,
        );
        // A resume that re-sent the original request would hold the turn again.
        expect(prompt).toBeDefined();
        expect(promptRequest(prompt!)).not.toContain(HOLD_DIRECTIVE);
        expect(resumed.stopReason).toBe("end_turn");
      }
    });

    it("keeps each session's instructions prefix and session metadata", async () => {
      const run = await swapAndRollback();
      for (const held of [run.swapHeld, run.rollbackHeld]) {
        const prefixes = run.events
          .filter((e) => e.event === "prompt" && e.sessionId === held.sessionId)
          .map(instructionsPrefix)
          .filter((prefix) => prefix.length > 0);
        expect(new Set(prefixes).size).toBe(1);
        const metas = capturesOf(run, held.sessionId!, "session/_meta").map((c) => c.bytes);
        expect(new Set(metas).size).toBe(1);
      }
    });

    it("gives new threads the updated tools", async () => {
      const run = await swapAndRollback();
      const [before] = toolListsOf(run, run.swapHeld);
      const [after] = toolListsOf(run, run.rollbackHeld);
      expect(after).not.toBe(before);
      expect(withoutReleaseChange(after!)).toBe(withoutReleaseChange(before!));
    });

    it("gives the agent a byte-identical tools/list across the swap and the rollback", async () => {
      const run = await swapAndRollback();
      for (const held of [run.swapHeld, run.rollbackHeld]) {
        const lists = toolListsOf(run, held);
        expect(lists.length).toBeGreaterThan(1);
        expect(JSON.parse(lists[0]!).tools.length).toBeGreaterThan(0);
        expect(new Set(lists).size).toBe(1);
      }
    });
  });

  describe("a crash while the parent waits in delegate_task", () => {
    it("resumes the parent with its running child instead of delegating again", async () => {
      const run = await crashDuringDelegate();
      expect(promptRequest(run.parentResumed)).toContain(`child ${HOLD_DIRECTIVE}`);
      expect(run.events.filter((e) => e.event === "tool-call")).toHaveLength(1);
      expect(
        run.events.filter((e) => e.event === "prompt" && e.sessionId === run.childHeld.sessionId)
          .length,
      ).toBeGreaterThan(1);
    });

    it("resumes the child in its own worktree", async () => {
      const run = await crashDuringDelegate();
      const opened = run.events.filter(
        (e) =>
          (e.event === "session/new" || e.event === "session/load") &&
          e.sessionId === run.childHeld.sessionId,
      );
      expect(opened.map((e) => e.event)).toEqual(["session/new", "session/load"]);
      const inWorktrees = NodePath.relative(run.worktreesDir, opened[0]!.cwd!);
      expect(
        inWorktrees === "" || inWorktrees.startsWith("..") || NodePath.isAbsolute(inWorktrees),
      ).toBe(false);
      expect(opened[1]!.cwd).toBe(opened[0]!.cwd);
    });

    it("wakes the parent with the child's result once the resumed child finishes", async () => {
      const run = await crashDuringDelegate();
      if (run.parentWoken instanceof Error) throw run.parentWoken;
    });
  });

  describe("a crash right after an interrupt", () => {
    it("does not resume the interrupted turn", async () => {
      const run = await crashAfterInterrupt();
      // The tool answers once the stop is stored; the crash can beat the cancel to the agent, so
      // the agent's own log says nothing here.
      expect(run.interrupted.event).toBe("tool-result");
      expect(["running", "queued", "starting"]).not.toContain(run.victimThread.status);
      expect(
        run.events.filter(
          (e) =>
            e.event === "prompt" &&
            e.sessionId === run.victim.sessionId &&
            !run.before.has(e.agentId),
        ),
      ).toEqual([]);
    });
  });

  describe("the child's agent dies while the parent waits in delegate_task", () => {
    it("wakes the parent", async () => {
      const run = await childAgentKilled();
      if (run.parentWoken instanceof Error) throw run.parentWoken;
    });
  });
});
