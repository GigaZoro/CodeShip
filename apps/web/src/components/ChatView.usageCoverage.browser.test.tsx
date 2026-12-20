import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { findUnlabeledUsageControls } from "~/uiFeedback/usageTarget";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

/** At a phone width the rail sits in a closed sheet, out of the page. */
async function desktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

async function renderApp(path: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router.
  return render(<AppRoot router={router} />, { router: false });
}

/** Both areas are on screen, so an empty gap list means they were checked, not missing. */
async function expectCountedAreasShown() {
  await expect.element(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
}

// The whole app, not a fixture: a control added anywhere in the rail or the composer shows here.
it("names every control the usage counters see in an open thread", async () => {
  const thread = threadWithHistory("thread-usage-coverage", 1);
  using _environment = installFakeEnvironment([thread]);
  await using _viewport = await desktopViewport();
  await using _app = await renderApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-usage-coverage.")).toBeVisible();
  await expectCountedAreasShown();

  expect(findUnlabeledUsageControls()).toEqual([]);
});

// A new thread's composer adds the run context, branch and worktree controls.
it("names every control the usage counters see in a new thread", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-usage-coverage");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-usage-coverage-draft"),
    });
  await using _viewport = await desktopViewport();
  await using _app = await renderApp(`/draft/${draftId}`);
  // The run context shows once the shell snapshot lists the draft's project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await expectCountedAreasShown();

  expect(findUnlabeledUsageControls()).toEqual([]);
});
