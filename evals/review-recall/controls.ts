// Checks the case data without a model.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseDiff } from "./diff.ts";
import type { ReviewCase } from "./grade.ts";

export const casesDirectory = NodePath.join(import.meta.dirname, "cases");

export const readDiff = (id: string) =>
  NodeFS.readFileSync(NodePath.join(casesDirectory, `${id}.diff`), "utf8");

const MAX_DIFF_LINES = 400;
// A wider range would count almost any finding in the file as a hit.
const MAX_DEFECT_LINES = 30;
// Cases are public: home folders other than the placeholder, and email addresses, stay out.
const PRIVATE_TEXT =
  /(?:\/home\/|\/Users\/|\\Users\\+)(?!user\b|me\b|you\b)[A-Za-z][\w.-]*|[\w.+-]+@(?:gmail|outlook|hotmail|yahoo|icloud|proton(?:mail)?)\.\w+/;

/** What is wrong with a case's data, one sentence each. */
export function caseProblems(entry: ReviewCase, diff: string): ReadonlyArray<string> {
  const problems: string[] = [];
  const found = PRIVATE_TEXT.exec(diff);
  if (found) problems.push(`holds a home folder or email address: ${found[0]}`);
  if (diff.split("\n").length > MAX_DIFF_LINES + 1) {
    problems.push(`is longer than ${MAX_DIFF_LINES} lines`);
  }
  let files;
  try {
    files = parseDiff(diff);
  } catch (cause) {
    return [...problems, (cause as Error).message];
  }
  if (entry.kind === "control") return problems;
  const { file, lines } = entry.defect;
  const [first, last] = lines;
  const target = files.find(({ path }) => path === file);
  if (target === undefined) return [...problems, `has no ${file} in its diff`];
  if (!(first >= 1 && last >= first && last - first < MAX_DEFECT_LINES)) {
    return [...problems, `has an invalid defect range ${first}-${last}`];
  }
  const present = new Set(target.hunks.flatMap((hunk) => hunk.lines.map((line) => line.newLine)));
  for (let line = first; line <= last; line += 1) {
    if (!present.has(line)) problems.push(`shows no line ${line} of ${file} after the change`);
  }
  return problems;
}

export function checkCases(cases: ReadonlyArray<ReviewCase>) {
  const problems = cases.flatMap((entry) =>
    caseProblems(entry, readDiff(entry.id)).map((problem) => `${entry.id} ${problem}.`),
  );
  if (problems.length > 0) throw new Error(problems.join("\n"));
}
