// How the landing-turn tests watch what a lander pushes and records.

const fs = require("node:fs");
const path = require("node:path");
const { LEASE_REF } = require("./landing-turn.cjs");
const { ZERO } = require("./landing-turn.env.testkit.cjs");

const LANDING_UPDATES = [
  { localSha: "1".repeat(40), remoteRef: "refs/heads/main" },
  { localSha: ZERO, remoteRef: LEASE_REF },
];

/** Apply one real lease push before reporting transport failure, optionally making the next read fail too. */
function loseNextAnswer(lander, origin, git, disconnect = false) {
  const marker = path.join(origin, "drop-ack");
  fs.writeFileSync(marker, "");
  const wrapper = path.join(origin, "lose-next-answer.cjs");
  // Drop git-receive-pack's post-advertisement status report on the first lease push so git push fails
  // consistently (including --atomic on Apple Git 2.39, which ignores a non-zero exit after report-status).
  fs.writeFileSync(
    wrapper,
    [
      'const { spawn, spawnSync } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const [disconnectFlag, repo] = process.argv.slice(2);",
      "const disconnect = disconnectFlag === '1';",
      'const marker = path.join(repo, "drop-ack");',
      'const child = spawn("git-receive-pack", [repo], { stdio: ["pipe", "pipe", "inherit"] });',
      "let sawLeaseRef = false;",
      "let stdinText = '';",
      "process.stdin.on('data', (chunk) => {",
      "  if (!sawLeaseRef && stdinText.length < 65536) {",
      "    stdinText += chunk.toString('latin1');",
      "    if (stdinText.includes('refs/heads/landing-lease/main')) sawLeaseRef = true;",
      "  }",
      "  child.stdin.write(chunk);",
      "});",
      "process.stdin.on('end', () => child.stdin.end());",
      "let advertised = false;",
      "let header = '';",
      "let packetLeft = 0;",
      "const buffered = [];",
      // The advertisement ends at the flush packet 0000, but a ref's id can hold those digits too: walk packet lengths.
      "child.stdout.on('data', (chunk) => {",
      "  let at = 0;",
      "  while (!advertised && at < chunk.length) {",
      "    if (packetLeft > 0) {",
      "      const take = Math.min(packetLeft, chunk.length - at);",
      "      packetLeft -= take;",
      "      at += take;",
      "      continue;",
      "    }",
      "    header += String.fromCharCode(chunk[at++]);",
      "    if (header.length < 4) continue;",
      "    const length = Number.parseInt(header, 16);",
      "    if (!(length === 0 || length >= 4)) throw new Error(`not a pkt-line length: ${header}`);",
      "    header = '';",
      "    if (length === 0) advertised = true;",
      "    else packetLeft = length - 4;",
      "  }",
      "  if (at > 0) process.stdout.write(chunk.subarray(0, at));",
      "  if (at < chunk.length) buffered.push(chunk.subarray(at));",
      "});",
      "child.on('close', (code) => {",
      "  if (code !== 0) process.exit(code ?? 1);",
      "  if (sawLeaseRef && fs.existsSync(marker)) {",
      "    const hasLease = spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/landing-lease/main']).status === 0;",
      "    if (hasLease) {",
      "      fs.rmSync(marker);",
      "      if (disconnect) fs.renameSync(path.join(repo, 'HEAD'), path.join(repo, 'HEAD-away'));",
      "      process.exit(1);",
      "    }",
      "  }",
      "  for (const part of buffered) process.stdout.write(part);",
      "  process.exit(0);",
      "});",
    ].join("\n"),
  );
  const execPath = process.execPath.replaceAll("\\", "/");
  const wrapperPath = wrapper.replaceAll("\\", "/");
  git(
    lander,
    "config",
    "remote.origin.receivepack",
    `"${execPath}" "${wrapperPath}" ${disconnect ? "1" : "0"}`,
  );
  return {
    marker,
    reconnect: () => fs.renameSync(path.join(origin, "HEAD-away"), path.join(origin, "HEAD")),
  };
}

/** Logs each ref transaction origin commits; the function it returns reads them, as `{ oldSha, newSha, ref }` lists. */
function logTransactions(origin) {
  const log = path.join(origin, "transactions.log").replaceAll("\\", "/");
  fs.writeFileSync(
    path.join(origin, "hooks", "reference-transaction"),
    `#!/bin/sh\n[ "$1" = committed ] || exit 0\n{ cat; echo; } >> "${log}"\n`,
    { mode: 0o755 },
  );
  return () =>
    (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "")
      .split("\n\n")
      .map((block) =>
        block
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [oldSha, newSha, ref] = line.split(" ");
            return { oldSha, newSha, ref };
          }),
      )
      .filter((updates) => updates.length > 0);
}

/** The transaction that moved origin's main, as `logTransactions` read it. */
function landingTransaction(transactions) {
  const landing = transactions().find((updates) =>
    updates.some(({ ref }) => ref === "refs/heads/main"),
  );
  // HEAD names main in origin, so it appears beside main for its reflog alone.
  return landing?.filter(({ ref }) => ref !== "HEAD");
}

/** Copies the lander's record when origin receives its push to main, which is what a waiter reads then. */
function watchPushRecord(git, origin, lander) {
  const hooks = path.join(origin, "hooks");
  const seen = path.join(origin, "seen-record");
  const records = path.join(lander, ".git", "landing-turn");
  fs.mkdirSync(hooks, { recursive: true });
  git(origin, "config", "core.hooksPath", hooks);
  fs.writeFileSync(
    path.join(hooks, "pre-receive"),
    "#!/bin/sh\nwhile read old new ref; do\n" +
      `  [ "$ref" = refs/heads/main ] && cat "${records.replaceAll("\\", "/")}"/* > "${seen.replaceAll("\\", "/")}"\n` +
      "done\nexit 0\n",
    { mode: 0o755 },
  );
  return () => JSON.parse(fs.readFileSync(seen, "utf8"));
}

/** The landing records in the lander's common Git folder, oldest first. */
function readLandings(dir, git) {
  const commonDir = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const file = path.join(commonDir, "t3-landing", "landings.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** The landing records in the lander's Git folder, oldest first; `file` names the current or the rotated one. */
function recordsOf(lander, file = "landings.jsonl") {
  const records = path.join(lander, ".git", "t3-landing", file);
  if (!fs.existsSync(records)) return [];
  return fs
    .readFileSync(records, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

module.exports = {
  LANDING_UPDATES,
  loseNextAnswer,
  logTransactions,
  landingTransaction,
  watchPushRecord,
  readLandings,
  recordsOf,
};
