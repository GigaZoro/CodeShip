// @effect-diagnostics nodeBuiltinImport:off - Exercises the POSIX release installers using a local HTTP archive.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const VERSION = "1.2.3";

/** Builds the script that starts the runtime over SSH. Without one, a case runs `install.sh`. */
type RemoteRunner = (version: string, base: string) => string;

/** A home with a working install of `VERSION`, and the release server a repair downloads it from. */
async function withInstalledRuntime(
  remoteRunner: RemoteRunner | undefined,
  verify: (fixture: Awaited<ReturnType<typeof installRuntime>>) => Promise<void>,
) {
  const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-repair-"));
  const server = NodeHttp.createServer();
  try {
    await verify(await installRuntime(temp, server, remoteRunner));
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await NodeFSP.rm(temp, { recursive: true, force: true });
  }
}

async function installRuntime(
  temp: string,
  server: NodeHttp.Server,
  remoteRunner: RemoteRunner | undefined,
) {
  const stem = `t3-${VERSION}-${HostProcess.Platform.defaultValue()}-${HostProcess.Architecture.defaultValue()}`;
  const source = NodePath.join(temp, stem);
  const native = NodePath.join(source, "codex-metadata/bin");
  await NodeFSP.mkdir(native, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(native, "helper"), "valid");
  await NodeFSP.writeFile(NodePath.join(source, "codex-metadata.files"), "fixture");
  await NodeFSP.writeFile(
    NodePath.join(source, "t3"),
    [
      "#!/bin/sh",
      "dir=${0%/*}",
      'if [ "${T3CODE_VERIFY_INSTALL:-}" = 1 ]; then',
      '  [ -f "$dir/codex-metadata.files" ] && [ "$(cat "$dir/codex-metadata/bin/helper")" = valid ] || exit 78',
      "fi",
      'echo "t3 v${T3_TEST_PROBE_VERSION:-1.2.3}"',
    ].join("\n"),
    { mode: 0o755 },
  );
  const archive = NodePath.join(temp, "release.tar.gz");
  await exec("tar", ["-czf", archive, "-C", temp, stem]);
  const bytes = await NodeFSP.readFile(archive);
  const release = { offline: false, downloads: 0, offlineRequests: 0 };
  server.on("request", (request, response) => {
    if (release.offline) {
      release.offlineRequests++;
      response.statusCode = 503;
      response.end();
      return;
    }
    if (request.url?.endsWith("/SHA256SUMS"))
      response.end(`${NodeCrypto.hash("sha256", bytes)}  ${stem}.tar.gz\n`);
    else if (request.url?.endsWith("/" + stem + ".tar.gz")) {
      release.downloads++;
      response.end(bytes);
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const base = `http://127.0.0.1:${address.port}`;
  const home = NodePath.join(temp, "home");
  const versions = NodePath.join(home, ".t3/runtime/versions");
  const root = NodePath.join(versions, VERSION);
  await NodeFSP.mkdir(versions, { recursive: true });
  await NodeFSP.cp(source, root, { recursive: true });
  const marker = NodePath.join(root, ".install-complete");
  await NodeFSP.writeFile(marker, VERSION);
  let script = NodePath.join(import.meta.dirname, "install.sh");
  if (remoteRunner) {
    script = NodePath.join(temp, "ssh-run.sh");
    await NodeFSP.writeFile(script, remoteRunner(VERSION, base));
  }
  const shims = NodePath.join(temp, "shims");
  await NodeFSP.mkdir(shims);
  return {
    temp,
    release,
    versions,
    root,
    marker,
    helper: NodePath.join(root, "codex-metadata/bin/helper"),
    /** Where an installer keeps the install it replaces, and the two files that say one is at work. */
    previous: NodePath.join(versions, `.${VERSION}.previous`),
    legacyLock: NodePath.join(versions, `.${VERSION}.install.lock`),
    claim: NodePath.join(versions, `.${VERSION}.install.claim`),
    /** Puts a command in front of the host's own of that name. */
    shim: (name: string, lines: ReadonlyArray<string>) =>
      NodeFSP.writeFile(NodePath.join(shims, name), ["#!/bin/sh", ...lines].join("\n"), {
        mode: 0o755,
      }),
    run: (env: NodeJS.ProcessEnv = {}) =>
      exec("sh", [script, "--version"], {
        env: {
          ...process.env,
          PATH: shims + NodePath.delimiter + process.env.PATH,
          HOME: home,
          T3CODE_HOME: NodePath.join(home, ".t3"),
          T3CODE_INSTALL_BIN_DIR: NodePath.join(home, "bin"),
          T3CODE_RELEASE_BASE_URL: base,
          T3CODE_VERSION: VERSION,
          T3_TEST_INSTALLED_ROOT: root,
          ...env,
        },
      }),
  };
}

/**
 * How `install.sh` and the SSH runner repair an install of the version they are asked for. One test per case: a run
 * starts about forty processes, and all of them in one test outlasted its limit on a busy Mac.
 */
export const RUNTIME_REPAIR_CASES: ReadonlyArray<{
  readonly name: string;
  readonly verify: (remoteRunner?: RemoteRunner) => Promise<void>;
}> = [
  {
    name: "downloads a damaged install again, and a working one never",
    verify: (remoteRunner) =>
      withInstalledRuntime(remoteRunner, async ({ release, root, helper, run }) => {
        await run();
        NodeAssert.equal(release.downloads, 0);
        await NodeFSP.rm(NodePath.join(root, "codex-metadata"), { recursive: true });
        await NodeFSP.rm(NodePath.join(root, "codex-metadata.files"));
        await run();
        NodeAssert.equal(release.downloads, 1);
        NodeAssert.equal(await NodeFSP.readFile(helper, "utf8"), "valid");
        await run();
        NodeAssert.equal(release.downloads, 1);
      }),
  },
  {
    name: "replaces a marker that is a FIFO without opening it",
    verify: (remoteRunner) =>
      withInstalledRuntime(remoteRunner, async ({ temp, marker, shim, run }) => {
        await NodeFSP.rm(marker);
        await exec("mkfifo", [marker]);
        // Reading a FIFO would block indefinitely; record the attempted read instead.
        await shim("cat", [
          'if [ -p "$1" ]; then echo read > "$T3_TEST_FIFO_READ"; exit 1; fi',
          'exec /bin/cat "$@"',
        ]);
        const fifoRead = NodePath.join(temp, "opened-fifo");
        await run({ T3_TEST_FIFO_READ: fifoRead });
        await NodeAssert.rejects(NodeFSP.stat(fifoRead), { code: "ENOENT" });
        NodeAssert.ok((await NodeFSP.stat(marker)).isFile());
      }),
  },
  {
    name: "leaves the damaged install in place when the download fails its check or cannot replace it",
    verify: (remoteRunner) =>
      withInstalledRuntime(remoteRunner, async ({ root, helper, shim, run }) => {
        await NodeFSP.writeFile(helper, "wrong");
        const originalEntries = await NodeFSP.readdir(root);
        await NodeAssert.rejects(run({ T3_TEST_PROBE_VERSION: "2.0.0" }));
        NodeAssert.equal(await NodeFSP.readFile(helper, "utf8"), "wrong");
        await shim("mv", [
          'if [ "$1" = "$T3_TEST_INSTALLED_ROOT" ]; then exit 41; fi',
          'command -p mv "$@"',
        ]);
        await NodeAssert.rejects(run());
        NodeAssert.deepEqual(await NodeFSP.readdir(root), originalEntries);
        NodeAssert.equal(await NodeFSP.readFile(helper, "utf8"), "wrong");
      }),
  },
  {
    name: "puts the damaged install back when it is stopped before the new one is in place",
    verify: (remoteRunner) =>
      withInstalledRuntime(remoteRunner, async ({ helper, shim, run }) => {
        await NodeFSP.writeFile(helper, "wrong");
        await shim("mv", [
          'command -p mv "$@" || exit $?',
          'if [ "$1" = "$T3_TEST_INSTALLED_ROOT" ]; then kill -TERM "$PPID"; fi',
        ]);
        await NodeAssert.rejects(run(), { code: 143 });
        NodeAssert.equal(await NodeFSP.readFile(helper, "utf8"), "wrong");
      }),
  },
  {
    name: "keeps the new install when it is stopped after putting it in place",
    verify: (remoteRunner) =>
      withInstalledRuntime(remoteRunner, async ({ versions, helper, shim, run }) => {
        await NodeFSP.writeFile(helper, "wrong");
        await shim("mv", [
          'command -p mv "$@" || exit $?',
          'if [ -f "$T3_TEST_INSTALLED_ROOT/.install-complete" ] && [ "$(cat "$T3_TEST_INSTALLED_ROOT/codex-metadata/bin/helper")" = valid ]; then kill -TERM "$PPID"; fi',
        ]);
        await NodeAssert.rejects(run(), { code: 143 });
        NodeAssert.equal(await NodeFSP.readFile(helper, "utf8"), "valid");
        NodeAssert.deepEqual(await NodeFSP.readdir(versions), [VERSION]);
      }),
  },
  {
    name: "restores the install a dead installer had set aside, without a download",
    verify: (remoteRunner) =>
      withInstalledRuntime(
        remoteRunner,
        async ({ release, root, previous, legacyLock, claim, helper, run }) => {
          release.offline = true;
          const deadPid = "999999999";
          await NodeFSP.rename(root, previous);
          await NodeFSP.mkdir(claim);
          await NodeFSP.writeFile(NodePath.join(claim, deadPid), deadPid);
          await NodeFSP.writeFile(legacyLock, deadPid);
          await run();
          NodeAssert.equal(release.offlineRequests, 0);
          NodeAssert.equal(await NodeFSP.readFile(helper, "utf8"), "valid");
        },
      ),
  },
  {
    name: "waits for a live installer before it touches the install that one set aside",
    verify: (remoteRunner) =>
      withInstalledRuntime(
        remoteRunner,
        async ({ release, versions, root, previous, legacyLock, claim, run }) => {
          release.offline = true;
          await NodeFSP.rename(root, previous);
          await NodeFSP.mkdir(claim);
          const ownerFile = NodePath.join(claim, String(process.pid));
          await NodeFSP.writeFile(ownerFile, String(process.pid));
          await NodeFSP.writeFile(legacyLock, String(process.pid));
          const contends = async () =>
            (await NodeFSP.readdir(versions)).some((name) => name.startsWith(".contender-"));
          const waiting = run();
          try {
            for (let poll = 0; poll < 1_000 && !(await contends()); poll++) {
              await NodeTimersPromises.setTimeout(20);
            }
            NodeAssert.ok(await contends());
            NodeAssert.equal(await NodeFSP.readFile(legacyLock, "utf8"), String(process.pid));
            NodeAssert.ok(await NodeFSP.stat(NodePath.join(previous, "t3")));
            await NodeAssert.rejects(NodeFSP.stat(root), { code: "ENOENT" });
          } finally {
            await NodeFSP.rm(legacyLock);
            // The waiting installer can acquire the directory as soon as our PID file is gone.
            await NodeFSP.unlink(ownerFile);
            await waiting;
          }
          await NodeAssert.rejects(NodeFSP.stat(claim), { code: "ENOENT" });
          NodeAssert.equal(release.offlineRequests, 0);
        },
      ),
  },
  {
    name: "fails without a connection when the install set aside is damaged, and still puts it back",
    verify: (remoteRunner) =>
      withInstalledRuntime(remoteRunner, async ({ release, root, previous, run }) => {
        release.offline = true;
        await NodeFSP.rename(root, previous);
        await NodeFSP.rm(NodePath.join(previous, "codex-metadata.files"));
        await NodeAssert.rejects(run());
        NodeAssert.ok(release.offlineRequests > 0);
        NodeAssert.match((await exec(NodePath.join(root, "t3"), ["--version"])).stdout, /v1.2.3/);
      }),
  },
];
