import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Codex from "../../packages/effect-codex-app-server/src/client.ts";
import { codexSubscription } from "../shared/codexSubscription.ts";

export const subscription = (cwd: string) =>
  codexSubscription(cwd, {
    client: { name: "codeship-review-recall", title: "T3.CodeShip review recall eval" },
    // The reviewer judges the diff alone: without a shell it cannot find the later fix.
    flags: ["--disable", "shell_tool", "--disable", "unified_exec"],
  });

export const modelCatalog = Effect.gen(function* () {
  const client = yield* Codex.CodexAppServerClient;
  return (yield* client.request("model/list", { includeHidden: false, limit: 100 })).data;
});

export const reviewInCodex = Effect.fn("evals.reviewRecall.reviewInCodex")(function* (input: {
  readonly cwd: string;
  readonly model: string;
  readonly effort: string;
  readonly prompt: string;
  readonly timeoutSeconds: number;
}) {
  const client = yield* Codex.CodexAppServerClient;
  const completed = yield* Deferred.make<string>();
  let reply = "";
  let tokens: number | null = null;
  let reroutedTo: string | undefined;
  yield* client.handleServerNotification("item/completed", ({ item }) =>
    Effect.sync(() => {
      if (item.type === "agentMessage") reply = item.text;
    }),
  );
  yield* client.handleServerNotification("thread/tokenUsage/updated", ({ tokenUsage }) =>
    Effect.sync(() => {
      tokens = tokenUsage.total.totalTokens;
    }),
  );
  yield* client.handleServerNotification("model/rerouted", ({ toModel }) =>
    Effect.sync(() => {
      reroutedTo = toModel;
    }),
  );
  yield* client.handleServerNotification("turn/completed", ({ turn }) =>
    Deferred.succeed(completed, turn.status),
  );
  const started = yield* client.request("thread/start", {
    cwd: input.cwd,
    model: input.model,
    modelProvider: "openai",
    config: { model_reasoning_effort: input.effort, web_search: "disabled" },
    approvalPolicy: "never",
    sandbox: "read-only",
  });
  if (started.model !== input.model || started.reasoningEffort !== input.effort) {
    return yield* Effect.die(
      new Error("The app-server did not confirm the requested model and effort."),
    );
  }
  yield* client.request("turn/start", {
    threadId: started.thread.id,
    model: input.model,
    effort: input.effort,
    input: [{ type: "text", text: input.prompt, text_elements: [] }],
  });
  const status = yield* Deferred.await(completed).pipe(
    Effect.timeout(`${input.timeoutSeconds} seconds`),
  );
  if (status !== "completed" || reroutedTo !== undefined) {
    return yield* Effect.die(
      new Error(
        reroutedTo === undefined
          ? `The review turn ended ${status}.`
          : `The review was rerouted to ${reroutedTo}.`,
      ),
    );
  }
  return { reply, tokens: tokens as number | null };
});
