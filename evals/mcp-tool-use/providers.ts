// @effect-diagnostics nodeBuiltinImport:off
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as CodexClient from "../../packages/effect-codex-app-server/src/client.ts";
import {
  type CodexRateLimitSnapshot,
  codexRateLimitsToWindows,
  codexUsageLimitResetAt,
} from "../../apps/server/src/provider/codexUsageLimits.ts";
import { codexLoginConnection, readCodexLogin } from "../shared/codexLogin.ts";
import type { OpenAiConnection } from "../shared/openAiConnection.ts";

export type EvalProvider = "openai" | "anthropic";

/** Why a Codex login cannot run samples now, or undefined when it can. */
export function codexUsageBlock(usage: {
  readonly ordinaryUsageAllowed?: boolean | null;
  readonly rateLimits: CodexRateLimitSnapshot;
  readonly rateLimitsByLimitId?: Readonly<Record<string, CodexRateLimitSnapshot>> | null;
}): string | undefined {
  const snapshot = usage.rateLimitsByLimitId?.codex ?? usage.rateLimits;
  // The backend's permission decides; window percentages stand in only when it gives none.
  const allowed =
    usage.ordinaryUsageAllowed ??
    !codexRateLimitsToWindows(snapshot).some((window) => window.usedPercent >= 100);
  if (allowed) return undefined;
  return `out of usage until ${codexUsageLimitResetAt(snapshot) ?? "an unknown time"}`;
}

export function selectEvalProvider(input: {
  available: ReadonlyArray<EvalProvider>;
  requested?: EvalProvider | undefined;
  preferred?: EvalProvider | undefined;
  /** Why the Codex login gives no OpenAI connection, when it was tried. */
  openAiProblem?: string | undefined;
}) {
  const selected = input.requested ?? input.preferred;
  if (selected) {
    if (!input.available.includes(selected))
      throw new Error(
        selected === "openai" && input.openAiProblem
          ? `The selected openai provider is not available. ${input.openAiProblem} Or set OPENAI_API_KEY, or choose another --provider.`
          : `The selected ${selected} provider is not available. Configure its credentials or choose another --provider.`,
      );
    return selected;
  }
  if (input.available.length === 1) return input.available[0]!;
  if (input.available.length === 0)
    throw new Error(
      input.openAiProblem
        ? `No eval provider is available. ${input.openAiProblem} Or set OPENAI_API_KEY or ANTHROPIC_API_KEY.`
        : "No eval provider is available. Sign in with codex login, or set OPENAI_API_KEY or ANTHROPIC_API_KEY.",
    );
  throw new Error(
    "Multiple eval providers are available. Choose --provider openai|anthropic, or set CODESHIP_EVAL_PROVIDER in .env for the default.",
  );
}

const readCodexConnection = Effect.fn("evals.readCodexConnection")(
  function* (login: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        yield* Config.String("CODEX_BIN").pipe(Config.withDefault("codex")),
        ["app-server"],
        { shell: false, forceKillAfter: "1 second" },
      ),
    );
    return yield* Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      yield* client.request("initialize", {
        clientInfo: { name: "codeship-evals", title: "T3.CodeShip evals", version: "1" },
        capabilities: { experimentalApi: true, optOutNotificationMethods: null },
      });
      yield* client.notify("initialized", undefined);
      const auth = yield* client.request("getAuthStatus", {
        includeToken: true,
        refreshToken: true,
      });
      const connection = yield* codexLoginConnection(login, auth);
      // An exhausted plan login fails every sample after minutes of 429 retries; stop before the first.
      const blocked = connection.publicApi
        ? undefined
        : yield* client.request("account/rateLimits/read", null).pipe(
            Effect.map(codexUsageBlock),
            Effect.timeout("5 seconds"),
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not read the Codex login's usage; running anyway.",
                cause,
              ).pipe(Effect.as(undefined)),
            ),
          );
      if (blocked)
        return yield* Effect.die(
          new Error(
            `The Codex login in ${login} is ${blocked}. Set CODEX_HOME to a Codex home whose login has usage left.`,
          ),
        );
      return { ...connection, login };
    }).pipe(Effect.provide(CodexClient.layerChildProcess(child)));
  },
  Effect.scoped,
  (read, login) => readCodexLogin(login, read),
);

/** The provider a run uses, and the connection of its OpenAI requests. `openAi` is a proxy or API key; without one, the Codex login is read. */
export const resolveEvalProvider = Effect.fn("evals.resolveEvalProvider")(function* (input: {
  readonly requested?: EvalProvider | undefined;
  readonly preferred?: EvalProvider | undefined;
  readonly openAi?: OpenAiConnection | undefined;
  readonly anthropic: boolean;
}) {
  const { requested, preferred } = input;
  const available: ReadonlyArray<EvalProvider> = input.anthropic ? ["anthropic"] : [];
  if ((requested ?? preferred) === "anthropic")
    return {
      provider: selectEvalProvider({ available, requested, preferred }),
      connection: undefined,
    };
  const home =
    (yield* Config.String("CODEX_HOME").pipe(Config.withDefault(""))).trim() || "~/.codex";
  const openAi = input.openAi
    ? Result.succeed(input.openAi)
    : yield* Effect.result(readCodexConnection(home));
  const provider = selectEvalProvider({
    available: Result.isSuccess(openAi) ? ["openai", ...available] : available,
    requested,
    preferred,
    openAiProblem: Result.isFailure(openAi) ? openAi.failure.message : undefined,
  });
  return { provider, connection: Result.getOrUndefined(openAi) };
});

type Block = { readonly type: string; readonly [key: string]: unknown };
export function publicResponsesRequest<T extends { input: ReadonlyArray<Block> }>(request: T) {
  return {
    ...request,
    input: request.input.filter((item) => item.type !== "additional_tools"),
    tools: request.input.flatMap((item) =>
      item.type === "additional_tools" && Array.isArray(item.tools)
        ? item.tools.flatMap(
            (namespace: { tools?: ReadonlyArray<unknown> }) => namespace.tools ?? [],
          )
        : [],
    ),
  };
}
