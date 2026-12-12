import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { TimelineRowActivityCtx } from "./timelineRowContext";
import { WorkingTimelineRow } from "./TimelineWorkGroupRows";
import { WorkLogBlock, WorkLogButton, WorkLogDetails, WorkLogRow } from "./WorkLog";
import { WorktreeSetupCard } from "./WorktreeSetupCard";

const createdAt = "2026-03-17T19:12:28.000Z";

function feedback() {
  const fixture = makeStreamingTimelineFixture();
  return (
    <FeedbackRequestCard
      environmentId={EnvironmentId.make("local")}
      visibility="local"
      item={{
        ...fixture.base("feedback", fixture.runId, 1),
        type: "feedback_request",
        feedbackStatus: "sent",
        preview: {
          kind: "bug",
          subject: "Preview",
          expected: "",
          actual: "",
          workaround: "",
          trace: null,
        },
      }}
    />
  );
}

it.each(["ltr", "rtl"])(
  "aligns details, feedback and setup actions on the work label rail in %s",
  async (dir) => {
    await using screen = await render(
      <div dir={dir}>
        <WorkLogRow icon={<span />} label={<span>Reference</span>}>
          <WorkLogDetails>
            <span>Details text</span>
          </WorkLogDetails>
        </WorkLogRow>
        {feedback()}
        <WorktreeSetupCard
          snapshot={{
            threadId: ThreadId.make("thread"),
            phase: "done",
            startedAt: createdAt,
            endedAt: createdAt,
            branch: "feature",
            baseRef: "main",
            worktreePath: null,
            setupScript: null,
            stages: [],
            error: null,
            sequence: 1,
          }}
          onCancel={null}
          onWorkLocally={null}
          onOpenTerminal={null}
        />
      </div>,
    );
    await screen.getByText(/Feedback for/).click();
    await expect.element(screen.getByText("Preview")).toBeVisible();
    const start = (element: Element) =>
      element.getBoundingClientRect()[dir === "rtl" ? "right" : "left"];
    const rail = start(screen.getByText("Reference").element());
    expect(start(screen.getByText("Details text").element())).toBe(rail);
    expect.soft(start(screen.getByText("Kind").element())).toBe(rail);
    const details = screen.getByRole("button", { name: "Details" }).element();
    const inset =
      parseFloat(getComputedStyle(details).paddingInlineStart) +
      parseFloat(getComputedStyle(details).borderInlineStartWidth);
    expect(start(details) + (dir === "rtl" ? -inset : inset)).toBe(rail);
  },
);

it("keeps the label width when a timestamp appears over a full row", async () => {
  await using screen = await render(
    <div className="w-80">
      <WorkLogButton
        icon={<span />}
        label={<span className="block truncate">{"Long label ".repeat(10)}</span>}
        trailing={
          <>
            <TimelineRowTimestamp createdAt={createdAt} timestampFormat="locale" />
            <span className="size-4" />
          </>
        }
      />
    </div>,
  );
  const row = screen.getByRole("button");
  const label = screen.getByText(/Long label/).element();
  const before = label.getBoundingClientRect();
  await row.hover();
  expect(label.getBoundingClientRect().width).toBe(before.width);
});

function working(isPreparingWorktree: boolean) {
  return (
    <TimelineRowActivityCtx
      value={{
        isWorking: true,
        isCompacting: false,
        isPreparingWorktree,
        isRevertingCheckpoint: false,
        awaitingUser: false,
        providerStartingLabel: null,
        providerStarting: null,
        latestRunId: null,
        backgroundWorktreeSetup: null,
        liveAnswerPreview: null,
      }}
    >
      <WorkingTimelineRow row={{ kind: "working", id: "working", createdAt: null }} />
    </TimelineRowActivityCtx>
  );
}

it("keeps the label at the same inline start during shimmer", async () => {
  await using screen = await render(working(false));
  const start = screen.getByText("Working...").element().getBoundingClientRect().left;
  await screen.rerender(working(true));
  expect(
    screen.getByText("Setting up worktree…").first().element().getBoundingClientRect().left,
  ).toBe(start);
});

it("allocates no space for an empty work log block", async () => {
  await using screen = await render(
    <section>
      <WorkLogBlock>{null}</WorkLogBlock>
    </section>,
  );
  expect(screen.container.querySelector("section")!.getBoundingClientRect().height).toBe(0);
});

it("opens completed feedback from the keyboard without animating the virtual row", async () => {
  await using screen = await render(feedback());
  await userEvent.tab();
  const trigger = screen.container.querySelector('[data-slot="collapsible-trigger"]')!;
  expect.soft(trigger).toBe(document.activeElement);
  expect.soft(getComputedStyle(trigger).boxShadow).not.toBe("none");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Preview")).toBeVisible();
  const panel = screen.container.querySelector('[data-slot="collapsible-panel"]')!;
  expect(getComputedStyle(panel).transitionDuration).toBe("0s");
});
