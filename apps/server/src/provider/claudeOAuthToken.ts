// @effect-diagnostics-next-line nodeBuiltinImport:off -- only a token fingerprint belongs in settings.
import * as NodeCrypto from "node:crypto";

import {
  CLAUDE_OAUTH_TOKEN_MAX_LENGTH,
  CLAUDE_OAUTH_TOKEN_PATTERN,
  CLAUDE_OAUTH_TOKEN_PREFIX,
  ClaudeOAuthTokenInvalidExpiresAtError,
  ClaudeOAuthTokenInvalidTokenError,
  ClaudeOAuthTokenNotClaudeInstanceError,
  ClaudeOAuthTokenUnknownInstanceError,
  type ClaudeOAuthTokenInstanceStatus,
  type ClaudeOAuthTokenStatusResult,
  type SetClaudeOAuthTokenRequest,
  type SetClaudeOAuthTokenResult,
} from "@t3tools/contracts/provider";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { defaultInstanceDriver } from "../policy/managedProviders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { providerEnvironmentSecretName } from "../settingsSecrets.ts";

const TOKEN_VARIABLE = "CLAUDE_CODE_OAUTH_TOKEN";
const TOKEN_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const FINGERPRINT_PREFIX_LENGTH = 12;
const MIN_EXPIRY_YEAR = 1970;
const MAX_EXPIRY_YEAR = 9999;
const MAX_EXPIRY_UTC_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

const textDecoder = new TextDecoder();
const fingerprint = (token: string) => NodeCrypto.createHash("sha256").update(token).digest("hex");
export const claudeOAuthTokenProfileId = (environment: NodeJS.ProcessEnv) => {
  const token = environment.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  return token ? `oauth-token:${fingerprint(token).slice(0, 16)}` : undefined;
};
const decodeConfig = Schema.decodeUnknownSync(ClaudeSettings);
const decodeConfigOption = Schema.decodeUnknownOption(ClaudeSettings);
const isProviderInstanceId = Schema.is(ProviderInstanceId);

const daysInMonth = (year: number, month: number): number => {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
};

const isValidCalendarDate = (year: number, month: number, day: number): boolean =>
  year >= MIN_EXPIRY_YEAR &&
  year <= MAX_EXPIRY_YEAR &&
  month >= 1 &&
  month <= 12 &&
  day >= 1 &&
  day <= daysInMonth(year, month);

export const validateClaudeOAuthToken = (
  token: string,
): Effect.Effect<string, ClaudeOAuthTokenInvalidTokenError> => {
  if (token.length > CLAUDE_OAUTH_TOKEN_MAX_LENGTH) {
    return Effect.fail(new ClaudeOAuthTokenInvalidTokenError({ reason: "too_long" }));
  }
  if (!CLAUDE_OAUTH_TOKEN_PATTERN.test(token)) {
    return Effect.fail(new ClaudeOAuthTokenInvalidTokenError({ reason: "invalid_format" }));
  }
  return Effect.succeed(token);
};

export const parseClaudeOAuthTokenExpiresAt = (
  value: string,
  nowMs: number,
): Effect.Effect<string, ClaudeOAuthTokenInvalidExpiresAtError> => {
  let parsedMs: number | undefined;

  const dateOnly = ISO_DATE_ONLY_PATTERN.exec(value);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (isValidCalendarDate(year, month, day)) {
      parsedMs = Date.UTC(year, month - 1, day);
    }
  } else {
    const dateTime = ISO_DATETIME_PATTERN.exec(value);
    if (dateTime !== null) {
      const year = Number(dateTime[1]);
      const month = Number(dateTime[2]);
      const day = Number(dateTime[3]);
      const hour = Number(dateTime[4]);
      const minute = Number(dateTime[5]);
      const second = Number(dateTime[6]);
      const offsetZone = dateTime[8]!;
      const offsetValid =
        offsetZone === "Z" || (Number(dateTime[10]) <= 23 && Number(dateTime[11]) <= 59);
      if (
        isValidCalendarDate(year, month, day) &&
        hour <= 23 &&
        minute <= 59 &&
        second <= 59 &&
        offsetValid
      ) {
        const candidate = Date.parse(value);
        if (Number.isFinite(candidate) && candidate <= MAX_EXPIRY_UTC_MS) {
          parsedMs = candidate;
        }
      }
    }
  }

  if (parsedMs === undefined) {
    return Effect.fail(new ClaudeOAuthTokenInvalidExpiresAtError({ reason: "malformed" }));
  }
  if (parsedMs <= nowMs) {
    return Effect.fail(new ClaudeOAuthTokenInvalidExpiresAtError({ reason: "in_past" }));
  }
  return Effect.succeed(DateTime.formatIso(DateTime.makeUnsafe(parsedMs)));
};

export class ClaudeOAuthTokenOutput {
  private pending = "";
  private capturing = false;
  private captured = "";
  private oversized = false;
  private token: string | undefined;
  private escape = "";

  write(data: string): string {
    let safe = "";
    for (const character of data) {
      if (this.escape || character === "\x1b") {
        this.escape += character;
        const complete =
          this.escape.length > 1 &&
          (this.escape[1] === "["
            ? this.escape.length > 2 && /[@-~]/.test(character)
            : this.escape[1] === "]"
              ? character === "\x07" || this.escape.endsWith("\x1b\\")
              : true);
        if (complete) {
          safe += this.escape.replace(/sk-ant-oat01-[A-Za-z0-9_-]+/g, "••••");
          this.escape = "";
        }
        continue;
      }
      if (this.capturing) {
        if (/^[A-Za-z0-9_-]$/.test(character)) {
          if (this.captured.length < CLAUDE_OAUTH_TOKEN_MAX_LENGTH) this.captured += character;
          else this.oversized = true;
          continue;
        }
        this.finishToken();
      }
      this.pending += character;
      while (this.pending && !CLAUDE_OAUTH_TOKEN_PREFIX.startsWith(this.pending)) {
        safe += this.pending[0];
        this.pending = this.pending.slice(1);
      }
      if (this.pending === CLAUDE_OAUTH_TOKEN_PREFIX) {
        safe += "••••";
        this.pending = "";
        this.capturing = true;
        this.captured = CLAUDE_OAUTH_TOKEN_PREFIX;
        this.oversized = false;
      }
    }
    return safe;
  }

  finish(): { readonly output: string; readonly token: string | undefined } {
    this.finishToken();
    const output = this.pending;
    this.pending = "";
    const token = this.token;
    this.token = undefined;
    return { output, token };
  }

  private finishToken(): void {
    if (
      this.capturing &&
      !this.oversized &&
      this.captured.length > CLAUDE_OAUTH_TOKEN_PREFIX.length
    )
      this.token = this.captured;
    this.capturing = false;
    this.captured = "";
  }
}

export function withClaudeOAuthToken(
  instance: ProviderInstanceConfig,
  token?: string,
  issuedAt?: number,
  expiresAt?: string,
): ProviderInstanceConfig {
  const { oauthToken: _previousToken, ...config } = decodeConfig(instance.config ?? {});
  return {
    ...instance,
    environment: [
      ...(instance.environment ?? []).filter((variable) => variable.name !== TOKEN_VARIABLE),
      { name: TOKEN_VARIABLE, value: token ?? "", sensitive: token !== undefined },
    ],
    config: {
      ...config,
      ...(token !== undefined && issuedAt !== undefined
        ? {
            oauthToken: {
              issuedAt: DateTime.formatIso(DateTime.makeUnsafe(issuedAt)),
              expiresAt:
                expiresAt ?? DateTime.formatIso(DateTime.makeUnsafe(issuedAt + TOKEN_YEAR_MS)),
              fingerprint: fingerprint(token),
            },
          }
        : {}),
    },
  };
}

export const saveClaudeOAuthToken = Effect.fn("ClaudeOAuthToken.save")(function* (
  instanceId: ProviderInstanceId,
  token: string | undefined,
  options?: {
    readonly expiresAt?: string | undefined;
    readonly hooks?: ServerSettings.SettingsWriteHooks | undefined;
  },
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const issuedAt = yield* Clock.currentTimeMillis;
  return yield* settings.updateProviderInstance(
    (current) => {
      const instance =
        current.providerInstances[instanceId] ??
        (instanceId === DEFAULT_CLAUDE_INSTANCE_ID ? { driver: CLAUDE_DRIVER_KIND } : undefined);
      if (!instance || instance.driver !== CLAUDE_DRIVER_KIND) return undefined;
      return {
        operation: "upsert",
        instanceId,
        instance: withClaudeOAuthToken(instance, token, issuedAt, options?.expiresAt),
      };
    },
    {},
    options?.hooks,
  );
});

const storedClaudeTokenMatches = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig,
  expectedFingerprint: string,
  secretStore: ServerSecretStore.ServerSecretStore["Service"],
) {
  const tokenVariable = instance.environment?.findLast(
    (variable) => variable.name === TOKEN_VARIABLE,
  );
  if (tokenVariable === undefined || !tokenVariable.sensitive) return false;
  if (tokenVariable.valueRedacted === true) {
    const storedBytes = yield* secretStore
      .get(providerEnvironmentSecretName(instanceId, TOKEN_VARIABLE))
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isNone(storedBytes) || storedBytes.value.byteLength === 0) return false;
    return fingerprint(textDecoder.decode(storedBytes.value)) === expectedFingerprint;
  }
  return (
    typeof tokenVariable.value === "string" &&
    tokenVariable.value.length > 0 &&
    fingerprint(tokenVariable.value) === expectedFingerprint
  );
});

export const installClaudeOAuthToken = Effect.fn("ClaudeOAuthToken.install")(function* (
  input: SetClaudeOAuthTokenRequest,
): Effect.fn.Return<
  SetClaudeOAuthTokenResult,
  | ClaudeOAuthTokenUnknownInstanceError
  | ClaudeOAuthTokenNotClaudeInstanceError
  | ClaudeOAuthTokenInvalidTokenError
  | ClaudeOAuthTokenInvalidExpiresAtError
  | Effect.Error<ServerSettings.ServerSettingsService["Service"]["getSettings"]>,
  ServerSettings.ServerSettingsService | ServerSecretStore.ServerSecretStore
> {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const rawToken = yield* validateClaudeOAuthToken(Redacted.value(input.token));
  const issuedAt = yield* Clock.currentTimeMillis;
  const normalizedExpiresAt =
    input.expiresAt !== undefined
      ? yield* parseClaudeOAuthTokenExpiresAt(input.expiresAt, issuedAt)
      : undefined;

  if (!isProviderInstanceId(input.instanceId)) {
    return yield* new ClaudeOAuthTokenUnknownInstanceError({ instanceId: input.instanceId });
  }
  const instanceId = input.instanceId;
  const nextFingerprint = fingerprint(rawToken);

  type PrepareOutcome =
    | { readonly _tag: "installed" }
    | { readonly _tag: "unchanged" }
    | { readonly _tag: "unknown" }
    | { readonly _tag: "not_claude"; readonly driver: ProviderDriverKind };

  const outcomeRef = yield* Ref.make<PrepareOutcome>({ _tag: "unknown" });

  // Runs inside ClaudeOAuthToken.install's span under the settings write semaphore so
  // instance validation, unchanged short-circuiting, and writes serialize together.
  const prepare = Effect.fnUntraced(function* (
    current: Effect.Success<ServerSettings.ServerSettingsService["Service"]["getSettings"]>,
  ) {
    const defaultDriver = defaultInstanceDriver(instanceId);
    const instance =
      current.providerInstances[instanceId] ??
      (defaultDriver !== undefined ? { driver: defaultDriver } : undefined);
    if (instance === undefined) {
      yield* Ref.set(outcomeRef, { _tag: "unknown" });
      return undefined;
    }
    if (instance.driver !== CLAUDE_DRIVER_KIND) {
      yield* Ref.set(outcomeRef, { _tag: "not_claude", driver: instance.driver });
      return undefined;
    }
    const storedMetadata = Option.getOrUndefined(
      Option.map(decodeConfigOption(instance.config ?? {}), (config) => config.oauthToken),
    );
    const expiryUnchanged =
      normalizedExpiresAt === undefined || storedMetadata?.expiresAt === normalizedExpiresAt;
    if (
      storedMetadata?.fingerprint === nextFingerprint &&
      expiryUnchanged &&
      (yield* storedClaudeTokenMatches(instanceId, instance, nextFingerprint, secretStore))
    ) {
      yield* Ref.set(outcomeRef, { _tag: "unchanged" });
      return undefined;
    }
    yield* Ref.set(outcomeRef, { _tag: "installed" });
    return { patch: {} };
  });

  yield* saveClaudeOAuthToken(instanceId, rawToken, {
    expiresAt: normalizedExpiresAt,
    hooks: { prepare },
  });

  const outcome = yield* Ref.get(outcomeRef);
  switch (outcome._tag) {
    case "unknown":
      return yield* new ClaudeOAuthTokenUnknownInstanceError({ instanceId: input.instanceId });
    case "not_claude":
      return yield* new ClaudeOAuthTokenNotClaudeInstanceError({
        instanceId: input.instanceId,
        driver: outcome.driver,
      });
    case "unchanged":
      return { instanceId, status: "unchanged" };
    case "installed":
      return { instanceId, status: "installed" };
  }
});

export const listClaudeOAuthTokenStatus = Effect.fn("ClaudeOAuthToken.listStatus")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const current = yield* settings.getSettings;

  const entries: Array<readonly [ProviderInstanceId, ProviderInstanceConfig]> = [];
  if (!Object.hasOwn(current.providerInstances, DEFAULT_CLAUDE_INSTANCE_ID)) {
    entries.push([DEFAULT_CLAUDE_INSTANCE_ID, { driver: CLAUDE_DRIVER_KIND }]);
  }
  for (const [id, instance] of Object.entries(current.providerInstances) as Array<
    [ProviderInstanceId, ProviderInstanceConfig]
  >) {
    if (instance.driver === CLAUDE_DRIVER_KIND) {
      entries.push([id, instance]);
    }
  }
  entries.sort(([left], [right]) => {
    if (left === DEFAULT_CLAUDE_INSTANCE_ID) return -1;
    if (right === DEFAULT_CLAUDE_INSTANCE_ID) return 1;
    return left.localeCompare(right);
  });

  const instances: Array<ClaudeOAuthTokenInstanceStatus> = entries.map(([instanceId, instance]) => {
    const metadata = Option.getOrUndefined(
      Option.map(decodeConfigOption(instance.config ?? {}), (config) => config.oauthToken),
    );
    const variable = instance.environment?.findLast((entry) => entry.name === TOKEN_VARIABLE);
    if (variable === undefined) {
      return { instanceId, tokenSet: false, fingerprintPrefix: null, expiresAt: null };
    }
    if (typeof variable.value !== "string") {
      return { instanceId, tokenSet: true, fingerprintPrefix: null, expiresAt: null };
    }
    if (variable.value.length === 0) {
      return { instanceId, tokenSet: false, fingerprintPrefix: null, expiresAt: null };
    }
    const tokenFingerprint = fingerprint(variable.value);
    return {
      instanceId,
      tokenSet: true,
      fingerprintPrefix: tokenFingerprint.slice(0, FINGERPRINT_PREFIX_LENGTH),
      expiresAt: claudeOAuthTokenExpiry(variable.value, metadata) ?? null,
    };
  });

  return { instances } satisfies ClaudeOAuthTokenStatusResult;
});

export function claudeOAuthTokenExpiry(
  token: string,
  metadata: ClaudeSettings["oauthToken"],
): string | undefined {
  if (!metadata || metadata.fingerprint !== fingerprint(token)) return undefined;
  return Number.isFinite(Date.parse(metadata.expiresAt)) ? metadata.expiresAt : undefined;
}
