// @effect-diagnostics nodeBuiltinImport:off -- spawns disposable child/PTY processes to verify live OS identity and survivor probing.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";
import { recordSyncDiskCalls } from "../testUtils/syncDiskCalls.ts";
import {
  SETUP_ATTEMPT_ENV_VAR,
  SetupProcessProbe,
  describeHeldSetupClaim,
  encodeSetupProcessProof,
  encodeSetupSettled,
  isHeldSetupClaim,
  parseSetupProcessProof,
  parseSetupSettled,
} from "./setupClaimProof.ts";

describe("setupClaimProof", () => {
  it("encodes, parses, and formats setup process proofs and settled tokens", () => {
    const encoded = encodeSetupProcessProof({
      v: 1,
      token: "abc123",
      host: "host-a",
      machine: "machine-a",
      pid: 4242,
      recordedAt: 1_700_000_000_000,
      startTime: "Mon Dec 21 10:00:00 2026",
      terminalId: "setup-install",
      runId: "run-1",
      messageId: "msg-1",
      lockFile: "/tmp/setup.lock",
      worktreePath: "/tmp/worktree",
      jobControlSafe: true,
      envMarker: true,
    });
    assert.deepStrictEqual(parseSetupProcessProof(encoded), {
      v: 1,
      token: "abc123",
      host: "host-a",
      machine: "machine-a",
      pid: 4242,
      recordedAt: 1_700_000_000_000,
      startTime: "Mon Dec 21 10:00:00 2026",
      terminalId: "setup-install",
      runId: "run-1",
      messageId: "msg-1",
      lockFile: "/tmp/setup.lock",
      worktreePath: "/tmp/worktree",
      jobControlSafe: true,
      envMarker: true,
    });
    assert.include(describeHeldSetupClaim(encoded), "PID 4242 on host-a");
    assert.isTrue(isHeldSetupClaim(encoded, "preparing:"));
    assert.isFalse(isHeldSetupClaim("preparing:tok", "preparing:"));

    const settled = encodeSetupSettled({ v: 1, runId: "run-1", messageId: "msg-1" });
    assert.deepStrictEqual(parseSetupSettled(settled), {
      v: 1,
      runId: "run-1",
      messageId: "msg-1",
    });
    assert.isNull(parseSetupProcessProof(settled));
    assert.isFalse(isHeldSetupClaim(settled, "preparing:"));

    assert.isNull(parseSetupProcessProof("earlier-setup"));
    assert.isNull(parseSetupProcessProof("running:{bad json"));
    assert.include(describeHeldSetupClaim("earlier-setup"), "could not be confirmed stopped");
  });

  it.live("distinguishes running, stopped, reused-PID, and unknown setup processes", () =>
    Effect.gen(function* () {
      const probe = yield* SetupProcessProbe;
      const platform = yield* HostProcess.Platform;
      const now = yield* Clock.currentTimeMillis;
      const host = probe.hostname();
      assert.strictEqual(host, NodeOS.hostname());

      assert.strictEqual(
        yield* probe.checkStopped({
          v: 1,
          token: "other-host",
          host: `${host}-other`,
          pid: process.pid,
          recordedAt: now,
          startTime: null,
          terminalId: "setup-install",
        }),
        "unknown",
      );
      assert.strictEqual(
        yield* probe.checkStopped({
          v: 1,
          token: "no-pid",
          host,
          pid: null,
          recordedAt: now,
          startTime: null,
          terminalId: "setup-install",
        }),
        "unknown",
      );

      const tempDir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-probe-"))),
        (dir) =>
          Effect.sync(() => {
            NodeFS.rmSync(dir, { recursive: true, force: true });
          }),
      );

      // A mismatched startTime on a live PID proves PID reuse on POSIX (the original process exited).
      if (platform !== "win32") {
        assert.strictEqual(
          yield* probe.checkStopped({
            v: 1,
            token: "reused-token-abc",
            host,
            pid: process.pid,
            recordedAt: now,
            startTime: "Thu Jan 01 00:00:00 1970",
            terminalId: "setup-install",
            worktreePath: tempDir,
            jobControlSafe: true,
            envMarker: true,
          }),
          "stopped",
        );
      }

      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            cwd: tempDir,
            detached: platform !== "win32",
            stdio: "ignore",
          }),
        ),
        (spawned) =>
          Effect.sync(() => {
            spawned.kill("SIGKILL");
          }).pipe(Effect.ignore),
      );
      const pid = child.pid!;
      const startTime = yield* probe.captureStartTime(pid);
      assert.isNotNull(startTime);
      const proof = {
        v: 1 as const,
        token: "live-child-token",
        host,
        pid,
        recordedAt: now,
        startTime,
        terminalId: "setup-install",
        worktreePath: tempDir,
        jobControlSafe: true,
        envMarker: true,
      };
      assert.strictEqual(yield* probe.checkStopped(proof), "running");

      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      yield* Effect.promise(() => exited);

      assert.strictEqual(yield* probe.checkStopped(proof), "stopped");

      // A rename or another network changes the hostname, and another machine can share it.
      const machine = yield* probe.machineId;
      assert.match(machine ?? "", /^[0-9a-f]{64}$/);
      assert.strictEqual(
        yield* probe.checkStopped({ ...proof, machine, host: `${host}-before-rename` }),
        "stopped",
      );
      assert.strictEqual(
        yield* probe.checkStopped({ ...proof, machine: "0".repeat(64) }),
        "unknown",
      );

      // A proof without an inherited per-attempt env marker cannot rule out detached descendants.
      assert.strictEqual(
        yield* probe.checkStopped({
          ...proof,
          envMarker: false,
        }),
        "unknown",
      );

      if (platform === "darwin") {
        // Without worktreePath on macOS, detached SIP-protected binaries (such as /bin/sh or
        // /bin/sleep) cannot be ruled out because ps -E strips their environments.
        assert.strictEqual(
          yield* probe.checkStopped({
            ...proof,
            worktreePath: null,
          }),
          "unknown",
        );
      }
    }).pipe(Effect.provide(layerLiftedProcessDeadlines), Effect.scoped),
  );

  it.live.skipIf(isWindowsHost)(
    "detects a surviving descendant in a different process group via the attempt lockfile after the shell exits",
    () =>
      Effect.gen(function* () {
        const probe = yield* SetupProcessProbe;
        const now = yield* Clock.currentTimeMillis;
        const host = probe.hostname();
        const tempDir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-lock-"))),
          (dir) =>
            Effect.sync(() => {
              NodeFS.rmSync(dir, { recursive: true, force: true });
            }),
        );
        const lockFile = NodePath.join(tempDir, "attempt.lock");
        const pidFile = NodePath.join(tempDir, "child.pid");
        NodeFS.writeFileSync(lockFile, "");

        // The child holds lockFile (FD 3) and the shell's stdout pipe (FD 4) in its own process group.
        // The kernel closes FD 4 after FD 3 on SIGKILL, so the pipe's EOF means the lock is released.
        // The shell's descriptors have one digit: dash (Debian, Ubuntu) runs `exec 10>&1` as a command.
        const shell = NodeChildProcess.spawn(
          "/bin/sh",
          [
            "-c",
            `exec 8>&1 1>/dev/null; ("${process.execPath}" -e "const fs=require('node:fs'),cp=require('node:child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:['ignore','ignore','ignore',9,8]});fs.writeFileSync(process.argv[1],String(c.pid));c.unref();" "$1") 9>"$2"`,
            "sh",
            pidFile,
            lockFile,
          ],
          { detached: true, stdio: ["ignore", "pipe", "ignore"] },
        );
        const shellExited =
          shell.exitCode !== null || shell.signalCode !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => shell.once("exit", () => resolve()));
        const survivorPipe = shell.stdout;
        assert.isDefined(survivorPipe);
        const survivorPipeClosed = new Promise<void>((resolve) => {
          survivorPipe.once("close", () => resolve());
        });
        survivorPipe.resume();
        const shellPid = shell.pid!;
        const startTime = yield* probe.captureStartTime(shellPid);
        yield* Effect.promise(() => shellExited);

        const survivorPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
        assert.isTrue(Number.isInteger(survivorPid) && survivorPid > 1);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(survivorPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }),
        );

        const proof = {
          v: 1 as const,
          token: "survivor-pgid",
          host,
          pid: shellPid,
          recordedAt: now,
          startTime,
          terminalId: "setup-install",
          lockFile,
          worktreePath: tempDir,
          jobControlSafe: true,
          envMarker: true,
        };
        assert.strictEqual(yield* probe.checkStopped(proof), "running");
        // Even after the original shell PID is reused by another live process, the surviving
        // child in another process group must still be detected via the held attempt lockfile.
        assert.strictEqual(
          yield* probe.checkStopped({
            ...proof,
            pid: process.pid,
            startTime: "Thu Jan 01 00:00:00 1970",
          }),
          "running",
        );

        process.kill(survivorPid, "SIGKILL");
        yield* Effect.promise(() => survivorPipeClosed);

        assert.strictEqual(yield* probe.checkStopped(proof), "stopped");
        assert.strictEqual(
          yield* probe.checkStopped({
            ...proof,
            pid: process.pid,
            startTime: "Thu Jan 01 00:00:00 1970",
          }),
          "stopped",
        );
      }).pipe(Effect.provide(layerLiftedProcessDeadlines), Effect.scoped),
  );

  it.live.skipIf(isWindowsHost)(
    "detects a detached Node child that does not inherit FD 9 via the per-attempt environment marker",
    () =>
      Effect.gen(function* () {
        const probe = yield* SetupProcessProbe;
        const now = yield* Clock.currentTimeMillis;
        const host = probe.hostname();
        const tempDir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-env-"))),
          (dir) =>
            Effect.sync(() => {
              NodeFS.rmSync(dir, { recursive: true, force: true });
            }),
        );
        const lockFile = NodePath.join(tempDir, "attempt.lock");
        const pidFile = NodePath.join(tempDir, "child.pid");
        NodeFS.writeFileSync(lockFile, "");
        const attemptToken = `envonly_${process.pid}_${now}`;

        // Spawn a shell that exports T3_SETUP_ATTEMPT_TOKEN and starts a detached Node child
        // WITHOUT forwarding FD 9 (only a parent stdout pipe on child FD 3 for deterministic EOF).
        const shell = NodeChildProcess.spawn(
          "/bin/sh",
          [
            "-c",
            `exec 8>&1 1>/dev/null; (export ${SETUP_ATTEMPT_ENV_VAR}="$3"; "${process.execPath}" -e "const fs=require('node:fs'),cp=require('node:child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:['ignore','ignore','ignore',8]});fs.writeFileSync(process.argv[1],String(c.pid));c.unref();" "$1") 9>"$2"`,
            "sh",
            pidFile,
            lockFile,
            attemptToken,
          ],
          { detached: true, stdio: ["ignore", "pipe", "ignore"] },
        );
        const shellExited =
          shell.exitCode !== null || shell.signalCode !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => shell.once("exit", () => resolve()));
        const survivorPipe = shell.stdout;
        assert.isDefined(survivorPipe);
        const survivorPipeClosed = new Promise<void>((resolve) => {
          survivorPipe.once("close", () => resolve());
        });
        survivorPipe.resume();
        const shellPid = shell.pid!;
        const startTime = yield* probe.captureStartTime(shellPid);
        yield* Effect.promise(() => shellExited);

        const survivorPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
        assert.isTrue(Number.isInteger(survivorPid) && survivorPid > 1);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(survivorPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }),
        );

        const proof = {
          v: 1 as const,
          token: attemptToken,
          host,
          pid: shellPid,
          recordedAt: now,
          startTime,
          terminalId: "setup-install",
          lockFile,
          worktreePath: tempDir,
          jobControlSafe: true,
          envMarker: true,
        };
        assert.strictEqual(yield* probe.checkStopped(proof), "running");
        // Even after the original shell PID is reused by another live process, the surviving
        // detached child must still be detected by its per-attempt environment marker.
        assert.strictEqual(
          yield* probe.checkStopped({
            ...proof,
            pid: process.pid,
            startTime: "Thu Jan 01 00:00:00 1970",
          }),
          "running",
        );

        process.kill(survivorPid, "SIGKILL");
        yield* Effect.promise(() => survivorPipeClosed);

        assert.strictEqual(yield* probe.checkStopped(proof), "stopped");
        assert.strictEqual(
          yield* probe.checkStopped({
            ...proof,
            pid: process.pid,
            startTime: "Thu Jan 01 00:00:00 1970",
          }),
          "stopped",
        );
      }).pipe(Effect.provide(layerLiftedProcessDeadlines), Effect.scoped),
  );

  it.live.runIf(isWindowsHost)(
    "detects an orphaned detached Windows grandchild whose parent exited via the per-attempt environment marker",
    () =>
      Effect.gen(function* () {
        const probe = yield* SetupProcessProbe;
        const now = yield* Clock.currentTimeMillis;
        const host = probe.hostname();
        const tempDir = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-win-env-")),
          ),
          (dir) =>
            Effect.sync(() => {
              NodeFS.rmSync(dir, { recursive: true, force: true });
            }),
        );
        const pidFile = NodePath.join(tempDir, "grandchild.pid");
        const attemptToken = `winenv_${process.pid}_${now}`;

        const parent = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            "const fs=require('node:fs'),cp=require('node:child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:['ignore','inherit','ignore'],windowsHide:true});fs.writeFileSync(process.argv[1],String(c.pid));c.unref();",
            pidFile,
          ],
          {
            env: { ...process.env, [SETUP_ATTEMPT_ENV_VAR]: attemptToken },
            stdio: ["ignore", "pipe", "ignore"],
            windowsHide: true,
          },
        );
        const parentExited =
          parent.exitCode !== null || parent.signalCode !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => parent.once("exit", () => resolve()));
        const grandchildPipe = parent.stdout;
        assert.isDefined(grandchildPipe);
        const grandchildPipeClosed = new Promise<void>((resolve) => {
          grandchildPipe.once("close", () => resolve());
        });
        grandchildPipe.resume();
        const parentPid = parent.pid!;
        const startTime = yield* probe.captureStartTime(parentPid);
        yield* Effect.promise(() => parentExited);

        const grandchildPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
        assert.isTrue(Number.isInteger(grandchildPid) && grandchildPid > 1);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(grandchildPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }),
        );

        const proof = {
          v: 1 as const,
          token: attemptToken,
          host,
          pid: parentPid,
          recordedAt: now,
          startTime,
          terminalId: "setup-install",
          envMarker: true,
        };
        assert.strictEqual(yield* probe.checkStopped(proof), "running");

        process.kill(grandchildPid, "SIGKILL");
        yield* Effect.promise(() => grandchildPipeClosed);
        assert.strictEqual(yield* probe.checkStopped(proof), "stopped");
      }).pipe(Effect.provide(layerLiftedProcessDeadlines), Effect.scoped),
  );

  it.live.skipIf(isWindowsHost)(
    "detects detached SIP-protected /bin/sh and /bin/sleep children without FD 9 via checkout-holder probing",
    () =>
      Effect.gen(function* () {
        const probe = yield* SetupProcessProbe;
        const now = yield* Clock.currentTimeMillis;
        const host = probe.hostname();
        const tempDir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-sip-"))),
          (dir) =>
            Effect.sync(() => {
              NodeFS.rmSync(dir, { recursive: true, force: true });
            }),
        );
        const lockFile = NodePath.join(tempDir, "attempt.lock");
        NodeFS.writeFileSync(lockFile, "");

        for (const [label, command, args] of [
          [
            "sh",
            "/bin/sh",
            ["-c", '/bin/sleep 60 & echo $! > "$0"; wait', NodePath.join(tempDir, "sh-child.pid")],
          ],
          ["sleep", "/bin/sleep", ["60"]],
        ] as const) {
          const pidFile = NodePath.join(tempDir, `${label}.pid`);
          const childPidFile = NodePath.join(tempDir, "sh-child.pid");
          const attemptToken = `sip_${label}_${process.pid}_${now}`;
          // Spawn a shell that invokes Node to launch a detached SIP-protected binary inside
          // tempDir WITHOUT forwarding FD 9, then both the shell and Node exit immediately.
          const shell = NodeChildProcess.spawn(
            "/bin/sh",
            [
              "-c",
              `exec 8>&1 1>/dev/null; (export ${SETUP_ATTEMPT_ENV_VAR}="$3"; "${process.execPath}" -e "const fs=require('node:fs'),cp=require('node:child_process');const c=cp.spawn(process.argv[2],JSON.parse(process.argv[3]),{cwd:process.argv[4],detached:true,stdio:['ignore','ignore','ignore',8]});fs.writeFileSync(process.argv[1],String(c.pid));c.unref();" "$1" "$4" "$5" "$6") 9>"$2"`,
              "sh",
              pidFile,
              lockFile,
              attemptToken,
              command,
              JSON.stringify(args),
              tempDir,
            ],
            { cwd: tempDir, detached: true, stdio: ["ignore", "pipe", "ignore"] },
          );
          const shellExited =
            shell.exitCode !== null || shell.signalCode !== null
              ? Promise.resolve()
              : new Promise<void>((resolve) => shell.once("exit", () => resolve()));
          const survivorPipe = shell.stdout;
          assert.isDefined(survivorPipe);
          const survivorPipeClosed = new Promise<void>((resolve) => {
            survivorPipe.once("close", () => resolve());
          });
          survivorPipe.resume();
          const shellPid = shell.pid!;
          const startTime = yield* probe.captureStartTime(shellPid);
          yield* Effect.promise(() => shellExited);

          const survivorPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
          assert.isTrue(Number.isInteger(survivorPid) && survivorPid > 1);
          const killSurvivors = () => {
            for (const target of [
              survivorPid,
              ...(label === "sh" && NodeFS.existsSync(childPidFile)
                ? [Number(NodeFS.readFileSync(childPidFile, "utf8").trim())]
                : []),
            ]) {
              if (!Number.isInteger(target) || target <= 1) continue;
              try {
                process.kill(target, "SIGKILL");
              } catch {
                // Already exited.
              }
            }
          };
          yield* Effect.addFinalizer(() => Effect.sync(killSurvivors));

          const proof = {
            v: 1 as const,
            token: attemptToken,
            host,
            pid: shellPid,
            recordedAt: now,
            startTime,
            terminalId: "setup-install",
            lockFile,
            worktreePath: tempDir,
            jobControlSafe: true,
            envMarker: true,
          };
          assert.strictEqual(yield* probe.checkStopped(proof), "running", `${label} POSIX proof`);
          // Also covers Fish/Nushell on macOS (no FD 9 lockfile, jobControlSafe: false).
          assert.strictEqual(
            yield* probe.checkStopped({ ...proof, lockFile: null, jobControlSafe: false }),
            "running",
            `${label} Fish/Nushell proof`,
          );
          // Also covers PID reuse while the detached child still runs in the checkout.
          assert.strictEqual(
            yield* probe.checkStopped({
              ...proof,
              pid: process.pid,
              startTime: "Thu Jan 01 00:00:00 1970",
            }),
            "running",
            `${label} reused-PID proof`,
          );

          killSurvivors();
          yield* Effect.promise(() => survivorPipeClosed);

          assert.strictEqual(yield* probe.checkStopped(proof), "stopped", `${label} after exit`);
          assert.strictEqual(
            yield* probe.checkStopped({ ...proof, lockFile: null, jobControlSafe: false }),
            "stopped",
            `${label} Fish/Nushell after exit`,
          );
        }
      }).pipe(Effect.provide(layerLiftedProcessDeadlines), Effect.scoped),
  );

  it.live.runIf(isLinuxHost)("reads /proc without holding the server's thread", () =>
    Effect.gen(function* () {
      const probe = yield* SetupProcessProbe;
      const tempDir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-proc-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const lockFile = NodePath.join(tempDir, "attempt.lock");
      const spawnHolder = (stdio: "ignore" | number, env: NodeJS.ProcessEnv) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const holder = NodeChildProcess.spawn("sleep", ["600"], {
              detached: true,
              stdio: ["ignore", "ignore", "ignore", stdio],
              env: { ...process.env, ...env },
            });
            return {
              stop: new Promise<void>((resolve) => holder.once("exit", () => resolve())),
              kill: () => holder.kill("SIGKILL"),
            };
          }),
          ({ kill }) => Effect.sync(kill),
        );
      const proof = {
        v: 1 as const,
        token: "proc-token",
        host: probe.hostname(),
        // Gone, so only the lock file and the marker can still show a survivor.
        pid: NodeChildProcess.spawnSync("true").pid,
        recordedAt: yield* Clock.currentTimeMillis,
        startTime: "Thu Jan 01 00:00:00 1970",
        terminalId: "setup-install",
        lockFile,
        worktreePath: tempDir,
        jobControlSafe: true,
        envMarker: true,
      };
      const calls = yield* recordSyncDiskCalls("/proc");
      assert.strictEqual(yield* probe.checkStopped(proof), "unknown", "missing lock file");

      const lock = NodeFS.openSync(lockFile, "w");
      const locked = yield* spawnHolder(lock, {});
      NodeFS.closeSync(lock);
      assert.strictEqual(yield* probe.checkStopped(proof), "running", "open lock file");
      locked.kill();
      yield* Effect.promise(() => locked.stop);
      assert.strictEqual(yield* probe.checkStopped(proof), "stopped", "closed lock file");

      const marked = yield* spawnHolder("ignore", { [SETUP_ATTEMPT_ENV_VAR]: proof.token });
      assert.strictEqual(yield* probe.checkStopped(proof), "running", "inherited marker");
      marked.kill();
      yield* Effect.promise(() => marked.stop);
      assert.strictEqual(yield* probe.checkStopped(proof), "stopped", "marker gone");
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(layerLiftedProcessDeadlines), Effect.scoped),
  );

  it.live.skipIf(isWindowsHost)("parses lsof stdout even when lsof exits 1 with empty stderr", () =>
    Effect.gen(function* () {
      const probe = yield* SetupProcessProbe;
      const now = yield* Clock.currentTimeMillis;
      const host = probe.hostname();
      const tempDir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-lsof-"))),
        (dir) =>
          Effect.sync(() => {
            NodeFS.rmSync(dir, { recursive: true, force: true });
          }),
      );
      const binDir = NodePath.join(tempDir, "bin");
      const wtDir = NodePath.join(tempDir, "wt");
      const lockFile = NodePath.join(tempDir, "attempt.lock");
      NodeFS.mkdirSync(binDir);
      NodeFS.mkdirSync(wtDir);
      NodeFS.writeFileSync(lockFile, "");

      // Fake lsof that exits 1 with empty stderr while still printing holder lines.
      const fakeLsof = NodePath.join(binDir, "lsof");
      NodeFS.writeFileSync(
        fakeLsof,
        `#!/bin/sh
if [ "$1" = "-F" ] && [ "$2" = "p" ]; then
  printf 'p999999\\n'
  exit 1
fi
printf 'p999999\\nn%s/file\\n' "${wtDir}"
exit 1
`,
        { mode: 0o755 },
      );
      // Linux's own ps refuses the BSD options this platform is asked with.
      NodeFS.writeFileSync(NodePath.join(binDir, "ps"), "#!/bin/sh\n", { mode: 0o755 });
      const hostEnv = yield* HostProcess.Environment;
      const fakeEnv = {
        ...hostEnv,
        PATH: `${binDir}:${hostEnv.PATH ?? "/usr/bin:/bin"}`,
      };
      const baseProof = {
        v: 1 as const,
        token: "lsof-exit1-tok",
        host,
        pid: NodeChildProcess.spawnSync("true").pid,
        recordedAt: now,
        startTime: "Thu Jan 01 00:00:00 1970",
        terminalId: "setup-install",
        worktreePath: wtDir,
        jobControlSafe: true,
        envMarker: true,
      };
      // Both checkLockFileHolders (with lockFile) and checkMacosWorktreeHolders (without lockFile)
      // must parse stdout on exit 1 and report "running" rather than discarding stdout as "stopped".
      assert.strictEqual(
        yield* probe
          .checkStopped({ ...baseProof, lockFile })
          .pipe(
            Effect.provideService(HostProcess.Platform, "freebsd"),
            Effect.provideService(HostProcess.Environment, fakeEnv),
          ),
        "running",
      );
      assert.strictEqual(
        yield* probe
          .checkStopped({ ...baseProof, lockFile: null })
          .pipe(
            Effect.provideService(HostProcess.Platform, "freebsd"),
            Effect.provideService(HostProcess.Environment, fakeEnv),
          ),
        "running",
      );
    }).pipe(Effect.provide(layerLiftedProcessDeadlines), Effect.scoped),
  );

  for (const slow of ["lock file holders", "process list", "checkout holders"] as const) {
    it.effect.skipIf(isWindowsHost)(`waits for a slow answer about the ${slow}`, () =>
      Effect.gen(function* () {
        const probe = yield* SetupProcessProbe;
        const dir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-setup-slow-"))),
          (created) => Effect.sync(() => NodeFS.rmSync(created, { recursive: true, force: true })),
        );
        const lockFile = NodePath.join(dir, "attempt.lock");
        const asked = NodePath.join(dir, "asked");
        const answer = NodePath.join(dir, "answer");
        NodeFS.writeFileSync(lockFile, "");
        NodeChildProcess.execFileSync("mkfifo", [asked, answer]);
        const slowTool = slow === "process list" ? "ps" : "lsof";
        const pid = NodeChildProcess.spawnSync("true").pid;
        const output = {
          ps: slow === "process list" ? `999999 1 ${pid}` : "",
          lsof: slow === "lock file holders" ? "p999999" : `p999999\nn${dir}/file`,
        };
        for (const tool of ["ps", "lsof"] as const) {
          const wait = tool === slowTool ? `echo > "${asked}"\nread _ < "${answer}"\n` : "";
          NodeFS.writeFileSync(
            NodePath.join(dir, tool),
            `#!/bin/sh\n${wait}cat <<'END'\n${output[tool]}\nEND\n`,
            { mode: 0o755 },
          );
        }
        const hostEnv = yield* HostProcess.Environment;
        const ask = probe
          .checkStopped({
            v: 1,
            token: "slow-tool",
            host: probe.hostname(),
            pid,
            recordedAt: 0,
            startTime: null,
            terminalId: "setup-install",
            lockFile: slow === "lock file holders" ? lockFile : null,
            worktreePath: dir,
            envMarker: true,
          })
          .pipe(
            Effect.provideService(HostProcess.Platform, "freebsd"),
            Effect.provideService(HostProcess.Environment, {
              ...hostEnv,
              PATH: `${dir}:${hostEnv.PATH ?? "/usr/bin:/bin"}`,
            }),
          );

        const answered = yield* Effect.forkChild(ask);
        yield* Effect.promise(() => NodeFSP.readFile(asked));
        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(answered.pollUnsafe(), "gave up on a busy machine");
        yield* Effect.promise(() => NodeFSP.writeFile(answer, "\n"));
        assert.strictEqual(yield* Fiber.join(answered), "running");

        const unanswered = yield* Effect.forkChild(ask);
        yield* Effect.promise(() => NodeFSP.readFile(asked));
        yield* TestClock.adjust("30 seconds");
        assert.isDefined(unanswered.pollUnsafe(), "still waiting after the limit");
        assert.strictEqual(yield* Fiber.join(unanswered), "unknown");

        const lifted = yield* Effect.forkChild(
          ask.pipe(Effect.provide(layerLiftedProcessDeadlines)),
        );
        yield* Effect.promise(() => NodeFSP.readFile(asked));
        yield* TestClock.adjust("1 hour");
        assert.isUndefined(lifted.pollUnsafe(), "a live test's limit was not lifted");
        yield* Effect.promise(() => NodeFSP.writeFile(answer, "\n"));
        assert.strictEqual(yield* Fiber.join(lifted), "running");
      }).pipe(Effect.scoped),
    );
  }
});
