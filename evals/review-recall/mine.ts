// Proposes review-recall cases from this repository's history. A person picks and trims them.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { parseCommandLine, positiveInteger } from "../../scripts/lib/command-line.ts";
import { parseDiff } from "./diff.ts";

const repo = NodePath.resolve(import.meta.dirname, "../..");
const git = (args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || "Git failed.");
  return result.stdout;
};

const MAX_FIX_FILES = 4;
const MAX_FIX_REMOVED_LINES = 40;
const MAX_CASE_DIFF_LINES = 400;

const isSource = (file: string) =>
  /\.(?:ts|tsx|js|mjs|cjs)$/.test(file) &&
  !/\.(?:test|testkit|browser|gen|d)\.|(?:^|\/)(?:i18n|locales|_generated|\.repos)\//.test(file);

/** The case diff of a commit, restricted to the files that matter. */
const commitDiff = (sha: string, files: ReadonlyArray<string>) =>
  git(["diff", "--no-renames", `${sha}^`, sha, "--", ...files]);

const lineCount = (text: string) => text.split("\n").length;

const commits = (limit: number, pattern: string) =>
  git([
    "log",
    "--no-merges",
    `--max-count=${limit}`,
    "-E",
    `--grep=${pattern}`,
    "--format=%H%x09%s",
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", subject = ""] = line.split("\t");
      return { sha, subject };
    });

/** The lines a fix removed or changed, blamed on the commit that wrote them. */
function blameFix(fix: string) {
  const files = git(["diff", "--no-renames", "--diff-filter=M", "--name-only", `${fix}^`, fix])
    .split("\n")
    .filter(isSource);
  if (files.length === 0 || files.length > MAX_FIX_FILES) return undefined;
  const origins = new Map<string, Array<{ file: string; line: number }>>();
  let removed = 0;
  for (const file of files) {
    const diff = git(["diff", "--no-renames", "-U0", `${fix}^`, fix, "--", file]);
    for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count === 0) continue;
      removed += count;
      if (removed > MAX_FIX_REMOVED_LINES) return undefined;
      const blame = git([
        "blame",
        "--line-porcelain",
        "-L",
        `${start},+${count}`,
        `${fix}^`,
        "--",
        file,
      ]);
      // The second number is the line in the blamed commit's own version of the file.
      for (const row of blame.matchAll(/^([0-9a-f]{40}) (\d+) \d+/gm)) {
        const lines = origins.get(row[1]!) ?? [];
        lines.push({ file, line: Number(row[2]) });
        origins.set(row[1]!, lines);
      }
    }
  }
  return removed === 0 ? undefined : { files, origins, removed };
}

/** Rows are printed as they are found: blame over a long history is slow. */
const print = (row: object) => process.stdout.write(`${JSON.stringify(row)}\n`);

function escapedCandidates(limit: number) {
  for (const fix of commits(limit, '^(fix(\\(|:)|Revert ")')) {
    const blamed = blameFix(fix.sha);
    if (blamed === undefined || blamed.origins.size !== 1) continue;
    const [intro, lines] = [...blamed.origins][0]!;
    const parents = git(["rev-list", "--parents", "-n", "1", intro]).trim().split(" ");
    if (parents.length !== 2) continue;
    const files = [...new Set(lines.map(({ file }) => file))];
    const diff = commitDiff(intro, files);
    if (!diff || lineCount(diff) > MAX_CASE_DIFF_LINES) continue;
    print({
      fix: fix.sha.slice(0, 11),
      fixSubject: fix.subject,
      intro: intro.slice(0, 11),
      introSubject: git(["log", "-1", "--format=%s", intro]).trim(),
      files,
      introLines: files.map((file) => ({
        file,
        lines: lines.filter((entry) => entry.file === file).map(({ line }) => line),
      })),
      diffLines: lineCount(diff),
      fixRemovedLines: blamed.removed,
    });
  }
}

/** Commits whose added source lines all survive at HEAD: no later change, fix or other, touched them. */
function controlCandidates(limit: number) {
  for (const entry of commits(limit, "^(feat|fix|perf|refactor)(\\(|:)")) {
    const files = git([
      "diff",
      "--no-renames",
      "--diff-filter=AM",
      "--name-only",
      `${entry.sha}^`,
      entry.sha,
    ])
      .split("\n")
      .filter(isSource);
    if (files.length === 0 || files.length > MAX_FIX_FILES) continue;
    const diff = commitDiff(entry.sha, files);
    const size = lineCount(diff);
    if (size < 20 || size > MAX_CASE_DIFF_LINES / 2) continue;
    const survives = parseDiff(diff).every((file) => {
      const added = file.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind === "+"));
      if (added.length === 0) return true;
      if (git(["ls-tree", "--name-only", "HEAD", "--", file.path]).trim() === "") return false;
      const blame = git(["blame", "--line-porcelain", "HEAD", "--", file.path]);
      const kept = [...blame.matchAll(new RegExp(`^${entry.sha} `, "gm"))].length;
      return kept >= added.length;
    });
    if (survives)
      print({ commit: entry.sha.slice(0, 11), subject: entry.subject, files, diffLines: size });
  }
}

const { positionals, values } = parseCommandLine({
  allowPositionals: true,
  options: { limit: { type: "string", default: "300" } },
});
const [command = "escaped", sha, ...files] = positionals;
const limit = positiveInteger(values.limit, "--limit");
if (command === "diff") {
  if (sha === undefined || files.length === 0) throw new Error("Use diff <commit> <file...>.");
  process.stdout.write(commitDiff(sha, files));
} else if (command === "escaped" || command === "controls") {
  if (command === "escaped") escapedCandidates(limit);
  else controlCandidates(limit);
} else {
  throw new Error("Use escaped, controls, or diff <commit> <file...>.");
}
