// @effect-diagnostics-next-line nodeBuiltinImport:off -- Claude names its Keychain item after a synchronous hash of the config folder.
import * as NodeCrypto from "node:crypto";

import { usageAccountKey } from "@t3tools/provider-core/server/usageLimits";
import { collectStreamAsString } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { timeoutProcess } from "@t3tools/shared/processDeadline";
import { claudeOAuthTokenExpiry } from "./claudeOAuthToken.ts";

const KEYCHAIN_SERVICE = "Claude Code-credentials";
// Claude Code's Keychain item is readable by `security` without a prompt; a dialog still ends here.
const KEYCHAIN_READ_TIMEOUT_MS = 5_000;
// `security` exits with the low byte of its status; this is errSecItemNotFound.
const KEYCHAIN_ITEM_NOT_FOUND = 44;
const CREDENTIALS_FILE = ".credentials.json";

/** Decode the saved login metadata without carrying OAuth tokens into the application. */
const LoginCredentials = Schema.Struct({
  claudeAiOauth: Schema.optional(
    Schema.Struct({
      refreshTokenExpiresAt: Schema.optional(Schema.Number),
      organizationUuid: Schema.optional(Schema.String),
      accountUuid: Schema.optional(Schema.String),
    }),
  ),
});
const decodeLoginCredentials = Schema.decodeUnknownOption(Schema.fromJsonString(LoginCredentials));

/**
 * The Keychain service Claude Code uses for a config folder. The default folder has no suffix; a
 * folder set through `CLAUDE_CONFIG_DIR` adds the first 8 hex characters of the SHA-256 of that value.
 */
export const claudeKeychainService = (claudeConfigDir: string | undefined): string => {
  const configured = claudeConfigDir?.trim();
  if (!configured) return KEYCHAIN_SERVICE;
  const digest = NodeCrypto.createHash("sha256")
    .update(configured.normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `${KEYCHAIN_SERVICE}-${digest}`;
};

export function claudeCredentialPayer(document: string) {
  const oauth = Option.getOrUndefined(decodeLoginCredentials(document))?.claudeAiOauth;
  return {
    workspaceId: oauth?.organizationUuid?.trim(),
    accountKey: usageAccountKey(oauth?.accountUuid),
  };
}

/** Parses a saved login document and keeps only when its refresh token stops working. */
export const parseClaudeLoginExpiry = (document: string): string | undefined => {
  const expiresAt = Option.getOrUndefined(decodeLoginCredentials(document))?.claudeAiOauth
    ?.refreshTokenExpiresAt;
  if (expiresAt === undefined || !Number.isFinite(expiresAt) || expiresAt <= 0) return undefined;
  return Option.match(DateTime.make(expiresAt), {
    onNone: () => undefined,
    onSome: DateTime.formatIso,
  });
};

/** The Keychain did not say whether it holds a login, for instance because it is locked. */
export class ClaudeKeychainRefusedError extends Schema.TaggedError<ClaudeKeychainRefusedError>()(
  "ClaudeKeychainRefusedError",
  { exitCode: Schema.Number },
) {
  override get message(): string {
    return `The macOS Keychain refused to look up Claude's login (exit code ${this.exitCode}).`;
  }
}

const readKeychainItem = Effect.fn("claudeLoginExpiry.readKeychainItem")(function* (
  service: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // `-w` prints the secret; it is parsed in memory and never logged, returned or stored.
  const command = ChildProcess.make("security", ["find-generic-password", "-s", service, "-w"], {
    forceKillAfter: "1 second",
  });
  return yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(command);
    const [stdout, exitCode] = yield* Effect.all(
      [collectStreamAsString(child.stdout), child.exitCode.pipe(Effect.map(Number))],
      { concurrency: "unbounded" },
    );
    if (exitCode === 0) return Option.some(stdout);
    if (exitCode === KEYCHAIN_ITEM_NOT_FOUND) return Option.none<string>();
    return yield* new ClaudeKeychainRefusedError({ exitCode });
  }).pipe(Effect.scoped, timeoutProcess(KEYCHAIN_READ_TIMEOUT_MS));
});

const readCredentialsFile = Effect.fn("claudeLoginExpiry.readCredentialsFile")(function* (
  configDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(configDir, CREDENTIALS_FILE));
});

/** Where a Claude config folder's saved credentials live. */
export interface ClaudeCredentialStore {
  readonly configDir: string;
  /** The `CLAUDE_CONFIG_DIR` Claude runs with, undefined for the default folder. */
  readonly claudeConfigDirEnv: string | undefined;
}

/**
 * The saved credentials document Claude is using, or none when nothing is saved. Fails when the
 * Keychain or the file could not be read, since that says nothing about the login it holds.
 */
export const confirmClaudeCredentials = Effect.fn("claudeLoginExpiry.confirmCredentials")(
  function* (
    store: ClaudeCredentialStore,
  ): Effect.fn.Return<
    Option.Option<string>,
    Cause.TimeoutError | PlatformError.PlatformError | ClaudeKeychainRefusedError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    const savedInFile = readCredentialsFile(store.configDir).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
    if ((yield* HostProcess.Platform) === "darwin") {
      const stored = yield* readKeychainItem(claudeKeychainService(store.claudeConfigDirEnv)).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
        // Claude keeps its login in the file when the Keychain refuses it, as in an SSH session.
        Effect.catchTags({
          ClaudeKeychainRefusedError: (refused) =>
            savedInFile.pipe(Effect.filterOrFail(Option.isSome, () => refused)),
        }),
      );
      // The Keychain holds the login Claude is using; a file left by an older login must not outvote it.
      if (Option.isSome(stored)) return stored;
    }
    return yield* savedInFile;
  },
);

/** `confirmClaudeCredentials` for a best guess: the file's login, or none, when a read fails. */
export const readClaudeCredentials = (store: ClaudeCredentialStore) =>
  confirmClaudeCredentials(store).pipe(
    Effect.catch(() => readCredentialsFile(store.configDir).pipe(Effect.option)),
  );

/**
 * When a Claude subscription login lapses, from the saved login itself. Never runs `claude`, which
 * could refresh the login and race other processes. Unknown (undefined) when the login is
 * missing, unreadable, held by a manually supplied token, or the read times out.
 */
export const readClaudeLoginExpiry = Effect.fn("claudeLoginExpiry.read")(function* (
  input: ClaudeCredentialStore & {
    readonly environment: NodeJS.ProcessEnv;
    readonly tokenMetadata?: ClaudeSettings["oauthToken"];
  },
): Effect.fn.Return<
  string | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const token = input.environment.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (token) return claudeOAuthTokenExpiry(token, input.tokenMetadata);
  const document = yield* readClaudeCredentials(input);
  return Option.isSome(document) ? parseClaudeLoginExpiry(document.value) : undefined;
});
