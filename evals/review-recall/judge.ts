// The judge that decides whether a review finding names a case's recorded failure.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type { Judge, JudgeQuestion, JudgeVerdict } from "./grade.ts";

/** Which Codex model grades. A reviewer sees only the diff; the judge sees the recorded failure. */
export const JUDGE = { model: "gpt-6.1-sol", effort: "medium" } as const;

/**
 * Short and fixed on purpose: the same question must get the same answer on a re-grade. Location
 * is not part of the ruling beyond what the finding says, so a right diagnosis at another line of
 * the file is a find.
 */
export const judgePrompt = ({ defect, finding }: JudgeQuestion) =>
  [
    "You grade one code-review finding against a defect whose failure is already known.",
    'Reply with only this JSON: {"verdict":"yes"|"no","reason":"<one short line>"}.',
    'Answer "yes" only when the finding\'s summary identifies the recorded failure, even in different words. Answer "no" when it names another problem, a style or naming remark, only the same place or the same words without the failure, or is too vague to tell it apart from a general worry.',
    "",
    `File: ${defect.file}, lines ${defect.lines[0]}-${defect.lines[1]}`,
    `Recorded failure: ${defect.description}`,
    "",
    `Finding (file ${finding.file}, line ${finding.line === 0 ? "not given" : finding.line}): ${finding.summary}`,
  ].join("\n");

/** The verdict in a judge's reply, or null when it is anything but the one JSON object asked for. */
export function readVerdict(reply: string): JudgeVerdict | null {
  // The whole reply, optionally in one code fence: an object inside prose may be an example the
  // judge quotes while abstaining.
  const body = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(reply.trim())?.[1] ?? reply.trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { verdict, reason } = value as Record<string, unknown>;
  if (verdict !== "yes" && verdict !== "no") return null;
  if (reason !== undefined && typeof reason !== "string") return null;
  return { hit: verdict === "yes", reason: reason ?? "" };
}

/** A judge that asks a model and refuses a reply it cannot read, rather than guessing. */
export const modelJudge =
  (ask: (prompt: string) => Promise<string>): Judge =>
  async (question) => {
    const prompt = judgePrompt(question);
    // One retry: a model that answers in prose once usually answers in JSON the next time.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const verdict = readVerdict(await ask(prompt));
      if (verdict !== null) return verdict;
    }
    throw new Error(`The judge gave no yes or no for a finding on ${question.caseId}.`);
  };

/** Names what a verdict was made with: a different judge or question must not reuse it. */
export const judgeIdentity = (model: string, effort: string) =>
  `${model} ${effort} ${NodeCrypto.createHash("sha256")
    .update(
      judgePrompt({
        caseId: "",
        caseInput: "",
        defect: { file: "", lines: [0, 0], description: "" },
        finding: { file: "", line: 0, severity: "", summary: "" },
      }),
    )
    .digest("hex")
    .slice(0, 8)}`;

interface CachedVerdict extends JudgeVerdict {
  readonly key: string;
  /** What the verdict was about, so a person can audit the file. */
  readonly caseId: string;
  readonly summary: string;
}

const isCachedVerdict = (entry: unknown): entry is CachedVerdict => {
  if (typeof entry !== "object" || entry === null) return false;
  const { key, hit, reason } = entry as Record<string, unknown>;
  return typeof key === "string" && typeof hit === "boolean" && typeof reason === "string";
};

const cacheKey = (identity: string, { caseInput, finding }: JudgeQuestion) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([identity, caseInput, finding.file, finding.line, finding.summary]))
    .digest("hex");

/**
 * Remembers verdicts in `file`, one JSON line each, so grading a run again asks the judge only
 * about findings it has not seen: per judge, case input and finding text.
 */
export function cachedJudge(inner: Judge, identity: string, file: string): Judge {
  const known = new Map<string, JudgeVerdict>();
  if (NodeFS.existsSync(file)) {
    for (const line of NodeFS.readFileSync(file, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const entry: unknown = JSON.parse(line);
      // A hand-edited or damaged entry is asked again rather than scored: `"false"` is truthy.
      if (!isCachedVerdict(entry)) continue;
      known.set(entry.key, { hit: entry.hit, reason: entry.reason });
    }
  }
  return async (question) => {
    const key = cacheKey(identity, question);
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    const verdict = await inner(question);
    known.set(key, verdict);
    NodeFS.appendFileSync(
      file,
      `${JSON.stringify({
        key,
        caseId: question.caseId,
        summary: question.finding.summary,
        ...verdict,
      } satisfies CachedVerdict)}\n`,
    );
    return verdict;
  };
}
