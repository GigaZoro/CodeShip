// Claude reviews run through the `claude` CLI on an explicitly named subscription login.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { isPersonalClaudeGuestLogin } from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";

const executable = process.env.CLAUDE_BIN ?? "claude";

/** A reply that must stop every further Claude call: it could bill, or no usage is left. */
export class ClaudeUsageStop extends Schema.TaggedError<ClaudeUsageStop>()("ClaudeUsageStop", {
  message: Schema.String,
}) {}
export const isClaudeUsageStop = Schema.is(ClaudeUsageStop);

function runClaude(
  args: ReadonlyArray<string>,
  options: { configDir: string; cwd: string; input?: string; timeoutSeconds: number },
) {
  // Only these reach the CLI, so no API key, token or provider override can replace the login.
  const env = Object.fromEntries(
    [
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "SystemRoot",
      "TMPDIR",
      "TEMP",
      "LANG",
    ]
      .map((key) => [key, process.env[key]] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
  );
  return new Promise<{ stdout: string; error: string | undefined }>((resolve) => {
    const child = NodeChildProcess.execFile(
      executable,
      [...args],
      {
        cwd: options.cwd,
        env: { ...env, CLAUDE_CONFIG_DIR: options.configDir, DISABLE_AUTOUPDATER: "1" },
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
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Why the login cannot run reviews on a personal subscription, or undefined when it can. */
export async function claudeLoginProblem(configDir: string, cwd: string) {
  const { stdout, error } = await runClaude(["auth", "status", "--json"], {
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

export async function reviewWithClaude(input: {
  configDir: string;
  cwd: string;
  model: string;
  effort: string;
  prompt: string;
  timeoutSeconds: number;
}) {
  const { stdout, error } = await runClaude(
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
    { ...input, input: input.prompt },
  );
  try {
    return readClaudeStream(stdout, input.model);
  } catch (cause) {
    if (isClaudeUsageStop(cause) || error === undefined) throw cause;
    throw new Error(error.slice(0, 500), { cause });
  }
}
