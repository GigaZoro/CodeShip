import { useState } from "react";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { pullRequestFilterChips } from "./pullRequestFilterChips";
import { PullRequestPrimaryAction } from "./PullRequestDetailActions";
import { PullRequestNeedsActionButton } from "./PullRequestNeedsActionButton";
import { Button } from "../ui/button";
import { PullRequestFilterChips, PullRequestViewTabs } from "./PullRequestViewTabs";
import {
  threadOwnsPrimaryAction,
  countPullRequestViews,
  DEFAULT_PULL_REQUEST_VIEW,
  filterPullRequestGroupsByView,
  type PullRequestView,
} from "./pullRequestViews";
import type { PullRequestListPreferences } from "./pullRequestListPreferences";

import "~/index.css";

const quiet = {
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  checksState: "pending",
  reviewDecision: "review-required",
  viewerReviewRequested: false,
} as const;

const seeded = [
  { ...quiet, number: 1, title: "Failing build", checksState: "failing" },
  { ...quiet, number: 2, title: "Merge conflict", mergeability: "conflicting" },
  { ...quiet, number: 3, title: "Needs changes", reviewDecision: "changes-requested" },
  { ...quiet, number: 4, title: "Ready one", checksState: "passing", reviewDecision: "approved" },
  { ...quiet, number: 5, title: "Waiting on checks" },
  { ...quiet, number: 6, title: "Please review me", viewerReviewRequested: true },
] as const;

const groups = [{ key: "all", entries: seeded }];

function Harness({
  initialSearch = { state: "open", involvement: "all" },
}: {
  initialSearch?: PullRequestListPreferences;
}) {
  const [view, setView] = useState<PullRequestView>(DEFAULT_PULL_REQUEST_VIEW);
  // Removal itself is the page's updateListScope; the chip only reports which one was pressed.
  const [removed, setRemoved] = useState<ReadonlyArray<string>>([]);
  return (
    <div>
      <PullRequestViewTabs view={view} counts={countPullRequestViews(seeded)} onView={setView} />
      <PullRequestFilterChips
        chips={pullRequestFilterChips(initialSearch, []).filter(
          (chip) => !removed.includes(chip.key),
        )}
        onRemove={(chip) => setRemoved((previous) => [...previous, chip.key])}
      />
      <ul aria-label="Pull requests">
        {filterPullRequestGroupsByView(groups, view)
          .flatMap((group) => group.entries)
          .map((entry) => (
            <li key={entry.number}>{entry.title}</li>
          ))}
      </ul>
    </div>
  );
}

describe("pull request views", () => {
  it("opens on Needs action with a count on every view", async () => {
    await using screen = await render(<Harness />);

    await expect
      .element(screen.getByRole("button", { name: "Needs action 4" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: "Reviewing 1" }))
      .toHaveAttribute("aria-pressed", "false");
    await expect
      .element(screen.getByRole("button", { name: "All 6" }))
      .toHaveAttribute("aria-pressed", "false");
    const rows = screen.getByRole("list", { name: "Pull requests" }).getByRole("listitem");
    await expect.element(rows).toHaveLength(4);
    await expect.element(screen.getByText("Waiting on checks")).not.toBeInTheDocument();
  });

  it("switches the list with the view", async () => {
    await using screen = await render(<Harness />);

    await screen.getByRole("button", { name: "Reviewing 1" }).click();
    await expect.element(screen.getByText("Please review me")).toBeVisible();
    await expect.element(screen.getByText("Failing build")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Reviewing 1" }))
      .toHaveAttribute("aria-pressed", "true");

    await screen.getByRole("button", { name: "All 6" }).click();
    await expect.element(screen.getByText("Waiting on checks")).toBeVisible();
  });

  it("shows active facets as chips that remove themselves", async () => {
    await using screen = await render(
      <Harness
        initialSearch={{ state: "open", involvement: "all", checks: "failing", labels: ["bug"] }}
      />,
    );

    await expect
      .element(screen.getByRole("button", { name: "Remove filter Checks: Failing" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Remove filter Label: bug" }))
      .toBeVisible();

    await screen.getByRole("button", { name: "Remove filter Checks: Failing" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Remove filter Checks: Failing" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Remove filter Label: bug" }))
      .toBeVisible();
  });

  it("shows no chips while every facet is at its default", async () => {
    await using screen = await render(<Harness />);
    await expect
      .element(screen.getByRole("list", { name: "Active filters" }))
      .not.toBeInTheDocument();
  });
});

describe("pullRequestFilterChips", () => {
  it("removes one facet at a time and keeps the rest of a label list", () => {
    const chips = pullRequestFilterChips(
      {
        state: "closed",
        involvement: "reviewing",
        draft: "hide",
        review: "changes-requested",
        author: "octocat",
        labels: ["bug", "ui"],
      },
      [],
    );
    expect(chips.map((chip) => [chip.label, chip.remove])).toEqual([
      ["State: Closed", { state: "open" }],
      ["Reviewing", { involvement: "all" }],
      ["Hide drafts", { draft: undefined }],
      ["Review: Changes requested", { review: undefined }],
      ["Author: octocat", { author: undefined }],
      ["Label: bug", { labels: ["ui"] }],
      ["Label: ui", { labels: ["bug"] }],
    ]);
  });
});

describe("scope chips", () => {
  const defaults = { state: "open", involvement: "all" } as const;

  it("names the server and project, and removing the server clears the project too", () => {
    const chips = pullRequestFilterChips(defaults, [], {
      serverLabel: "Work laptop",
      projectLabel: "t3code",
    });
    expect(chips.map((chip) => [chip.label, chip.remove])).toEqual([
      ["Server: Work laptop", { environmentId: undefined, projectId: undefined }],
      ["Project: t3code", { projectId: undefined }],
    ]);
  });

  it("shows none while unscoped", () => {
    expect(pullRequestFilterChips(defaults, [])).toEqual([]);
  });
});

describe("PullRequestNeedsActionButton", () => {
  const props = () => ({
    handoff: null,
    canFix: true,
    linkedThreadCount: 0,
    onFix: vi.fn(),
    onOpenLinkedThread: vi.fn(),
  });

  it("fixes failing checks in a thread", async () => {
    const handlers = props();
    await using screen = await render(
      <PullRequestNeedsActionButton state="failing-checks" {...handlers} />,
    );
    await screen.getByRole("button", { name: "Fix checks in a thread" }).click();
    expect(handlers.onFix).toHaveBeenCalledTimes(1);
  });

  it("opens the linked thread for requested changes", async () => {
    const handlers = { ...props(), linkedThreadCount: 2 };
    await using screen = await render(
      <PullRequestNeedsActionButton state="changes-requested" {...handlers} />,
    );
    await screen.getByRole("button", { name: "Open linked thread" }).click();
    expect(handlers.onOpenLinkedThread).toHaveBeenCalledTimes(1);
    expect(handlers.onFix).not.toHaveBeenCalled();
  });

  it("keeps the linked thread button named where the panel is too narrow for its text", async () => {
    await using screen = await render(
      <div className="@container/pr-header" style={{ width: 160 }}>
        <PullRequestNeedsActionButton
          state="changes-requested"
          {...props()}
          linkedThreadCount={1}
        />
      </div>,
    );
    const button = screen.getByRole("button", { name: "Open linked thread" });
    await expect.element(button).toBeVisible();
    expect(button.element().textContent?.trim()).toBe("Open linked thread");
    expect(getComputedStyle(button.element().querySelector("span")!).display).toBe("none");
  });

  it("starts a thread for requested changes when none is linked", async () => {
    const handlers = props();
    await using screen = await render(
      <PullRequestNeedsActionButton state="changes-requested" {...handlers} />,
    );
    await screen.getByRole("button", { name: "Address feedback in a thread" }).click();
    expect(handlers.onFix).toHaveBeenCalledTimes(1);
  });

  it("is disabled while a thread is being prepared or none can be started", async () => {
    await using screen = await render(
      <PullRequestNeedsActionButton state="failing-checks" {...props()} canFix={false} />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Fix checks in a thread" }))
      .toBeDisabled();
  });

  it("steps the merge control back where a thread owns the primary action", async () => {
    const merge = (demoted: boolean) => (
      <PullRequestPrimaryAction
        pullRequestKey="owner/repo/7"
        primaryAction="merge"
        mergeBlockedReason={null}
        autoMergeArmed={false}
        armedAutoMergeLabel="Auto-merge enabled"
        pendingAutoMergeLabel="Auto-merge (squash)"
        selectedMergeMethod="squash"
        selectedMergeMethodLabel="Squash and merge"
        statePresentation={null}
        pendingAction={null}
        perform={vi.fn(async () => true)}
        resolveConflicts={null}
        demoted={demoted}
      />
    );
    expect(
      (["failing-checks", "changes-requested", "conflicts", "ready", null] as const).map(
        threadOwnsPrimaryAction,
      ),
    ).toEqual([true, true, false, false, false]);
    await using screen = await render(
      <>
        <div data-testid="demoted">{merge(true)}</div>
        <div data-testid="primary">{merge(false)}</div>
        <Button size="xs" variant="outline">
          outline
        </Button>
        <Button size="xs" variant="default">
          default
        </Button>
      </>,
    );
    const className = (testId: string) =>
      screen.getByTestId(testId).getByRole("button").element().className;
    const reference = (name: string) =>
      screen.getByRole("button", { name, exact: true }).element().className;
    expect(className("demoted")).toBe(reference("outline"));
    expect(className("primary")).toBe(reference("default"));
  });

  it("leaves conflicts and merging to the header's own controls", async () => {
    await using screen = await render(
      <>
        <PullRequestNeedsActionButton state="conflicts" {...props()} />
        <PullRequestNeedsActionButton state="ready" {...props()} />
        <PullRequestNeedsActionButton state={null} {...props()} />
      </>,
    );
    expect(page.getByRole("button").elements()).toHaveLength(0);
    void screen;
  });
});
