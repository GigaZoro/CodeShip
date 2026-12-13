import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { SourceControlRepositoryVisibility } from "@t3tools/contracts/sourceControl";
import {
  VcsProcessExitError,
  type VcsError,
  type VcsProcessExitFailureKind,
} from "@t3tools/contracts/vcs";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { AzureCliInstallLocation } from "./azureCliLauncher.ts";
import {
  decodeAzureDevOpsPullRequestJson,
  decodeAzureDevOpsPullRequestListJson,
  type NormalizedAzureDevOpsPullRequestRecord,
} from "./azureDevOpsPullRequests.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

const DEFAULT_TIMEOUT_MS = 30_000;
/** Azure DevOps's Entra resource ID, matching `azext_devops`'s `get_token_from_az_login`. */
const AZURE_DEVOPS_RESOURCE_ID = "499b84ac-1321-427f-aa17-267ca6975798";
/** Cap multi-tenant verification probes; larger tenant lists stay inconclusive rather than spawning unboundedly. */
const MAX_TENANT_AUTH_PROBES = 8;

/**
 * Each az run starts Python, about a second of CPU, and reads the token cache every az command on
 * the machine shares, so the server's bursts starved the user's own az calls.
 */
export const AZ_PROCESS_CONCURRENCY = { key: "az", limit: 2 } as const;

const azureDevOpsCommandErrorFields = {
  operation: Schema.Literal("execute"),
  command: Schema.Literal("az"),
  cwd: Schema.String,
  argumentCount: NonNegativeInt,
  cause: Schema.Defect(),
};

export class AzureDevOpsCliUnavailableError extends Schema.TaggedError<AzureDevOpsCliUnavailableError>()(
  "AzureDevOpsCliUnavailableError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure CLI (`az`) with the Azure DevOps extension is required but not available on PATH.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsCliAuthenticationError extends Schema.TaggedError<AzureDevOpsCliAuthenticationError>()(
  "AzureDevOpsCliAuthenticationError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure DevOps CLI is not authenticated. Run `az devops login` and retry.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsCliRateLimitError extends Schema.TaggedError<AzureDevOpsCliRateLimitError>()(
  "AzureDevOpsCliRateLimitError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure DevOps API rate limit exceeded.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsPullRequestNotFoundError extends Schema.TaggedError<AzureDevOpsPullRequestNotFoundError>()(
  "AzureDevOpsPullRequestNotFoundError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Pull request not found. Check the PR number or URL and try again.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsCommandFailedError extends Schema.TaggedError<AzureDevOpsCommandFailedError>()(
  "AzureDevOpsCommandFailedError",
  azureDevOpsCommandErrorFields,
) {
  get detail(): string {
    return "Azure DevOps CLI command failed.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }

  static fromVcsError(
    context: {
      readonly operation: "execute";
      readonly command: "az";
      readonly cwd: string;
      readonly argumentCount: number;
    },
    cause: VcsError,
  ): AzureDevOpsCliError {
    const fields = { ...context, cause };

    if (
      cause._tag === "VcsProcessSpawnError" &&
      cause.cause instanceof PlatformError.PlatformError &&
      cause.cause.reason._tag === "NotFound" &&
      cause.cause.reason.pathOrDescriptor !== context.cwd &&
      cause.cause.reason.syscall !== "chdir"
    ) {
      return new AzureDevOpsCliUnavailableError(fields);
    }

    if (cause._tag === "VcsProcessExitError") {
      if (cause.failureKind === "authentication") {
        return new AzureDevOpsCliAuthenticationError(fields);
      }
      if (cause.failureKind === "rate-limited") {
        return new AzureDevOpsCliRateLimitError(fields);
      }
      if (cause.failureKind === "not-found") {
        return new AzureDevOpsPullRequestNotFoundError(fields);
      }
    }

    return new AzureDevOpsCommandFailedError(fields);
  }
}

const azureDevOpsDecodeErrorFields = {
  command: Schema.Literal("az"),
  cwd: Schema.String,
  outputLength: NonNegativeInt,
  cause: Schema.Defect(),
};

export class AzureDevOpsPullRequestListDecodeError extends Schema.TaggedError<AzureDevOpsPullRequestListDecodeError>()(
  "AzureDevOpsPullRequestListDecodeError",
  {
    operation: Schema.Literal("listPullRequests"),
    ...azureDevOpsDecodeErrorFields,
  },
) {
  get detail(): string {
    return "Azure DevOps CLI returned invalid PR list JSON.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class AzureDevOpsPullRequestDecodeError extends Schema.TaggedError<AzureDevOpsPullRequestDecodeError>()(
  "AzureDevOpsPullRequestDecodeError",
  {
    operation: Schema.Literal("getPullRequest"),
    ...azureDevOpsDecodeErrorFields,
  },
) {
  get detail(): string {
    return "Azure DevOps CLI returned invalid pull request JSON.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

const AzureDevOpsRepositoryDecodeOperation = Schema.Literals([
  "getRepositoryCloneUrls",
  "getDefaultBranch",
  "createRepository",
]);

export class AzureDevOpsRepositoryDecodeError extends Schema.TaggedError<AzureDevOpsRepositoryDecodeError>()(
  "AzureDevOpsRepositoryDecodeError",
  {
    operation: AzureDevOpsRepositoryDecodeOperation,
    ...azureDevOpsDecodeErrorFields,
  },
) {
  get detail(): string {
    return "Azure DevOps CLI returned invalid repository JSON.";
  }

  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export const AzureDevOpsCliError = Schema.Union([
  AzureDevOpsCliUnavailableError,
  AzureDevOpsCliAuthenticationError,
  AzureDevOpsCliRateLimitError,
  AzureDevOpsPullRequestNotFoundError,
  AzureDevOpsCommandFailedError,
  AzureDevOpsPullRequestListDecodeError,
  AzureDevOpsPullRequestDecodeError,
  AzureDevOpsRepositoryDecodeError,
]);
export type AzureDevOpsCliError = typeof AzureDevOpsCliError.Type;

export interface AzureDevOpsRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
}

export class AzureDevOpsCli extends Context.Service<
  AzureDevOpsCli,
  {
    readonly execute: (input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      /** The remote T3 selected; without one, the checkout's primary remote scopes the command. */
      readonly remoteUrl?: string;
      readonly stdin?: string;
    }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, AzureDevOpsCliError>;

    readonly listPullRequests: (input: {
      readonly cwd: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly state: "open" | "closed" | "merged" | "all";
      readonly limit?: number;
      readonly remoteUrl?: string;
    }) => Effect.Effect<ReadonlyArray<NormalizedAzureDevOpsPullRequestRecord>, AzureDevOpsCliError>;

    readonly getPullRequest: (input: {
      readonly cwd: string;
      readonly reference: string;
      readonly remoteUrl?: string;
    }) => Effect.Effect<NormalizedAzureDevOpsPullRequestRecord, AzureDevOpsCliError>;

    readonly getRepositoryCloneUrls: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly remoteUrl?: string;
    }) => Effect.Effect<AzureDevOpsRepositoryCloneUrls, AzureDevOpsCliError>;

    readonly createRepository: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly visibility: SourceControlRepositoryVisibility;
    }) => Effect.Effect<AzureDevOpsRepositoryCloneUrls, AzureDevOpsCliError>;

    readonly createPullRequest: (input: {
      readonly cwd: string;
      readonly baseBranch: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly target?: SourceControlProvider.SourceControlRefSelector;
      readonly title: string;
      readonly bodyFile: string;
      readonly draft?: boolean;
      readonly remoteUrl?: string;
    }) => Effect.Effect<void, AzureDevOpsCliError>;

    readonly getDefaultBranch: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly remoteUrl?: string;
    }) => Effect.Effect<string | null, AzureDevOpsCliError>;
  }
>()("@t3tools/source-control-azure-devops/server/AzureDevOpsCli") {}

function normalizeChangeRequestId(reference: string): string {
  const trimmed = reference.trim().replace(/^#/, "");
  const urlMatch = /(?:pullrequest|pull-request|pull|_pulls?)\/(\d+)(?:\D.*)?$/i.exec(trimmed);
  return urlMatch?.[1] ?? trimmed;
}

function toAzureStatus(state: "open" | "closed" | "merged" | "all"): string {
  switch (state) {
    case "open":
      return "active";
    case "closed":
      return "abandoned";
    case "merged":
      return "completed";
    case "all":
      return "all";
  }
}

const RawAzureDevOpsRepositorySchema = Schema.Struct({
  name: TrimmedNonEmptyString,
  webUrl: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
  project: Schema.optional(
    Schema.Struct({
      name: TrimmedNonEmptyString,
    }),
  ),
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
});

function normalizeDefaultBranch(value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/^refs\/heads\//, "") ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRepositoryCloneUrls(
  raw: Schema.Schema.Type<typeof RawAzureDevOpsRepositorySchema>,
): AzureDevOpsRepositoryCloneUrls {
  const projectName = raw.project?.name.trim();
  return {
    nameWithOwner: projectName ? `${projectName}/${raw.name}` : raw.name,
    url: raw.remoteUrl,
    sshUrl: raw.sshUrl,
  };
}

function parseRepositorySpecifier(repository: string): {
  readonly project: string | null;
  readonly name: string;
} {
  const parts: Array<string> = [];
  for (const part of repository.split("/")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
  }
  return {
    project: parts.length > 1 ? (parts.at(-2) ?? null) : null,
    name: parts.at(-1) ?? repository.trim(),
  };
}

function decodeAzureDevOpsJson<S extends Schema.Top>(
  raw: string,
  schema: S,
  operation: typeof AzureDevOpsRepositoryDecodeOperation.Type,
  cwd: string,
): Effect.Effect<S["Type"], AzureDevOpsRepositoryDecodeError, S["DecodingServices"]> {
  return Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
    Effect.mapError(
      (cause) =>
        new AzureDevOpsRepositoryDecodeError({
          operation,
          command: "az",
          cwd,
          outputLength: raw.length,
          cause,
        }),
    ),
  );
}

/** The remote that scopes `az` when T3 selected none, from `git remote -v` output. */
export function primaryRemoteUrl(output: string) {
  if (!output.endsWith("\n")) return null;
  const remotes = new Map<string, string>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/u.exec(trimmed);
    if (!match?.[1] || !match[2]) return null;
    if (match[3] === "fetch" && !remotes.has(match[1])) remotes.set(match[1], match[2]);
  }
  // Match the provider context SourceControlProviderRegistry binds, and `az`'s own detection.
  return (
    remotes.get("origin") ??
    [...remotes.values()].find((url) => scopeFromRemoteUrl(url) !== null) ??
    null
  );
}

function scopeFromRemoteUrl(remote: string) {
  try {
    const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/u.exec(remote);
    const url = new URL(
      remote.includes("://") ? remote : scp ? `ssh://${scp[1]}/${scp[2]}` : remote,
    );
    if (url.search || url.hash) return null;
    const legacy = url.hostname.endsWith(".visualstudio.com");
    const parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
    let organization: string | undefined;
    if (
      url.protocol === "ssh:" &&
      (url.hostname === "ssh.dev.azure.com" || url.hostname === "vs-ssh.visualstudio.com")
    ) {
      if (parts.length !== 4 || parts.shift() !== "v3") return null;
      organization = parts.shift();
    } else if (url.protocol === "https:") {
      if (url.hostname === "dev.azure.com") organization = parts.shift();
      else {
        organization = /^([^.]+)\.visualstudio\.com$/u.exec(url.hostname)?.[1];
        if (!organization) return null;
        if (parts[0]?.toLowerCase() === "defaultcollection") parts.shift();
      }
      if (parts.length !== 3 || parts[1] !== "_git") return null;
      parts.splice(1, 1);
    } else return null;
    const [project, repository] = parts;
    if (!organization || !project || !repository) return null;
    // `az` replaces a value starting with `@` by the contents of that local file.
    if ([organization, project, repository].some((part) => /^@|[\p{Cc}/\\]/u.test(part))) {
      return null;
    }
    if (legacy && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u.test(organization))
      return null;
    return {
      // az keys organization-scoped credentials by the original host family.
      organization: legacy
        ? `https://${organization}.visualstudio.com`
        : `https://dev.azure.com/${encodeURIComponent(organization)}`,
      project,
      repository,
    };
  } catch {
    return null;
  }
}

const remoteOf = (input: { readonly remoteUrl?: string }) =>
  input.remoteUrl === undefined ? {} : { remoteUrl: input.remoteUrl };

const hasOption = (args: ReadonlyArray<string>, pattern: RegExp) =>
  args.some((arg) => pattern.test(arg));

/** Whether `az` would run `--detect true`, which inspects the checkout from wherever `az` runs. */
const detectsScope = (args: ReadonlyArray<string>) => {
  const detect = args.indexOf("--detect");
  return (
    args[0] !== "account" &&
    detect !== -1 &&
    args[detect + 1] === "true" &&
    !hasOption(args, /^(?:--organization|--org)(?:=|$)/u)
  );
};

/** Replaces `--detect true` with the scope of an Azure remote. */
export function scopeAzureCliArgs(
  args: ReadonlyArray<string>,
  remoteUrl: string,
): ReadonlyArray<string> {
  const scope = detectsScope(args) ? scopeFromRemoteUrl(remoteUrl) : null;
  if (!scope) return args;
  const scoped = [...args, "--organization", scope.organization];
  scoped[args.indexOf("--detect") + 1] = "false";
  // PR-ID commands and devops invoke accept only organization scope.
  const acceptsProject =
    args[0] === "repos" &&
    (args[1] === "show" ||
      args[1] === "create" ||
      (args[1] === "pr" && (args[2] === "list" || args[2] === "create")));
  if (!acceptsProject) return scoped;
  // Joined so a name starting with `-` stays the option's value.
  if (!hasOption(args, /^(?:--project|-p)(?:=|$)/u)) scoped.push(`--project=${scope.project}`);
  if (args[1] !== "create" && !hasOption(args, /^(?:--repository|-r)(?:=|$)/u)) {
    scoped.push(`--repository=${scope.repository}`);
  }
  return scoped;
}

const isGenericAzDevOpsLoginPrompt = (stderr: string): boolean =>
  stderr.toLowerCase().includes("az devops login");

const TRANSIENT_AZURE_ERROR =
  /\b(?:connectionerror|proxyerror|connecttimeout|readtimeout|connecttimeouterror|readtimeouterror|sslerror|chunkedencodingerror|maxretryerror|nameresolutionerror|newconnectionerror|remotedisconnected|gaierror|timeouterror|azureconnectionerror|servicerequesterror|status_nonetwork|status_transienterror|status_serviceunavailable|server_temporarily_unavailable|temporarily_unavailable|server_error|econnrefused|econnreset|econnaborted|etimedout|enetunreach|ehostunreach|eai_again|aadsts(?:90033|50000|50196|90024|90038|900382|900384))\b|requests\.exceptions\.timeout|\b(?:500|502|503|504|429)\s+(?:server|client)\s+error\b|\bhttp\s*(?:status:?\s*)?(?:500|502|503|504|429)\b|\b(?:bad gateway|service unavailable|gateway timeout|too many requests|internal server error|transient error)\b|max retries exceeded with url|failed to establish a new connection|failed to resolve|temporary failure in name resolution|nodename nor servname provided|name or service not known|no address associated with hostname|getaddrinfo failed|unable to connect to proxy|connection (?:refused|reset|aborted|broken|error|timed out)|read timed out|connect timed out|network is unreachable|network is unavailable|host is unreachable|no route to host|no network|no internet|remote end closed connection/i;

const POSITIVE_AZURE_AUTH_FAILURE =
  /\baadsts\d+\b|\b(?:invalid_grant|interaction_required|login_required|consent_required|invalid_client|unauthorized_client|invalid_tenant|bad_token|token_expired)\b|please run ['`"]?az login['`"]?|interactive authentication is needed|does not exist in msal token cache|can't find token from msal cache|no subscription found/i;

const POSITIVE_AZURE_ORG_AUTH_REJECTION =
  /\b(?:unauthorized|forbidden|tf400813)\b|\b(?:401|403)\s+client\s+error\b|\bhttp\s*(?:status:?\s*)?(?:401|403)\b|\bstatus(?:\s+code)?:?\s*(?:401|403)\b/i;

/**
 * `azext_devops` catches `BaseException` around MSAL refresh and org validation and falls back to
 * its generic login prompt. Require positive auth evidence before classifying as signed out so
 * offline windows, gateway 5xxs, Entra outages, and inconclusive probes stay transient.
 */
const isPositiveTokenAuthFailure = (stderr: string): boolean =>
  !TRANSIENT_AZURE_ERROR.test(stderr) && POSITIVE_AZURE_AUTH_FAILURE.test(stderr);

const isPositiveOrgAuthRejection = (stderr: string): boolean =>
  !TRANSIENT_AZURE_ERROR.test(stderr) &&
  (POSITIVE_AZURE_ORG_AUTH_REJECTION.test(stderr) || POSITIVE_AZURE_AUTH_FAILURE.test(stderr));

const RawAzureAccountListSchema = Schema.Array(
  Schema.Struct({
    tenantId: Schema.optional(Schema.NullOr(Schema.String)),
    isDefault: Schema.optional(Schema.NullOr(Schema.Boolean)),
    cloudName: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeAzureAccountList = Schema.decodeUnknownResult(
  Schema.fromJsonString(RawAzureAccountListSchema),
);

function normalizeOrganizationUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.startsWith("@")) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || url.search || url.hash) return null;
    return url.href.replace(/\/+$/u, "");
  } catch {
    return null;
  }
}

function organizationFromArgs(args: ReadonlyArray<string>): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--organization" || arg === "--org") {
      const value = args[index + 1];
      return value === undefined ? null : normalizeOrganizationUrl(value);
    }
    const match = /^(?:--organization|--org)=(.+)$/u.exec(arg);
    if (match?.[1]) return normalizeOrganizationUrl(match[1]);
  }
  return null;
}

/** Unique active-cloud tenant probes in `azext_devops` order: default (`null`) first, then explicit tenant IDs. */
function orderedActiveCloudTenantProbes(
  accounts: Schema.Schema.Type<typeof RawAzureAccountListSchema>,
): ReadonlyArray<string | null> {
  const activeCloud = accounts.find((account) => account.isDefault === true)?.cloudName ?? null;
  const scoped =
    activeCloud === null
      ? accounts
      : accounts.filter((account) => !account.cloudName || account.cloudName === activeCloud);
  let defaultTenant: string | null = null;
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const account of scoped) {
    const tenantId = account.tenantId?.trim();
    if (!tenantId || /^@|[\p{Cc}\s]/u.test(tenantId)) continue;
    if (account.isDefault === true && defaultTenant === null) defaultTenant = tenantId;
    if (!seen.has(tenantId)) {
      seen.add(tenantId);
      ordered.push(tenantId);
    }
  }
  if (defaultTenant !== null) {
    // Check default tenant without `--tenant` so managed-identity/Cloud Shell logins work too.
    return [null, ...ordered.filter((tenant) => tenant !== defaultTenant)];
  }
  return ordered.length === 0 ? [null] : ordered;
}

type GenericLoginVerification =
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "transient"; readonly cause?: VcsError };

const classifyAzFailure = (stderr: string): VcsProcessExitFailureKind | null => {
  const normalized = stderr.toLowerCase();
  if (normalized.includes("az devops login") || /please run '?az login'?/.test(normalized)) {
    return "authentication";
  }
  // Azure DevOps reports usage-limit throttling as TF400733, often without an HTTP status.
  if (normalized.includes("tf400733")) return "rate-limited";
  return normalized.includes("pull request") &&
    (normalized.includes("not found") || normalized.includes("does not exist"))
    ? "not-found"
    : null;
};

export interface AzureCliInvocation {
  readonly command: string;
  /** Arguments `az` needs before the caller's, to run the CLI in UTF-8 mode. */
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * `-X utf8` is the only way in: the launcher's `-I` implies `-E`, so `PYTHONUTF8` and
 * `PYTHONIOENCODING` are ignored, and the ANSI code page loses text `az` cannot encode.
 * Resolved once when the service is built: installing `az` later needs a restart.
 */
export const azureCliInvocation = Effect.fn("AzureDevOpsCli.invocation")(function* () {
  if ((yield* HostProcess.Platform) !== "win32") {
    return { command: "az", args: [] } satisfies AzureCliInvocation;
  }
  const resolveExecutable = yield* SpawnExecutableResolution;
  const env = yield* HostProcess.Environment;
  const launcher = yield* Effect.promise(async () => resolveExecutable("az", "win32", env));
  const installFor = yield* AzureCliInstallLocation;
  const install = launcher === undefined ? undefined : installFor(launcher);
  // Unrecognized installs (pipx's Scripts\az.exe) keep the launcher and today's decode.
  return install === undefined
    ? ({ command: "az", args: [] } satisfies AzureCliInvocation)
    : ({
        command: install.interpreter,
        args: ["-X", "utf8", "-IBm", "azure.cli"],
        // What the launcher sets before running this same interpreter.
        env: { AZ_INSTALLER: install.installer },
      } satisfies AzureCliInvocation);
});

/**
 * `--option=value` for free text. az replaces a value starting with `@` by that file's
 * contents; `@-` reads it from stdin instead, which reaches az wherever it runs (WSL included).
 */
export const textOption = (option: string, value: string) =>
  value.startsWith("@")
    ? { arg: `${option}=@-`, stdin: value }
    : { arg: `${option}=${value}`, stdin: undefined };

/** @public */
export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const invocation = yield* azureCliInvocation();

  const runAzProbe = (
    operation: string,
    cwd: string,
    probeArgs: ReadonlyArray<string>,
    timeoutMs: number,
  ) =>
    process.run({
      operation,
      command: invocation.command,
      args: [...invocation.args, ...probeArgs],
      concurrency: AZ_PROCESS_CONCURRENCY,
      cwd,
      ...(invocation.env === undefined ? {} : { env: invocation.env }),
      allowNonZeroExit: true,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });

  const resolveCheckoutRemoteUrl = (cwd: string, timeoutMs: number): Effect.Effect<string | null> =>
    process
      .run({
        operation: "AzureDevOpsCli.resolveScope",
        command: "git",
        args: ["remote", "-v"],
        cwd,
        env: {
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_OBJECT_DIRECTORY: undefined,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        },
        timeoutMs,
        maxOutputBytes: 64 * 1024,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((remotes) =>
          remotes.exitCode === 0 && !remotes.stdoutTruncated && !remotes.stdoutInvalidUtf8
            ? primaryRemoteUrl(remotes.stdout)
            : null,
        ),
        Effect.orElseSucceed(() => null),
      );

  const pendingVerifications = new Map<
    string,
    Deferred.Deferred<GenericLoginVerification | null>
  >();

  const probeGenericLoginPrompt = Effect.fn("AzureDevOpsCli.verifyGenericLoginPrompt")(function* (
    cwd: string,
    organization: string | null,
    timeoutMs: number,
  ): Effect.fn.Return<GenericLoginVerification> {
    const listed = yield* Effect.result(
      runAzProbe(
        "AzureDevOpsCli.verifyAccounts",
        cwd,
        [
          "account",
          "list",
          "--all",
          "--query",
          "[].{tenantId:tenantId,isDefault:isDefault,cloudName:cloudName}",
          "--only-show-errors",
          "--output",
          "json",
        ],
        timeoutMs,
      ),
    );
    if (Result.isFailure(listed)) {
      return { kind: "transient", cause: listed.failure };
    }
    if (listed.success.exitCode !== 0) {
      return isPositiveTokenAuthFailure(listed.success.stderr)
        ? { kind: "unauthenticated" }
        : { kind: "transient" };
    }
    if (listed.success.stdoutTruncated || listed.success.stdoutInvalidUtf8) {
      return { kind: "transient" };
    }
    const decoded = decodeAzureAccountList(listed.success.stdout.trim());
    if (!Result.isSuccess(decoded)) {
      return { kind: "transient" };
    }
    if (decoded.success.length === 0) {
      return { kind: "unauthenticated" };
    }

    const tenantProbes = orderedActiveCloudTenantProbes(decoded.success);
    if (tenantProbes.length > MAX_TENANT_AUTH_PROBES) {
      return { kind: "transient" };
    }
    const validTenants: Array<string | null> = [];
    for (const tenantId of tenantProbes) {
      const probed = yield* Effect.result(
        runAzProbe(
          "AzureDevOpsCli.verifyTokenRefresh",
          cwd,
          [
            "account",
            "get-access-token",
            "--resource",
            AZURE_DEVOPS_RESOURCE_ID,
            ...(tenantId === null ? [] : [`--tenant=${tenantId}`]),
            "--only-show-errors",
            "--output",
            "none",
          ],
          timeoutMs,
        ),
      );
      if (Result.isFailure(probed)) {
        return { kind: "transient", cause: probed.failure };
      }
      if (probed.success.exitCode === 0) {
        validTenants.push(tenantId);
        continue;
      }
      if (!isPositiveTokenAuthFailure(probed.success.stderr)) {
        return { kind: "transient" };
      }
    }

    if (validTenants.length === 0) {
      return { kind: "unauthenticated" };
    }

    // At least one tenant holds a valid token; verify whether the organization is reachable and
    // positively rejecting auth (multi-tenant `validate_token_for_instance` fails offline too).
    if (organization === null) {
      return { kind: "transient" };
    }
    const defaultTenantValid = validTenants.includes(null);
    const hasNonDefaultValidTenant = validTenants.some((tenantId) => tenantId !== null);
    const orgProbe = yield* Effect.result(
      runAzProbe(
        "AzureDevOpsCli.verifyOrganizationAuth",
        cwd,
        [
          "rest",
          "--method",
          "get",
          "--url",
          `${organization}/_apis/projects?%24top=1&api-version=7.1`,
          ...(defaultTenantValid
            ? ["--resource", AZURE_DEVOPS_RESOURCE_ID]
            : ["--skip-authorization-header"]),
          "--headers",
          "X-TFS-FedAuthRedirect=Suppress",
          "--only-show-errors",
          "--output",
          "none",
        ],
        timeoutMs,
      ),
    );
    if (Result.isFailure(orgProbe)) {
      return { kind: "transient", cause: orgProbe.failure };
    }
    if (orgProbe.success.exitCode === 0 || !isPositiveOrgAuthRejection(orgProbe.success.stderr)) {
      return { kind: "transient" };
    }
    if (!hasNonDefaultValidTenant) {
      return { kind: "unauthenticated" };
    }

    // `az rest` only attaches the default tenant's token; confirm whether `az devops` still
    // rejects every active-cloud tenant against the now-verified reachable organization.
    const devopsProbe = yield* Effect.result(
      runAzProbe(
        "AzureDevOpsCli.verifyOrganizationTenants",
        cwd,
        [
          "devops",
          "project",
          "list",
          "--organization",
          organization,
          "--top",
          "1",
          "--detect",
          "false",
          "--only-show-errors",
          "--output",
          "none",
        ],
        timeoutMs,
      ),
    );
    if (Result.isFailure(devopsProbe)) {
      return { kind: "transient", cause: devopsProbe.failure };
    }
    if (devopsProbe.success.exitCode === 0) {
      return { kind: "transient" };
    }
    return isGenericAzDevOpsLoginPrompt(devopsProbe.success.stderr) ||
      isPositiveOrgAuthRejection(devopsProbe.success.stderr)
      ? { kind: "unauthenticated" }
      : { kind: "transient" };
  });

  const verifyGenericLoginPrompt = (
    cwd: string,
    organization: string | null,
    timeoutMs: number,
  ): Effect.Effect<GenericLoginVerification> =>
    Effect.suspend(() => {
      const key = organization?.toLowerCase() ?? "";
      const existing = pendingVerifications.get(key);
      if (existing !== undefined) {
        return Deferred.await(existing).pipe(
          Effect.filterOrElse(
            (result): result is GenericLoginVerification => result !== null,
            () => verifyGenericLoginPrompt(cwd, organization, timeoutMs),
          ),
        );
      }
      const pending = Deferred.makeUnsafe<GenericLoginVerification | null>();
      pendingVerifications.set(key, pending);
      return probeGenericLoginPrompt(cwd, organization, timeoutMs).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (pendingVerifications.get(key) === pending) pendingVerifications.delete(key);
            Deferred.doneUnsafe(pending, Exit.succeed(Exit.isSuccess(exit) ? exit.value : null));
          }),
        ),
      );
    });

  const execute: AzureDevOpsCli["Service"]["execute"] = Effect.fn("AzureDevOpsCli.execute")(
    function* (input) {
      let args = input.args;
      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      let resolvedRemoteUrl: string | null = input.remoteUrl ?? null;
      if (detectsScope(args)) {
        // Windows az running in WSL cannot inspect the server's Linux checkout.
        resolvedRemoteUrl =
          resolvedRemoteUrl ?? (yield* resolveCheckoutRemoteUrl(input.cwd, timeoutMs));
        if (resolvedRemoteUrl !== null) args = scopeAzureCliArgs(args, resolvedRemoteUrl);
      }
      const context = {
        operation: "execute" as const,
        command: "az" as const,
        cwd: input.cwd,
        argumentCount: input.args.length,
      };
      let sawGenericLoginPrompt = false;
      const classifyFailure = (stderr: string): VcsProcessExitFailureKind | null => {
        sawGenericLoginPrompt = isGenericAzDevOpsLoginPrompt(stderr);
        return classifyAzFailure(stderr);
      };
      return yield* process
        .run({
          operation: "AzureDevOpsCli.execute",
          command: invocation.command,
          args: [...invocation.args, ...args],
          concurrency: AZ_PROCESS_CONCURRENCY,
          cwd: input.cwd,
          ...(invocation.env === undefined ? {} : { env: invocation.env }),
          ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
          classifyFailure,
          notFoundDetail: "Pull request not found.",
          timeoutMs,
          ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
        })
        .pipe(
          Effect.catch((error) => {
            if (
              error._tag === "VcsProcessExitError" &&
              error.failureKind === "authentication" &&
              sawGenericLoginPrompt &&
              args[0] !== "account" &&
              args[0] !== "rest"
            ) {
              return Effect.gen(function* () {
                const organizationFromArg = organizationFromArgs(args);
                const remoteUrl =
                  organizationFromArg !== null
                    ? null
                    : (resolvedRemoteUrl ??
                      (yield* resolveCheckoutRemoteUrl(input.cwd, timeoutMs)));
                const organization =
                  organizationFromArg ??
                  (remoteUrl === null
                    ? null
                    : normalizeOrganizationUrl(scopeFromRemoteUrl(remoteUrl)?.organization ?? ""));
                const verdict = yield* verifyGenericLoginPrompt(input.cwd, organization, timeoutMs);
                if (verdict.kind === "transient") {
                  return yield* new AzureDevOpsCommandFailedError({
                    ...context,
                    cause:
                      verdict.cause ??
                      new VcsProcessExitError({
                        ...error,
                        failureKind: "command-failed",
                        detail:
                          "Azure CLI could not verify authentication while offline or unreachable.",
                      }),
                  });
                }
                return yield* AzureDevOpsCommandFailedError.fromVcsError(context, error);
              });
            }
            return Effect.fail(AzureDevOpsCommandFailedError.fromVcsError(context, error));
          }),
        );
    },
  );

  const executeJson = (input: Parameters<AzureDevOpsCli["Service"]["execute"]>[0]) =>
    execute({
      ...input,
      args: [...input.args, "--only-show-errors", "--output", "json"],
    });

  return AzureDevOpsCli.of({
    execute,
    listPullRequests: Effect.fn("AzureDevOpsCli.listPullRequests")(function (input) {
      const branch = SourceControlProvider.sourceBranch(input);
      // az checks literal ref prefixes before constructing the request URL.
      const refPrefix =
        ["refs/heads/", "refs/pull/", "refs/tags/"].find((prefix) => branch.startsWith(prefix)) ??
        "";
      return executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        args: [
          "repos",
          "pr",
          "list",
          "--detect",
          "true",
          "--source-branch",
          // az puts this in the query string unescaped; a `#` would cut the request.
          refPrefix + encodeURIComponent(branch.slice(refPrefix.length)),
          "--status",
          toAzureStatus(input.state),
          "--top",
          String(input.limit ?? 20),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          raw.length === 0
            ? Effect.succeed([])
            : Effect.sync(() => decodeAzureDevOpsPullRequestListJson(raw)).pipe(
                Effect.flatMap((decoded) => {
                  if (!Result.isSuccess(decoded)) {
                    return Effect.fail(
                      new AzureDevOpsPullRequestListDecodeError({
                        operation: "listPullRequests",
                        command: "az",
                        cwd: input.cwd,
                        outputLength: raw.length,
                        cause: decoded.failure,
                      }),
                    );
                  }

                  return Effect.succeed(decoded.success);
                }),
              ),
        ),
      );
    }),
    getPullRequest: Effect.fn("AzureDevOpsCli.getPullRequest")(function (input) {
      return executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        args: [
          "repos",
          "pr",
          "show",
          "--detect",
          "true",
          "--id",
          normalizeChangeRequestId(input.reference),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          Effect.sync(() => decodeAzureDevOpsPullRequestJson(raw)).pipe(
            Effect.flatMap((decoded) => {
              if (!Result.isSuccess(decoded)) {
                return Effect.fail(
                  new AzureDevOpsPullRequestDecodeError({
                    operation: "getPullRequest",
                    command: "az",
                    cwd: input.cwd,
                    outputLength: raw.length,
                    cause: decoded.failure,
                  }),
                );
              }

              return Effect.succeed(decoded.success);
            }),
          ),
        ),
      );
    }),
    getRepositoryCloneUrls: Effect.fn("AzureDevOpsCli.getRepositoryCloneUrls")(function (input) {
      const repository = parseRepositorySpecifier(input.repository);
      return executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        args: [
          "repos",
          "show",
          "--detect",
          "true",
          "--repository",
          repository.name,
          ...(repository.project ? ["--project", repository.project] : []),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(
            raw,
            RawAzureDevOpsRepositorySchema,
            "getRepositoryCloneUrls",
            input.cwd,
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createRepository: Effect.fn("AzureDevOpsCli.createRepository")(function (input) {
      const repository = parseRepositorySpecifier(input.repository);
      // Project/organization permissions control visibility; `az repos create` has no flag.
      return executeJson({
        cwd: input.cwd,
        args: [
          "repos",
          "create",
          "--detect",
          "true",
          "--name",
          repository.name,
          ...(repository.project ? ["--project", repository.project] : []),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(raw, RawAzureDevOpsRepositorySchema, "createRepository", input.cwd),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createPullRequest: Effect.fn("AzureDevOpsCli.createPullRequest")(function (input) {
      // A full ref keeps a branch named `@...` from reading as a file; az accepts either form.
      const branch = (name: string) => (name.startsWith("@") ? `refs/heads/${name}` : name);
      const title = textOption("--title", input.title);
      return execute({
        cwd: input.cwd,
        ...remoteOf(input),
        args: [
          "repos",
          "pr",
          "create",
          "--only-show-errors",
          "--detect",
          "true",
          `--target-branch=${branch(input.target?.refName ?? input.baseBranch)}`,
          `--source-branch=${branch(SourceControlProvider.sourceBranch(input))}`,
          title.arg,
          // Joined: az expands a separate `@file` value again, so a body of `@path` read that file.
          `--description=@${input.bodyFile}`,
          ...(input.draft === true ? ["--draft", "true"] : []),
        ],
        ...(title.stdin === undefined ? {} : { stdin: title.stdin }),
      }).pipe(Effect.asVoid);
    }),
    getDefaultBranch: Effect.fn("AzureDevOpsCli.getDefaultBranch")(function (input) {
      const repository = parseRepositorySpecifier(input.repository);
      return executeJson({
        cwd: input.cwd,
        ...remoteOf(input),
        args: [
          "repos",
          "show",
          "--detect",
          "true",
          // Joined so a name starting with `-` stays the option's value.
          `--repository=${repository.name}`,
          ...(repository.project ? ["--project", repository.project] : []),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(raw, RawAzureDevOpsRepositorySchema, "getDefaultBranch", input.cwd),
        ),
        Effect.map((repo) => normalizeDefaultBranch(repo.defaultBranch)),
      );
    }),
  });
});

export const layer = Layer.effect(AzureDevOpsCli, make);
