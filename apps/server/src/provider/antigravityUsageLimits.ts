import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import type { AcpSessionRuntime } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { isQualifiedAntigravityRelease } from "./acp/AntigravityAcpSupport.ts";
import { antigravityAuthUsesBrowser, antigravityTokenFileName } from "./antigravityAuthSupport.ts";

const MAX_REPORT_LENGTH = 64_000;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
const decodeTokenFile = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      client_id: Schema.optional(Schema.NonEmptyString),
      client_secret: Schema.optional(Schema.NonEmptyString),
      refresh_token: Schema.optional(Schema.NonEmptyString),
      project_id: Schema.optional(Schema.String),
    }),
  ),
);
const decodeTokenResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ access_token: Schema.NonEmptyString }),
);
const decodeUserInfo = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.NonEmptyString }));

function supportsAntigravityAcpQuota(version: string | null | undefined): boolean {
  return isQualifiedAntigravityRelease(version);
}

export function unavailableAntigravityLimits(
  checkedAt: string,
  reason: "unsupported" | "probeFailed",
): ServerProviderUsageLimits {
  return { ...makeUnavailableUsageLimits({ checkedAt, reason }), source: "antigravity-acp" };
}

function groupScope(group: string): ServerProviderUsageWindow["scope"] {
  if (/^gemini(?: models)?$/i.test(group)) return "gemini-default";
  if (/^gemini(?: 4)? argon(?: models)?$/i.test(group)) return "gemini-argon";
  if (/^claude (?:and|&) gpt(?: models)?$/i.test(group)) return "third-party";
  return "unknown";
}

/** The managed ACP runtime formats percentages and reset clocks under its Quota Limits heading. */
export function parseAntigravityUsageReport(
  report: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const windows: ServerProviderUsageWindow[] = [];
  let group = "";
  let limits = false;
  for (const line of report.split(/\r?\n/)) {
    if (line.startsWith("#")) {
      limits = line === "### Quota Limits";
      group = "";
      continue;
    }
    if (!limits) continue;
    const heading = /^- \*\*(.+)\*\*$/.exec(line);
    if (heading) {
      group = heading[1]!.trim();
      continue;
    }
    const row = /^  - \*\*(.+?):\*\* (\d{1,3})% remaining(?: \(resets (.+)\))?$/.exec(line);
    if (!row || !group || Number(row[2]) > 100) continue;
    const bucket = row[1]!;
    const scope = groupScope(group);
    const kind = /weekly|\bweek\b/i.test(bucket)
      ? "weekly"
      : /\b(?:5|five)[ -]?(?:h|hours?)\b/i.test(bucket)
        ? "session"
        : "other";
    const family = scope === "gemini-default" ? "gemini" : scope === "third-party" ? "3p" : scope;
    const slug = (value: string) => encodeURIComponent(value.toLowerCase());
    const prefix = scope === "unknown" ? `group-${slug(group)}` : family;
    const id = `${prefix}-${kind === "session" ? "5h" : kind === "weekly" ? "weekly" : slug(bucket)}`;
    const windowDurationMins = kind === "weekly" ? 10_080 : kind === "session" ? 300 : undefined;
    const resetMs = row[3] ? Date.parse(row[3]) : NaN;
    const usedPercent = 100 - Number(row[2]);
    // Idle buckets have rolling full-window clocks; the ACP report rounds resets to the minute.
    const idle =
      usedPercent === 0 &&
      windowDurationMins !== undefined &&
      Math.abs(resetMs - Date.parse(checkedAt) - windowDurationMins * 60_000) <= 60_000;
    windows.push({
      id,
      kind,
      scope,
      usedPercent,
      observedAt: checkedAt,
      label: `${group} · ${bucket}`,
      ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
      ...(Number.isFinite(resetMs) && resetMs > 0 && !idle
        ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetMs)) }
        : {}),
    });
  }
  return windows.length
    ? { ...makeUsageLimits({ checkedAt, windows }), source: "antigravity-acp" }
    : unavailableAntigravityLimits(checkedAt, "probeFailed");
}

type QuotaRuntime = Pick<
  AcpSessionRuntime["Service"],
  "getEvents" | "drainEvents" | "start" | "prompt"
>;

/** Only the advertised, built-in command on the qualified managed runtime bypasses model dispatch. */
export const readAntigravityAcpQuota = Effect.fn("readAntigravityAcpQuota")(function* (
  runtime: QuotaRuntime,
) {
  const commandsReady = yield* Deferred.make<"supported" | "unsupported" | "terminated">();
  let collecting = false;
  let report: string | undefined = "";
  yield* runtime.getEvents().pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event._tag === "EventStreamBarrier") {
          yield* Deferred.succeed(event.acknowledge, undefined);
        } else if (event._tag === "AvailableCommandsUpdated") {
          yield* Deferred.succeed(
            commandsReady,
            event.availableCommands.some((command) => command.name === "usage")
              ? "supported"
              : "unsupported",
          );
        } else if (event._tag === "ConnectionTerminated") {
          yield* Deferred.succeed(commandsReady, "terminated");
        } else if (collecting && event._tag === "ContentDelta" && report !== undefined) {
          report =
            report.length + event.text.length <= MAX_REPORT_LENGTH
              ? report + event.text
              : undefined;
        }
      }),
    ),
    Effect.ensuring(Deferred.succeed(commandsReady, "terminated")),
    Effect.forkScoped,
  );
  const started = yield* runtime.start();
  if (!supportsAntigravityAcpQuota(started.initializeResult.agentInfo?.version)) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return unavailableAntigravityLimits(checkedAt, "unsupported");
  }
  // Antigravity announces commands after session/new. The driver owns the probe timeout.
  const commands = yield* Deferred.await(commandsReady);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (commands === "terminated") {
    return unavailableAntigravityLimits(checkedAt, "probeFailed");
  }
  if (commands !== "supported") {
    return unavailableAntigravityLimits(checkedAt, "unsupported");
  }
  collecting = true;
  const result = yield* runtime.prompt({ prompt: [{ type: "text", text: "/usage" }] });
  yield* runtime.drainEvents;
  return result.stopReason === "end_turn" && report !== undefined
    ? parseAntigravityUsageReport(report, checkedAt)
    : unavailableAntigravityLimits(checkedAt, "probeFailed");
}, Effect.scoped);

interface CredentialKey {
  readonly profileDirectory: string;
  readonly fingerprint: string;
  readonly generation: number;
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* <
  E,
>(input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly readQuota: (profileDirectory: string) => Effect.Effect<ServerProviderUsageLimits, E>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digester = yield* Digest.Digest;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const ownerLock = yield* Semaphore.make(1);
  let generation = 0;
  let cachedOwner:
    | {
        readonly key: CredentialKey;
        readonly account: string;
        readonly confirmed: boolean;
        readonly resolved: boolean;
        readonly refreshAt: number;
      }
    | undefined;
  const tokenFile = antigravityAuthUsesBrowser(input.authMethod)
    ? antigravityTokenFileName(input.authMethod)
    : undefined;

  const hash = (text: string) =>
    digester.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
  const readCredential = Effect.fn("AntigravityUsageProbe.readCredential")(
    function* () {
      if (!tokenFile) return undefined;
      const profileDirectory = input.profileDirectory;
      const startedGeneration = generation;
      const contents = yield* fs.readFileString(
        path.join(profileDirectory, "antigravity-acp", tokenFile),
      );
      if (!contents.trim()) return undefined;
      const token = yield* decodeTokenFile(contents).pipe(Effect.orElseSucceed(() => undefined));
      const fingerprint = yield* hash(
        token?.refresh_token !== undefined
          ? `${token.client_id ?? ""}\0${token.refresh_token}\0${token.project_id ?? ""}`
          : `native-credential\0${contents}`,
      );
      return {
        token,
        key: { profileDirectory, fingerprint, generation: startedGeneration },
      };
    },
    Effect.orElseSucceed(() => undefined),
  );
  const isActiveProfile = (key: CredentialKey) =>
    key.profileDirectory === input.profileDirectory && key.generation === generation;
  const isCurrent = (key: CredentialKey, current: CredentialKey | undefined) =>
    isActiveProfile(key) && Equal.equals(key, current);
  const request = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
      Effect.flatMap((response) => response.json),
    );
  // "identity" (quota display and dedupe) keeps a resolved Google account until the credential
  // changes; "confirm" (Auto routing) re-checks that the credential still refreshes.
  const readOwner = Effect.fn("AntigravityUsageProbe.readOwner")(function* (
    { key, token }: NonNullable<Effect.Success<ReturnType<typeof readCredential>>>,
    purpose: "identity" | "confirm",
  ) {
    if (!token?.client_id || !token.client_secret || !token.refresh_token)
      return { account: key.fingerprint, confirmed: false };
    const now = yield* Clock.currentTimeMillis;
    const previous = Equal.equals(cachedOwner?.key, key) ? cachedOwner : undefined;
    if (previous && (previous.refreshAt > now || (purpose === "identity" && previous.resolved)))
      return previous;
    const fallback = previous?.account ?? key.fingerprint;
    // /usage omits the owner. The Google subject lets Auto recognize the same allowance on different machines.
    const owner = yield* request(
      HttpClientRequest.post("https://oauth2.googleapis.com/token").pipe(
        HttpClientRequest.bodyUrlParams({
          client_id: token.client_id,
          client_secret: token.client_secret,
          refresh_token: token.refresh_token,
          grant_type: "refresh_token",
        }),
      ),
    ).pipe(
      Effect.flatMap(decodeTokenResponse),
      Effect.flatMap(({ access_token }) =>
        request(
          HttpClientRequest.get("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
            HttpClientRequest.setHeaders({ Authorization: `Bearer ${access_token}` }),
          ),
        ).pipe(
          Effect.flatMap(decodeUserInfo),
          Effect.flatMap(({ id }) => hash(`google-account\0${id}`)),
          Effect.timeout("2 seconds"),
          Effect.map((account) => ({ account, resolved: true })),
          Effect.orElseSucceed(() => ({
            account: fallback,
            resolved: previous?.resolved === true,
          })),
        ),
      ),
      Effect.timeout("5 seconds"),
      Effect.map((owner) => ({ ...owner, confirmed: true })),
      Effect.orElseSucceed(() => ({
        account: fallback,
        confirmed: false,
        resolved: previous?.resolved === true,
      })),
    );
    const settled = owner.confirmed && owner.resolved;
    const reading = { ...owner, key, refreshAt: now + (settled ? 5 * 60_000 : 15_000) };
    if (isActiveProfile(key)) {
      cachedOwner = reading;
    }
    return reading;
  }, ownerLock.withPermits(1));
  const unavailable = (reason: "unsupported" | "probeFailed") =>
    DateTime.now.pipe(
      Effect.map((now) => unavailableAntigravityLimits(DateTime.formatIso(now), reason)),
    );
  // The managed binary unpacks on startup, so a recent read is reusable for the same credential.
  // A failed read is not kept, so the next refresh retries at once.
  const quotas = yield* Cache.makeWith(
    ({ profileDirectory }: CredentialKey) => input.readQuota(profileDirectory),
    { capacity: 1, timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : 0) },
  );
  return {
    probe: Effect.gen(function* () {
      const credential = yield* readCredential();
      if (!credential || !isActiveProfile(credential.key)) return yield* unavailable("unsupported");
      const [quota, owner] = yield* Effect.all(
        [
          Cache.get(quotas, credential.key).pipe(Effect.catch(() => unavailable("probeFailed"))),
          readOwner(credential, "identity"),
        ],
        { concurrency: 2 },
      );
      const current = yield* readCredential();
      return isCurrent(credential.key, current?.key)
        ? { ...quota, credentialFingerprint: owner.account }
        : yield* unavailable("unsupported");
    }),
    confirmCredentialOwner: Effect.fn("AntigravityUsageProbe.confirmCredentialOwner")(function* (
      expected: string,
    ) {
      const credential = yield* readCredential();
      if (!credential || !isActiveProfile(credential.key)) return false;
      const owner = yield* readOwner(credential, "confirm");
      if (!owner.confirmed || owner.account !== expected) return false;
      const current = yield* readCredential();
      return isCurrent(credential.key, current?.key);
    }),
    clear: Effect.sync(() => {
      generation++;
      cachedOwner = undefined;
    }).pipe(Effect.andThen(Cache.invalidateAll(quotas))),
  };
});
