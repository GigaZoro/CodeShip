import "~/index.css";

import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("a linked prompt goes below the draft the chat already has, once per link (AB#21212)", async () => {
  const thread = threadWithHistory("linked-prompt", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const path = `/${ENVIRONMENT_ID}/${thread.id}`;
  const composer = page.getByTestId("composer-editor");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`${path}?prompt=First%20link`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(composer).toHaveTextContent("First link");

  useComposerDraftStore
    .getState()
    .setPrompt(scopeThreadRef(ENVIRONMENT_ID, thread.id), "My own draft\n");
  for (const prompt of ["Second%20link", "Third%20link", "Third%20link"]) {
    await router.navigate({ href: `${path}?prompt=${prompt}` });
    await vi.waitFor(() => expect(router.state.location.searchStr).toBe(""));
  }

  await expect.element(composer.getByText("Third link")).toBeVisible();
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.prompt,
  ).toBe("My own draft\n\nSecond link\n\nThird link");
  await expect
    .element(page.getByText("It is below your draft. Read it before you send.").first())
    .toBeVisible();

  // Another tab saves this chat's draft while this one shows the older text.
  const savedDrafts = () => localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
  await vi.waitFor(() => expect(savedDrafts()).toContain("Third link"));
  localStorage.setItem(
    COMPOSER_DRAFT_STORAGE_KEY,
    savedDrafts().replace("My own draft", "My own draft plus notes"),
  );
  await router.navigate({ href: `${path}?prompt=Fourth%20link` });
  await expect.element(composer.getByText("Fourth link")).toBeVisible();
  await expect.element(composer.getByText("My own draft plus notes")).toBeVisible();
});
