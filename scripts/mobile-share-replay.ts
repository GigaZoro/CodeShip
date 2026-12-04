// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a synchronous read-only report over local git history.
import * as NodeChildProcess from "node:child_process";
import { GIT_OUTPUT_MAX_BYTES } from "../.github/scripts/git-history.cjs";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { parseCommandLine, positiveInteger } from "./lib/command-line.ts";

const HELP = `Usage:
  node scripts/mobile-share-replay.ts [--days <n>] [--ref <ref>] [--csv]

Replays check:changed's affected-set decision (.github/scripts/ci-changes.cjs) over every
commit landed on <ref> (default origin/main) in the last <n> days (default 30) and reports
the share that pulls @t3tools/mobile in, and why. It uses the current workspace's package
graph for every commit and never writes anything.

--csv  Prints one row per commit (commit, mobile, affected, reason) instead of the summary.`;

export const MOBILE = "@t3tools/mobile";

export type Packages = ReturnType<typeof readWorkspace>;

/** Why one changed file drags mobile in; null when it does not. */
export function mobileReasonOfFile(file: string, packages: Packages): string | null {
  if (file.startsWith("apps/mobile/deps/")) return "apps/mobile/deps (runs everything)";
  if (file.startsWith("apps/mobile/")) return "direct apps/mobile edit";
  if (file.startsWith("scripts/lib/")) return "scripts/lib (extra owner)";
  const alone = decide([file], packages, false);
  if (!alone.affected.includes(MOBILE)) return null;
  const owner = packages.find((pkg) => file.startsWith(`${pkg.dir}/`));
  if (owner === undefined || alone.affected.length === packages.length)
    return "runs everything (manifest or shared test setup)";
  return `dependency via ${owner.name}`;
}

export interface ReplayRow {
  readonly commit: string;
  readonly mobile: boolean;
  readonly affected: ReadonlyArray<string>;
  readonly reason: string;
}

export function replayCommit(
  commit: string,
  files: ReadonlyArray<string>,
  packages: Packages,
): ReplayRow {
  const { affected } = decide(files, packages, false);
  if (!affected.includes(MOBILE)) return { commit, mobile: false, affected, reason: "" };
  const reasons = new Set(
    files.flatMap((file) => {
      const reason = mobileReasonOfFile(file, packages);
      return reason === null ? [] : [reason];
    }),
  );
  return { commit, mobile: true, affected, reason: [...reasons].sort().join("; ") };
}

export function summarize(rows: ReadonlyArray<ReplayRow>): string {
  const mobile = rows.filter((row) => row.mobile);
  const share = rows.length === 0 ? 0 : (mobile.length / rows.length) * 100;
  const byReason = new Map<string, number>();
  for (const row of mobile)
    for (const reason of row.reason.split("; "))
      byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  const lines = [
    `commits: ${rows.length}; pulling ${MOBILE} in: ${mobile.length} (${share.toFixed(1)}%)`,
    "",
    "| trigger | commits | share of all commits |",
    "| :-- | --: | --: |",
    ...[...byReason]
      .sort((a, b) => b[1] - a[1])
      .map(
        ([reason, count]) =>
          `| ${reason} | ${count} | ${((count / rows.length) * 100).toFixed(1)}% |`,
      ),
    "",
    "A commit with several triggers counts once per trigger.",
  ];
  return lines.join("\n");
}

const csvCell = (text: string) => (/[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);

export function renderCsv(rows: ReadonlyArray<ReplayRow>): string {
  return [
    "commit,mobile,affected,reason",
    ...rows.map((row) =>
      [row.commit, String(row.mobile), row.affected.join(" "), row.reason].map(csvCell).join(","),
    ),
  ].join("\n");
}

/** Parses `git log --name-only --format=%x00%H` output into commit -> files. */
export function parseLog(output: string): Array<{ commit: string; files: Array<string> }> {
  return output
    .split("\0")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const [commit = "", ...files] = block.split("\n");
      return { commit: commit.trim(), files: files.filter((file) => file !== "") };
    });
}

export function parseMobileShareArguments(argv: ReadonlyArray<string>) {
  const { values } = parseCommandLine({
    args: [...argv],
    options: {
      days: { type: "string" },
      ref: { type: "string" },
      csv: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    if (argv.length > 1) throw new Error("--help must be used alone.");
    return { command: "help" } as const;
  }
  return {
    command: "report",
    csv: values.csv,
    days: values.days === undefined ? 30 : positiveInteger(values.days, "--days"),
    ref: values.ref ?? "origin/main",
  } as const;
}

if (import.meta.main) {
  const options = parseMobileShareArguments(process.argv.slice(2));
  if (options.command === "help") {
    console.log(HELP);
  } else {
    const log = NodeChildProcess.execFileSync(
      "git",
      [
        "log",
        options.ref,
        `--since=${options.days}.days`,
        "--no-merges",
        "--name-only",
        "--format=%x00%H",
      ],
      { encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES },
    );
    const packages = readWorkspace();
    const rows = parseLog(log).map(({ commit, files }) => replayCommit(commit, files, packages));
    console.log(options.csv ? renderCsv(rows) : summarize(rows));
  }
}
