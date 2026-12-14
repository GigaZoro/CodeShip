// @effect-diagnostics nodeBuiltinImport:off -- runs the stand-in under a real sh with fake systemd tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { quoteShell } from "@t3tools/shared/AgentScope";
import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { COMMAND_SHELL_ENV, commandShellScript } from "./agentCommandShell.ts";

const SLICE = "app-t3code-agents-0123456789ab-0a1b2c3d.slice";
const AGENT_CGROUP = `0::/user.slice/user@1000.service/app.slice/${SLICE}/t3code-claude-0a1b2c3d.scope`;
// Hang guard only: a loaded machine can take seconds to start sh.
const HANG_GUARD_MS = 60_000;

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const makeStandIn = ({
  cgroup = AGENT_CGROUP,
  systemdRun = "runs",
  result = "oom-kill",
}: {
  /** The stand-in's own line in /proc/self/cgroup. */
  readonly cgroup?: string;
  readonly systemdRun?: "runs" | "fails";
  /** The Result systemd reports for a killed command's scope. */
  readonly result?: string;
} = {}) => {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-shell-")),
  );
  dirs.push(dir);
  const log = NodePath.join(dir, "calls.log");
  const runtimeDir = NodePath.join(dir, "run");
  NodeFS.mkdirSync(runtimeDir);
  const tool = (name: string, body: string) => {
    const file = NodePath.join(dir, name);
    NodeFS.writeFileSync(
      file,
      `#!/bin/sh\nprintf '${name} %s\\n' "$*" >>${quoteShell(log)}\n${body}\n`,
      {
        mode: 0o755,
      },
    );
    return file;
  };
  // Like `systemd-run --scope`, which runs the command in its own process once the scope exists.
  const systemdRunFile = tool(
    "systemd-run",
    systemdRun === "fails"
      ? "echo 'Failed to start transient scope unit' >&2; exit 1"
      : 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
  );
  const systemctlFile = tool(
    "systemctl",
    `case $2 in show) printf 'ActiveState=failed\\nResult=${result}\\nControlGroup=\\n' ;; esac`,
  );
  const cgroupFile = NodePath.join(dir, "cgroup");
  NodeFS.writeFileSync(cgroupFile, `${cgroup}\n`);
  const script = commandShellScript({
    name: "bash",
    sh: "/bin/sh",
    systemdRun: systemdRunFile,
    systemctl: systemctlFile,
    runtimeDir,
    literalArgs: true,
  });
  const standIn = NodePath.join(dir, "bash");
  const placed = script.replace("</proc/self/cgroup", `<${quoteShell(cgroupFile)}`);
  expect(placed).not.toBe(script);
  NodeFS.writeFileSync(standIn, placed, { mode: 0o700 });

  const run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
    NodeChildProcess.spawnSync(standIn, args, {
      encoding: "utf8",
      timeout: HANG_GUARD_MS,
      env: {
        PATH: process.env.PATH,
        [COMMAND_SHELL_ENV.shell]: "/bin/sh",
        [COMMAND_SHELL_ENV.slice]: SLICE,
        [COMMAND_SHELL_ENV.cap]: "0.2 GiB",
        ...env,
      },
    });
  const calls = () =>
    NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trimEnd().split("\n") : [];
  return { run, calls, runtimeDir };
};

describe.runIf(isLinuxHost)("command shell stand-in in a session slice", () => {
  it("runs a command in a scope of its own and passes its output and status through", () => {
    const standIn = makeStandIn();

    const ran = standIn.run([
      "-c",
      'printf "%s|" "$@"; echo err >&2; exit 5',
      "zero",
      "a b",
      "it's",
    ]);

    expect([ran.status, ran.stdout, ran.stderr]).toEqual([5, "a b|it's|", "err\n"]);
    expect(standIn.calls()).toEqual([
      expect.stringMatching(
        new RegExp(
          `^systemd-run --user --scope --quiet --slice=${SLICE.replaceAll(".", "\\.")} ` +
            "--unit=t3code-shell-[0-9a-f]{8}\\.scope --description=T3\\.CodeShip agent command " +
            "--expand-environment=no --property=TimeoutStopSec=10s " +
            "--property=Delegate=yes --property=OOMPolicy=kill -- /bin/sh -c ",
        ),
      ),
    ]);
    expect(NodeFS.readdirSync(standIn.runtimeDir)).toEqual([]);
  });

  it("makes the command the OOM killer's first pick over the agent", () => {
    const standIn = makeStandIn();

    const ran = standIn.run(["-c", "cat /proc/self/oom_score_adj"]);

    expect(ran.stdout).toBe("1000\n");
  });

  it("says a command ran out of memory and that the session keeps running", () => {
    const standIn = makeStandIn();

    const ran = standIn.run(["-c", "kill -9 $$"]);

    expect([ran.status, ran.stderr]).toEqual([
      137,
      "Killed: out of memory. T3.CodeShip stopped this command and every process it started; " +
        "the session keeps running. This session and its commands share a 0.2 GiB memory cap.\n",
    ]);
    expect(standIn.calls().at(-1)).toMatch(
      /^systemctl --user reset-failed -- t3code-shell-[0-9a-f]{8}\.scope$/,
    );
  });

  it("reports nothing extra for a command killed for another reason", () => {
    const standIn = makeStandIn({ result: "signal" });

    const ran = standIn.run(["-c", "kill -9 $$"]);

    expect([ran.status, ran.stderr]).toEqual([137, ""]);
  });

  it("runs the command once, in place and with a notice, when systemd gives it no scope", () => {
    const standIn = makeStandIn({ systemdRun: "fails" });

    const ran = standIn.run(["-c", "echo ran; exit 3"]);

    expect([ran.status, ran.stdout]).toEqual([3, "ran\n"]);
    expect(ran.stderr).toContain(
      "T3.CodeShip could not give this command a memory scope of its own.",
    );
    expect(NodeFS.readdirSync(standIn.runtimeDir)).toEqual([]);
  });

  it("runs the command in place, with a notice, when it cannot mark the scope it starts", () => {
    const standIn = makeStandIn();

    const ran = standIn.run(["-c", "echo ran; exit 3"], {
      XDG_RUNTIME_DIR: NodePath.join(standIn.runtimeDir, "missing"),
    });

    expect([ran.status, ran.stdout, standIn.calls()]).toEqual([3, "ran\n", []]);
    expect(ran.stderr).toContain(
      "T3.CodeShip could not give this command a memory scope of its own.",
    );
  });
});

describe.skipIf(isWindowsHost)("command shell stand-in outside a session slice", () => {
  it.each([
    {
      where: "without a session slice",
      cgroup: AGENT_CGROUP,
      env: { [COMMAND_SHELL_ENV.slice]: "" },
    },
    {
      where: "in a shell a command started",
      cgroup: `0::/user.slice/${SLICE}/t3code-shell-0a1b2c3d.scope`,
      env: {},
    },
    { where: "outside the session", cgroup: "0::/user.slice/session-2.scope", env: {} },
  ])("runs the command in place $where", ({ cgroup, env }) => {
    const standIn = makeStandIn({ cgroup });

    const ran = standIn.run(["-c", 'echo "$1"; exit 4', "zero", "ran"], env);

    expect([ran.status, ran.stdout, ran.stderr]).toEqual([4, "ran\n", ""]);
    expect(standIn.calls()).toEqual([]);
  });
});
