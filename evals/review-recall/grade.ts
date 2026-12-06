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

/** A well-formed finding, or undefined: a member that is no finding makes the reply unreadable. */
function readFinding(value: unknown): Finding | undefined {
  if (!isRecord(value)) return undefined;
  const file = value.file ?? value.path;
  const summary = value.summary ?? value.description ?? value.message;
  if (typeof file !== "string" || typeof summary !== "string") return undefined;
  const rawLine = value.line ?? value.startLine ?? value.start_line ?? value.lines;
  const first = Array.isArray(rawLine) ? rawLine[0] : rawLine;
  const line = Number(/\d+/.exec(String(first ?? ""))?.[0] ?? 0);
  return {
    file,
    line,
    severity: text(value.severity).trim().toLowerCase() || "major",
    summary,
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
 * Returns null when the reply holds no findings list or a member of it is no finding, which is not
 * the same as an empty list.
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
  const findings = list.map(readFinding);
  // Only an explicit empty list is a clean review; one member that is no finding spoils the reply.
  return findings.every((finding) => finding !== undefined) ? findings : null;
}

const normalizePath = (path: string) => path.replaceAll("\\", "/").replace(/^(?:\.\/|[ab]\/)/, "");

const STOP_WORDS = new Set(
  (
    "the and for that this with from are was were when while not but can may will only instead which its " +
    "has have had does did than then into onto over also any all out use used uses via per each both " +
    "other another still even just more most such there their they them these those should would could " +
    "line lines code file"
  ).split(" "),
);

function stem(token: string) {
  const bare = token.replace(/(?:ing|ed|es|s|ly)$/, "").replace(/e$/, "");
  return bare.replace(/([^aeiou])\1$/, "$1");
}

/** The words of a text that carry meaning, lightly stemmed so "drops" and "dropped" agree. */
function terms(source: string) {
  return new Set(
    source
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 3 && !STOP_WORDS.has(token))
      .map(stem),
  );
}

/** Words a finding must share with the defect's recorded description, by how close it stands. */
const TERMS_NEAR = 2;
const TERMS_FAR = 3;

const inFile = (finding: Finding, defect: Defect) => {
  const named = normalizePath(finding.file);
  return named !== "" && (named === defect.file || defect.file.endsWith(`/${named}`));
};

/** The finding sits in the defect's file within a few lines of its range. */
export function isNear(finding: Finding, defect: Defect) {
  const [first, last] = defect.lines;
  return (
    inFile(finding, defect) &&
    finding.line > 0 &&
    finding.line >= first - LINE_SLACK &&
    finding.line <= last + LINE_SLACK
  );
}

/**
 * The finding identifies the recorded defect. Its file shortlists it and its summary decides: it
 * must share words with the defect's description, and a few more when it names a line elsewhere or
 * none. A remark at the right lines that names something else is noise, and the right diagnosis a
 * few lines off is a find.
 */
export function hits(finding: Finding, defect: Defect) {
  if (!inFile(finding, defect)) return false;
  const wanted = terms(defect.description);
  const shared = [...terms(finding.summary)].filter((word) => wanted.has(word)).length;
  return shared >= Math.min(isNear(finding, defect) ? TERMS_NEAR : TERMS_FAR, wanted.size);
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
        // Somebody commented at the defect's lines without naming it: worth a human look.
        locatedOnly:
          defect !== undefined &&
          majority(
            findings.map((sample) =>
              sample.flat().some((finding) => isNear(finding, defect) && !hits(finding, defect)),
            ),
          ),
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
  const recallOf = (kind?: "seeded" | "escaped", blockingOnly = false) => {
    const group = bugs.filter((result) => kind === undefined || result.entry.kind === kind);
    return recall(
      group.filter((result) => (blockingOnly ? result.foundBlocking : result.found)).length,
      group.length,
    );
  };
  const ids = (group: typeof scored) => group.map((result) => result.entry.id);
  const tokens = scored.flatMap((result) => result.tokens);
  return {
    complete:
      scored.length === cases.length && scored.every((result) => result.samples === samples),
    recall: recallOf(),
    seeded: recallOf("seeded"),
    escaped: recallOf("escaped"),
    // A hit that is only a nit would not stop a landing, so it is counted apart.
    recallBlocking: recallOf(undefined, true),
    seededBlocking: recallOf("seeded", true),
    escapedBlocking: recallOf("escaped", true),
    found: ids(bugs.filter((result) => result.found)),
    misses: ids(bugs.filter((result) => !result.found)),
    missedWithFindingsAtTheLines: ids(bugs.filter((result) => !result.found && result.locatedOnly)),
    cases: Object.fromEntries(
      scored.map((result) => [
        result.entry.id,
        {
          found: result.found,
          foundBlocking: result.foundBlocking,
          blocked: result.blocked,
          noise: result.noise,
        },
      ]),
    ),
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
  /** Per case, the hash of what a reviewer saw: runs compare only cases whose hash is the same. */
  readonly caseInputs: Readonly<Record<string, string>>;
}) {
  const { cases, rows, samples, skipped, caseInputs } = input;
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
    caseInputs,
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

/** What an earlier run recorded for one route. */
export interface BaselineRoute {
  readonly route: RouteSummary;
  /** Per case, the hash of its inputs in that run; absent when the run recorded none. */
  readonly caseInputs: Readonly<Record<string, string>>;
  readonly recordedAt?: string | undefined;
}
export type Baseline = Readonly<Record<string, BaselineRoute>>;

/** A baseline from a run's summary, or from the per-route record the weekly task keeps. */
export function baselineFrom(source: {
  readonly routes: ReadonlyArray<RouteSummary> | Readonly<Record<string, unknown>>;
  readonly caseInputs?: Readonly<Record<string, string>>;
  readonly generatedAt?: string;
}): Baseline {
  if (Array.isArray(source.routes)) {
    return Object.fromEntries(
      (source.routes as ReadonlyArray<RouteSummary>).map((route) => [
        route.id,
        { route, caseInputs: source.caseInputs ?? {}, recordedAt: source.generatedAt },
      ]),
    );
  }
  return source.routes as Baseline;
}

const fraction = (ids: ReadonlyArray<string>, of: ReadonlyArray<string>) =>
  ids.length === 0 ? null : of.length / ids.length;

/**
 * Per route, what changed against an earlier run, over the cases both scored whose inputs (case,
 * diff and prompt) are the same in both. A changed case would show up as a recall change that no
 * reviewer caused, so it is left out and listed.
 */
export function compare(current: Summary, baseline: Baseline) {
  return current.routes.flatMap((route) => {
    const earlier = baseline[route.id];
    const before = earlier?.route;
    if (route.status !== "run" || before?.status !== "run") return [];
    const both = Object.keys(route.cases).filter((id) => id in before.cases);
    const same = both.filter(
      (id) =>
        current.caseInputs[id] !== undefined && current.caseInputs[id] === earlier!.caseInputs[id],
    );
    const bugs = same.filter((id) => route.found.includes(id) || route.misses.includes(id));
    const foundNow = bugs.filter((id) => route.cases[id]!.found);
    const foundBefore = bugs.filter((id) => before.cases[id]!.found);
    const noise = (cases: Record<string, { noise: number }>) =>
      same.length === 0 ? null : same.reduce((sum, id) => sum + cases[id]!.noise, 0) / same.length;
    return [
      {
        route: route.id,
        baselineRecordedAt: earlier!.recordedAt ?? null,
        sharedBugCases: bugs.length,
        excludedChanged: both.filter((id) => !same.includes(id)),
        recallBefore: fraction(bugs, foundBefore),
        recallNow: fraction(bugs, foundNow),
        gained: bugs.filter((id) => route.cases[id]!.found && !before.cases[id]!.found),
        lost: bugs.filter((id) => !route.cases[id]!.found && before.cases[id]!.found),
        noisePerCaseBefore: noise(before.cases),
        noisePerCaseNow: noise(route.cases),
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
    "| Route | Recall (95% Wilson) | Blocking recall | Seeded | Escaped | Noise per case | Controls blocked | Tokens per case |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...summary.routes.map((route) =>
      route.status === "not-run"
        ? `| ${route.id} | not run: ${route.reason} | | | | | | |`
        : `| ${route.id}${route.complete ? "" : " (incomplete)"} | ${shown(route.recall)} | ${shown(route.recallBlocking)} | ${shown(route.seeded)} | ${shown(route.escaped)} | ${route.noise.perCase?.toFixed(2) ?? "n/a"} | ${route.controlsBlocked.length}/${route.controls} | ${route.tokensPerCase === null ? "unknown" : Math.round(route.tokensPerCase)} |`,
    ),
    "",
    "## Misses",
    "",
    ...summary.routes.flatMap((route) =>
      route.status === "run"
        ? [
            `- ${route.id}: ${route.misses.join(", ") || "none"}${
              route.missedWithFindingsAtTheLines.length === 0
                ? ""
                : ` (findings at the defect's lines that name something else: ${route.missedWithFindingsAtTheLines.join(", ")})`
            }`,
            ...(route.foundOnlyAsNit.length === 0
              ? []
              : [`  - found only as a nit: ${route.foundOnlyAsNit.join(", ")}`]),
          ]
        : [],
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
              `- ${row.route}: recall ${row.recallBefore === null ? "n/a" : percent(row.recallBefore)} to ${row.recallNow === null ? "n/a" : percent(row.recallNow)} over ${row.sharedBugCases} shared bugs; gained ${row.gained.join(", ") || "none"}; lost ${row.lost.join(", ") || "none"}${
                row.excludedChanged.length === 0
                  ? ""
                  : `; ${row.excludedChanged.length} ${row.excludedChanged.length === 1 ? "case left out: its inputs changed" : "cases left out: their inputs changed"} (${row.excludedChanged.join(", ")})`
              }`,
          ),
        ]),
  ];
  return `${lines.join("\n")}\n`;
}
