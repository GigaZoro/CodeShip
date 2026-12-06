import type { Route } from "./routes.ts";

export interface Defect {
  /** Repository path in the case diff. */
  readonly file: string;
  /** First and last line of the defect in the post-change file. */
  readonly lines: readonly [number, number];
  readonly description: string;
}

export type ReviewCase = { readonly id: string; readonly source: string } & (
  | { readonly kind: "seeded" | "escaped"; readonly defect: Defect }
  | { readonly kind: "control" }
);

export interface Finding {
  readonly file: string;
  /** 0 when the reviewer named no line. */
  readonly line: number;
  readonly severity: string;
  readonly summary: string;
}

/** One reviewer's reply to one sample of one case. */
export interface ReviewRow {
  readonly caseId: string;
  readonly reviewer: string;
  readonly sample: number;
  readonly status: "ok" | "unparsed" | "error";
  readonly findings: ReadonlyArray<Finding>;
  /** Input and output tokens together, or null when the provider reported none. */
  readonly tokens: number | null;
  readonly error?: string;
  readonly reply?: string;
}

export const LINE_SLACK = 5;

export const isBlocking = (finding: Finding) => finding.severity !== "nit";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown) => (typeof value === "string" ? value : "");

function readFinding(value: unknown): Finding | undefined {
  if (!isRecord(value)) return undefined;
  const rawLine = value.line ?? value.startLine ?? value.start_line ?? value.lines;
  const first = Array.isArray(rawLine) ? rawLine[0] : rawLine;
  const line = Number(/\d+/.exec(String(first ?? ""))?.[0] ?? 0);
  return {
    file: text(value.file ?? value.path),
    line,
    severity: text(value.severity).trim().toLowerCase() || "major",
    summary: text(value.summary ?? value.description ?? value.message),
  };
}

/** The index after the bracket that closes the one at `start`, or -1. */
function closingIndex(source: string, start: number) {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]!;
    if (quoted) {
      if (character === "\\") index += 1;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") depth += 1;
    else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function jsonValues(source: string) {
  const values: unknown[] = [];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "{" && source[index] !== "[") continue;
    const end = closingIndex(source, index);
    if (end < 0) continue;
    try {
      values.push(JSON.parse(source.slice(index, end)));
      index = end - 1;
    } catch {
      // Prose and code carry brackets too; the next one may start the JSON.
    }
  }
  return values;
}

/**
 * Reads the findings from a reply that may wrap its JSON in prose or a code fence.
 * Returns null when the reply holds no findings list, which is not the same as an empty one.
 */
export function parseFindings(reply: string): ReadonlyArray<Finding> | null {
  const values = jsonValues(reply);
  const named = values.findLast((value) => isRecord(value) && Array.isArray(value.findings));
  const bare = reply.replace(/^\s*```(?:json)?|```\s*$/g, "").trim();
  const list = isRecord(named)
    ? (named.findings as unknown[])
    : values.findLast(
        (value): value is unknown[] =>
          Array.isArray(value) &&
          (value.length === 0
            ? bare === "[]"
            : value.every((item) => isRecord(item) && ("file" in item || "path" in item))),
      );
  if (list === undefined) return null;
  return list.flatMap((item) => readFinding(item) ?? []);
}

const normalizePath = (path: string) => path.replaceAll("\\", "/").replace(/^(?:\.\/|[ab]\/)/, "");

export function hits(finding: Finding, defect: Defect) {
  const named = normalizePath(finding.file);
  if (named === "" || (named !== defect.file && !defect.file.endsWith(`/${named}`))) return false;
  const [first, last] = defect.lines;
  return (
    finding.line > 0 && finding.line >= first - LINE_SLACK && finding.line <= last + LINE_SLACK
  );
}

/** 95% Wilson score interval of a proportion, or null without a trial. */
export function wilson(successes: number, trials: number): readonly [number, number] | null {
  if (trials === 0) return null;
  const z = 1.959964;
  const share = successes / trials;
  const scale = 1 + (z * z) / trials;
  const centre = share + (z * z) / (2 * trials);
  const spread = z * Math.sqrt((share * (1 - share)) / trials + (z * z) / (4 * trials * trials));
  return [Math.max(0, (centre - spread) / scale), Math.min(1, (centre + spread) / scale)];
}

/** True when half or more of the samples are. */
export const majority = (samples: ReadonlyArray<boolean>) =>
  samples.length > 0 && samples.filter(Boolean).length * 2 >= samples.length;

/**
 * The samples of a case that every reviewer of a route answered. Each holds one findings list per
 * reviewer, in the route's order.
 */
export function unionSamples(
  rows: ReadonlyArray<ReviewRow>,
  reviewerIds: ReadonlyArray<string>,
  caseId: string,
) {
  const answered = rows.filter((row) => row.caseId === caseId && row.status === "ok");
  const samples = [...new Set(answered.map((row) => row.sample))].toSorted((a, b) => a - b);
  return samples.flatMap((sample) => {
    const replies = reviewerIds.map((id) =>
      answered.find((row) => row.sample === sample && row.reviewer === id),
    );
    return replies.every((row) => row !== undefined) ? [replies] : [];
  });
}

/** False findings of a union: two reviewers raising the same wrong spot count once. */
function distinctCount(perReviewer: ReadonlyArray<ReadonlyArray<Finding>>) {
  const kept: Finding[] = [];
  for (const findings of perReviewer) {
    const earlier = [...kept];
    kept.push(
      ...findings.filter(
        (finding) =>
          finding.line === 0 ||
          !earlier.some(
            (other) =>
              normalizePath(other.file) === normalizePath(finding.file) &&
              Math.abs(other.line - finding.line) <= LINE_SLACK,
          ),
      ),
    );
  }
  return kept.length;
}

const mean = (values: ReadonlyArray<number>) =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;

function recall(found: number, total: number) {
  return { found, total, rate: total === 0 ? null : found / total, interval: wilson(found, total) };
}

function scoreRoute(
  cases: ReadonlyArray<ReviewCase>,
  rows: ReadonlyArray<ReviewRow>,
  reviewerIds: ReadonlyArray<string>,
  samples: number,
) {
  const scored = cases.flatMap((entry) => {
    const answered = unionSamples(rows, reviewerIds, entry.id);
    if (answered.length === 0) return [];
    const defect = entry.kind === "control" ? undefined : entry.defect;
    const findings = answered.map((replies) => replies.map((row) => row!.findings));
    const caught = (blockingOnly: boolean) =>
      defect !== undefined &&
      majority(
        findings.map((sample) =>
          sample
            .flat()
            .some((finding) => (!blockingOnly || isBlocking(finding)) && hits(finding, defect)),
        ),
      );
    return [
      {
        entry,
        found: caught(false),
        foundBlocking: caught(true),
        blocked: majority(findings.map((sample) => sample.flat().some(isBlocking))),
        noise: mean(
          findings.map((sample) =>
            distinctCount(
              sample.map((list) =>
                list.filter((finding) =>
                  defect === undefined ? isBlocking(finding) : !hits(finding, defect),
                ),
              ),
            ),
          ),
        )!,
        samples: answered.length,
        tokens: answered.map((replies) =>
          replies.every((row) => row!.tokens !== null)
            ? replies.reduce((sum, row) => sum + row!.tokens!, 0)
            : null,
        ),
      },
    ];
  });
  const bugs = scored.filter((result) => result.entry.kind !== "control");
  const controls = scored.filter((result) => result.entry.kind === "control");
  const recallOf = (kind?: "seeded" | "escaped") => {
    const group = bugs.filter((result) => kind === undefined || result.entry.kind === kind);
    return recall(group.filter((result) => result.found).length, group.length);
  };
  const ids = (group: typeof scored) => group.map((result) => result.entry.id);
  const tokens = scored.flatMap((result) => result.tokens);
  return {
    complete:
      scored.length === cases.length && scored.every((result) => result.samples === samples),
    recall: recallOf(),
    seeded: recallOf("seeded"),
    escaped: recallOf("escaped"),
    found: ids(bugs.filter((result) => result.found)),
    misses: ids(bugs.filter((result) => !result.found)),
    foundOnlyAsNit: ids(bugs.filter((result) => result.found && !result.foundBlocking)),
    noise: {
      perCase: mean(scored.map((result) => result.noise)),
      onControls: mean(controls.map((result) => result.noise)),
      onBugCases: mean(bugs.map((result) => result.noise)),
    },
    controlsBlocked: ids(controls.filter((result) => result.blocked)),
    controls: controls.length,
    tokensPerCase: tokens.every((value) => value !== null) ? mean(tokens as number[]) : null,
    unscored: cases.filter((entry) => !ids(scored).includes(entry.id)).map(({ id }) => id),
  };
}

type Score = ReturnType<typeof scoreRoute>;
export type RouteSummary = { readonly id: string; readonly reviewers: ReadonlyArray<string> } & (
  | ({ readonly status: "run" } & Score)
  | { readonly status: "not-run"; readonly reason: string }
);

/** How often both reviewers of a pair miss the same bug, against what independent misses predict. */
function overlap(
  cases: ReadonlyArray<ReviewCase>,
  rows: ReadonlyArray<ReviewRow>,
  pair: readonly [string, string],
  samples: number,
) {
  const [first, second] = pair.map((id) => scoreRoute(cases, rows, [id], samples)) as [
    Score,
    Score,
  ];
  const shared = [...first.found, ...first.misses].filter(
    (id) => second.found.includes(id) || second.misses.includes(id),
  );
  const missedBy = (score: Score) => shared.filter((id) => score.misses.includes(id));
  const a = missedBy(first);
  const b = missedBy(second);
  const both = a.filter((id) => b.includes(id));
  return {
    reviewers: pair,
    bugCases: shared.length,
    bothMissed: both,
    onlyFirstMissed: a.filter((id) => !b.includes(id)),
    onlySecondMissed: b.filter((id) => !a.includes(id)),
    expectedBothMissedIfIndependent:
      shared.length === 0 ? null : (a.length * b.length) / shared.length,
  };
}

export function summarize(input: {
  readonly cases: ReadonlyArray<ReviewCase>;
  readonly routes: ReadonlyArray<Route>;
  readonly rows: ReadonlyArray<ReviewRow>;
  readonly samples: number;
  /** Reviewers that could not run, with the reason. */
  readonly skipped: Readonly<Record<string, string>>;
}) {
  const { cases, rows, samples, skipped } = input;
  const routes: RouteSummary[] = input.routes.map((route) => {
    const reason = route.reviewers.map((id) => skipped[id]).find((value) => value !== undefined);
    return reason === undefined
      ? {
          id: route.id,
          reviewers: route.reviewers,
          status: "run",
          ...scoreRoute(cases, rows, route.reviewers, samples),
        }
      : { id: route.id, reviewers: route.reviewers, status: "not-run", reason };
  });
  return {
    cases: {
      seeded: cases.filter(({ kind }) => kind === "seeded").length,
      escaped: cases.filter(({ kind }) => kind === "escaped").length,
      control: cases.filter(({ kind }) => kind === "control").length,
    },
    samples,
    routes,
    overlap: routes.flatMap((route) =>
      route.status === "run" && route.reviewers.length === 2
        ? [
            {
              route: route.id,
              ...overlap(cases, rows, route.reviewers as [string, string], samples),
            },
          ]
        : [],
    ),
    attempts: {
      ok: rows.filter(({ status }) => status === "ok").length,
      unparsed: rows.filter(({ status }) => status === "unparsed").length,
      error: rows.filter(({ status }) => status === "error").length,
    },
  };
}

export type Summary = ReturnType<typeof summarize>;

/** Per route, what changed against an earlier summary, over the bug cases both runs scored. */
export function compare(current: Summary, baseline: Summary) {
  return current.routes.flatMap((route) => {
    const before = baseline.routes.find(({ id }) => id === route.id);
    if (route.status !== "run" || before?.status !== "run") return [];
    const shared = [...route.found, ...route.misses].filter(
      (id) => before.found.includes(id) || before.misses.includes(id),
    );
    const gained = shared.filter((id) => route.found.includes(id) && before.misses.includes(id));
    const lost = shared.filter((id) => route.misses.includes(id) && before.found.includes(id));
    return [
      {
        route: route.id,
        sharedBugCases: shared.length,
        recallBefore:
          shared.length === 0
            ? null
            : shared.filter((id) => before.found.includes(id)).length / shared.length,
        recallNow:
          shared.length === 0
            ? null
            : shared.filter((id) => route.found.includes(id)).length / shared.length,
        gained,
        lost,
        noisePerCaseBefore: before.noise.perCase,
        noisePerCaseNow: route.noise.perCase,
      },
    ];
  });
}

const percent = (value: number) => `${(value * 100).toFixed(0)}%`;
const shown = (score: Score["recall"]) =>
  score.rate === null
    ? "n/a"
    : `${percent(score.rate)} (${score.found}/${score.total}, ${percent(score.interval![0])}-${percent(score.interval![1])})`;

export function report(summary: Summary, comparison?: ReturnType<typeof compare>) {
  const lines = [
    "# Review recall",
    "",
    `Cases: ${summary.cases.seeded} seeded, ${summary.cases.escaped} escaped, ${summary.cases.control} controls. Samples: ${summary.samples}. Replies: ${summary.attempts.ok} ok, ${summary.attempts.unparsed} unparsed, ${summary.attempts.error} failed.`,
    "",
    "| Route | Recall (95% Wilson) | Seeded | Escaped | Noise per case | Controls blocked | Tokens per case |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...summary.routes.map((route) =>
      route.status === "not-run"
        ? `| ${route.id} | not run: ${route.reason} | | | | | |`
        : `| ${route.id}${route.complete ? "" : " (incomplete)"} | ${shown(route.recall)} | ${shown(route.seeded)} | ${shown(route.escaped)} | ${route.noise.perCase?.toFixed(2) ?? "n/a"} | ${route.controlsBlocked.length}/${route.controls} | ${route.tokensPerCase === null ? "unknown" : Math.round(route.tokensPerCase)} |`,
    ),
    "",
    "## Misses",
    "",
    ...summary.routes.flatMap((route) =>
      route.status === "run" ? [`- ${route.id}: ${route.misses.join(", ") || "none"}`] : [],
    ),
    "",
    "## Correlated misses",
    "",
    ...summary.overlap.map(
      (pair) =>
        `- ${pair.reviewers.join(" and ")}: both missed ${pair.bothMissed.length} of ${pair.bugCases} bugs (${pair.expectedBothMissedIfIndependent?.toFixed(1) ?? "n/a"} expected if independent): ${pair.bothMissed.join(", ") || "none"}`,
    ),
    ...(comparison === undefined
      ? []
      : [
          "",
          "## Against the baseline",
          "",
          ...comparison.map(
            (row) =>
              `- ${row.route}: recall ${row.recallBefore === null ? "n/a" : percent(row.recallBefore)} to ${row.recallNow === null ? "n/a" : percent(row.recallNow)} over ${row.sharedBugCases} shared bugs; gained ${row.gained.join(", ") || "none"}; lost ${row.lost.join(", ") || "none"}`,
          ),
        ]),
  ];
  return `${lines.join("\n")}\n`;
}
