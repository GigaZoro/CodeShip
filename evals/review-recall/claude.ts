// Claude reviews run through the `claude` CLI on an explicitly named subscription login.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { isPersonalClaudeGuestLogin } from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { claudeEnv, claudeExecutable } from "./claudeEnv.ts";
import { readClaudeFunding, type ClaudeFundingFacts } from "./claudeFunding.ts";

/** A reply that must stop every further Claude call: it could bill, or no usage is left. */
export class ClaudeUsageStop extends Schema.TaggedError<ClaudeUsageStop>()("ClaudeUsageStop", {
  message: Schema.String,
}) {}
export const isClaudeUsageStop = Schema.is(ClaudeUsageStop);

interface RunOptions {
  readonly configDir: string;
  readonly cwd: string;
  readonly input?: string;
  readonly timeoutSeconds: number;
}

/** What the Claude reviews touch, so a test can stand in for the CLI. */
export interface ClaudeRuntime {
  readonly run: (
    args: ReadonlyArray<string>,
    options: RunOptions,
  ) => Promise<{ stdout: string; error: string | undefined }>;
  readonly readFunding: (configDir: string, cwd: string) => Promise<ClaudeFundingFacts>;
}

const runClaude: ClaudeRuntime["run"] = (args, options) =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      claudeExecutable,
      [...args],
      {
        cwd: options.cwd,
        env: claudeEnv(options.configDir),
        timeout: options.timeoutSeconds * 1_000,
        maxBuffer: GIT_OUTPUT_MAX_BYTES,
        windowsHide: true,
      },
      (failure, stdout, stderr) =>
        resolve({ stdout, error: failure ? stderr.trim() || failure.message : undefined }),
    );
    // A CLI that exits early closes its input; the exit callback reports why.
    child.stdin!.on("error", () => {});
    child.stdin!.end(options.input ?? "");
  });

const defaultRuntime: ClaudeRuntime = { run: runClaude, readFunding: readClaudeFunding };

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const PERSONAL_PLANS = new Set(["pro", "max", "ultra", "Claude Pro", "Claude Max", "Claude Ultra"]);

/**
 * Why the account might bill for a review, or undefined when it cannot. Anything the CLI does not
 * state outright counts against the account: a review that bills cannot be taken back.
 */
export function fundingProblem(facts: unknown): string | undefined {
  const account = isRecord(facts) && isRecord(facts.account) ? facts.account : undefined;
  const usage = isRecord(facts) && isRecord(facts.usage) ? facts.usage : undefined;
  if (account === undefined || usage === undefined) {
    return "Claude reported no account or usage facts, so its funding could not be established";
  }
  if (
    account.apiProvider !== "firstParty" ||
    typeof account.subscriptionType !== "string" ||
    !PERSONAL_PLANS.has(account.subscriptionType) ||
    (account.apiKeySource !== undefined && account.apiKeySource !== "none") ||
    (account.tokenSource !== undefined &&
      account.tokenSource !== "none" &&
      account.tokenSource !== "claude.ai")
  ) {
    return "The Claude account is not a personal subscription login (an API key, another provider or a team plan can bill)";
  }
  const limits = usage.rate_limits_available === true ? usage.rate_limits : undefined;
  if (!isRecord(limits)) {
    return "Claude reports no plan rate limits, so paid extra usage cannot be ruled out";
  }
  if (!isRecord(limits.extra_usage)) {
    return "Claude did not report whether paid extra usage is enabled";
  }
  if (limits.extra_usage.is_enabled !== false) {
    return "The Claude account has paid extra usage enabled";
  }
  if (limits.spend != null && !(isRecord(limits.spend) && limits.spend.enabled === false)) {
    return "The Claude account has a paid spend budget enabled";
  }
  return undefined;
}

/** Why the login cannot run reviews on a personal subscription, or undefined when it can. */
async function loginProblem(runtime: ClaudeRuntime, configDir: string, cwd: string) {
  const { stdout, error } = await runtime.run(["auth", "status", "--json"], {
    configDir,
    cwd,
    timeoutSeconds: 30,
  });
  const status = decodeJson(stdout);
  if (Option.isSome(status) && isPersonalClaudeGuestLogin(status.value)) return undefined;
  return `--claude-config-dir holds no personal Claude subscription login${error === undefined ? "" : ` (${error.slice(0, 200)})`}`;
}

const Message = Schema.Struct({
  type: Schema.String,
  is_error: Schema.optional(Schema.Boolean),
  result: Schema.optional(Schema.String),
  usage: Schema.optional(
    Schema.Struct({
      input_tokens: Schema.Number,
      output_tokens: Schema.Number,
      cache_creation_input_tokens: Schema.optional(Schema.Number),
      cache_read_input_tokens: Schema.optional(Schema.Number),
    }),
  ),
  message: Schema.optional(Schema.Struct({ model: Schema.optional(Schema.String) })),
  rate_limit_info: Schema.optional(
    Schema.Struct({
      status: Schema.optional(Schema.String),
      overageStatus: Schema.optional(Schema.String),
      isUsingOverage: Schema.optional(Schema.Boolean),
      overageInUse: Schema.optional(Schema.Boolean),
    }),
  ),
});
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message));

/** The reply and token count of one `claude -p --output-format stream-json` run. */
export function readClaudeStream(stdout: string, model: string) {
  const messages = stdout.split("\n").flatMap((line) => Option.toArray(decodeMessage(line.trim())));
  for (const { rate_limit_info: limit } of messages) {
    if (limit === undefined) continue;
    // Extra usage is billed, so an account that has it on is refused like a paid Codex balance.
    if (
      limit.isUsingOverage === true ||
      limit.overageInUse === true ||
      limit.overageStatus?.startsWith("allowed") === true
    ) {
      throw new ClaudeUsageStop({ message: "The Claude account has paid extra usage available." });
    }
    if (limit.status === "rejected")
      throw new ClaudeUsageStop({ message: "The Claude account is out of usage." });
  }
  const served = messages.find(
    (entry) => entry.type === "assistant" && entry.message?.model?.startsWith(model) === false,
  );
  if (served) throw new Error(`Claude answered with ${served.message!.model}, not ${model}.`);
  const result = messages.findLast((entry) => entry.type === "result");
  if (result?.result === undefined || result.is_error === true) {
    throw new Error(`Claude returned no review. ${result?.result?.slice(0, 500) ?? ""}`.trim());
  }
  const usage = result.usage;
  return {
    reply: result.result,
    tokens:
      usage === undefined
        ? null
        : usage.input_tokens +
          usage.output_tokens +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
  };
}

export interface ClaudeReviewInput {
  readonly model: string;
  readonly effort: string;
  readonly prompt: string;
  readonly timeoutSeconds: number;
}

/** Why the account might bill, read now; a funding read that fails counts against the account. */
async function currentFundingProblem(runtime: ClaudeRuntime, configDir: string, cwd: string) {
  try {
    return fundingProblem(await runtime.readFunding(configDir, cwd));
  } catch (cause) {
    return `Claude funding could not be read (${(cause instanceof Error ? cause.message : String(cause)).slice(0, 200)})`;
  }
}

/**
 * The only way to review with Claude: funding is read before every review, reviews run one at a
 * time, and the first refusal stops every later call. Returns the reason when the account is refused.
 */
export async function openClaudeReviewer(
  configDir: string,
  cwd: string,
  runtime: ClaudeRuntime = defaultRuntime,
) {
  const login = await loginProblem(runtime, configDir, cwd);
  if (login !== undefined) return { problem: login };
  const opening = await currentFundingProblem(runtime, configDir, cwd);
  if (opening !== undefined) return { problem: opening };

  let refusal: string | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const reviewNow = async (input: ClaudeReviewInput) => {
    refusal ??= await currentFundingProblem(runtime, configDir, cwd);
    if (refusal !== undefined) throw new ClaudeUsageStop({ message: refusal });
    const { stdout, error } = await runtime.run(
      [
        "-p",
        "--model",
        input.model,
        "--effort",
        input.effort,
        // The stream carries the same result as `json`, plus the usage events that reveal billing.
        "--output-format",
        "stream-json",
        "--verbose",
        "--tools",
        "",
        "--strict-mcp-config",
        "--safe-mode",
        "--no-session-persistence",
      ],
      { configDir, cwd, input: input.prompt, timeoutSeconds: input.timeoutSeconds },
    );
    try {
      return readClaudeStream(stdout, input.model);
    } catch (cause) {
      if (isClaudeUsageStop(cause)) refusal ??= cause.message;
      if (isClaudeUsageStop(cause) || error === undefined) throw cause;
      throw new Error(error.slice(0, 500), { cause });
    }
  };
  return {
    review: (input: ClaudeReviewInput) => {
      const turn = queue.then(() => reviewNow(input));
      queue = turn.catch(() => undefined);
      return turn;
    },
  };
}
