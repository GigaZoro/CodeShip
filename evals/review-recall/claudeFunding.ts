// Reads what the Claude account would bill, before any review is sent: the same account and usage
// facts the server checks before it starts a restricted Claude review. Opening the CLI session
// sends no prompt, so it spends no model usage.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { claudeEnv, claudeExecutable } from "./claudeEnv.ts";

export interface ClaudeFundingFacts {
  readonly account: unknown;
  readonly usage: unknown;
}

interface SdkQuery {
  readonly initializationResult: () => Promise<{ readonly account?: unknown }>;
  readonly usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (input: {
    readonly skipBehaviors: true;
  }) => Promise<unknown>;
  readonly close: () => void;
}

// The SDK is a dependency of the server, not of the evals, so it is loaded the way the server does.
const serverRequire = NodeModule.createRequire(
  new URL("../../apps/server/package.json", import.meta.url),
);

export async function readClaudeFunding(
  configDir: string,
  cwd: string,
  timeoutSeconds = 120,
): Promise<ClaudeFundingFacts> {
  const sdk = (await import(
    NodeURL.pathToFileURL(serverRequire.resolve("@anthropic-ai/claude-agent-sdk")).href
  )) as {
    query: (input: { prompt: AsyncIterable<never>; options: Record<string, unknown> }) => SdkQuery;
  };
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  // A prompt stream that never yields: the session starts and answers control requests only.
  const idle: AsyncIterable<never> = {
    [Symbol.asyncIterator]: () => ({
      next: () => released.then(() => ({ done: true as const, value: undefined })),
    }),
  };
  const query = sdk.query({
    prompt: idle,
    options: {
      cwd,
      env: claudeEnv(configDir),
      pathToClaudeCodeExecutable: claudeExecutable,
      settingSources: [],
      persistSession: false,
    },
  });
  const stop = new AbortController();
  try {
    const read = Promise.all([
      query.initializationResult(),
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
    ]);
    // Aborting the timer on the way out must not surface as a rejection nobody awaits.
    const timeout = NodeTimersPromises.setTimeout(timeoutSeconds * 1_000, undefined, {
      signal: stop.signal,
    }).then(
      () => {
        throw new Error(`no answer within ${timeoutSeconds} seconds`);
      },
      () => new Promise<never>(() => {}),
    );
    const [init, usage] = await Promise.race([read, timeout]);
    return { account: init.account, usage };
  } finally {
    stop.abort();
    release();
    query.close();
  }
}
