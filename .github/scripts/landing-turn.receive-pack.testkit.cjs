// A local Git transport for loseNextAnswer. Only this receive-pack sees its own cut file.
const { execFileSync, spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } = require("./git-history.cjs");

const [hook, marker, lease, disconnect, repo] = process.argv.slice(2);
const cut = `${marker}.cut-${randomUUID()}`;
// The arm directory itself may be unwritable. Report a failed rename outside it.
const failure = path.join(path.dirname(hook), `${path.basename(cut)}.error`);
try {
  fs.accessSync(hook, fs.constants.X_OK);
} catch (cause) {
  throw new Error(`Missing or non-executable reference-transaction hook: ${hook}`, { cause });
}

const child = spawn("git", ["receive-pack", repo], {
  stdio: ["inherit", "pipe", "inherit"],
  env: {
    ...process.env,
    T3_DROP_ARM: marker,
    T3_DROP_CUT: cut,
    T3_DROP_LEASE: lease,
    T3_DROP_ERROR: failure,
  },
});

child.stdout.on("data", (chunk) => {
  if (fs.existsSync(cut) || fs.existsSync(failure)) return;
  if (!process.stdout.write(chunk)) {
    child.stdout.pause();
    process.stdout.once("drain", () => child.stdout.resume());
  }
});

child.on("close", (code) => {
  if (fs.existsSync(failure)) throw new Error(fs.readFileSync(failure, "utf8"));
  if (disconnect && fs.existsSync(cut)) {
    execFileSync("git", ["-C", disconnect, "config", "remote.origin.uploadpack", "false"], {
      ...GIT_CALL_LIMITS,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
    });
  }
  process.exitCode = code ?? 1;
  process.stdout.end();
});
