/**
 * Claude binds saved thinking to the organization that produced it and rejects it from any other,
 * so a native session may be resumed or forked only on an account that can replay its thinking.
 */
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  claudeAccountConfigPath,
  readClaudeAccountIdentity,
} from "../../provider/claudeResetCredits.ts";

const TranscriptEntry = Schema.Struct({
  type: Schema.String,
  attachment: Schema.optional(
    Schema.Struct({ type: Schema.String, organizationUuid: Schema.optional(Schema.Unknown) }),
  ),
  message: Schema.optional(Schema.Struct({ content: Schema.optional(Schema.Unknown) })),
});
const decodeTranscriptEntry = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptEntry));

const organizationId = (value: unknown): string | undefined =>
  typeof value === "string" ? value.trim().toLowerCase() || undefined : undefined;

export const isClaudeThinkingContent = (content: unknown): boolean =>
  Array.isArray(content) &&
  content.some((block: unknown) => {
    const type = (block as { readonly type?: unknown } | null)?.type;
    return type === "thinking" || type === "redacted_thinking";
  });

/**
 * The organization the Claude CLI binds new thinking to, from where the CLI reads it. Undefined
 * for API keys, and for token sign-ins that do not name one; the CLI marks neither's thinking.
 */
export const readClaudeThinkingOrganization = Effect.fn("claudeThinkingAccount.readOrganization")(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly payPerUse: boolean;
  }) {
    if (input.payPerUse) return undefined;
    if (input.environment.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
      return organizationId(input.environment.CLAUDE_CODE_ORGANIZATION_UUID);
    }
    const path = yield* Path.Path;
    const configDir = input.environment.CLAUDE_CONFIG_DIR?.trim();
    const configPath = yield* claudeAccountConfigPath(
      configDir ? path.resolve(input.cwd, configDir) : undefined,
    );
    return organizationId(
      (yield* readClaudeAccountIdentity(configPath, input.environment)).workspaceId,
    );
  },
);

export interface ClaudeSavedThinking {
  /** Organizations the transcripts name as the producers of thinking. */
  readonly organizations: ReadonlySet<string>;
  /** Some thinking has no organization named before it. */
  readonly unmarked: boolean;
}

export const holdsClaudeThinking = (saved: ClaudeSavedThinking): boolean =>
  saved.unmarked || saved.organizations.size > 0;

/**
 * Reads whose thinking a session's transcripts hold. The CLI writes a `credential_org` attachment
 * whenever the organization changes; thinking belongs to the last one before it.
 */
export const readClaudeSavedThinking = Effect.fn("claudeThinkingAccount.readSavedThinking")(
  function* (transcriptPaths: ReadonlyArray<string>) {
    const fileSystem = yield* FileSystem.FileSystem;
    const organizations = new Set<string>();
    let unmarked = false;
    for (const transcriptPath of transcriptPaths) {
      yield* fileSystem.stream(transcriptPath).pipe(
        Stream.decodeText,
        Stream.splitLines,
        // Most lines are neither; skip parsing them, since transcripts reach many megabytes.
        Stream.filter((line) => line.includes("credential_org") || line.includes('thinking"')),
        Stream.runFold(
          () => undefined as string | undefined,
          (organization, line) => {
            // Once this producer's thinking is counted, only a new marker can add anything.
            const counted = organization === undefined ? unmarked : organizations.has(organization);
            if (counted && !line.includes("credential_org")) return organization;
            const entry = Option.getOrUndefined(decodeTranscriptEntry(line));
            if (entry?.type === "attachment" && entry.attachment?.type === "credential_org") {
              return organizationId(entry.attachment.organizationUuid);
            }
            if (entry?.type === "assistant" && isClaudeThinkingContent(entry.message?.content)) {
              if (organization === undefined) unmarked = true;
              else organizations.add(organization);
            }
            return organization;
          },
        ),
        // The CLI cannot replay a copy it may not read either, so it holds no thinking to check.
        Effect.catchTags({
          PlatformError: (cause) =>
            Effect.logWarning("claudeThinkingAccount.transcript-unreadable", {
              transcriptPath,
              cause,
            }),
        }),
      );
    }
    return { organizations, unmarked } satisfies ClaudeSavedThinking;
  },
);

/** Whether another account produced thinking that this one would replay. */
export const isForeignClaudeThinking = (input: {
  readonly saved: ClaudeSavedThinking;
  readonly organization: string | undefined;
  readonly instanceId: ProviderInstanceId;
  /** The instance CodeShip saw producing this history's thinking. */
  readonly recordedInstanceId: ProviderInstanceId | undefined;
}): boolean => {
  const { saved, organization, instanceId, recordedInstanceId } = input;
  if ([...saved.organizations].some((producer) => producer !== organization)) return true;
  // Unmarked thinking came from a sign-in that names no organization, so only that one replays it.
  return (
    saved.unmarked &&
    (organization !== undefined ||
      (recordedInstanceId !== undefined && recordedInstanceId !== instanceId))
  );
};
