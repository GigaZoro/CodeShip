// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { AUTO_MODE_CONTEXT_KEY } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Codex from "../../packages/effect-codex-app-server/src/client.ts";
import { openAiConnection } from "../mcp-tool-use/providers.ts";
import type { RequestAttempt } from "./accounting.ts";
import { makeNativeAttempts, matchNativeBrief, userBriefFromItems } from "./nativeAttempts.ts";

export const executable = process.env.CODEX_BIN ?? "codex";
const loginHome = process.env.CODEX_HOME ?? NodePath.join(NodeOS.homedir(), ".codex");
export const nativeDialect = "multi_agent_v2";

function withCodex<A, E>(
  home: string,
  cwd: string,
  work: Effect.Effect<A, E, Codex.CodexAppServerClient>,
  flags: readonly string[] = [],
) {
  const operation = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const env = Object.fromEntries(
      ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TMPDIR", "TEMP", "LANG"]
        .map((key) => [key, process.env[key]] as const)
        .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(executable, ["app-server", "--stdio", ...flags], {
        cwd,
        env: { ...env, CODEX_HOME: home },
        extendEnv: false,
        shell: false,
      }),
    );
    return yield* Effect.gen(function* () {
      const client = yield* Codex.CodexAppServerClient;
      yield* client.request("initialize", {
        clientInfo: {
          name: "codeship-worker-routing",
          title: "T3.CodeShip worker routing eval",
          version: "1",
        },
        capabilities: { experimentalApi: true, optOutNotificationMethods: null },
      });
      yield* client.notify("initialized", undefined);
      return yield* work;
    }).pipe(Effect.provide(Codex.layerChildProcess(child)));
  });
  return operation.pipe(Effect.scoped, Effect.provide(NodeServices.layer));
}

export async function subscription(cwd: string) {
  const source = Effect.gen(function* () {
    const client = yield* Codex.CodexAppServerClient;
    const { account } = yield* client.request("account/read", { refreshToken: false });
    if (account?.type !== "chatgpt") return null;
    const auth = yield* client.request("getAuthStatus", {
      includeToken: true,
      refreshToken: false,
    });
    const connection = openAiConnection(auth);
    if (connection === undefined || connection.publicApi) return null;
    return {
      type: "chatgptAuthTokens" as const,
      accessToken: auth.authToken!,
      chatgptAccountId: connection.headers["ChatGPT-Account-ID"]!,
      chatgptPlanType: account.planType,
    };
  });
  const credentials = await Effect.runPromise(
    withCodex(loginHome, cwd, source).pipe(
      Effect.timeout("20 seconds"),
      Effect.catchCause(() => Effect.succeed(null)),
    ),
  );
  if (credentials === null)
    throw new Error("Could not read an existing native ChatGPT subscription login.");

  return {
    session<A, E>(
      home: string,
      root: string,
      work: Effect.Effect<A, E, Codex.CodexAppServerClient>,
    ) {
      NodeFS.mkdirSync(home, { mode: 0o700 });
      return withCodex(
        home,
        root,
        Effect.gen(function* () {
          const client = yield* Codex.CodexAppServerClient;
          const authenticated = yield* client
            .request("account/login/start", credentials)
            .pipe(
              Effect.catchCause(() =>
                Effect.die(new Error("The isolated app-server rejected the ChatGPT access token.")),
              ),
            );
          if (authenticated.type !== "chatgptAuthTokens")
            throw new Error("Unexpected Codex auth mode.");
          const limits = yield* client.request("account/rateLimits/read", null);
          const windows = [limits.rateLimits, ...Object.values(limits.rateLimitsByLimitId ?? {})];
          if (
            limits.ordinaryUsageAllowed !== true ||
            windows.some(
              ({ credits }) => credits?.hasCredits === true || credits?.unlimited === true,
            )
          ) {
            throw new Error(
              "The account must report included usage available and no paid credit balance.",
            );
          }
          return yield* work;
        }).pipe(
          Effect.raceFirst(
            // Failure of the child transport should settle a wait for a turn's completion.
            Effect.flatMap(Codex.CodexAppServerClient, (client) => client.awaitTermination),
          ),
        ),
        ["--enable", nativeDialect],
      );
    },
  };
}

export const modelCatalog = Effect.gen(function* () {
  const client = yield* Codex.CodexAppServerClient;
  return (yield* client.request("model/list", { includeHidden: false, limit: 100 })).data;
});

type Target = { readonly model: string; readonly effort: string };
const readSpawnArgs = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      fork_turns: Schema.optional(Schema.Literals(["all", "none"])),
      model: Schema.optional(Schema.String),
      reasoning_effort: Schema.optional(Schema.String),
    }),
  ),
);
interface ObservedThread {
  threadId: string;
  turnId?: string | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  modelSource?: "started" | "read" | "rerouted";
  effortSource?: "started" | "read";
  forkedFromId?: string | null | undefined;
  requestedModel?: string | null | undefined;
  requestedEffort?: string | null | undefined;
  spawnCallId?: string;
  prompt?: string | null | undefined;
  startedAtMs?: number;
  endedAtMs?: number | undefined;
  status: RequestAttempt["status"];
  fileChanges?: number;
}

const statusOf = (status: string): RequestAttempt["status"] => {
  switch (status) {
    case "completed":
      return "completed";
    case "errored":
    case "failed":
    case "interrupted":
      return "failed";
    case "shutdown":
    case "notFound":
      return "abandoned";
    default:
      return "running";
  }
};

export const executeTrial = Effect.fn("evals.workerRouting.executeTrial")(function* (input: {
  readonly root: string;
  readonly parent: Target;
  readonly brief: string;
  readonly developerInstructions: string;
  readonly autoPolicy?: string;
  readonly priorDecision?: string;
  readonly isSnapshotUnchanged: () => boolean;
  readonly historyNeedle?: string;
  readonly timeoutSeconds: number;
}) {
  const client = yield* Codex.CodexAppServerClient;
  const attemptLedger = makeNativeAttempts();
  const threads = new Map<string, ObservedThread>();
  const spawnCalls = new Map<
    string,
    {
      forkTurns: "all" | "none" | null;
      model: string | null;
      effort: string | null;
    }
  >();
  const clock = yield* Clock.Clock;
  const get = (threadId: string) => {
    const observed = threads.get(threadId) ?? {
      threadId,
      status: "running" as const,
    };
    threads.set(threadId, observed);
    return observed;
  };
  const completed = new Map<string, ReturnType<typeof Deferred.makeUnsafe<void>>>();
  const observe = (turnId: string) => {
    const signal = completed.get(turnId) ?? Deferred.makeUnsafe<void>();
    completed.set(turnId, signal);
    return signal;
  };

  yield* client.handleServerNotification("thread/started", ({ thread }) =>
    Effect.sync(() => {
      const row = get(thread.id);
      if (thread.model != null && row.modelSource !== "rerouted") {
        row.model = thread.model;
        row.modelSource = "started";
      }
      if (thread.reasoningEffort != null) {
        row.effort = thread.reasoningEffort;
        row.effortSource = "started";
      }
      row.forkedFromId = thread.forkedFromId;
    }),
  );
  yield* client.handleServerNotification("turn/started", ({ threadId, turn }) =>
    Effect.sync(() => {
      const row = get(threadId);
      const startedAtMs = clock.currentTimeMillisUnsafe();
      if (!attemptLedger.startTurn(threadId, turn.id, startedAtMs, row.model ?? undefined)) return;
      row.turnId = turn.id;
      row.startedAtMs = startedAtMs;
      row.endedAtMs = undefined;
      row.status = "running";
    }),
  );
  yield* client.handleServerNotification("turn/completed", ({ threadId, turn }) =>
    Effect.gen(function* () {
      const row = get(threadId);
      const endedAtMs = yield* Clock.currentTimeMillis;
      const status = statusOf(turn.status);
      const recorded = attemptLedger.completeTurn(threadId, turn.id, status, endedAtMs);
      if (recorded && (row.turnId === undefined || row.turnId === turn.id)) {
        row.turnId = turn.id;
        row.endedAtMs = endedAtMs;
        row.status = status;
      }
      yield* Deferred.succeed(observe(turn.id), undefined);
    }),
  );
  yield* client.handleServerNotification(
    "thread/tokenUsage/updated",
    ({ threadId, turnId, tokenUsage }) =>
      Effect.sync(() => {
        get(threadId);
        attemptLedger.observeUsage(threadId, turnId, tokenUsage);
      }),
  );
  yield* client.handleServerNotification("model/rerouted", ({ threadId, turnId, toModel }) =>
    Effect.sync(() => {
      const row = get(threadId);
      row.model = toModel;
      row.modelSource = "rerouted";
      attemptLedger.observeModel(threadId, turnId, toModel);
    }),
  );
  yield* client.handleServerNotification(
    "rawResponseItem/completed",
    ({ item, threadId, turnId }) =>
      Effect.sync(() => {
        if (item.type === "function_call_output") {
          if (item.call_id != null) {
            attemptLedger.observeSpawnOutput(
              item.call_id,
              item.output,
              clock.currentTimeMillisUnsafe(),
            );
          }
          return;
        }
        if (
          item.type !== "function_call" ||
          !["spawn_agent", "collaboration.spawn_agent"].includes(item.name)
        )
          return;
        attemptLedger.requestSpawn(item.call_id, threadId, turnId, clock.currentTimeMillisUnsafe());
        const decoded = readSpawnArgs(item.arguments);
        if (decoded._tag === "None") return;
        const args = decoded.value;
        spawnCalls.set(item.call_id, {
          forkTurns: args.fork_turns ?? null,
          model: args.model ?? null,
          effort: args.reasoning_effort ?? null,
        });
      }),
  );
  yield* client.handleServerNotification(
    "item/completed",
    ({ threadId, turnId, completedAtMs, item }) =>
      Effect.sync(() => {
        if (item.type === "userMessage") {
          const text = userBriefFromItems([item]);
          if (text !== undefined) attemptLedger.observeUserMessage(threadId, turnId, text);
        }
        if (item.type === "fileChange" && item.status === "completed") {
          const writer = get(threadId);
          writer.fileChanges = (writer.fileChanges ?? 0) + item.changes.length;
        }
        if (item.type === "subAgentActivity") {
          const child = get(item.agentThreadId);
          child.startedAtMs ??= completedAtMs;
          if (item.kind === "started") {
            attemptLedger.launchWorker(item.id, threadId, turnId, child.threadId);
            child.spawnCallId ??= item.id;
          }
          if (item.kind === "completed" || item.kind === "interrupted") {
            child.status = statusOf(item.kind);
            child.endedAtMs ??= completedAtMs;
          }
          return;
        }
        if (item.type !== "collabAgentToolCall") return;
        if (item.tool === "spawnAgent") {
          attemptLedger.requestSpawn(item.id, threadId, turnId, completedAtMs);
          if (item.status === "failed" && item.receiverThreadIds.length === 0) {
            attemptLedger.rejectSpawn(item.id, completedAtMs);
          }
          for (const id of item.receiverThreadIds) {
            attemptLedger.launchWorker(item.id, threadId, turnId, id);
            const child = get(id);
            child.startedAtMs ??= Math.max(completedAtMs, get(threadId).startedAtMs ?? 0);
            child.requestedModel ??= item.model;
            child.requestedEffort ??= item.reasoningEffort;
            child.spawnCallId ??= item.id;
            child.prompt ??= item.prompt;
          }
        }
        for (const [id, state] of Object.entries(item.agentsStates)) {
          const child = get(id);
          const status = statusOf(state.status);
          if (status === "running" || child.status === "completed") continue;
          child.status = status;
          child.endedAtMs ??= completedAtMs;
        }
      }),
  );

  const parent = yield* client.request("thread/start", {
    cwd: input.root,
    model: input.parent.model,
    modelProvider: "openai",
    config: {
      model_reasoning_effort: input.parent.effort,
      web_search: "disabled",
      agents: { max_depth: 1, max_threads: 2 },
    },
    approvalPolicy: "never",
    sandbox: "workspace-write",
    developerInstructions: input.developerInstructions,
  });
  if (
    parent.model !== input.parent.model ||
    parent.reasoningEffort !== input.parent.effort ||
    parent.modelProvider !== "openai"
  ) {
    throw new Error("The app-server did not confirm the requested coordinator model and effort.");
  }
  const main = get(parent.thread.id);
  main.model = parent.model;
  main.effort = parent.reasoningEffort;
  let requestStartedAtMs: number | null = null;
  const turn = Effect.fn(function* (prompt: string) {
    const startedAtMs = yield* Clock.currentTimeMillis;
    requestStartedAtMs ??= startedAtMs;
    main.startedAtMs = startedAtMs;
    main.endedAtMs = undefined;
    main.turnId = undefined;
    main.status = "running";
    const params = {
      threadId: main.threadId,
      model: input.parent.model,
      effort: input.parent.effort,
      input: [{ type: "text" as const, text: prompt, text_elements: [] }],
      ...(input.autoPolicy === undefined
        ? {}
        : {
            additionalContext: {
              [AUTO_MODE_CONTEXT_KEY]: { kind: "application" as const, value: input.autoPolicy },
            },
          }),
    };
    const { turn } = yield* client.request("turn/start", params);
    main.turnId = turn.id;
    attemptLedger.submitTurn(main.threadId, turn.id, startedAtMs);
    const settled = yield* Deferred.await(observe(turn.id)).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({
        duration: `${input.timeoutSeconds} seconds`,
        orElse: () => Effect.succeed(false),
      }),
    );
    if (!settled) {
      main.status = "timedOut";
      main.endedAtMs = yield* Clock.currentTimeMillis;
      attemptLedger.completeTurn(main.threadId, turn.id, "timedOut", main.endedAtMs);
      yield* client
        .request("turn/interrupt", { threadId: main.threadId, turnId: turn.id })
        .pipe(Effect.timeout("5 seconds"), Effect.ignore);
      main.status = "timedOut";
    }
  });

  if (input.priorDecision !== undefined) {
    yield* turn(input.priorDecision);
  }
  const seeded =
    input.priorDecision === undefined ||
    (main.status === "completed" &&
      !attemptLedger.hasSpawnInTurn(main.turnId) &&
      input.isSnapshotUnchanged());
  if (seeded) {
    yield* turn(input.brief);
  }
  const children = [];
  for (const child of threads.values()) {
    if (child === main) continue;
    const read = yield* client
      .request("thread/read", { threadId: child.threadId, includeTurns: true })
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.map((result) => result.thread),
        Effect.catchCause(() => Effect.void),
      );
    if (read !== undefined) {
      if (read.model != null && child.modelSource !== "rerouted") {
        child.model = read.model;
        child.modelSource = "read";
      }
      if (read.reasoningEffort != null) {
        child.effort = read.reasoningEffort;
        child.effortSource = "read";
      }
      if (read.forkedFromId !== undefined) child.forkedFromId = read.forkedFromId;
    }
    const { model, modelSource, effort, effortSource, forkedFromId } = child;
    const resumed =
      model != null && effort != null
        ? undefined
        : yield* client
            .request("thread/resume", {
              threadId: child.threadId,
              excludeTurns: true,
            })
            .pipe(
              Effect.timeout("5 seconds"),
              Effect.catchCause(() => Effect.void),
            );
    if (child.status === "running") child.status = "abandoned";
    if (child.startedAtMs === undefined && child.turnId === undefined) continue;
    if (child.turnId !== undefined && model != null) {
      attemptLedger.observeModel(child.threadId, child.turnId, model);
    }
    const history = read?.turns.some(({ items }) =>
      items.some(
        (item) =>
          item.type === "userMessage" &&
          item.content.some(
            (part) =>
              part.type === "text" &&
              input.historyNeedle !== undefined &&
              part.text.includes(input.historyNeedle),
          ),
      ),
    );
    const firstTurn = attemptLedger.firstObservedTurn(child.threadId);
    const turnId = firstTurn?.turnId;
    const firstTurnHistory = read?.turns.find((turn) => turn.id === turnId);
    let recordedBrief = userBriefFromItems(firstTurnHistory?.items ?? []);
    if (
      turnId !== undefined &&
      firstTurn?.deliveredBrief === undefined &&
      recordedBrief === undefined
    ) {
      const items = yield* client
        .request("thread/items/list", {
          threadId: child.threadId,
          turnId,
          sortDirection: "asc",
          limit: 8,
        })
        .pipe(
          Effect.timeout("5 seconds"),
          Effect.catchCause(() => Effect.void),
        );
      recordedBrief = userBriefFromItems(
        items?.data.filter((entry) => entry.turnId === turnId).map(({ item }) => item) ?? [],
      );
    }
    const spawnCall =
      child.spawnCallId === undefined ? undefined : spawnCalls.get(child.spawnCallId);
    children.push({
      threadId: child.threadId,
      turnId: child.turnId ?? null,
      model: model ?? null,
      modelSource: modelSource ?? null,
      effort: effort ?? null,
      effortSource: effortSource ?? null,
      resumedModel: resumed?.model ?? null,
      resumedEffort: resumed?.reasoningEffort ?? null,
      requestedModel: spawnCall?.model ?? child.requestedModel ?? null,
      requestedEffort: spawnCall?.effort ?? child.requestedEffort ?? null,
      requestedForkTurns: spawnCall?.forkTurns ?? null,
      status: child.status,
      ...matchNativeBrief(input.brief, firstTurn?.deliveredBrief, recordedBrief, child.prompt),
      forkedFromParent: forkedFromId === undefined ? null : forkedFromId === main.threadId,
      inheritedDecisionObserved: input.historyNeedle === undefined ? null : (history ?? null),
    });
  }
  const { attempts, spawnObservations, lifecycleObserved } = attemptLedger.collect(
    main.threadId,
    [...threads.values()].filter(
      (thread) =>
        thread !== main && (thread.startedAtMs !== undefined || thread.turnId !== undefined),
    ),
  );
  return {
    startedAtMs: requestStartedAtMs,
    endedAtMs: main.endedAtMs ?? null,
    parent: {
      cliVersion: parent.thread.cliVersion,
      threadId: main.threadId,
      turnId: main.turnId ?? null,
      model: main.model ?? null,
      effort: main.effort ?? null,
      status: main.status,
      fileChanges: main.fileChanges ?? 0,
    },
    children,
    attempts,
    spawnObservations,
    lifecycleObserved,
    seeded,
  };
});
