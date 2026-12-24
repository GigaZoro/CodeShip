import { VcsActionRemoteFailureError } from "@t3tools/client-runtime/state/vcs";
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
const checkout = vi.hoisted(() => ({ status: {} }));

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
      ...checkout.status,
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

const environmentId = EnvironmentId.make("environment");
// A draft belongs to its checkout, so each test has its own.
const gitActions = (cwd: string) => (
  <GitActionsControl
    target={{ key: cwd, cwd, name: "repo" }}
    threadRef={{ environmentId, threadId: ThreadId.make("thread") }}
    showChanges={false}
  />
);
const commitMessage = page.getByLabelText("Commit message (optional)");
const laterFile = page.getByRole("button", { name: "Open later.txt in editor" });

async function openCommitDialog() {
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
}

async function commitWithoutLaterFile() {
  await openCommitDialog();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("checkbox", { name: "Include later.txt" }).click();
  await commitMessage.fill("Commit the first change");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Commit", exact: true }).click();
  expect(commit.run).toHaveBeenCalledWith(expect.objectContaining({ filePaths: ["include.txt"] }));
  await expect.element(dialog).not.toBeInTheDocument();
}

const hookFailure = AsyncResult.failure(Cause.fail(new Error("Commit rejected by hook")));

it("keeps edits to a retry selection when branch status arrives after the failure", async () => {
  const file = (path: string) => ({ path, insertions: 1, deletions: 0 });
  const workingTree = {
    rootPath: "/repo",
    files: [file("include.txt"), file("later.txt"), file("also-later.txt")],
    insertions: 3,
    deletions: 0,
  };
  checkout.status = { workingTree };
  commit.run.mockReset();
  commit.run.mockResolvedValueOnce(hookFailure);
  await using screen = await render(gitActions("/retry"));
  const editFiles = async () => {
    await openCommitDialog();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
  };
  const later = page.getByRole("checkbox", { name: "Include later.txt", exact: true });
  const alsoLater = page.getByRole("checkbox", { name: "Include also-later.txt" });
  await editFiles();
  await later.click();
  await page.getByRole("button", { name: "Commit on new branch", exact: true }).click();
  expect(commit.run).toHaveBeenCalledOnce();

  await editFiles();
  await alsoLater.click();
  checkout.status = { workingTree, refName: "feature/retry", isDefaultRef: false };
  await screen.rerender(gitActions("/retry"));

  await expect.element(later).not.toBeChecked();
  await expect.element(alsoLater).not.toBeChecked();
});

it("keeps the message and excluded files of a commit that failed after its controls closed", async () => {
  checkout.status = {};
  const failed = Promise.withResolvers<unknown>();
  commit.run.mockReturnValue(failed.promise);
  {
    await using _screen = await render(gitActions("/failed"));
    await commitWithoutLaterFile();
  }
  failed.resolve(hookFailure);

  await using _screen = await render(gitActions("/failed"));
  await openCommitDialog();
  await expect.element(laterFile).toMatchTextContent("Excluded");
  await expect.element(commitMessage).toHaveValue("Commit the first change");

  // Cancel gives the draft up, so the next commit starts with every file.
  await page.getByRole("button", { name: "Cancel" }).click();
  await openCommitDialog();
  await expect.element(laterFile).not.toMatchTextContent("Excluded");
  await expect.element(commitMessage).toHaveValue("");
});

it.each([
  {
    outcome: "commits",
    button: "Commit",
    status: {},
    result: AsyncResult.success({
      action: "commit",
      branch: { status: "skipped_not_requested" },
      commit: { status: "created", commitSha: "0123456789", subject: "Everything" },
      push: { status: "skipped_not_requested" },
      pr: { status: "skipped_not_requested" },
      toast: { title: "Committed", cta: { kind: "none" } },
    }),
  },
  {
    outcome: "commits and then fails to push",
    button: "Commit & push",
    status: { hasPrimaryRemote: true, isDefaultRef: false, pr: { state: "open" } },
    result: AsyncResult.failure(
      Cause.fail(
        new VcsActionRemoteFailureError({
          actionId: "action",
          transportActionId: "action",
          action: "commit_push",
          environmentId,
          cwd: "/repo",
          phase: "push",
          remoteMessageLength: 0,
        }),
      ),
    ),
  },
])(
  "drops the draft of a failed commit when the quick button $outcome",
  async ({ button, status, result }) => {
    checkout.status = status;
    commit.run.mockResolvedValueOnce(hookFailure).mockResolvedValueOnce(result);
    await using _screen = await render(gitActions(`/${button}`));
    await commitWithoutLaterFile();
    await page.getByRole("button", { name: button, exact: true }).click();

    await openCommitDialog();
    await expect.element(commitMessage).toHaveValue("");
    await expect.element(laterFile).not.toMatchTextContent("Excluded");
  },
);
