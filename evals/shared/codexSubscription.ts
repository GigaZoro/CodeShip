// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Codex from "../../packages/effect-codex-app-server/src/client.ts";
import { codexLoginConnection, CodexLoginError, readCodexLogin, signedOut } from "./codexLogin.ts";

export interface CodexEvalOptions {
  readonly client: { readonly name: string; readonly title: string };
  /** Extra `codex app-server` flags for the isolated sessions. */
  readonly flags: ReadonlyArray<string>;
}

function withCodex<A, E>(
  options: CodexEvalOptions,
  home: string,
  cwd: string,
  work: Effect.Effect<A, E, Codex.CodexAppServerClient>,
  flags: ReadonlyArray<string> = [],
) {
  const executable = process.env.CODEX_BIN ?? "codex";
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
        forceKillAfter: "1 second",
      }),
    );
    return yield* Effect.gen(function* () {
      const client = yield* Codex.CodexAppServerClient;
      yield* client.request("initialize", {
        clientInfo: { ...options.client, version: "1" },
        capabilities: { experimentalApi: true, optOutNotificationMethods: null },
      });
      yield* client.notify("initialized", undefined);
      return yield* work;
    }).pipe(Effect.provide(Codex.layerChildProcess(child)));
  });
  return operation.pipe(Effect.scoped, Effect.provide(NodeServices.layer));
}

/**
 * Isolated app-server sessions on the machine's native ChatGPT subscription login. Each runs in a
 * temporary home with the access token in memory, and refuses an account that could bill.
 */
export async function codexSubscription(cwd: string, options: CodexEvalOptions) {
  const loginHome = process.env.CODEX_HOME ?? NodePath.join(NodeOS.homedir(), ".codex");
  const notSubscription = new CodexLoginError({
    home: loginHome,
    reason: "it is not a ChatGPT subscription login",
  });
  const source = Effect.gen(function* () {
    const client = yield* Codex.CodexAppServerClient;
    const { account } = yield* client.request("account/read", { refreshToken: false });
    if (!account) return yield* signedOut(loginHome);
    if (account.type !== "chatgpt") return yield* notSubscription;
    const auth = yield* client.request("getAuthStatus", {
      includeToken: true,
      refreshToken: false,
    });
    const connection = yield* codexLoginConnection(loginHome, auth);
    if (connection.publicApi) return yield* notSubscription;
    return {
      type: "chatgptAuthTokens" as const,
      accessToken: auth.authToken!,
      chatgptAccountId: connection.headers["ChatGPT-Account-ID"]!,
      chatgptPlanType: account.planType,
    };
  });
  const credentials = await Effect.runPromise(
    readCodexLogin(loginHome, withCodex(options, loginHome, cwd, source)),
  );

  return {
    session<A, E>(
      home: string,
      root: string,
      work: Effect.Effect<A, E, Codex.CodexAppServerClient>,
    ) {
      NodeFS.mkdirSync(home, { mode: 0o700 });
      return withCodex(
        options,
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
        options.flags,
      );
    },
  };
}
