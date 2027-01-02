import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { assertTargetWithinLimits, readableThread, readThread } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const linksHint =
  "Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";

const readBare = (
  existing: ReadonlyArray<OrchestrationV2ThreadShell | ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) => {
  const shells = existing.map((shell) =>
    typeof shell === "string" ? liveThreadShell(shell) : shell,
  );
  return readThread(threadId).pipe(
    Effect.flip,
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
      }),
    ),
  );
};

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`mcp:${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("tells a caller with linked environments that the thread may be on one of them", () =>
  Effect.gen(function* () {
    const error = yield* readBare([], { ...client, linkedEnvironments: true });

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain("t3_environment_links");
    expect(error.message).toContain("environmentId");

    const linksOff = yield* readBare([], { ...client, linkedEnvironments: false });
    expect(linksOff.message).toBe("The thread was not found.");
    const peerLink = yield* readBare([], {
      ...client,
      linkedEnvironments: true,
      client: { ...claudeCode, linked: true },
    });
    expect(peerLink.message).toBe("The thread was not found.");

    // A thread a fenced link started may not use this environment's links.
    const fencedThread = ThreadId.make("thread:started-by-fenced-link");
    const fenced = yield* readBare(
      [
        {
          ...liveThreadShell(fencedThread),
          linkOrigin: { sessionId: "peer-session", label: "Laptop", access: "auto" },
        },
      ],
      {
        ...client,
        linkedEnvironments: true,
        client: undefined,
        thread: {
          threadId: fencedThread,
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      },
    );
    expect(fenced.message).toBe("The thread was not found.");
  }),
);

it.effect("points an unencoded delegated-task id at the encoded thread it belongs to", () =>
  Effect.gen(function* () {
    const commandId = `command:mcp:${bareId}:delegate-task:0e7d2c41-6b9a-4f3e-8d15-a2c4b6e8f019`;
    const encoded = ThreadId.make(`thread:delegated-task:${encodeURIComponent(commandId)}`);
    const error = yield* readBare(
      [encoded],
      client,
      ThreadId.make(`thread:delegated-task:${commandId}`),
    );

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain(`\`${encoded}\``);
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

it.effect("refuses a credential without orchestration and a deleted thread", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("mcp:read-target");
    const read = (
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
      deleted: boolean,
    ) =>
      readableThread(threadId).pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...client,
          capabilities: new Set(capabilities),
        }),
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(
                id === threadId
                  ? {
                      ...liveThreadShell(id),
                      ...(deleted ? { deletedAt: liveThreadShell(id).createdAt } : {}),
                    }
                  : null,
              ),
          }),
        ),
      );

    expect((yield* read(["preview"], false)).code).toBe("capability_denied");
    expect((yield* read(["orchestration"], true)).code).toBe("thread_not_found");
  }),
);

it.effect(
  "classifies threadAbsence from deletion-aware findThread, logs lookup failures/defects, and preserves interrupts",
  () =>
    Effect.gen(function* () {
      const targetId = ThreadId.make("mcp:absence-target");
      const liveShell = liveThreadShell(targetId);
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const captureLogger = Logger.make(({ logLevel, message }) => {
        logs.push({ level: logLevel, message });
      });
      const runWith = (
        findThread?: ThreadManagement.ThreadManagementService["Service"]["findThread"],
      ) =>
        Effect.sync(() => {
          logs.length = 0;
        }).pipe(
          Effect.andThen(
            readableThread(targetId).pipe(
              Effect.flip,
              Effect.provideService(McpInvocationContext.McpInvocationContext, client),
              Effect.provide(
                Layer.merge(
                  Layer.mock(ThreadManagement.ThreadManagementService)({
                    getThreadShell: () => Effect.succeed(null),
                    ...(findThread === undefined ? {} : { findThread }),
                  }),
                  Logger.layer([captureLogger], { mergeWithExisting: false }),
                ),
              ),
            ),
          ),
        );

      const neverCreated = yield* runWith(() => Effect.succeed(null));
      expect(neverCreated.code).toBe("thread_not_found");
      expect(neverCreated.threadAbsence).toBe("never_created");
      expect(logs).toHaveLength(0);

      const deleted = yield* runWith(() =>
        Effect.succeed({ ...liveShell, deletedAt: liveShell.createdAt } as never),
      );
      expect(deleted.code).toBe("thread_not_found");
      expect(deleted.threadAbsence).toBe("deleted");
      expect(logs).toHaveLength(0);

      const liveRace = yield* runWith(() =>
        Effect.succeed({ ...liveShell, deletedAt: null } as never),
      );
      expect(liveRace.code).toBe("thread_not_found");
      expect(liveRace.threadAbsence).toBeUndefined();
      expect(logs).toHaveLength(0);

      const longReason = "x".repeat(400);
      const failedLookup = yield* runWith(() =>
        Effect.fail(
          new Orchestrator.OrchestratorProjectionError({
            threadId: targetId,
            cause: new Error(longReason),
          }),
        ),
      );
      expect(failedLookup.code).toBe("thread_not_found");
      expect(failedLookup.threadAbsence).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]!.level).toBe("Error");
      expect(logs[0]!.message).toEqual([
        "mcp.thread-absence.lookup-failed",
        expect.objectContaining({
          threadId: targetId,
          tag: "OrchestratorProjectionError",
        }),
      ]);
      const loggedFailure = (logs[0]!.message as ReadonlyArray<unknown>)[1] as {
        readonly message: string;
      };
      expect(loggedFailure.message.length).toBeLessThanOrEqual(300);

      const defectLookup = yield* runWith(() => Effect.die(new Error("unexpected sqlite defect")));
      expect(defectLookup.code).toBe("thread_not_found");
      expect(defectLookup.threadAbsence).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]!.level).toBe("Error");
      expect(logs[0]!.message).toEqual([
        "mcp.thread-absence.lookup-defect",
        { threadId: targetId, message: "unexpected sqlite defect" },
      ]);

      const unimplementedLookup = yield* runWith(undefined);
      expect(unimplementedLookup.code).toBe("thread_not_found");
      expect(unimplementedLookup.threadAbsence).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]!.level).toBe("Error");

      logs.length = 0;
      const interruptedExit = yield* readableThread(targetId).pipe(
        Effect.exit,
        Effect.provideService(McpInvocationContext.McpInvocationContext, client),
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
              findThread: () => Effect.interrupt,
            }),
            Logger.layer([captureLogger], { mergeWithExisting: false }),
          ),
        ),
      );
      expect(Exit.hasInterrupts(interruptedExit)).toBe(true);
      expect(logs).toHaveLength(0);
    }),
);
