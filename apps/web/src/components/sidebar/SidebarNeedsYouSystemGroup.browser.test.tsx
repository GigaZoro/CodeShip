import type {
  DetectedManualStepEntry,
  ManualStepsView,
} from "@t3tools/client-runtime/state/manualSteps";
import {
  selectOperatorBlockers,
  type OperatorUsageHold,
} from "@t3tools/client-runtime/state/operator-blockers";
import type {
  DetectedManualStep,
  EnvironmentId,
  ManualStep,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { render } from "../../../test/render";
import { SidebarNeedsYouPanel } from "./SidebarNeedsYouPanel";
import { SidebarNeedsYouSystemGroup } from "./SidebarNeedsYouSystemGroup";
import { useSignInWalk } from "./useSignInWalk";

const environmentId = "environment-mac" as EnvironmentId;

const state = vi.hoisted(() => ({
  retried: [] as string[],
  refreshed: 0,
  /** The sign-ins the server lists as done once it is asked again. */
  signedIn: [] as string[],
  /** What the server does once an action succeeds: the blocker leaves its list. */
  lift: (_ids: ReadonlyArray<string>) => {},
  /** A blocker the server starts listing later. */
  add: (_entry: DetectedManualStepEntry) => {},
}));

// The server answers each retry by lifting the hold, as it does for a real account.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (input: { input: { instanceId: string } }) => {
    state.retried.push(input.input.instanceId);
    state.lift([input.input.instanceId]);
    return { _tag: "Success", value: {} };
  },
}));

vi.mock("../../state/server", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      retryUsageLimit: {
        ...actual.serverEnvironment.retryUsageLimit,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});

// The walk itself is real. Its MCP step reads the server's answer, which here says it worked.
vi.mock("../../state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({ data: { phase: "succeeded" }, error: null }),
}));

vi.mock("../mcp/McpSignInFlow", () => ({ McpSignInFlow: () => null }));

// Asking the list again is how the server's new answer reaches the sidebar.
vi.mock("../../state/manualSteps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/manualSteps")>()),
  useManualSteps: () => ({
    state: null,
    refresh: () => {
      state.refreshed += 1;
      state.lift(state.signedIn);
    },
  }),
}));

const detected = (
  kind: DetectedManualStep["kind"],
  instanceId: string,
  serverName?: string,
): DetectedManualStepEntry =>
  ({
    environmentId,
    step: {
      id: `${kind}:${instanceId}`,
      kind,
      machine: "Mac",
      instanceId,
      driver: "claudeAgent",
      accountName: instanceId,
      ...(serverName ? { serverName } : {}),
    },
  }) as DetectedManualStepEntry;

const hold = (instanceId: string, apiCredit = false): OperatorUsageHold => ({
  environmentId,
  machine: "Mac",
  instanceId: instanceId as ProviderInstanceId,
  accountName: instanceId,
  hold: { instanceId: instanceId as ProviderInstanceId, ...(apiCredit ? { apiCredit } : {}) },
});

const view = (
  detectedEntries: ReadonlyArray<DetectedManualStepEntry>,
  steps: ReadonlyArray<ManualStep>,
): ManualStepsView => ({
  status: "listed",
  groups: [{ machine: "Mac", steps, detected: detectedEntries }],
  classes: [],
  count: detectedEntries.length + steps.length,
  reviewEnvironmentId: null,
  chatHosts: [],
});

/** Holds what the server would list, and drops a blocker once its action lifts it. */
function Harness(props: {
  readonly detected?: ReadonlyArray<DetectedManualStepEntry>;
  readonly holds?: ReadonlyArray<OperatorUsageHold>;
}) {
  const [holds, setHolds] = useState(props.holds ?? []);
  const [signIns, setSignIns] = useState(props.detected ?? []);
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: view(signIns, []),
    usageHolds: holds,
    canRetryHold: () => true,
  });
  useEffect(() => {
    state.retried.length = 0;
    state.refreshed = 0;
    state.signedIn = [];
    state.lift = (ids) => {
      setHolds((current) => current.filter((entry) => !ids.includes(entry.instanceId)));
      setSignIns((current) => current.filter((entry) => !ids.includes(entry.step.id)));
    };
    state.add = (entry) => setSignIns((current) => [...current, entry]);
  }, []);
  // The sidebar owns the walk, so it outlives the group when the last blocker leaves.
  const walk = useSignInWalk();
  return (
    <>
      <SidebarNeedsYouSystemGroup selection={selection} onSignIn={walk.start} />
      {walk.dialog}
    </>
  );
}

it("Retry lifts a held account in place and keeps focus in the group", async () => {
  await using screen = await render(<Harness holds={[hold("codex"), hold("claude")]} />, {
    router: "/",
  });
  const group = screen.getByRole("group", { name: "System items" });
  await expect
    .element(group.getByRole("button", { name: /^System items/ }))
    .toHaveAttribute("aria-expanded", "true");
  const retry = screen.getByRole("button", { name: "Try again: claude (Mac)" });
  await expect.element(retry).toBeVisible();
  expect(await axeViolations(screen.container)).toEqual([]);
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(state.retried).toEqual(["claude"]);
  await expect
    .element(screen.getByRole("button", { name: "Try again: claude (Mac)" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Try again: codex (Mac)" }))
    .toHaveFocus();
});

it("a sign-in that worked leaves its row at once, without waiting for the next poll", async () => {
  await using screen = await render(
    <Harness
      detected={[
        detected("mcp-needs-auth", "codex", "linear"),
        detected("mcp-needs-auth", "claude", "notion"),
      ]}
    />,
    { router: "/" },
  );
  state.signedIn = ["mcp-needs-auth:codex"];
  const rows = screen.getByRole("list", { name: "Blocked by the system" });
  await rows.getByRole("button", { name: /^Sign in to linear/ }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  // The walk is modal, so the rows behind it are read from the page, not through roles.
  const signInButtons = () =>
    [...document.querySelectorAll("[data-system-row] button")].map((button) =>
      button.getAttribute("aria-label"),
    );
  await expect.poll(signInButtons).toHaveLength(1);
  expect(signInButtons()[0]).toMatch(/^Sign in to notion/);
  expect(state.refreshed).toBeGreaterThan(0);
});

it("a one-step walk outlives its last blocker through Finish and Done, and a later blocker does not reopen it", async () => {
  await using screen = await render(
    <Harness detected={[detected("mcp-needs-auth", "codex", "linear")]} />,
    { router: "/" },
  );
  state.signedIn = ["mcp-needs-auth:codex"];
  await screen.getByRole("button", { name: /^Sign in to linear/ }).click();
  // The refresh took the only blocker, and the group with it; the walk goes on.
  await expect.poll(() => document.querySelectorAll("[data-system-row]").length).toBe(0);
  await expect.element(page.getByRole("button", { name: "Finish" })).toBeVisible();
  await page.getByRole("button", { name: "Finish" }).click();
  await expect.element(page.getByText("Sign-ins finished")).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  state.add(detected("mcp-needs-auth", "claude", "notion"));
  await expect.element(screen.getByRole("button", { name: /^Sign in to notion/ })).toBeVisible();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("two sign-ins offer one batch action named for its target", async () => {
  await using screen = await render(
    <Harness
      detected={[
        detected("mcp-needs-auth", "a", "linear"),
        detected("mcp-needs-auth", "b", "notion"),
      ]}
    />,
    { router: "/" },
  );
  await screen.getByRole("button", { name: "Sign in to all 2 MCP server sign-ins" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByText(/1 of 2/)).toBeVisible();
});

it("an API-credit hold says a check can bill before the click and never joins Retry all", async () => {
  await using screen = await render(
    <Harness holds={[hold("a", true), hold("b", true), hold("c"), hold("d")]} />,
    { router: "/" },
  );
  const credit = screen.getByRole("button", { name: "Check API credit: a (Mac)" });
  await expect.element(credit).toHaveAccessibleDescription(/billable/);
  await screen.getByRole("button", { name: "Retry all 2 held accounts" }).click();
  await expect.poll(() => state.retried.toSorted()).toEqual(["c", "d"]);
});

it("collapses to three rows, and and-more lists the rest in place with their actions", async () => {
  await using screen = await render(
    <Harness holds={["a", "b", "c", "d"].map((id) => hold(id))} />,
    { router: "/" },
  );
  const rows = screen.getByRole("list", { name: "Blocked by the system" });
  expect(rows.getByRole("listitem").elements()).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Try again: d (Mac)" }).elements()).toHaveLength(0);
  const more = screen.getByRole("button", { name: /^(and 1 more|Show fewer)$/ });
  await expect.element(more).toHaveTextContent("and 1 more");
  await expect.element(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await expect.element(more).toHaveAttribute("aria-expanded", "true");
  await expect.element(more).toHaveTextContent("Show fewer");
  await screen.getByRole("button", { name: "Try again: d (Mac)" }).click();
  expect(state.retried).toEqual(["d"]);
  const toggle = screen.getByRole("button", { name: /^System items/ });
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("a is on hold")).not.toBeVisible();
});

it("sits below the approval rows in the Needs you box", async () => {
  const selection = selectOperatorBlockers({
    threads: ["approval"],
    manualSteps: view([detected("login-expired", "claude")], []),
    usageHolds: [],
    canRetryHold: () => true,
  });
  await using screen = await render(
    <SidebarNeedsYouPanel
      rows={[
        <li key="approval" role="none">
          <div role="treeitem" aria-selected="false" data-sidebar-row="approval">
            Approve the command
          </div>
        </li>,
      ]}
      laterRows={[]}
      system={<SidebarNeedsYouSystemGroup selection={selection} onSignIn={() => {}} />}
      systemCount={selection.blockers.length}
      finishedRows={[]}
      onSettleAllFinished={() => {}}
      whileAway={null}
      onCaughtUp={() => {}}
    />,
    { router: "/" },
  );
  const approval = screen.getByText("Approve the command").element();
  const system = screen.getByRole("group", { name: "System items" }).element();
  expect(approval.compareDocumentPosition(system) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("gives way to the threads waiting on an answer when the box runs out of height", async () => {
  const holds = Array.from({ length: 27 }, (_, index) => hold(`account-${index}`));
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: null,
    usageHolds: holds,
    canRetryHold: () => true,
  });
  const threads = ["First", "Second", "Third", "Fourth"];
  // The chat's details column caps the box at 40% of the chat's height; this is a short window.
  await using screen = await render(
    <div style={{ display: "flex", flexDirection: "column", maxHeight: 330, width: 320 }}>
      <SidebarNeedsYouPanel
        rows={threads.map((name) => (
          <li key={name} role="none">
            <div role="treeitem" aria-selected="false" style={{ height: 36 }}>
              {name} thread
            </div>
          </li>
        ))}
        laterRows={[]}
        system={<SidebarNeedsYouSystemGroup selection={selection} onSignIn={() => {}} />}
        systemCount={selection.blockers.length}
        finishedRows={[]}
        onSettleAllFinished={() => {}}
        whileAway={null}
        onCaughtUp={() => {}}
      />
    </div>,
    { router: "/" },
  );
  const tree = screen
    .getByRole("tree", { name: "Threads needing you" })
    .element()
    .getBoundingClientRect();
  const shown = threads.filter((name) => {
    const row = screen.getByText(`${name} thread`).element().getBoundingClientRect();
    return row.top >= tree.top - 0.5 && row.bottom <= tree.bottom + 0.5;
  });
  // At least two whole rows stay readable, the first of them on top.
  expect(shown.slice(0, 2)).toEqual(["First", "Second"]);
  // The group keeps its heading and its batch action in view, and nothing spills out of the box.
  const box = screen.container.querySelector("section")!.getBoundingClientRect();
  const toggle = screen.getByRole("button", { name: /^System items/ });
  const items = document.getElementById(toggle.element().getAttribute("aria-controls")!)!;
  const retryAll = screen
    .getByRole("button", { name: "Retry all 27 held accounts" })
    .element()
    .getBoundingClientRect();
  expect(retryAll.bottom).toBeLessThanOrEqual(items.getBoundingClientRect().bottom);
  expect(toggle.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(tree.bottom);
  expect(box.height).toBeLessThanOrEqual(330);
  // Collapsed, the group still shows its heading in full.
  await toggle.click();
  const group = screen
    .getByRole("group", { name: "System items" })
    .element()
    .getBoundingClientRect();
  expect(toggle.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(group.bottom);
});
