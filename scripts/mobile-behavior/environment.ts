// @effect-diagnostics nodeBuiltinImport:off - the eval owns a server subprocess and a scratch workspace.
/**
 * An isolated T3 server for one device run. Its only provider is `evalbot`, an Fx instance
 * backed by `fake-fx.ts`, so every reply is scripted. State lives under the run's `--out`.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ENVIRONMENT_DESCRIPTOR_PATH,
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import {
  OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { type GroupLaunch, holdProcessGroup } from "@t3tools/shared/processGroup";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient, RpcClientError, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-limits.cjs";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
export const EVAL_INSTANCE = ProviderInstanceId.make("evalbot");
export const EVAL_MODEL = "eval/scripted";

export const uuid = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

export class EnvironmentError extends Schema.TaggedError<EnvironmentError>()("EnvironmentError", {
  message: Schema.String,
}) {}

export const freePort = () =>
  Effect.callback<number>((resume) => {
    const server = NodeNet.createServer();
    server.listen(0, () => {
      const address = server.address();
      server.close(() =>
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0)),
      );
    });
  });

// The server listens before migrations finish. Its public descriptor replies 503 until ready.
export const waitForEnvironment = (origin: string) =>
  HttpClient.get(origin + ENVIRONMENT_DESCRIPTOR_PATH).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.retry({
      schedule: Schedule.spaced("1 second"),
      while: ({ reason }) =>
        reason._tag === "TransportError" ||
        (reason._tag === "StatusCodeError" && reason.response.status === 503),
    }),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
    Effect.timeoutOrElse({
      duration: "1 minute",
      orElse: () =>
        new EnvironmentError({
          message: `The server at ${origin} was not ready after one minute.`,
        }),
    }),
  );

/**
 * The environment of a program the fixture starts, with `home` as its home folder. It keeps out the
 * user's settings and skills, and all that the hook or `git rebase --exec` around this process hands
 * on: the repository to work on, its settings and its hooks.
 */
export const fixtureEnv = (home: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(GIT_.*|XDG_CONFIG_HOME)$/i.test(name)),
  ),
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: home,
  ...(HostProcess.Platform.defaultValue() === "win32" && { USERPROFILE: home }),
});

/** Runs a server CLI command in the server's own environment and returns both output streams. */
const runCli = (home: string, args: ReadonlyArray<string>) =>
  Effect.try({
    try: () => {
      const result = NodeChildProcess.spawnSync("node", ["apps/server/src/bin.ts", ...args], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: fixtureEnv(home),
      });
      if (result.status !== 0) throw new Error(result.stderr);
      return { stdout: result.stdout, stderr: result.stderr };
    },
    catch: (cause) =>
      new EnvironmentError({ message: `bin.ts ${args.join(" ")} failed: ${cause}` }),
  });

/** Runs git in `cwd`, also its home. Windows needs `core.longpaths`, often a system setting. */
export const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, "-c", "core.longpaths=true", ...args], {
    encoding: "utf8",
    env: fixtureEnv(cwd),
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
  }).trim();

/** Writes the files, the repository and the settings that the server starts with. */
export function writeScratch(baseDir: string, windows: boolean) {
  const workspace = NodePath.join(baseDir, "workspace/acme-app");
  const control = NodePath.join(baseDir, "control");
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  NodeFS.mkdirSync(control, { recursive: true });
  NodeFS.mkdirSync(workspace, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "# acme app\n");
  // The / menu's pickable row; without it, fx finds only skills in folders above `--out`.
  const skill = NodePath.join(workspace, ".fx/skills/eval-notes");
  NodeFS.mkdirSync(skill, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(skill, "SKILL.md"),
    "---\nname: eval-notes\ndescription: Takes notes for the eval.\n---\nTake notes.\n",
  );
  git(workspace, "init", "-q");
  git(workspace, "add", "-A");
  git(
    workspace,
    "-c",
    "user.name=eval",
    "-c",
    "user.email=eval@example.com",
    "commit",
    "-qm",
    "init",
  );
  const launcher = NodePath.join(baseDir, windows ? "fx.cmd" : "fx");
  const agent = NodePath.join(import.meta.dirname, "fake-fx.ts");
  if (windows) {
    NodeFS.copyFileSync(agent, NodePath.join(baseDir, "fake-fx.ts"));
    NodeFS.writeFileSync(launcher, '@echo off\r\nnode "%~dp0fake-fx.ts" %*\r\n');
  } else {
    NodeFS.writeFileSync(launcher, `#!/bin/sh\nexec node ${JSON.stringify(agent)} "$@"\n`, {
      mode: 0o755,
    });
  }
  NodeFS.writeFileSync(
    NodePath.join(baseDir, "userdata/settings.json"),
    JSON.stringify({
      providerInstances: {
        [EVAL_INSTANCE]: {
          driver: "fx",
          displayName: "Eval Bot",
          environment: [{ name: "T3_EVAL_FX_CONTROL_DIR", value: control }],
          config: { enabled: true, binaryPath: launcher },
        },
      },
    }),
  );
  return { workspace, control };
}

/** Extras a caller layers on the scratch workspace, such as mobile:metrics' fake GitHub. */
export interface EnvironmentOptions {
  /** Runs on the committed scratch repository before the server starts. */
  readonly prepareWorkspace?: (
    workspace: string,
  ) => Effect.Effect<void, { readonly message: string }>;
  readonly serverEnv?: Readonly<Record<string, string>>;
}

/** The fd of a process from `endingWithOwner` whose pipe this process keeps open. */
export const OWNER_FD = 3;
const STOP_SECONDS = 10;
// Bash changes these, so it declines to hold the group of a command that should get them as given.
const SHELL_SETTINGS = /^(BASH.*|LC_ALL|PPID|SHELLOPTS|SHLVL)$/;

/**
 * `launch`, for a detached POSIX process whose group stops once its `OWNER_FD` pipe ends, as it does
 * when this process is killed: a signal to this process's own group passes it by. Fails where nothing
 * can hold the group, since the process would then run on.
 */
export const endingWithOwner = Effect.fn("environment.endingWithOwner")(function* (
  launch: GroupLaunch & { readonly env: NodeJS.ProcessEnv },
) {
  const env = Object.fromEntries(
    Object.entries(launch.env).filter(([name]) => !SHELL_SETTINGS.test(name)),
  );
  const held = holdProcessGroup(
    { ...launch, env },
    { fd: OWNER_FD, endGroupAfterSeconds: STOP_SECONDS },
  );
  if (held === undefined)
    return yield* new EnvironmentError({
      message: `Nothing would end ${launch.command} with this process. That takes ${launch.command} on the PATH, bash, and an init that reaps orphans, as "docker run --init" starts.`,
    });
  return { ...launch, ...held, env };
});

/**
 * Runs the fixture server until the scope ends, which also ends what the server left running: its
 * job tree on Windows, its process group on POSIX. Windows refuses to remove the fixture while a
 * process runs from it, as a job helper does from the executable cached in its home (AB#14354).
 * Both end too when this process is killed, which closes no scope.
 */
export const startServerProcess = Effect.fn("environment.startServerProcess")(
  function* (input: {
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
    readonly log: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const windows = yield* HostProcess.isWindows;
    const spawner = endingWindowsTrees(
      yield* ChildProcessSpawner.ChildProcessSpawner,
      yield* HostProcess.Platform,
    );
    const log = yield* fs.open(input.log, { flag: "w" });
    // Older than the server in this scope, so it closes later: the log also gets what the server
    // writes while it stops.
    const logScope = yield* Scope.fork(yield* Effect.scope);
    const server = { command: "node", args: input.args, cwd: REPO_ROOT, env: input.env };
    const { command, args, cwd, env } = windows ? server : yield* endingWithOwner(server);
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        cwd,
        env,
        stdin: "ignore",
        ...(!windows && { additionalFds: { [`fd${OWNER_FD}`]: { type: "input" as const } } }),
        forceKillAfter: Duration.seconds(STOP_SECONDS),
      }),
    );
    const reader = yield* child.all.pipe(
      Stream.runForEach((chunk) => log.writeAll(chunk)),
      Effect.ignore({ log: "Error" }),
      Effect.forkIn(logScope),
    );
    // Bounded, since a process that left the server's group can hold its output open.
    yield* Scope.addFinalizer(
      logScope,
      Fiber.await(reader).pipe(Effect.timeoutOption("5 seconds")),
    );
    // Only after the server stopped: a second SIGTERM would cut its own cleanup short.
    yield* Scope.addFinalizer(
      logScope,
      Stream.run(Stream.empty, child.getInputFd(OWNER_FD)).pipe(Effect.ignore({ log: "Error" })),
    );
  },
  Effect.mapError(
    (cause) =>
      new EnvironmentError({ message: `Could not start the fixture server: ${cause.message}` }),
  ),
);

const isRpcClientError = Schema.is(RpcClientError.RpcClientError);
const isSocketFailure = Schema.is(Socket.SocketErrorReason);

/**
 * A call that is sent again, up to 30 times, when the socket drops before its answer. A repeat is
 * safe for each call of this client: the server answers a command id it has seen from its receipt.
 */
const resent =
  <Payload, A, E, R>(call: (payload: Payload) => Effect.Effect<A, E, R>) =>
  (payload: Payload) =>
    call(payload).pipe(
      Effect.retry({
        while: (error) => isRpcClientError(error) && isSocketFailure(error.reason),
        schedule: Schedule.spaced("1 second"),
        times: 30,
      }),
    );

/**
 * The typed RPC client of the server at `origin`. It signs in with the session token: a WebSocket
 * ticket expires after five minutes, so a socket that dropped later could not open again.
 */
export const connectRpc = Effect.fn("environment.connectRpc")(function* (
  origin: string,
  token: string,
) {
  // Built into the caller's scope: `Effect.provide` would close the socket once this returns.
  const protocol = yield* Layer.build(
    // A busy runner can hold a reply longer than the default five seconds.
    RpcClient.layerProtocolSocket({ pingTimeout: "15 seconds" }).pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`,
          { headers: { authorization: `Bearer ${token}` } },
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  return {
    "orchestration.launchThread": resent(client["orchestration.launchThread"]),
    "orchestration.dispatchCommand": resent(client["orchestration.dispatchCommand"]),
    "orchestration.getThreadProjection": resent(client["orchestration.getThreadProjection"]),
    "server.updateSettings": resent(client["server.updateSettings"]),
    "server.runStorageCleanup": resent(client["server.runStorageCleanup"]),
  };
});

/** Starts the server in the caller's scope; the scope's end stops it. */
export const startEnvironment = Effect.fn("environment.start")(function* (
  input: {
    readonly baseDir: string;
    /** Origin the device uses to reach this machine, without a port. */
    readonly deviceHost: string;
  } & EnvironmentOptions,
) {
  NodeFS.rmSync(input.baseDir, { recursive: true, force: true });
  const windows = yield* HostProcess.isWindows;
  const { workspace, control } = writeScratch(input.baseDir, windows);
  if (input.prepareWorkspace)
    yield* input
      .prepareWorkspace(workspace)
      .pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentError({ message: `Preparing the workspace failed: ${cause.message}` }),
        ),
      );
  const home = NodePath.join(input.baseDir, "home");
  NodeFS.mkdirSync(home, { recursive: true });
  const port = yield* freePort();
  yield* startServerProcess({
    args: [
      "apps/server/src/bin.ts",
      "serve",
      "--host",
      input.deviceHost === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0",
      "--port",
      String(port),
      "--base-dir",
      input.baseDir,
      "--no-browser",
      "--log-level",
      "warn",
      workspace,
    ],
    env: { ...fixtureEnv(home), ...input.serverEnv },
    log: NodePath.join(input.baseDir, "server.log"),
  });
  const origin = `http://127.0.0.1:${port}`;
  const descriptor = yield* waitForEnvironment(origin);
  const issued = yield* runCli(home, [
    "auth",
    "session",
    "issue",
    "--base-dir",
    input.baseDir,
    "--token-only",
  ]);
  // The token is the last line of stdout; stderr is only a fallback.
  const lastLine = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.trim())
      .at(-1)
      ?.trim();
  const token = lastLine(issued.stdout) ?? lastLine(issued.stderr) ?? "";
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeader(
          ORCHESTRATION_PROTOCOL_HEADER,
          String(ORCHESTRATION_PROTOCOL_VERSION),
        ),
      ),
    ),
    HttpClient.filterStatusOk,
    // Node prints the full request, including the fixture token, for uncaught client errors.
    HttpClient.transformResponse((response) =>
      response.pipe(Effect.mapError((error) => new EnvironmentError({ message: error.message }))),
    ),
  );
  const shell = () =>
    http
      .get(`${origin}/api/orchestration/shell`)
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(OrchestrationV2ShellSnapshot)));
  const createProject = Effect.fn("environment.createProject")(function* (
    title: string,
    workspaceRoot: string,
  ) {
    const projectId = ProjectId.make(yield* uuid);
    yield* http.execute(
      HttpClientRequest.post(`${origin}/api/projects/mutate`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          type: "project.create",
          commandId: yield* uuid,
          projectId,
          title,
          workspaceRoot,
        }),
      ),
    );
    return projectId;
  });
  const projectId = yield* createProject("acme-app", workspace);
  const client = yield* connectRpc(origin, token);
  const environmentId = EnvironmentId.make(descriptor.environmentId);

  const command = Effect.map(uuid, CommandId.make);
  const projection = (threadId: ThreadId) =>
    client["orchestration.getThreadProjection"]({ threadId });

  const create = Effect.fn("environment.create")(function* (
    title: string,
    prompt?: string,
    project: ProjectId = projectId,
  ) {
    const threadId = ThreadId.make(yield* uuid);
    yield* client["orchestration.launchThread"]({
      commandId: yield* command,
      threadId,
      projectId: project,
      title,
      modelSelection: { instanceId: EVAL_INSTANCE, model: EVAL_MODEL },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      ...(prompt === undefined ? {} : { initialMessage: { text: prompt, attachments: [] } }),
    });
    return threadId;
  });

  /** Starts a thread whose first reply follows `prompt`'s `[[eval:…]]` script. */
  const launch = (title: string, prompt: string) => create(title, prompt);

  const until = Effect.fn("environment.until")(function* <A>(
    description: string,
    threadId: ThreadId,
    pick: (value: OrchestrationV2ThreadProjection) => A | undefined,
  ) {
    for (let attempt = 0; attempt < 150; attempt++) {
      const found = pick(yield* projection(threadId));
      if (found !== undefined) return found;
      yield* Effect.sleep("200 millis");
    }
    return yield* new EnvironmentError({ message: `Thread ${threadId} never had ${description}.` });
  });

  const send = Effect.fn("environment.send")(function* (threadId: ThreadId, text: string) {
    yield* client["orchestration.dispatchCommand"]({
      type: "message.dispatch",
      commandId: yield* command,
      threadId,
      messageId: MessageId.make(yield* uuid),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "server",
    });
  });

  const isSettled = (value: OrchestrationV2ThreadProjection) =>
    value.runs.length > 0 &&
    value.runs.every((run) =>
      ["completed", "failed", "interrupted", "cancelled"].includes(run.status),
    );

  /** Waits until every run of the thread has ended. */
  const settled = Effect.fn("environment.settled")(function* (threadId: ThreadId) {
    for (let attempt = 0; attempt < 600; attempt++) {
      const value = yield* projection(threadId);
      if (isSettled(value)) return value;
      yield* Effect.sleep("200 millis");
    }
    return yield* new EnvironmentError({ message: `Thread ${threadId} never settled.` });
  });

  /** A settled thread of `turns` request and reply pairs, for scroll and jank cases. */
  const longThread = Effect.fn("environment.longThread")(function* (title: string, turns: number) {
    const threadId = yield* launch(title, "Summarize the module. [[eval:stream:400:0]]");
    yield* settled(threadId);
    for (let turn = 1; turn < turns; turn++) {
      const text = `Next part ${turn}. [[eval:stream:${turn % 3 === 0 ? 900 : 300}:0]]`;
      yield* send(threadId, text);
      // The message and its run land in one command, so once it shows, `settled` sees the run.
      yield* until("its next message", threadId, (value) =>
        value.messages.some((message) => message.text === text) ? true : undefined,
      );
      yield* settled(threadId);
    }
    return threadId;
  });

  return {
    /** An empty thread in its own project; `lock` then disables `evalbot` there, so sends are rejected. */
    launchLockable: Effect.fn("environment.launchLockable")(function* (title: string) {
      const root = NodePath.join(input.baseDir, `workspace/locked-${(yield* uuid).slice(0, 6)}`);
      NodeFS.mkdirSync(root, { recursive: true });
      const project = yield* createProject("locked", root);
      const threadId = yield* create(title, undefined, project);
      const lock = client["server.updateSettings"]({
        patch: {
          projectSettingsOverrides: {
            [project]: { providerInstances: { [EVAL_INSTANCE]: { enabled: false } } },
          },
        },
      });
      return { threadId, lock };
    }),
    /** Archives every thread but `keep`, so earlier samples' rows never crowd Home. */
    archiveAllExcept: Effect.fn("environment.archiveAllExcept")(function* (keep: ThreadId) {
      for (const thread of (yield* shell()).threads) {
        if (thread.id === keep) continue;
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.archive",
          commandId: yield* command,
          threadId: thread.id,
        });
      }
    }),
    /** Stops every unfinished run, so one sample's held turns never leak into the next. */
    interruptAll: Effect.fn("environment.interruptAll")(function* () {
      const threads = (yield* shell()).threads;
      for (const thread of threads)
        for (const run of (yield* projection(thread.id)).runs) {
          if (["completed", "failed", "interrupted", "cancelled"].includes(run.status)) continue;
          yield* client["orchestration.dispatchCommand"]({
            type: "run.interrupt",
            commandId: yield* command,
            threadId: thread.id,
            runId: run.id,
          });
        }
      for (const thread of threads)
        if ((yield* projection(thread.id)).runs.length) yield* settled(thread.id);
    }),
    waitForPendingInput: (threadId: ThreadId) =>
      until("a pending question", threadId, (value) =>
        value.runtimeRequests.find((request) => request.status === "pending"),
      ),
    waitForSubagents: (threadId: ThreadId) =>
      until("running subagents", threadId, (value) =>
        value.subagents.length >= 2 ? value.subagents : undefined,
      ),
    home,
    origin,
    environmentId,
    client,
    projectId,
    workspace,
    until,
    archive: (threadId: ThreadId) =>
      command.pipe(
        Effect.flatMap((commandId) =>
          client["orchestration.dispatchCommand"]({ type: "thread.archive", commandId, threadId }),
        ),
        Effect.asVoid,
      ),
    unpin: (threadId: ThreadId) =>
      command.pipe(
        Effect.flatMap((commandId) =>
          client["orchestration.dispatchCommand"]({ type: "thread.unpin", commandId, threadId }),
        ),
        Effect.asVoid,
      ),
    /** A side chat forked from `source`'s latest settled point, as the app's own command does. */
    forkSideChat: Effect.fn("environment.forkSideChat")(function* (
      source: ThreadId,
      title: string,
    ) {
      const targetThreadId = ThreadId.make(yield* uuid);
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.fork",
        commandId: yield* command,
        createdBy: "user",
        creationSource: "server",
        sourceThreadId: source,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        title,
      });
      return targetThreadId;
    }),
    projection,
    launch,
    send,
    settled,
    longThread,
    shell,
    release: (key: string) =>
      Effect.sync(() => NodeFS.writeFileSync(NodePath.join(control, `release-${key}`), "")),
    pairingUrl: () =>
      runCli(home, [
        "auth",
        "pairing",
        "create",
        "--base-dir",
        input.baseDir,
        "--base-url",
        `http://${input.deviceHost}:${port}`,
        "--ttl",
        "15m",
        "--label",
        "mobile-behavior-eval",
      ]).pipe(
        Effect.flatMap((out) => {
          const url = /Pair URL:\s*(\S+)/.exec(`${out.stdout}\n${out.stderr}`)?.[1];
          return url
            ? Effect.succeed(url)
            : Effect.fail(new EnvironmentError({ message: "No pairing URL in CLI output." }));
        }),
      ),
  };
}, Effect.provide(FetchHttpClient.layer));

export type EvalEnvironment = Effect.Success<ReturnType<typeof startEnvironment>>;
