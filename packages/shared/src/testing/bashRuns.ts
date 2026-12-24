// @effect-diagnostics nodeBuiltinImport:off -- the scripts run in the machine's own bash.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface BashRun {
  readonly output: string;
  /** False when bash refused the syntax or the script exited early. */
  readonly finished: boolean;
}

// One process per script costs more than the script, so a few long runs share the work.
const SHARDS = 4;
// NUL-separated reads and `printf` work in the bash 3.2 that macOS ships.
const RUN_EACH = `while IFS= read -r -d '' script; do
  /bin/bash -c "$script" </dev/null 2>/dev/null
  printf '\\0'
done`;
const FINISHED = "\u0001";

/**
 * Runs each script in a bash of its own and returns the results in the same order. `stubs` are the
 * bodies of programs that shadow the real ones, so `git push` can report itself. POSIX hosts only.
 */
export async function runInBash(
  scripts: ReadonlyArray<string>,
  stubs: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string>> = {},
): Promise<BashRun[]> {
  const folder = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-bash-runs-")),
  );
  try {
    for (const [name, body] of Object.entries(stubs)) {
      await NodeFSP.writeFile(NodePath.join(folder, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const size = Math.ceil(scripts.length / SHARDS);
    const shards = Array.from({ length: SHARDS }, (_, shard) =>
      scripts.slice(shard * size, (shard + 1) * size),
    );
    const outputs = await Promise.all(
      shards.map((shard) =>
        runShard(shard, { cwd: folder, env: { ...env, PATH: `${folder}:/usr/bin:/bin` } }),
      ),
    );
    return outputs.flat();
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
}

function runShard(
  scripts: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: Record<string, string> },
): Promise<BashRun[]> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      "/bin/bash",
      ["-c", RUN_EACH],
      { ...options, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout.split("\0").slice(0, scripts.length).map(bashRun));
      },
    );
    child.stdin?.end(scripts.map((script) => `${script}\nprintf '\\1'\0`).join(""));
  });
}

const bashRun = (output: string): BashRun => ({
  output: output.replace(FINISHED, ""),
  finished: output.endsWith(FINISHED),
});
