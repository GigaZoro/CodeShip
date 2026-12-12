import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { ArchivedThreadBar } from "./ArchivedThreadBar";
import { ProviderSubagentBar } from "./ProviderSubagentBar";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "./ReadOnlyComposerBar";
import { ThreadDetailsSummary } from "./ThreadDetailsSummary";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () =>
    ({
      data: {
        refName: "feature/" + "long-branch-name".repeat(12),
        workingTree: { insertions: 123, deletions: 456 },
        pr: { state: "open", number: 123456, title: "Review", url: "https://example.org/123456" },
      },
    }) as never,
}));

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("thread");

it.each([320, 768])("keeps one PR action beside the workspace toggle at %ipx", async (width) => {
  await using screen = await render(
    <div style={{ width }}>
      <ThreadDetailsSummary
        environmentId={environmentId}
        threadId={threadId}
        gitCwd="/repo"
        isGitRepo
        expanded={false}
        onToggle={() => {}}
      />
    </div>,
  );
  const toggle = screen.getByRole("button", { name: /Workspace and Git/ }).element();
  const pr = screen.getByRole("button", { name: /Open pull request/ }).element();
  expect.soft(screen.container.textContent?.match(/#123456/g)).toHaveLength(1);
  expect
    .soft(toggle.getBoundingClientRect().right)
    .toBeLessThanOrEqual(pr.getBoundingClientRect().left);
  expect(pr.getBoundingClientRect().right).toBeLessThanOrEqual(
    toggle.parentElement!.getBoundingClientRect().right,
  );
  expect(getComputedStyle(pr).fontSize).toBe(
    getComputedStyle(
      screen
        .getByText(/feature\//)
        .first()
        .element(),
    ).fontSize,
  );
});

it.each([320, 768])(
  "aligns the replacement composer bars and their actions at %ipx",
  async (width) => {
    await using screen = await render(
      <section className="@container/composer-surface" style={{ width }}>
        <ReadOnlyComposerBar actions={<button type="button">Action</button>}>
          <ReadOnlyComposerLead>Read only</ReadOnlyComposerLead>
          <ReadOnlyComposerStatus>Unavailable</ReadOnlyComposerStatus>
        </ReadOnlyComposerBar>
        <ArchivedThreadBar
          environmentId={environmentId}
          threadId={threadId}
          title="Thread"
          archivedAt="2026-03-17T19:12:28.000Z"
        />
        <ProviderSubagentBar
          provider={null}
          showInstanceBadge={false}
          modelLabel="Model"
          effortLabel={null}
          status={null}
          onOpenParent={() => {}}
        />
      </section>,
    );
    const bars = Array.from(screen.container.querySelector("section")!.children);
    for (const bar of bars) {
      const bounds = bar.getBoundingClientRect();
      expect(bounds.height).toBe(bars[0]!.getBoundingClientRect().height);
      for (const button of bar.querySelectorAll("button")) {
        const action = button.getBoundingClientRect();
        expect(
          Math.abs(action.top + action.height / 2 - bounds.top - bounds.height / 2),
        ).toBeLessThanOrEqual(1);
      }
    }
  },
);
