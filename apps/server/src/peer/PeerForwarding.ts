import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  LINKED_ENVIRONMENTS_SETTINGS_PATH,
  PEER_LINK_AGENTS_ONLY_NOTE,
  type PeerLinkError,
} from "@t3tools/contracts/peerLink";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { readCaller, unavailable } from "../mcp/threadAccess.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

// Match local waits: return before MCP client timeouts and T3 Connect's ~100 s idle drop.
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 45_000;

const TOOL_REQUEST_DEADLINES: Readonly<Record<string, Duration.Duration>> = {
  // Worktree preparation is asynchronous, but preflighting a base can fetch and retry a ref lock.
  t3_thread_launch: Duration.seconds(90),
  t3_incident_fix_launch: Duration.seconds(90),
  // A page can carry up to 100 items of 50,000 characters plus metadata and MCP encoding.
  t3_thread_read: Duration.minutes(2),
  // The synchronous clone can try both SSH and HTTPS, with up to 120 s per attempt.
  t3_project_clone: Duration.seconds(270),
  // A prompt file read can do two 60 s Git network operations before reading the blob.
  schedule_task: Duration.minutes(3),
  run_scheduled_task_now: Duration.minutes(3),
  // Guide generation runs in the background, but the request can preflight 20 PR heads in batches.
  write_pull_request_guides: Duration.minutes(5),
  // A guide read refreshes forge metadata, including an optional credential fallback.
  read_pull_request_guide: Duration.minutes(2),
};

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     * `ignorableArguments` are as for `PeerMcpClient.call`. The work it starts there serves
     * `demandId` (`null`: none); left out, the demand the caller's run serves now.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
      options?: {
        readonly ignorableArguments?: ReadonlyArray<string>;
        readonly demandId?: string | null;
      },
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    /** `orchestrator_capabilities` there. */
    readonly readCapabilities: (
      scope: Scope,
      environmentId: EnvironmentId,
    ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
      delegateReceipt?: string,
      deadline?: Duration.Duration,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** `t3_thread_organize` there, settling `threadId`. */
    readonly settleThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while the beta is off here. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: `Linked environments is off on this machine, so no tool can act on another machine. Leave out environmentId to work here; the user can turn it on in ${LINKED_ENVIRONMENTS_SETTINGS_PATH}.`,
});

const isRuntimeMode = Schema.is(RuntimeMode);

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: /;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
export const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const SEND_TOOL = "t3_thread_send";

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  /**
   * The demand the calling agent's run serves, which the work it starts there is charged to
   * (`T3-Demand`). A peer that predates the header ignores it and starts a demand of its own.
   */
  const callerDemand = (scope: Scope): Effect.Effect<string | undefined> => {
    const threadId = scope.thread?.threadId;
    return threadId === undefined
      ? Effect.succeed(scope.client?.demandId)
      : threads.getThreadShell(threadId).pipe(
          Effect.flatMap((shell) =>
            shell === null || shell.activeRunId === null
              ? Effect.undefined
              : threads
                  .getThreadRecords(threadId, ["runs"], { runIds: [shell.activeRunId] })
                  .pipe(Effect.map((records) => records.runs[0]?.demandId ?? undefined)),
          ),
          Effect.catch((cause) =>
            Effect.logWarning(
              "Could not read the caller's demand; the linked environment starts its own",
              { threadId, cause },
            ).pipe(Effect.as(undefined)),
          ),
        );
  };

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /**
   * Whether a message this caller sends there moves finished changes on, judged from this
   * environment's records, which the peer cannot read. Only a message is judged by its sender there.
   */
  const sendDrains = (toolName: string, callerId: ThreadId) =>
    toolName !== SEND_TOOL
      ? Effect.succeed(false)
      : projections
          .hasDrainSender([callerId])
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not read whether the sender drains finished changes; the message goes as ordinary work",
                { threadId: callerId, cause },
              ).pipe(Effect.as(false)),
            ),
          );

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    extra: {
      readonly ignorableArguments?: ReadonlyArray<string> | undefined;
      readonly demandId?: string | undefined;
      readonly delegateReceipt?: string | undefined;
      readonly callerWaiting?: boolean;
      readonly deadline?: Duration.Duration | undefined;
    } = {},
  ) {
    const { ignorableArguments, demandId } = extra;
    const { caller, limits } = yield* forwardingCaller(scope);
    if (extra.delegateReceipt && !caller) return yield* unavailable();
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
            ...((yield* sendDrains(toolName, caller.id)) ? { drains: true as const } : {}),
          };
    const request = peers.call({
      environmentId,
      tool: toolName,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      ...(sender === undefined || extra.delegateReceipt === undefined
        ? {}
        : { delegateReceipt: extra.delegateReceipt }),
      ...(demandId === undefined ? {} : { demandId }),
      success: success as Schema.Decoder<A>,
      ...(ignorableArguments === undefined ? {} : { ignorableArguments }),
      deadline:
        extra.deadline ??
        (Object.hasOwn(TOOL_REQUEST_DEADLINES, toolName)
          ? TOOL_REQUEST_DEADLINES[toolName]
          : undefined),
    });
    if (
      extra.callerWaiting &&
      caller?.activeRunId != null &&
      (caller.activityRunModelSelection?.instanceId ?? caller.providerInstanceId) ===
        scope.thread?.providerInstanceId
    ) {
      return yield* projections
        .registerThreadWait({
          threadId: caller.id,
          runId: caller.activeRunId,
          tool: "t3_thread_wait",
        })
        .pipe(Effect.andThen(request), Effect.scoped);
    }
    return yield* request;
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (
    scope,
    environmentId,
    input,
    delegateReceipt,
    deadline,
  ) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
      { delegateReceipt, deadline },
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
    );

  // An internal follow-up polls a remote child too. Only an agent's own call blocks its turn.
  const waitForThread = (
    scope: Scope,
    environmentId: EnvironmentId,
    input: OrchestratorMcpThreadWaitInput,
    callerWaiting = false,
  ) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      { callerWaiting },
    );

  const organizeTool = ThreadToolkit.tools.t3_thread_organize;
  const settleThread: PeerForwarding["Service"]["settleThread"] = (
    scope,
    environmentId,
    threadId,
  ) =>
    forward(
      scope,
      organizeTool.name,
      organizeTool.parametersSchema,
      organizeTool.successSchema,
      environmentId,
      { threadId, action: "settle" },
    ).pipe(Effect.asVoid);

  // While the beta is off, agents start nothing over links. Tasks already running there keep
  // following through readThread, waitForThread, interruptThread and settleThread, so they
  // still finish.
  const requireEnabled = links.enabled.pipe(
    Effect.flatMap((enabled) => (enabled ? Effect.void : Effect.fail(linkedEnvironmentsOff))),
  );

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params, options) => {
    const demandId = options?.demandId;
    const forwardTool = (
      args: unknown,
      served: string | undefined,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward<Tool.Success<typeof tool>>(
        scope,
        tool.name,
        tool.parametersSchema,
        tool.successSchema,
        environmentId,
        args,
        { ignorableArguments: options?.ignorableArguments, demandId: served },
      );
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (waitForThread(
          scope,
          environmentId,
          params as OrchestratorMcpThreadWaitInput,
          true,
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : Effect.flatMap(
          demandId === undefined ? callerDemand(scope) : Effect.succeed(demandId ?? undefined),
          (served) =>
            newest === undefined
              ? forwardTool(params, served)
              : readNewestOrRetry((args) => forwardTool(args, served), newest, params),
        );
    return Effect.andThen(requireEnabled, forwarded);
  };

  const readCapabilities: PeerForwarding["Service"]["readCapabilities"] = (scope, environmentId) =>
    Effect.andThen(
      requireEnabled,
      forward<OrchestratorMcpCapabilitiesResult>(
        scope,
        "orchestrator_capabilities",
        OrchestratorMcpCapabilitiesInput,
        OrchestratorMcpCapabilitiesResult,
        environmentId,
        {},
      ),
    );

  /**
   * The next step for an agent whose machine is not linked: without it, an
   * empty list reads as a dead end and agents go looking elsewhere.
   */
  const NOT_LISTED =
    "Not listed: not linked yet. Call t3_environment_link with a hint from the user's words.";

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
          ...(link.versionWarning === undefined ? {} : { versionWarning: link.versionWarning }),
        })),
        notListed: NOT_LISTED,
        appList: PEER_LINK_AGENTS_ONLY_NOTE,
      };
    },
  );

  return PeerForwarding.of({
    call,
    readCapabilities,
    readThread,
    interruptThread,
    waitForThread,
    settleThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
