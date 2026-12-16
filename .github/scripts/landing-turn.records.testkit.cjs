// How the landing-turn tests watch what a lander pushes and records.

const fs = require("node:fs");
const path = require("node:path");
const {
  LEASE_REF,
  testing: { shellQuote, readGitConfigValue },
} = require("./landing-turn.cjs");
const { ZERO } = require("./landing-turn.env.testkit.cjs");

const LANDING_UPDATES = [
  { localSha: "1".repeat(40), remoteRef: "refs/heads/main" },
  { localSha: ZERO, remoteRef: LEASE_REF },
];

// Git can report rejected updates in a committed batch. Verify each result, including
// deletions, before either consumer observes it. A bare repo runs this hook in its root.
const transactionHook = `#!/bin/sh
[ "$1" = committed ] || exit 0
updates=
while read -r old new ref; do
  [ "$old" != "$new" ] || continue
  [ -f transactions.log ] || [ "$ref" = "$T3_DROP_LEASE" ] || continue
  actual=$(git rev-parse --verify -q "$ref") || {
    [ "$?" = 1 ] || exit 1
    actual=${ZERO}
  }
  [ "$actual" = "$new" ] || continue
  if [ "$ref" = "$T3_DROP_LEASE" ] && [ "$new" != ${ZERO} ] && [ -f "$T3_DROP_ARM" ]; then
    mv "$T3_DROP_ARM" "$T3_DROP_CUT" || {
      # A concurrent push may have consumed the same arm.
      if [ -e "$T3_DROP_ARM" ]; then
        echo "Cannot consume lost-answer marker: $T3_DROP_ARM" > "$T3_DROP_ERROR"
        exit 1
      fi
    }
  fi
  updates="$updates$old $new $ref
"
done
if [ -f transactions.log ] && [ -n "$updates" ]; then
  printf '%s\\n' "$updates" >> transactions.log
fi
`;

function originHooks(origin) {
  const hooks = path.join(origin, "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  const install = (name, script) => {
    const file = path.join(hooks, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, script, { mode: 0o755, flag: "wx" });
    else if (fs.readFileSync(file, "utf8") !== script)
      throw new Error(`Refusing to replace a different origin hook: ${file}`);
    fs.accessSync(file, fs.constants.X_OK);
    return file;
  };
  return {
    transactions: () => install("reference-transaction", transactionHook),
    preReceive: (body) => install("pre-receive", `#!/bin/sh\n${body}\n`),
  };
}

const installed = new Map();

/** Apply one real lease push before reporting transport failure, optionally making the next read fail too. */
function loseNextAnswer(lander, origin, git, disconnect = false) {
  installed.get(lander)?.();
  const hook = originHooks(origin).transactions();
  const arm = fs.mkdtempSync(path.join(origin, "drop-ack-"));
  const marker = path.join(arm, "pending");
  fs.writeFileSync(marker, "", { flag: "wx" });
  const receive = "remote.origin.receivepack";
  const upload = "remote.origin.uploadpack";
  const previous = readGitConfigValue(lander, receive);
  const previousUpload = disconnect ? readGitConfigValue(lander, upload) : undefined;
  const wrapper = require.resolve("./landing-turn.receive-pack.testkit.cjs");
  const command = [process.execPath, wrapper, hook, marker, LEASE_REF, disconnect ? lander : ""]
    .map((arg) => shellQuote(arg.replaceAll("\\", "/")))
    .join(" ");
  git(lander, "config", receive, command);
  const restore = (key, value) =>
    value === undefined ? git(lander, "config", "--unset", key) : git(lander, "config", key, value);
  const reconnect = () => {
    if (
      installed.get(lander) === uninstall &&
      disconnect &&
      readGitConfigValue(lander, upload) === "false"
    )
      restore(upload, previousUpload);
  };
  const uninstall = () => {
    if (installed.get(lander) !== uninstall) return;
    reconnect();
    fs.rmSync(marker, { force: true });
    restore(receive, previous);
    installed.delete(lander);
  };
  installed.set(lander, uninstall);
  return {
    marker,
    cuts: () => fs.readdirSync(arm).filter((file) => file.startsWith("pending.cut-")),
    reconnect,
    uninstall,
  };
}

/** Logs each ref transaction origin commits; the function it returns reads them, as `{ oldSha, newSha, ref }` lists. */
function logTransactions(origin) {
  originHooks(origin).transactions();
  const log = path.join(origin, "transactions.log");
  fs.writeFileSync(log, "", { flag: "a" });
  return () =>
    fs
      .readFileSync(log, "utf8")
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
  const seen = path.join(origin, "seen-record");
  const records = path.join(lander, ".git", "landing-turn");
  git(origin, "config", "fixture.records", records.replaceAll("\\", "/"));
  originHooks(origin).preReceive(`records=$(git config fixture.records) || exit 1
while read -r old new ref; do
  if [ "$ref" = refs/heads/main ]; then cat "$records"/* > seen-record || exit 1; fi
done`);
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
  originHooks,
  loseNextAnswer,
  logTransactions,
  landingTransaction,
  watchPushRecord,
  readLandings,
  recordsOf,
};
