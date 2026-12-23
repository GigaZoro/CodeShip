// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off
/**
 * Drives a real T3 server process through updates and crashes while a fake provider CLI
 * (./fakeProviderAgent.ts) has a turn in flight. Every server runs against its own temporary
 * home with isolated provider homes, never the developer's ~/.t3/userdata.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { RunId } from "@t3tools/contracts/baseSchemas";
import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  DESKTOP_UPDATE_RESUME_THREADS_MARKER_FILE,
} from "@t3tools/contracts/desktopBootstrap";
import { isProcessAlive } from "@t3tools/shared/processProbe";
import { readFinishedLines } from "@t3tools/shared/testing/finishedLines";

import { STATE_DB_FILENAME } from "../../src/config.ts";
import { restartContinuationEffectId } from "../../src/orchestration-v2/EffectOutbox.ts";
import { CHAOS_INSTANCE_ID, CHAOS_MODEL_ID } from "./protocol.ts";

const SERVER_BIN = NodeURL.fileURLToPath(new URL("../../src/bin.ts", import.meta.url));
const AGENT_SCRIPT = NodeURL.fileURLToPath(new URL("./fakeProviderAgent.ts", import.meta.url));
const NEXT_VERSION_PRELOAD = new URL("./nextVersion.ts", import.meta.url).href;
// Hang guards, sized for a loaded Windows runner where one node start can take seconds.
const SERVER_READY_MS = 180_000;
const SERVER_EXIT_MS = 30_000;
const EVENT_MS = 60_000;
const CLI_MS = 180_000;
const AGENT_EXIT_MS = 10_000;
const DB_BUSY_MS = 5_000;
const LOG_TAIL_CHARS = 4_000;
const EVENT_TEXT_CHARS = 200;
// The provider switches for the folders holding their logins (scripts/lib/dev-provider-homes.ts).
const PROVIDER_HOME_VARIABLES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
];
const AMBIENT_LOGIN_VARIABLES = ["CLAUDE_CODE_OAUTH_TOKEN", "T3CODE_HOME", "T3CODE_AUTH_TOKEN"];

export interface AgentEvent {
  readonly pid: number;
  readonly event: string;
  readonly sessionId?: string;
  readonly text?: string;
  readonly stopReason?: string;
  readonly tool?: string;
  readonly message?: string;
  /** The folder a `session/new` or `session/load` opened in. */
  readonly cwd?: string;
}

export interface WireCapture {
  readonly pid: number;
  readonly sessionId: string;
  readonly kind: "session/_meta" | "tools/list";
  readonly bytes: string;
}

export type StopKind =
  /** The desktop's safe update: both markers, then SIGTERM (a hard stop on Windows). */
  | "update"
  /** A crash or power cut: SIGKILL with no marker. */
  | "crash";

/** "previous" is this checkout's build (N-1); "next" is N, the same build with a changed tool surface. */
export type ServerVersion = "previous" | "next";

export interface ChaosServer {
  stop(kind: StopKind): Promise<void>;
}

export interface StartedThread {
  readonly threadId: string;
  readonly runId: string;
}

export interface ThreadState {
  readonly status: string;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>;
}

export interface ChaosEnvironment extends AsyncDisposable {
  readonly workspace: string;
  /** Where the server creates thread worktrees. */
  readonly worktreesDir: string;
  startServer(version: ServerVersion): Promise<ChaosServer>;
  /** SIGKILLs a fake agent while the server lives on. */
  killAgent(pid: number): void;
  startThread(message: string): Promise<StartedThread>;
  showThread(threadId: string): Promise<ThreadState>;
  /**
   * Resolves once a restarted server has decided whether the run its crash cut goes on. Check that
   * a run did not resume only after this: another thread's progress says nothing about it.
   */
  waitForRestartDecision(runId: string): Promise<void>;
  events(): ReadonlyArray<AgentEvent>;
  wire(): ReadonlyArray<WireCapture>;
  waitForEvent(
    label: string,
    predicate: (event: AgentEvent, index: number) => boolean,
  ): Promise<AgentEvent>;
}

function readNdjson<A>(file: string): ReadonlyArray<A> {
  if (!NodeFS.existsSync(file)) return [];
  return readFinishedLines(file).map((line) => JSON.parse(line) as A);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address !== null
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

/** Resolves once `ready()` returns a value, re-checking whenever `dir` changes. */
function waitUntil<A>(
  dir: string,
  label: string,
  ready: () => A | undefined,
  guardMs: number,
  diagnostics: () => string,
): Promise<A> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      watcher.close();
      clearTimeout(guard);
      clearInterval(sweep);
      finish();
    };
    const check = () => {
      let value: A | undefined;
      try {
        value = ready();
      } catch (cause) {
        return settle(() => reject(cause));
      }
      if (value !== undefined) settle(() => resolve(value));
    };
    const watcher = NodeFS.watch(dir, { recursive: false }, check);
    // fs.watch drops events on some file systems; a slow sweep backs it up.
    const sweep = setInterval(check, 250);
    const guard = setTimeout(
      () =>
        settle(() =>
          reject(new Error(`Timed out waiting for ${label}.\n${diagnostics().slice(-6_000)}`)),
        ),
      guardMs,
    );
    check();
  });
}

/** Waits, bounded, for killed processes to be gone; no exit event reaches another process. */
async function waitForExit(pids: ReadonlyArray<number>): Promise<void> {
  const deadline = performance.now() + AGENT_EXIT_MS;
  while (pids.some((pid) => isProcessAlive(pid)) && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function makeChaosEnvironment(): Promise<ChaosEnvironment> {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-chaos-")));
  const baseDir = NodePath.join(root, "home");
  const stateDir = NodePath.join(baseDir, "userdata");
  const runtimeDir = NodePath.join(baseDir, "runtime");
  const workspace = NodePath.join(root, "workspace");
  const agentDir = NodePath.join(root, "agent");
  const serverLog = NodePath.join(root, "server.log");
  for (const dir of [stateDir, runtimeDir, workspace, agentDir]) {
    NodeFS.mkdirSync(dir, { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "chaos workspace\n");
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    ["-c", "user.name=chaos", "-c", "user.email=chaos@example.invalid", "commit", "-qm", "init"],
  ]) {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: workspace, stdio: "ignore" });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed in the chaos workspace`);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const variable of AMBIENT_LOGIN_VARIABLES) delete env[variable];
  for (const variable of PROVIDER_HOME_VARIABLES) {
    env[variable] = NodePath.join(root, "provider-homes", variable.toLowerCase());
    NodeFS.mkdirSync(env[variable], { recursive: true });
  }

  const port = await freePort();
  // Each running server and the promise of its exit.
  const servers = new Map<NodeChildProcess.ChildProcess, Promise<void>>();
  const eventsFile = NodePath.join(agentDir, "events.ndjson");
  const wireFile = NodePath.join(agentDir, "wire.ndjson");
  const events = () => readNdjson<AgentEvent>(eventsFile);
  const killedAgents = new Set<number>();
  // Each part is cut on its own, so long prompts never push the server log out of a report.
  const tail = () => {
    const log = NodeFS.existsSync(serverLog) ? NodeFS.readFileSync(serverLog, "utf8") : "";
    const brief = events().map((event) =>
      JSON.stringify(
        event.text === undefined ? event : { ...event, text: event.text.slice(-EVENT_TEXT_CHARS) },
      ),
    );
    return `server log:\n${log.slice(-LOG_TAIL_CHARS)}\nagent events:\n${brief.join("\n")}`;
  };

  NodeFS.writeFileSync(
    NodePath.join(stateDir, "settings.json"),
    JSON.stringify(
      {
        providerInstances: {
          // The default instances would probe the real CLIs on every start.
          codex: { driver: "codex", enabled: false },
          claudeAgent: { driver: "claudeAgent", enabled: false },
          [CHAOS_INSTANCE_ID]: {
            driver: "acpRegistry",
            displayName: "Chaos",
            config: {
              source: "local",
              commandPath: process.execPath,
              commandArgs: [AGENT_SCRIPT, "--state-dir", agentDir],
              customModels: [CHAOS_MODEL_ID],
            },
          },
        },
      },
      null,
      2,
    ),
  );

  const startServer = async (version: ServerVersion): Promise<ChaosServer> => {
    const log = NodeFS.openSync(serverLog, "a");
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        ...(version === "next" ? ["--import", NEXT_VERSION_PRELOAD] : []),
        SERVER_BIN,
        "--base-dir",
        baseDir,
        "--port",
        String(port),
        "--no-browser",
        workspace,
      ],
      // Outside the root: on Windows a killed server's children outlive it and pin their cwd.
      { cwd: NodeOS.tmpdir(), env, stdio: ["ignore", log, log] },
    );
    NodeFS.closeSync(log);
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => {
        servers.delete(child);
        resolve();
      }),
    );
    servers.set(child, exited);
    const runtimeState = NodePath.join(stateDir, "server-runtime.json");
    await waitUntil(
      stateDir,
      "the server to start",
      () => {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(`The server exited early.\n${tail()}`);
        if (!NodeFS.existsSync(runtimeState)) return undefined;
        const state = JSON.parse(NodeFS.readFileSync(runtimeState, "utf8")) as { pid?: number };
        return state.pid === child.pid ? true : undefined;
      },
      SERVER_READY_MS,
      tail,
    );
    return {
      stop: async (kind) => {
        if (kind === "update") {
          for (const marker of [
            DESKTOP_UPDATE_RESTART_MARKER_FILE,
            DESKTOP_UPDATE_RESUME_THREADS_MARKER_FILE,
          ]) {
            NodeFS.writeFileSync(NodePath.join(runtimeDir, marker), "");
          }
        }
        child.kill(kind === "update" ? "SIGTERM" : "SIGKILL");
        let guard: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exited,
          new Promise((_, reject) => {
            guard = setTimeout(
              () => reject(new Error(`The server did not exit after ${kind}.\n${tail()}`)),
              SERVER_EXIT_MS,
            );
          }),
        ]).finally(() => clearTimeout(guard));
      },
    };
  };

  const cli = (args: ReadonlyArray<string>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      NodeChildProcess.execFile(
        process.execPath,
        [SERVER_BIN, ...args, "--base-dir", baseDir, "--json"],
        { cwd: NodeOS.tmpdir(), env, timeout: CLI_MS, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) =>
          error
            ? reject(
                new Error(`t3 ${args.join(" ")} failed: ${stderr || error.message}\n${tail()}`),
              )
            : resolve(JSON.parse(stdout)),
      );
    });

  return {
    workspace,
    worktreesDir: NodePath.join(baseDir, "worktrees"),
    startServer,
    killAgent: (pid) => {
      killedAgents.add(pid);
      process.kill(pid, "SIGKILL");
    },
    startThread: async (message) => {
      const launched = (await cli([
        "thread",
        "start",
        workspace,
        message,
        "--provider",
        CHAOS_INSTANCE_ID,
        "--model",
        CHAOS_MODEL_ID,
      ])) as StartedThread;
      return { threadId: launched.threadId, runId: launched.runId };
    },
    showThread: async (threadId) => {
      const shown = (await cli(["thread", "show", threadId])) as {
        thread: { status: string };
        messages: ThreadState["messages"];
      };
      return { status: shown.thread.status, messages: shown.messages };
    },
    waitForRestartDecision: async (runId) => {
      using db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, STATE_DB_FILENAME), {
        readOnly: true,
        timeout: DB_BUSY_MS,
      });
      // Recovery ends a cut run and queues its continuation in one commit, and the continuation
      // settles once it has resumed the run or left it.
      const decided = db.prepare(`
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE run_id = ?
          AND status IN ('completed', 'interrupted', 'failed', 'cancelled')
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE effect_id = ? AND status IN ('pending', 'running')
          )
      `);
      const effectId = restartContinuationEffectId(RunId.make(runId));
      await waitUntil(
        stateDir,
        `the restart decision about ${runId}`,
        () => (decided.get(runId, effectId) === undefined ? undefined : true),
        EVENT_MS,
        tail,
      );
    },
    events,
    wire: () => readNdjson<WireCapture>(wireFile),
    waitForEvent: (label, predicate) =>
      waitUntil(agentDir, label, () => events().find(predicate), EVENT_MS, tail),
    [Symbol.asyncDispose]: async () => {
      const exits = [...servers].map(([child, exited]) => {
        child.kill("SIGKILL");
        return exited;
      });
      await Promise.all(exits);
      // Agents a planned update detached from the server live on. Only an agent that never
      // recorded its exit can still be one, so the reused pid of an ended agent is never killed.
      const recorded = events();
      const ended = new Set(recorded.filter((event) => event.event === "exit").map((e) => e.pid));
      const live = [...new Set(recorded.map((event) => event.pid))].filter(
        (pid) => !ended.has(pid) && !killedAgents.has(pid) && isProcessAlive(pid),
      );
      for (const pid of live) process.kill(pid, "SIGKILL");
      await waitForExit([...live, ...killedAgents]);
      const artifacts = process.env.T3CODE_UPGRADE_CHAOS_ARTIFACTS;
      if (artifacts) {
        for (const kept of [serverLog, agentDir].filter((path) => NodeFS.existsSync(path))) {
          NodeFS.cpSync(
            kept,
            NodePath.join(artifacts, NodePath.basename(root), NodePath.basename(kept)),
            {
              recursive: true,
            },
          );
        }
      }
      try {
        NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      } catch (cause) {
        // A leftover temp folder must not fail the cases of a scenario that already ran.
        console.error(`Could not remove the chaos folder ${root}`, cause);
      }
    },
  };
}
