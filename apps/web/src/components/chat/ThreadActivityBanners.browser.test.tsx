import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { inUkrainian } from "../../../test/language";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarThreadRunningChildren } from "../sidebar/SidebarRunningChildren";
import { childInputNowItem } from "./ThreadActivityBanners";

it("names a side chat that waits or runs for a parent in the UI language", async () => {
  using _ukrainian = inUkrainian({ "Side chat": "Бічний чат" });
  const parentThreadId = ThreadId.make("parent");
  const lineage = {
    parentThreadId,
    relationshipToParent: "fork",
    rootThreadId: parentThreadId,
    sideChat: true,
  } as const;
  const sideChat = {
    ...makeThreadFixture(),
    title: "Side chat",
    lineage,
    hasPendingApprovals: true,
  };
  const waiting = childInputNowItem({
    childThreadInputs: [sideChat],
    parentAwaitingUser: false,
    onOpenThread: () => {},
  });
  const running = {
    environmentId: sideChat.environmentId,
    threadId: sideChat.id,
    title: sideChat.title,
    lineage: { sideChat: true },
  } as const;
  await using screen = await render(
    <>
      <div data-testid="waiting">{waiting?.description}</div>
      <div data-testid="running">
        <SidebarThreadRunningChildren threads={[running]} />
      </div>
    </>,
  );
  await expect
    .element(screen.getByTestId("waiting").getByText("Бічний чат", { exact: true }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByTestId("running").getByText("Бічний чат", { exact: true }))
    .toBeInTheDocument();
});
