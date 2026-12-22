import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { activateLanguage } from "@t3tools/shared/i18n";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn(), approvalsAtom: null as unknown }));

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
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
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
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
  ]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup({ title: "Compile task", lineage: SUBAGENT });
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  // The card stays until the thread drops the request, and it is already answered.
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
});

it("names a side chat that works for a parent in the UI language", async () => {
  activateLanguage({
    language: "uk",
    formattingLocale: "uk-UA",
    catalog: { "Side chat": "Бічний чат", "Approval from {title}": "Дозвіл від {title}" },
  });
  using _english = {
    [Symbol.dispose]: () =>
      activateLanguage({ language: "en", formattingLocale: undefined, catalog: {} }),
  };
  const thread = setup({ title: "Side chat", lineage: SIDE_CHAT });
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
  await expect.element(screen.getByRole("region", { name: "Дозвіл від Бічний чат" })).toBeVisible();
});
