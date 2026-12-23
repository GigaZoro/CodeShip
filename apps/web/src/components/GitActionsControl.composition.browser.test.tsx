import { EnvironmentId, SourceControlProviderKind, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { GitActionsControl, PublishRepositoryDialog } from "./GitActionsControl";

const publish = vi.hoisted(() => ({ run: vi.fn() }));
const commit = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  formatEnvironmentQueryError: () => "",
  useEnvironmentQuery: () => ({
    data: {
      isRepo: true,
      hasPrimaryRemote: false,
      isDefaultRef: true,
      refName: "main",
      hasWorkingTreeChanges: true,
      workingTree: {
        rootPath: "/repo",
        files: [
          { path: "include.txt", insertions: 1, deletions: 0 },
          { path: "later.txt", insertions: 1, deletions: 0 },
        ],
        insertions: 2,
        deletions: 0,
      },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
      sources: [],
      versionControlSystems: [],
      sourceControlProviders: [
        {
          kind: SourceControlProviderKind.make("github"),
          label: "GitHub",
          status: "available",
          version: Option.none(),
          installHint: "Install gh",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
        },
      ],
    },
  }),
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: commit.run }),
  useSourceControlActionRunning: () => false,
  useVcsInitAction: () => ({ isPending: false }),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: publish.run,
  }),
}));

function setup() {
  publish.run.mockReset();
  publish.run.mockReturnValue(new Promise(() => {}));
}

it("keeps composition Enter in the repository path from publishing", async () => {
  setup();
  await using _screen = await render(
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={undefined}
    />,
  );
  await page.getByRole("button", { name: "Next" }).click();
  const path = page.getByRole("textbox", { name: "Repository" });
  await path.fill("octo/repo");

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      ...nativeEvent,
      bubbles: true,
      cancelable: true,
    });
    await act(() => path.element().dispatchEvent(event));
    expect(publish.run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  }

  await userEvent.keyboard("{Enter}");
  expect(publish.run).toHaveBeenCalledOnce();
});

it("keeps the message and excluded files of a commit that failed after its controls closed", async () => {
  const failed = Promise.withResolvers<unknown>();
  commit.run.mockReturnValue(failed.promise);
  const environmentId = EnvironmentId.make("environment");
  const controls = (
    <GitActionsControl
      target={{ key: "/repo", cwd: "/repo", name: "repo" }}
      threadRef={{ environmentId, threadId: ThreadId.make("thread") }}
      showChanges={false}
    />
  );
  const openCommitDialog = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };
  const laterFile = page.getByRole("button", { name: "Open later.txt in editor" });
  {
    await using _screen = await render(controls);
    await openCommitDialog();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("checkbox", { name: "Include later.txt" }).click();
    await page.getByLabelText("Commit message (optional)").fill("Commit the first change");
    await page.getByRole("dialog").getByRole("button", { name: "Commit", exact: true }).click();
    expect(commit.run).toHaveBeenCalledWith(
      expect.objectContaining({ filePaths: ["include.txt"] }),
    );
  }
  failed.resolve(AsyncResult.failure(Cause.fail(new Error("Commit rejected by hook"))));

  await using _screen = await render(controls);
  await openCommitDialog();
  await expect.element(laterFile).toMatchTextContent("Excluded");
  await expect
    .element(page.getByLabelText("Commit message (optional)"))
    .toHaveValue("Commit the first change");

  // Cancel gives the draft up, so the next commit starts with every file.
  await page.getByRole("button", { name: "Cancel" }).click();
  await openCommitDialog();
  await expect.element(laterFile).not.toMatchTextContent("Excluded");
  await expect.element(page.getByLabelText("Commit message (optional)")).toHaveValue("");
});
