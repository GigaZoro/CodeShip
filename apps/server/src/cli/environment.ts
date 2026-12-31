import { AuthMcpClientAccess, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpSharedTaskActivityResult } from "@t3tools/contracts/orchestratorMcp";
import {
  LINKED_ENVIRONMENTS_SETTINGS_PATH,
  PEER_LINK_AGENTS_ONLY_NOTE,
  PEER_LANDING_REVIEW_ROUTE,
  PeerLandingDecision,
  PeerLandingReview,
  peerLinkAccessAllowsLinkBack,
  PeerLinkError,
  peerLinkFailureKind,
  type PeerLinkResult,
  type PeerLinkSummary,
} from "@t3tools/contracts/peerLink";
import * as ByteSize from "effect/ByteSize";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpIncomingMessage,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { introduce } from "../peer/IntroducePeers.ts";
import * as PeerLinkBack from "../peer/PeerLinkBack.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { expandHomePath } from "../os-jank.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

/**
 * Links live in this environment's database and secret store, so these
 * commands work whether or not its server is running.
 */
const runWithPeerLinks = Effect.fn("environment.runWithPeerLinks")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  run: (links: PeerLinks.PeerLinks["Service"]) => Effect.Effect<A, E, R>,
  options?: { readonly quietLogs?: boolean },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, options);
  return yield* PeerLinks.PeerLinks.pipe(
    Effect.flatMap(run),
    // A refused or unreachable link is an expected outcome: print its message, not a stack.
    Effect.catchIf(Schema.is(PeerLinkError), (error) =>
      Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
    Effect.provide(
      PeerLinks.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSecretStore.layer,
            SqlitePersistence.layerCliConfig,
            FetchHttpClient.layer,
          ),
        ),
        Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        Layer.provide(
          ServerSettings.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSecretStore.layer,
                SqlitePersistence.layerCliConfig,
                ManagedPolicy.layer,
              ),
            ),
          ),
        ),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(
          Layer.succeed(References.MinimumLogLevel, options?.quietLogs ? "Error" : config.logLevel),
        ),
      ),
    ),
  );
});

/**
 * Links both ways from a terminal: this environment's own database mints the code the other
 * environment links back with, so no server needs to be running here for the link itself, only
 * for the other environment to redeem the code.
 */
const runLinkingBothWays = Effect.fn("environment.runLinkingBothWays")(function* <A, E>(
  flags: CliAuthLocationFlags,
  run: (back: PeerLinkBack.PeerLinkBack["Service"]) => Effect.Effect<A, E>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel);
  // The terminal has no network scan: the other environment links back at the addresses given.
  const noDirectEndpoints = Layer.succeed(DirectEndpoints.DirectEndpoints, {
    resolveAvailable: Effect.fn("environment.noAvailableDirectEndpoints")(() => Effect.succeed([])),
    resolve: Effect.fn("environment.noDirectEndpoints")(() => Effect.succeed([])),
  });
  const peerLinks = PeerLinks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(ServerSecretStore.layer, SqlitePersistence.layerConfig, FetchHttpClient.layer),
    ),
    Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
    Layer.provide(
      ServerSettings.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSecretStore.layer,
            SqlitePersistence.layerConfig,
            ManagedPolicy.layer,
          ),
        ),
      ),
    ),
  );
  return yield* PeerLinkBack.PeerLinkBack.pipe(
    Effect.flatMap(run),
    Effect.provide(
      PeerLinkBack.layerWithoutManagedTunnel.pipe(
        Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(peerLinks))),
        Layer.provide(noDirectEndpoints),
        Layer.provide(EnvironmentAuth.layerRuntime),
        Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
      ),
    ),
  );
});

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const encodeLinks = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.toEncoded(Schema.Unknown))),
);

export const formatLinks = (links: ReadonlyArray<PeerLinkSummary>) =>
  links.length === 0
    ? "No linked environments.\n"
    : `${links
        .map(
          (link) =>
            `${link.label} (${link.environmentId})\n  ${link.status}, access ${link.access}, expires ${DateTime.formatIso(link.expiresAt)}\n  ${link.urls.join(", ")}${link.versionWarning === undefined ? "" : `\n  ${link.versionWarning}`}${link.lastError === null || link.lastError === link.versionWarning ? "" : `\n  last error: ${link.lastError}`}`,
        )
        .join("\n\n")}\n\n${PEER_LINK_AGENTS_ONLY_NOTE}\n`;

/** The access the other environment gets here when none is chosen: below the full access it was given. */
const DEFAULT_REVERSE_ACCESS: AuthMcpClientAccess = "auto";

export const formatLinked = (linked: PeerLinkResult) =>
  `Linked ${linked.label} (${linked.environmentId}) with ${linked.access} access, until ${DateTime.formatIso(linked.expiresAt)}.\n${formatBackOutcome(linked)}${PEER_LINK_AGENTS_ONLY_NOTE}\n`;

const formatBackOutcome = ({ back, label }: PeerLinkResult) => {
  if (back === undefined) return "";
  const linkCommand = `\`t3 environment link\` on ${label} to let it reach this machine`;
  switch (back.status) {
    case "linked":
      return `${label} linked back with ${back.access} access.\n`;
    case "unconfirmed":
      return `${back.message}\nIf it has no link to this machine, run ${linkCommand}.\n`;
    case "not_linked":
      return `${label} did not link back: ${back.message}\nRun ${linkCommand}.\n`;
  }
};

export class EnvironmentLinkUsageError extends Schema.TaggedError<EnvironmentLinkUsageError>()(
  "EnvironmentLinkUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class EnvironmentLinkBatchError extends Schema.TaggedError<EnvironmentLinkBatchError>()(
  "EnvironmentLinkBatchError",
  { failed: Schema.Number, total: Schema.Number },
) {
  override get message(): string {
    return `${this.failed} of ${this.total} environments were not linked.`;
  }
}

/** Pairings a batch opens at once, so a fleet is not signed in to all at the same moment. */
const LINK_BATCH_CONCURRENCY = 4;

const FAILURE_KIND_LABELS = {
  unreachable: "unreachable",
  code_refused: "code refused",
  wrong_environment: "wrong environment answered",
  other: "failed",
} as const;

/**
 * How a result line names its entry: the address's origin, since a username,
 * password, path or query in it may be a credential and stdout is kept in logs.
 */
const linkBatchEntryName = (entry: { readonly line: number; readonly url: string }) => {
  const parsed = URL.parse(entry.url);
  return parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")
    ? parsed.origin
    : `line ${entry.line}`;
};

/** One `<url> <pairing-code>` per line; blank lines and `#` comments are skipped. */
const parseLinkBatch = (text: string) =>
  text.split(/\r?\n/).flatMap((raw, index) => {
    const fields = raw.trim().split(/\s+/);
    if (raw.trim().length === 0 || raw.trim().startsWith("#")) return [];
    const [url, pairingCode] = fields;
    return [
      url !== undefined && pairingCode !== undefined && fields.length === 2
        ? { line: index + 1, url, pairingCode }
        : { line: index + 1, url: url ?? "", pairingCode: null },
    ];
  });

const linkBatch = Effect.fn("environment.linkBatch")(function* (
  links: PeerLinks.PeerLinks["Service"],
  text: string,
  access: AuthMcpClientAccess,
) {
  const entries = parseLinkBatch(text);
  if (entries.length === 0) {
    return yield* new EnvironmentLinkUsageError({
      detail: "Nothing to link: expected lines of `<url> <pairing-code>`.",
    });
  }
  // Results never include a pairing code, only where it was sent.
  const outcomes = yield* Effect.forEach(
    entries,
    (entry) =>
      entry.pairingCode === null
        ? Effect.succeed({
            linked: false,
            text: `line ${entry.line}: failed: expected \`<url> <pairing-code>\``,
          })
        : links.linkUnlessLinked({ url: entry.url, pairingCode: entry.pairingCode, access }).pipe(
            Effect.map(({ link, alreadyLinked }) => ({
              linked: true,
              text: alreadyLinked
                ? `${linkBatchEntryName(entry)}: already linked as ${link.label} (${link.environmentId}), left as it is`
                : `${linkBatchEntryName(entry)}: linked ${link.label} (${link.environmentId}) with ${link.access} access`,
            })),
            Effect.catch((error) =>
              Effect.succeed({
                linked: false,
                text: `${linkBatchEntryName(entry)}: ${FAILURE_KIND_LABELS[peerLinkFailureKind(error)]}: ${error.message}`,
              }),
            ),
          ),
    { concurrency: LINK_BATCH_CONCURRENCY },
  );
  const failed = outcomes.filter((outcome) => !outcome.linked).length;
  yield* Console.log(
    `${outcomes.map((outcome) => outcome.text).join("\n")}\n\n${outcomes.length - failed} of ${outcomes.length} linked.\n`,
  );
  if (failed > 0) {
    return yield* new EnvironmentLinkBatchError({ failed, total: outcomes.length });
  }
});

const readLinkBatch = Effect.fn("environment.readLinkBatch")(function* (from: string) {
  if (from === "-") {
    return yield* Stdio.Stdio.pipe(
      Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* expandHomePath(from));
});

const environmentLinkCommand = Command.make("link", {
  ...authLocationFlags,
  url: Argument.String("url").pipe(
    Argument.withDescription(
      "Where the other environment answers: its T3 Connect, Tailscale, LAN or loopback address.",
    ),
    Argument.optional,
  ),
  alternateUrl: Flag.String("url").pipe(
    Flag.withDescription("Another address for the same environment, tried after the first."),
    Flag.atLeast(0),
  ),
  pairingCode: Flag.String("pairing-code").pipe(
    Flag.withDescription("A pairing code from the other environment (`t3 pair` there)."),
    Flag.optional,
  ),
  from: Flag.String("from").pipe(
    Flag.withDescription(
      "Link several environments: a file with one `<url> <pairing-code>` per line, or - for stdin. Environments already linked are left as they are.",
    ),
    Flag.optional,
  ),
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription(
      "What this environment's agents may do there: read-only, or the broadest runtime mode.",
    ),
    Flag.withDefault("approval-required" as const),
  ),
  bothWays: Flag.Boolean("both-ways").pipe(
    Flag.withDescription(
      "Also let the other environment reach this one: it links back with a pairing code this environment makes, so nothing is typed there. Needs --access full-access, and --own-url.",
    ),
    Flag.withDefault(false),
  ),
  ownUrl: Flag.String("own-url").pipe(
    Flag.withDescription(
      "With --both-ways: an address the other environment reaches this one at (https, Tailscale). Repeat for more.",
    ),
    Flag.atLeast(0),
  ),
  reverseAccess: Flag.Literals("reverse-access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription(
      "With --both-ways: what the other environment's agents may do here. Defaults to auto.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    `Link another T3.CodeShip environment, so agents here can work there. It shows up there under Settings → Machines & access → Authorized clients, where it can be revoked. It is not added to the app's machine list: use Add environment or ${LINKED_ENVIRONMENTS_SETTINGS_PATH} → Add to this app for that.`,
  ),
  Command.withHandler(
    Effect.fn("environment.link")(function* (flags) {
      if (Option.isSome(flags.from)) {
        if (
          Option.isSome(flags.url) ||
          Option.isSome(flags.pairingCode) ||
          flags.alternateUrl.length > 0 ||
          flags.bothWays
        ) {
          return yield* new EnvironmentLinkUsageError({
            detail: "--from takes its addresses and pairing codes from the file.",
          });
        }
        const text = yield* readLinkBatch(flags.from.value);
        return yield* runWithPeerLinks(flags, (links) => linkBatch(links, text, flags.access));
      }
      if (Option.isNone(flags.url) || Option.isNone(flags.pairingCode)) {
        return yield* new EnvironmentLinkUsageError({
          detail: "Give an address and --pairing-code, or --from <file>.",
        });
      }
      const input = {
        url: flags.url.value,
        alternateUrls: flags.alternateUrl,
        pairingCode: flags.pairingCode.value,
        access: flags.access,
      };
      const report = (linked: PeerLinkResult) => Console.log(formatLinked(linked));
      if (!flags.bothWays) {
        return yield* runWithPeerLinks(flags, (links) =>
          links.link(input).pipe(Effect.flatMap(report)),
        );
      }
      if (!peerLinkAccessAllowsLinkBack(flags.access)) {
        return yield* new EnvironmentLinkUsageError({
          detail:
            "--both-ways needs --access full-access: only a full-access link may ask the other environment to link back. Link without it, then link this environment from there.",
        });
      }
      return yield* runLinkingBothWays(flags, (back) =>
        back
          .link(
            {
              ...input,
              reverse: {
                access: Option.getOrElse(flags.reverseAccess, () => DEFAULT_REVERSE_ACCESS),
                urls: flags.ownUrl,
              },
            },
            // Whoever runs this terminal owns this environment's database, and every grant in it.
            { scopes: AuthStandardClientScopes },
          )
          .pipe(Effect.flatMap(report)),
      );
    }),
  ),
);

const environmentListCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List linked environments and whether each answers now."),
  Command.withHandler((flags) =>
    runWithPeerLinks(
      flags,
      (links) =>
        Effect.gen(function* () {
          const listed = yield* links.list;
          yield* Console.log(flags.json ? `${yield* encodeLinks(listed)}\n` : formatLinks(listed));
        }),
      { quietLogs: flags.json },
    ),
  ),
);

// Leave room in the writer's 15-second CLI budget for startup and session cleanup. The reply
// contains only three timestamps, so even the full JSON envelope fits comfortably.
const TASK_ACTIVITY_TIMEOUT = "8 seconds";
const TASK_ACTIVITY_MAX_BYTES = 8192;

// A cached list can be several minutes old. A deadline needs a fresh response from the peer,
// and a peer that did not answer is different from one that answered with no matching task.
const readTaskActivity = Effect.fn("environment.readTaskActivity")(function* (
  scheduledTaskId: ScheduledTaskId,
  peers: ReadonlyArray<EnvironmentId>,
) {
  const client = yield* PeerMcpClient.PeerMcpClient;
  return yield* Effect.forEach(
    [...new Set(peers)],
    (environmentId) =>
      Effect.gen(function* () {
        const unavailable = { environmentId, status: "unavailable" };
        const result = yield* client
          .call({
            environmentId,
            // Older peers are unavailable. Listing tasks as a fallback would return prompt text.
            tool: "t3_shared_task_activity",
            arguments: { scheduledTaskId },
            limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
            success: OrchestratorMcpSharedTaskActivityResult,
            maxResultBytes: TASK_ACTIVITY_MAX_BYTES,
          })
          .pipe(
            Effect.timeoutOption(TASK_ACTIVITY_TIMEOUT),
            Effect.orElseSucceed(() => Option.none()),
          );
        if (Option.isNone(result)) return unavailable;
        const { activity } = result.value;
        if (activity === null) return { environmentId, status: "missing" };
        return {
          environmentId,
          status: "ok",
          lastRunAt: activity.lastRunAt,
          lastSkippedAt: activity.lastSkippedAt,
          checkStartedAt: activity.checkStartedAt,
        };
      }),
    { concurrency: 4 },
  );
});

const environmentTaskStatusCommand = Command.make("task-status", {
  ...authLocationFlags,
  task: Argument.String("task-id").pipe(
    Argument.withSchema(ScheduledTaskId),
    Argument.withDescription("The shared scheduled task ID."),
  ),
  peers: Flag.String("peer").pipe(
    Flag.withSchema(EnvironmentId),
    Flag.withDescription("Linked environment ID to query. Repeat for more."),
    Flag.atLeast(1),
  ),
}).pipe(
  Command.withDescription(
    "Read the latest run, completed skip and current check times of a shared task as JSON.",
  ),
  Command.withHandler((flags) =>
    runWithPeerLinks(
      flags,
      (links) =>
        Effect.gen(function* () {
          if (!(yield* links.enabled))
            return yield* new EnvironmentLinkUsageError({
              detail: PeerLinks.LINKED_ENVIRONMENTS_OFF,
            });
          return yield* readTaskActivity(flags.task, flags.peers).pipe(
            Effect.provide(
              PeerMcpClient.layer.pipe(
                Layer.provide(Layer.succeed(PeerLinks.PeerLinks, links)),
                Layer.provide(FetchHttpClient.layer),
              ),
            ),
            Effect.flatMap((rows) => Console.log(JSON.stringify(rows))),
            Effect.provideService(References.MinimumLogLevel, "Error"),
          );
        }),
      { quietLogs: true },
    ),
  ),
);

const encodeLandingDecision = Schema.encodeEffect(Schema.fromJsonString(PeerLandingDecision));
const reviewError = (reason: string) =>
  new CliError.UserError({ cause: reason, userMessage: `landing-review: ${reason}` });

const decodeReviewDecision = Effect.fn("environment.decodeReviewDecision")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status !== 200)
    yield* Effect.logError("Landing review endpoint refused the request.", {
      status: response.status,
    });
  if (response.status === 404) return yield* reviewError("review origin needs an update");
  if (response.status === 401) return yield* reviewError("review link refused");
  if (response.status === 403) {
    const disabled = yield* HttpClientResponse.schemaBodyJson(
      Schema.Struct({ error: Schema.Literal("linked_environments_off") }),
    )(response).pipe(Effect.isSuccess);
    return yield* reviewError(disabled ? "review link disabled" : "review link refused");
  }
  if (response.status !== 200) return yield* reviewError("review origin unavailable");
  return yield* HttpClientResponse.schemaBodyJson(PeerLandingDecision)(response).pipe(
    Effect.mapError(() => reviewError("invalid review answer")),
  );
});

const environmentLandingReviewCommand = Command.make("landing-review", {
  ...authLocationFlags,
  request: Argument.String("request").pipe(
    Argument.withSchema(Schema.fromJsonString(PeerLandingReview)),
  ),
}).pipe(
  Command.withDescription(
    "Check one proposed main update with the linked environment that ran its review.",
  ),
  Command.withHandler((flags) =>
    runWithPeerLinks(
      flags,
      (links) =>
        Effect.gen(function* () {
          if (!(yield* links.enabled)) return yield* reviewError("review link disabled");
          const peer = yield* links.resolve(flags.request.origin).pipe(
            Effect.tapError((error) =>
              Effect.logError("Could not resolve the review link.", { reason: error.reason }),
            ),
            Effect.mapError((error) => {
              switch (error.reason) {
                case "unknown_link":
                  return reviewError("review origin unlinked");
                case "disabled":
                  return reviewError("review link disabled");
                case "expired":
                  return reviewError("review link refused");
                case "incompatible":
                  return reviewError("review origin needs an update");
                case "storage":
                  return reviewError("review link storage unavailable");
                default:
                  return reviewError("review origin unavailable");
              }
            }),
          );
          const client = yield* HttpClient.HttpClient;
          const answer = yield* client
            .execute(
              HttpClientRequest.post(peer.url + PEER_LANDING_REVIEW_ROUTE).pipe(
                HttpClientRequest.bearerToken(peer.token),
                HttpClientRequest.bodyJsonUnsafe(flags.request),
              ),
            )
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
              // Never log an HTTP error object containing the link's credential.
              Effect.tapError((error) =>
                Effect.logError("Could not reach the review origin.", {
                  reason: error.reason._tag,
                }),
              ),
              Effect.mapError(() => reviewError("review origin unavailable")),
              Effect.flatMap(decodeReviewDecision),
              Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(16384)),
              Effect.timeout("20 seconds"),
              Effect.mapError((error) =>
                error._tag === "TimeoutError" ? reviewError("review origin timed out") : error,
              ),
            );
          yield* Console.log(yield* encodeLandingDecision(answer));
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      { quietLogs: true },
    ),
  ),
);

const environmentIntroduceCommand = Command.make("introduce", {
  ...authLocationFlags,
  first: Argument.String("first"),
  second: Argument.String("second"),
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription("Access for each new direction. Existing links keep their access."),
  ),
}).pipe(
  Command.withDescription(
    "Link two machines to each other by id or unique name. Requires full access to both.",
  ),
  Command.withHandler((flags) =>
    runWithPeerLinks(flags, (links) =>
      introduce(flags.first, flags.second, flags.access).pipe(
        Effect.provideService(PeerLinks.PeerLinks, links),
        Effect.provide(FetchHttpClient.layer),
        Effect.flatMap((directions) =>
          Console.log(
            directions
              .map(
                ({ from, to, existing }) =>
                  `${from} → ${to}: ${existing ? "already linked, unchanged" : `linked with ${flags.access} access`}`,
              )
              .join("\n"),
          ),
        ),
      ),
    ),
  ),
);

const environmentUnlinkCommand = Command.make("unlink", {
  ...authLocationFlags,
  environmentId: Argument.String("environment-id").pipe(
    Argument.withDescription("The linked environment's id, from `t3 environment list`."),
  ),
}).pipe(
  Command.withDescription(
    "Forget a linked environment here, and end its session there when that environment answers.",
  ),
  Command.withHandler((flags) =>
    runWithPeerLinks(flags, (links) =>
      Effect.gen(function* () {
        const { removed, endedThere } = yield* links.unlink(
          EnvironmentId.make(flags.environmentId),
        );
        yield* Console.log(
          !removed
            ? `No linked environment ${flags.environmentId}.\n`
            : endedThere
              ? `Forgot ${flags.environmentId} and ended its session there.\n`
              : `Forgot ${flags.environmentId}. It did not answer, so revoke it in that environment's Machines & access to end its session there.\n`,
        );
      }),
    ),
  ),
);

export const environmentCommand = Command.make("environment").pipe(
  Command.withDescription("Link other T3.CodeShip environments, so agents here can work there."),
  Command.withSubcommands([
    environmentLinkCommand,
    environmentIntroduceCommand,
    environmentListCommand,
    environmentTaskStatusCommand,
    environmentLandingReviewCommand,
    environmentUnlinkCommand,
  ]),
);
