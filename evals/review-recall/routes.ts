export interface Reviewer {
  readonly id: string;
  readonly provider: "claude" | "codex";
  readonly model: string;
  readonly effort: string;
}

/** A route's findings are the union of its reviewers' findings. */
export interface Route {
  readonly id: string;
  readonly reviewers: ReadonlyArray<string>;
}

export const reviewers: ReadonlyArray<Reviewer> = [
  { id: "opus-high", provider: "claude", model: "claude-opus-5-5", effort: "high" },
  { id: "astra-medium", provider: "codex", model: "gpt-6.2-astra", effort: "medium" },
  { id: "sonnet-medium", provider: "claude", model: "claude-sonnet-5-5", effort: "medium" },
  { id: "sol-medium", provider: "codex", model: "gpt-6.1-sol", effort: "medium" },
];

export const routes: ReadonlyArray<Route> = [
  { id: "claude-primary", reviewers: ["opus-high"] },
  { id: "codex-primary", reviewers: ["astra-medium"] },
  { id: "cheap-pair", reviewers: ["sonnet-medium", "sol-medium"] },
  // Reuses the two primaries' samples, so it costs no extra calls when they run.
  { id: "both-primaries", reviewers: ["opus-high", "astra-medium"] },
];
