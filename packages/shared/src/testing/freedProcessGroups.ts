// @effect-diagnostics nodeBuiltinImport:off -- the model asks the kernel which numbers are in use.
import * as NodeChildProcess from "node:child_process";

import * as Effect from "effect/Effect";

import { holdProcessGroup } from "../processGroup.ts";

type Kill = (pid: number, signal?: string | number) => boolean;

/**
 * `kill`, except that signals to a group whose number nothing has any longer are recorded instead.
 * A simulated reused group has members and no leader. One look may find a freed group empty: the first
 * while its leader's exit is told, or the first after one since then found others. Any other is late.
 * A worker runs its source too, so it is given what it calls.
 */
function recordSignalsToFreedGroups(
  kill: Kill,
  { ChildProcess, execFileSync }: Pick<typeof NodeChildProcess, "ChildProcess" | "execFileSync">,
  reusedGroup: () => number,
  record: (signal: string) => void,
): Kill {
  // macOS ps shows no session ids and Node reads none, so python3 asks getsid of every process.
  const sessionScript = [
    "import os, subprocess, sys",
    "try:",
    "    pids = [p for p in os.listdir('/proc') if p.isdigit()] if os.path.isdir('/proc/self') else \\",
    "        subprocess.run(['ps', '-A', '-o', 'pid='], capture_output=True, text=True, check=True).stdout.split()",
    "except Exception:",
    "    sys.exit(2)",
    "for pid in pids:",
    "    try:",
    "        if os.getsid(int(pid)) == int(sys.argv[1]): sys.exit(0)",
    "    except OSError:",
    "        pass",
    "sys.exit(1)",
  ].join("\n");
  const has = (id: number) => {
    try {
      kill(id, 0);
      return true;
    } catch (error) {
      return (error as { code?: string }).code === "EPERM";
    }
  };
  const inUse = (id: number) => {
    if (has(id) || has(-id)) return true;
    try {
      execFileSync("python3", ["-c", sessionScript, String(id)], { stdio: "ignore" });
      return true;
    } catch (error) {
      if ((error as { status?: number }).status === 1) return false;
      throw error;
    }
  };
  // The groups that a look may still find empty.
  const mayBeEmpty = new Map<number, "its leader's exit is told" | "others were left">();
  const { prototype } = ChildProcess;
  const { emit } = prototype;
  prototype.emit = function (this: NodeChildProcess.ChildProcess, ...event: Array<unknown>) {
    if (event[0] !== "exit") return Reflect.apply(emit, this, event);
    const group = -this.pid!;
    mayBeEmpty.set(group, "its leader's exit is told");
    try {
      return Reflect.apply(emit, this, event);
    } finally {
      if (mayBeEmpty.get(group) !== "others were left") mayBeEmpty.delete(group);
    }
  };
  return (pid, signal) => {
    if (Math.abs(pid) === reusedGroup()) {
      if (signal !== 0) record(`${pid} ${signal ?? "SIGTERM"}`);
      if (pid > 0) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      return true;
    }
    if (pid < -1 && !inUse(-pid)) {
      if (signal === 0 && mayBeEmpty.delete(pid)) {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
      record(`${pid} ${signal ?? "SIGTERM"}`);
      return true;
    }
    if (pid >= -1) return kill(pid, signal);
    let isEmpty = false;
    try {
      return kill(pid, signal);
    } catch (error) {
      isEmpty = (error as { code?: string }).code === "ESRCH";
      throw error;
    } finally {
      // Nobody is the last answer too while others in the leader's session keep the number.
      if (isEmpty) mayBeEmpty.delete(pid);
      else if (signal === 0) mayBeEmpty.set(pid, "others were left");
    }
  };
}

/**
 * Python, for a held command that leads its group, that defines `holders()`, the other processes of
 * the command's session, and `await_holder(watching)`, which calls `watching()` once it watches the
 * first of them and returns once that one ended, at once when none is left. It imports os, select,
 * subprocess and sys.
 */
export const AWAIT_HOLDER_PYTHON = [
  "import os, select, subprocess, sys",
  "def holders():",
  "    me = os.getpid()",
  "    pids = [int(p) for p in os.listdir('/proc') if p.isdigit()] if os.path.isdir('/proc/self') else \\",
  "        [int(p) for p in subprocess.run(['ps', '-A', '-o', 'pid='], capture_output=True, text=True, check=True).stdout.split()]",
  "    def session(pid):",
  "        try: return os.getsid(pid)",
  "        except OSError: return None",
  "    return [pid for pid in pids if pid != me and session(pid) == me]",
  "def await_holder(watching):",
  "    held = holders()",
  "    try:",
  "        if sys.platform == 'darwin':",
  "            ended = select.kqueue()",
  "            ended.control([select.kevent(held[0], select.KQ_FILTER_PROC, select.KQ_EV_ADD, select.KQ_NOTE_EXIT)], 0)",
  "        else:",
  "            ended = os.pidfd_open(held[0])",
  "    except (IndexError, ProcessLookupError):",
  "        watching()",
  "        return",
  "    watching()",
  "    if sys.platform == 'darwin': ended.control(None, 1)",
  "    else: select.select([ended], [], [])",
].join("\n");

/**
 * Whether this host can hold the group of a command started with `env`: it has bash and an init
 * that reaps orphans, and bash passes `env` on as given.
 */
export const hostHoldsProcessGroups = (env: NodeJS.ProcessEnv = {}) =>
  holdProcessGroup({ command: "/bin/sh", args: [], env }, { fd: 3 }) !== undefined;

const WORKER_RECORD = "T3_TEST_FREED_GROUP_SIGNALS";
const REUSED_GROUP = "T3_TEST_REUSED_PROCESS_GROUP";

/**
 * Source a worker runs first so that, while `watchFreedGroupSignals` is in scope, its signals to
 * freed groups are recorded. The worker must share this process's environment.
 */
export const freedGroupsWorkerPreamble = `{
  const watch = (${recordSignalsToFreedGroups.toString()});
  const kill = process.kill.bind(process);
  const watched = watch(
    kill,
    require("node:child_process"),
    () => Number(process.env.${REUSED_GROUP}),
    (signal) => { process.env.${WORKER_RECORD} += signal + "\\n"; },
  );
  process.kill = (pid, signal) =>
    process.env.${WORKER_RECORD} === undefined ? kill(pid, signal) : watched(pid, signal);
}
`;

/**
 * Within the scope, signals this process and its preambled workers send to freed groups are
 * recorded instead of sent. `reuseWithoutLeader` makes a freed group appear to belong to an
 * unrelated, leaderless group and records any attempted delivery to it too.
 */
const installFreedGroupWatch = () => {
  const { kill } = process;
  const emit = Object.getOwnPropertyDescriptor(NodeChildProcess.ChildProcess.prototype, "emit");
  const signals: Array<string> = [];
  process.kill = recordSignalsToFreedGroups(
    kill.bind(process),
    NodeChildProcess,
    () => Number(process.env[REUSED_GROUP]),
    (signal) => signals.push(signal),
  ) as typeof process.kill;
  process.env[WORKER_RECORD] = "";
  return { kill, emit, signals };
};

const uninstallFreedGroupWatch = ({
  kill,
  emit,
}: Pick<ReturnType<typeof installFreedGroupWatch>, "kill" | "emit">) => {
  process.kill = kill;
  const { prototype } = NodeChildProcess.ChildProcess;
  // Node's own is inherited, unless somebody else has put one here.
  if (emit === undefined) Reflect.deleteProperty(prototype, "emit");
  else Object.defineProperty(prototype, "emit", emit);
  delete process.env[WORKER_RECORD];
  delete process.env[REUSED_GROUP];
};

export const watchFreedGroupSignals = Effect.acquireRelease(
  Effect.sync(installFreedGroupWatch),
  (installed) => Effect.sync(() => uninstallFreedGroupWatch(installed)),
).pipe(
  Effect.map(({ signals }) => ({
    reuseWithoutLeader: (pid: number) => {
      process.env[REUSED_GROUP] = String(pid);
    },
    signals: (): ReadonlyArray<string> => [
      ...signals,
      ...(process.env[WORKER_RECORD] ?? "").split("\n").filter((line) => line !== ""),
    ],
  })),
);
