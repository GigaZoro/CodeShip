// @effect-diagnostics nodeBuiltinImport:off - Executes the generated remote launcher in an isolated shell with fake commands and clock.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { launchOrReuseRemoteServer, type RemoteT3RunnerOptions } from "./tunnel.ts";

// Capture exactly the script sent over SSH, then run it with fake remote commands.
export const captureLauncherFor = Effect.fn("test.captureLauncher")(function* (
  runner: RemoteT3RunnerOptions,
) {
  let script = "";
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand") {
        const stdin = command.options.stdin;
        if (typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)) {
          script = yield* stdin.stream.pipe(Stream.decodeText(), Stream.mkString);
        }
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(new TextEncoder().encode('{"remotePort":3773}\n')),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  yield* launchOrReuseRemoteServer(
    { alias: "test", hostname: "test.invalid", username: null, port: null },
    undefined,
    runner,
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
  return script;
});

export const captureLauncher = captureLauncherFor({ nodeScriptPath: "/fake/server.ts" });

function holdLock(path: string) {
  const db = new NodeSqlite.DatabaseSync(path);
  db.exec("BEGIN EXCLUSIVE;");
  return { [Symbol.dispose]: () => db.close() };
}

// Every real Node start costs a busy macOS machine a good part of a second, so a poll whose answer cannot have changed
// gets the first one again. The scripts under test still decide where an update wait begins and where it ends.
const REMEMBERED_ANSWERS = `
marker_answer() {
  MARKER="$1"
  shift
  printf 'marker %s\\n' "$NOW" >> "$HOME/events"
  if [ -e "$MARKER" ] && [ -e "$HOME/marker-window" ]; then
    read -r SINCE UNTIL < "$HOME/marker-window"
    if [ "$NOW" -gt "$SINCE" ] && [ "$NOW" -lt "$UNTIL" ]; then
      printf '%s' "$((UNTIL - NOW))"
      return
    fi
  fi
  LEFT="$("$@")"
  [ -n "$LEFT" ] || return 0
  printf '%s %s\\n' "$NOW" "$((NOW + LEFT))" > "$HOME/marker-window"
  printf '%s' "$LEFT"
}
# The test holds the home's lock for the whole launch or not at all, so one real look answers every poll.
home_lock_answer() {
  [ -e "$HOME/home-owned" ] || {
    OWNED=0
    "$@" || OWNED=$?
    printf '%s\\n' "$OWNED" > "$HOME/home-owned"
  }
  read -r OWNED < "$HOME/home-owned"
  return "$OWNED"
}`;

// Stands in for the remote host's Node: it answers from the fake clock, and only the scripts under test run in real Node.
const FAKE_NODE = `${REMEMBERED_ANSWERS}
IFS= read -r NOW < "$HOME/clock"
case "\${2:-}" in
  */server-runtime.json)
    # A started server publishes its runtime record, which the launch waits for.
    # The fake nohup runs in the background, so wait for it instead of racing it.
    if [ -e "$HOME/picked-port" ]; then
      while [ ! -e "$HOME/started-server" ]; do /bin/sleep 0.01; done
    fi
    if [ -e "$HOME/started-server" ]; then
      printf 'record %s\\n' "$NOW" >> "$HOME/events"
      IFS= read -r SERVER_PID < "$HOME/started-server"
      printf '%s 5999' "$SERVER_PID"
      exit 0
    fi
    printf 'runtime %s\\n' "$NOW" >> "$HOME/events"
    if [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$2" ]; then printf '%s %s' "$TEST_SERVER_PID" 4888
    elif [ "$TEST_PUBLISH_AFTER_FIRST_READ" = 1 ]; then
      mkdir -p "\${2%/*}"
      printf '{}' > "$2"
      rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
      exit 1
    elif [ -n "$TEST_INITIAL_PORT" ]; then printf '%s %s' "$TEST_SERVER_PID" "$TEST_INITIAL_PORT"
    else exit 1; fi ;;
  */port)
    printf 'start %s\\n' "$NOW" >> "$HOME/events"
    : > "$HOME/picked-port"
    printf 5999 ;;
  [0-9]*)
    printf 'probe %s %s\\n' "$2" "$NOW" >> "$HOME/events"
    [ "$2" = 5999 ] || { [ "$2" = 4888 ] && { [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$HOME/.t3/userdata/server-runtime.json" ]; }; } ;;
  */desktop-update-in-progress) marker_answer "$2" "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
  */.t3) home_lock_answer "$TEST_REAL_NODE" "$@" ;;
  *) exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
esac`;

// Each fake second is one real poll of the launcher. A busy macOS machine takes about 0.1 s to start a process, so the
// commands a poll runs are shell functions: as scripts on PATH, a poll started ten processes and a wait outlasted the limit.
const FAKE_HOST_FUNCTIONS = `
kill() {
  if [ "$1" = -0 ]; then command kill "$@"; else
    printf 'kill %s\\n' "$*" >> "$HOME/events"
    return 1
  fi
}
sleep() (
  IFS= read -r NOW < "$HOME/clock"
  case "$1" in
    1) NOW=$((NOW + 1000)) ;;
    0.1) NOW=$((NOW + 100)) ;;
    *) printf 'the fake sleep does not know %s\\n' "$1" >&2; exit 1 ;;
  esac
  if [ -n "$TEST_CLOCK_JUMP" ] && [ ! -e "$HOME/jumped" ]; then
    NOW="$TEST_CLOCK_JUMP"
    : > "$HOME/jumped"
  fi
  printf '%s\\n' "$NOW" > "$HOME/clock"
  if [ "$TEST_CLEAR_MARKER" = 1 ] && [ "$NOW" -ge "$TEST_READY_AT" ]; then
    rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
  fi
)
cat() {
  # Every poll reads a PID file that only a started server writes.
  if [ "$#" -eq 1 ] && [ ! -e "$1" ]; then return 1; fi
  command cat "$@"
}
date() (
  [ "$*" = +%s ] || { printf 'the fake date does not know %s\\n' "$*" >&2; exit 1; }
  IFS= read -r NOW < "$HOME/clock"
  printf '%s\\n' "$((NOW / 1000))"
)
`;

export function runLauncher(
  script: string,
  options: {
    readonly marker?: unknown;
    readonly archive?: boolean;
    readonly clearMarkerOnReady?: boolean;
    readonly recordedKind?: "managed" | "external";
    readonly clockJump?: number;
    readonly readyAt?: number;
    readonly initialPort?: number;
    // A boot service between two servers holds the home with no runtime record yet.
    readonly serviceServing?: boolean;
    readonly allowFailure?: boolean;
    // The desktop publishes runtime and removes the marker right after the first runtime read.
    readonly publishAfterFirstRuntimeRead?: boolean;
  },
) {
  const root = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
  const home = NodeFS.mkdtempSync(NodePath.join(root, "packages/ssh/.ssh-launcher-test-"));
  try {
    const bin = NodePath.join(home, "bin");
    const runtime = NodePath.join(home, ".t3/runtime");
    NodeFS.mkdirSync(bin);
    NodeFS.mkdirSync(runtime, { recursive: true });
    const markerPath = NodePath.join(runtime, "desktop-update-in-progress");
    if (options.marker)
      NodeFS.writeFileSync(
        markerPath,
        typeof options.marker === "string" ? options.marker : JSON.stringify(options.marker),
      );
    NodeFS.writeFileSync(NodePath.join(home, "clock"), "0\n");
    NodeFS.writeFileSync(NodePath.join(home, "events"), "");
    const executable = (name: string, body: string) =>
      NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, {
        mode: 0o755,
      });
    NodeFS.writeFileSync(
      NodePath.join(home, "clock.cjs"),
      `
const fs = require('node:fs');
Date.now = () => Number(fs.readFileSync(process.env.HOME + '/clock', 'utf8'));
`,
    );
    // The launcher waits for this file, so it appears whole.
    executable(
      "nohup",
      'printf "%s\\n" "$$" > "$HOME/starting-server"\nmv "$HOME/starting-server" "$HOME/started-server"',
    );
    // The test process stands in for a recorded server; report the serve command it would run.
    executable(
      "ps",
      `if [ "$*" = "-ww -o args= -p $TEST_SERVER_PID" ]; then
  printf '/bin/sh %s/.t3/ssh-launch/test-target/run-t3.sh serve --host 127.0.0.1 --port 5999\\n' "$HOME"
  exit 0
fi
PATH=/usr/bin:/bin exec ps "$@"`,
    );
    if (options.recordedKind) {
      const state = NodePath.join(home, ".t3/ssh-launch/test-target");
      NodeFS.mkdirSync(state, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(state, "pid"), String(process.pid));
      NodeFS.writeFileSync(NodePath.join(state, "port"), "5999");
      NodeFS.writeFileSync(NodePath.join(state, "managed"), options.recordedKind);
      const runner = script.split("cat >\"$RUNNER_NEXT\" <<'SH'\n")[1]?.split("\nSH\n")[0];
      if (!runner) throw new Error("runner missing");
      NodeFS.writeFileSync(NodePath.join(state, "run-t3.sh"), runner + "\n");
    }
    if (options.archive) {
      // The runtime is a process of its own, so here the fake Node has to be a script.
      executable("test-node", FAKE_NODE);
      executable("node", 'printf "unexpected host node invocation\\n" >&2; exit 1');
      const version = NodePath.join(home, ".t3/runtime/versions/1.2.3");
      NodeFS.mkdirSync(version, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(version, ".install-complete"), "1.2.3");
      NodeFS.writeFileSync(
        NodePath.join(home, "helper.ts"),
        `
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command } from "effect/cli";
import { sshHelperCommand } from ${JSON.stringify(NodePath.join(root, "apps/server/src/cli/sshHelper.ts"))};
await Effect.runPromise(Command.runWith(sshHelperCommand, { version: "1.2.3" })(process.argv.slice(2)).pipe(Effect.provide(NodeServices.layer)));
`,
      );
      NodeFS.writeFileSync(
        NodePath.join(version, "t3"),
        `#!/bin/sh
set -eu
if [ "$1" = --version ]; then printf v1.2.3; exit; fi
[ "$1" = __ssh-helper ]
IFS= read -r NOW < "$HOME/clock"
${REMEMBERED_ANSWERS}
case "$2" in
  update-remaining) marker_answer "$3" "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$HOME/helper.ts" "$2" "$3" ;;
  home-owned) home_lock_answer "$TEST_REAL_NODE" "$HOME/helper.ts" "$2" "$3" ;;
  runtime-port | pick-port | wait-ready) exec "$HOME/bin/test-node" - "$3" ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
    }
    using _serving = options.serviceServing
      ? holdLock(NodePath.join(runtime, "service-serving.lock"))
      : undefined;
    const result = NodeChildProcess.spawnSync("/bin/sh", ["-s", "--", "test-target"], {
      input: `${FAKE_HOST_FUNCTIONS}${options.archive ? "" : `node() (${FAKE_NODE}\n)\n`}${script}`,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        TEST_REAL_NODE: process.execPath,
        TEST_CLEAR_MARKER: options.clearMarkerOnReady ? "1" : "0",
        TEST_CLOCK_JUMP: options.clockJump === undefined ? "" : String(options.clockJump),
        TEST_SERVER_PID: String(process.pid),
        TEST_READY_AT: String(options.readyAt ?? 1_000_000),
        TEST_INITIAL_PORT: options.initialPort === undefined ? "" : String(options.initialPort),
        TEST_PUBLISH_AFTER_FIRST_READ: options.publishAfterFirstRuntimeRead ? "1" : "0",
      },
    });
    if (result.error || (result.status !== 0 && !options.allowFailure))
      throw new Error(
        `launcher failed: ${result.error ?? result.status}\n${result.stderr}\n${result.stdout}\n${NodeFS.readFileSync(NodePath.join(home, "events"), "utf8")}`,
      );
    return {
      status: result.status,
      stderr: result.stderr,
      output: result.status === 0 ? JSON.parse(result.stdout.trim()) : undefined,
      events: NodeFS.readFileSync(NodePath.join(home, "events"), "utf8").trim().split("\n"),
      now: Number(NodeFS.readFileSync(NodePath.join(home, "clock"), "utf8")),
      markerExists: NodeFS.existsSync(markerPath),
    };
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}
