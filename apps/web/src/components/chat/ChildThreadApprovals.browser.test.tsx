import {
  APPROVAL_TEXT_LIMIT,
  type ChildThreadApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import "~/index.css";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { inUkrainian } from "../../../test/language";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn() }));

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

const PARENT = ThreadId.make("parent");
const SUBAGENT = {
  parentThreadId: PARENT,
  relationshipToParent: "subagent",
  rootThreadId: PARENT,
} as const;
const SIDE_CHAT = { ...SUBAGENT, relationshipToParent: "fork", sideChat: true } as const;

function setup(child: Pick<ChildThreadApproval, "title" | "lineage">) {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  const approvals: ChildThreadApproval[] = [
    {
      thread,
      ...child,
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ];
  return { thread, approvals };
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const { approvals } = setup({ title: "Compile task", lineage: SUBAGENT });
  await using screen = await render(<ChildThreadApprovals approvals={approvals} />);
  const error = screen.getByRole("alert").filter({ hasText: "Child environment offline" });
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(error).toBeVisible();
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(error).not.toBeInTheDocument();
  // The card stays until the thread drops the request, and it is already answered.
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
});

it("reads out an approval that is there when the chat opens, and every change after it", async () => {
  const { thread, approvals } = setup({ title: "Compile task", lineage: SUBAGENT });
  const joined = approvals.map((entry) => ({
    ...entry,
    title: "Lint task",
    thread: { ...thread, threadId: ThreadId.make("second-child") },
  }));
  await using screen = await render(<ChildThreadApprovals approvals={approvals} />);
  const announcement = screen.getByRole("alert");
  await expect
    .poll(() => announcement.element().textContent)
    .toBe("Approval needed from Compile task");
  await screen.rerender(<ChildThreadApprovals approvals={[...approvals, ...joined]} />);
  await expect
    .poll(() => announcement.element().textContent)
    .toBe("Approval needed from Compile task · 1 of 2");
  await screen.getByRole("button", { name: "Next approval" }).click();
  await expect
    .poll(() => announcement.element().textContent)
    .toBe("Approval needed from Lint task · 2 of 2");
});

it("names a side chat that works for a parent in the UI language", async () => {
  using _ukrainian = inUkrainian({
    "Side chat": "Бічний чат",
    "Approval from {title}": "Дозвіл від {title}",
  });
  const { approvals } = setup({ title: "Side chat", lineage: SIDE_CHAT });
  await using screen = await render(<ChildThreadApprovals approvals={approvals} />);
  await expect.element(screen.getByRole("region", { name: "Дозвіл від Бічний чат" })).toBeVisible();
});

it("keeps each command, hook and decision together while paging across environments", async () => {
  const { thread } = setup({ title: "Build", lineage: SUBAGENT });
  const entries = [1, 2, 3].map((number): ChildThreadApproval => ({
    thread: { ...thread, environmentId: EnvironmentId.make("env-" + number) },
    title: "Build " + number,
    lineage: SUBAGENT,
    approval: {
      requestId: RuntimeRequestId.make("shared-id"),
      requestKind: "command",
      responseCapability: "live",
      createdAt: "2026-11-01T00:00:00.000Z",
      detail: "echo \u202e" + "x".repeat(APPROVAL_TEXT_LIMIT.length) + " tail",
      ...(number === 2
        ? {
            pushHooks: {
              branch: "feature/approval",
              files: [".husky/pre-push"],
              commands: [{ name: "checks", command: "pnpm run checks" }],
            },
          }
        : {}),
    },
  }));
  await using screen = await render(<ChildThreadApprovals approvals={entries} />);
  const error = screen.getByRole("alert").filter({ hasText: "Child environment offline" });
  expect(screen.getByRole("button", { name: "Approve", exact: true }).elements()).toHaveLength(1);
  expect(screen.container.textContent).toContain("1 of 3");
  expect(screen.container.querySelector('[data-approval-detail="end"]')?.textContent).toContain(
    "tail",
  );
  expect(screen.container.textContent).not.toContain("\u202e");
  await screen.getByRole("button", { name: "Next approval" }).click();
  await expect.element(screen.getByText("pnpm run checks")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Next approval" })).toHaveFocus();
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  expect(state.respond).toHaveBeenCalledWith(expect.objectContaining({ environmentId: "env-2" }));
  await expect.element(error).toBeVisible();
  await screen.getByRole("button", { name: "Previous approval" }).click();
  await expect.element(error).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Next approval" }).click();
  await expect.element(error).toBeVisible();
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(error).not.toBeInTheDocument();
  await screen.rerender(<ChildThreadApprovals approvals={entries.filter((_, i) => i !== 1)} />);
  expect(screen.container.textContent).toContain("Build 3");
  expect(screen.container.textContent).toContain("2 of 2");
  await screen.rerender(<ChildThreadApprovals approvals={entries.slice(0, 1)} />);
  expect(screen.container.textContent).toContain("Build 1");
});
