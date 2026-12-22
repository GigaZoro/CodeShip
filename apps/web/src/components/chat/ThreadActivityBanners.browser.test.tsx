import { ThreadId } from "@t3tools/contracts";
import { activateLanguage } from "@t3tools/shared/i18n";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarThreadRunningChildren } from "../sidebar/SidebarRunningChildren";
import { childInputNowItem } from "./ThreadActivityBanners";

it("names a side chat that waits or runs for a parent in the UI language", async () => {
  activateLanguage({
    language: "uk",
    formattingLocale: "uk-UA",
    catalog: { "Side chat": "Бічний чат" },
  });
  using _english = {
    [Symbol.dispose]: () =>
      activateLanguage({ language: "en", formattingLocale: undefined, catalog: {} }),
  };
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
