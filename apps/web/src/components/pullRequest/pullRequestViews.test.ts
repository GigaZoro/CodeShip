import { describe, expect, it } from "vite-plus/test";

import {
  countPullRequestViews,
  filterPullRequestGroupsByView,
  matchesPullRequestView,
  pullRequestActionState,
  type PullRequestActionInput,
} from "./pullRequestViews";

type SeededPullRequest = PullRequestActionInput & {
  readonly number: number;
  readonly viewerReviewRequested: boolean;
};

const base = {
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  checksState: "pending",
  reviewDecision: "review-required",
  viewerReviewRequested: false,
} as const;

const seeded: ReadonlyArray<SeededPullRequest> = [
  { ...base, number: 1, checksState: "failing" },
  { ...base, number: 2, mergeability: "conflicting" },
  { ...base, number: 3, reviewDecision: "changes-requested" },
  { ...base, number: 4, checksState: "passing", reviewDecision: "approved" },
  { ...base, number: 5, checksState: "passing", reviewDecision: undefined },
  // Quiet: waiting on checks and on a first review.
  { ...base, number: 6 },
  // Passing but not approved: not ready.
  { ...base, number: 7, checksState: "passing" },
  // Draft that would otherwise be ready.
  { ...base, number: 8, isDraft: true, checksState: "passing", reviewDecision: "approved" },
  // Finished pull requests never need action, even with stale failing signals.
  { ...base, number: 9, state: "merged", checksState: "failing" },
  { ...base, number: 10, state: "closed", mergeability: "conflicting" },
  { ...base, number: 11, viewerReviewRequested: true },
  { ...base, number: 12, state: "merged", viewerReviewRequested: true },
  { ...base, number: 13, checksState: "failing", viewerReviewRequested: true },
];

const numbersIn = (view: Parameters<typeof matchesPullRequestView>[1]) =>
  seeded.filter((entry) => matchesPullRequestView(entry, view)).map((entry) => entry.number);

describe("pullRequestActionState", () => {
  it("names the one state a pull request needs action in, failing checks first", () => {
    expect(seeded.map((entry) => [entry.number, pullRequestActionState(entry)])).toEqual([
      [1, "failing-checks"],
      [2, "conflicts"],
      [3, "changes-requested"],
      [4, "ready"],
      [5, "ready"],
      [6, null],
      [7, null],
      [8, null],
      [9, null],
      [10, null],
      [11, null],
      [12, null],
      [13, "failing-checks"],
    ]);
  });

  it("reads a missing checks or review signal as nothing to do", () => {
    expect(
      pullRequestActionState({
        ...base,
        checksState: null,
        reviewDecision: null,
      }),
    ).toBeNull();
  });

  it("puts a conflicting pull request with failing checks under failing checks", () => {
    expect(
      pullRequestActionState({ ...base, checksState: "failing", mergeability: "conflicting" }),
    ).toBe("failing-checks");
  });
});

describe("pull request views", () => {
  it("Needs action holds exactly the failing, conflicting, changes-requested and ready pull requests", () => {
    expect(numbersIn("needs-action")).toEqual([1, 2, 3, 4, 5, 13]);
  });

  it("Reviewing holds the open pull requests awaiting the viewer's review", () => {
    expect(numbersIn("reviewing")).toEqual([11, 13]);
  });

  it("All holds everything", () => {
    expect(numbersIn("all")).toHaveLength(seeded.length);
  });

  it("counts every view over the same entries", () => {
    expect(countPullRequestViews(seeded)).toEqual({ "needs-action": 6, reviewing: 2, all: 13 });
    expect(countPullRequestViews([])).toEqual({ "needs-action": 0, reviewing: 0, all: 0 });
  });

  it("filters groups by view and drops the groups it empties", () => {
    const groups = [
      { key: "authored", entries: seeded.slice(0, 3) },
      { key: "others", entries: seeded.slice(5, 8) },
    ];
    expect(
      filterPullRequestGroupsByView(groups, "needs-action").map((group) => [
        group.key,
        group.entries.map((entry) => entry.number),
      ]),
    ).toEqual([["authored", [1, 2, 3]]]);
    expect(filterPullRequestGroupsByView(groups, "all")).toBe(groups);
  });
});
