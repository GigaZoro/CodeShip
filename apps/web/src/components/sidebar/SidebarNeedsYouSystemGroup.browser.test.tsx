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

const fakeRows = (names: ReadonlyArray<string>, height: number) =>
  names.map((name) => (
    <li key={name} role="none">
      <div role="treeitem" aria-selected="false" style={{ height }}>
        {name}
      </div>
    </li>
  ));

/** The box in the chat's details column, which caps it at 40% of the chat's height. */
async function renderShortBox(props: {
  readonly height: number;
  readonly answers?: ReadonlyArray<string>;
  readonly finished?: ReadonlyArray<string>;
  readonly holds: number;
  /** The first held account checks API credit, so its row carries the long cost note. */
  readonly apiCreditFirst?: boolean;
}) {
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: null,
    usageHolds: Array.from({ length: props.holds }, (_, index) =>
      hold(`account-${index}`, index === 0 && props.apiCreditFirst === true),
    ),
    canRetryHold: () => true,
  });
  const screen = await render(
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        maxHeight: props.height,
        width: "var(--thread-details-panel-width)",
      }}
    >
      <SidebarNeedsYouPanel
        // An approval row: title line, request line and its buttons.
        rows={fakeRows(props.answers ?? [], 56)}
        laterRows={[]}
        system={<SidebarNeedsYouSystemGroup selection={selection} onSignIn={() => {}} />}
        systemCount={selection.blockers.length}
        finishedRows={fakeRows(props.finished ?? [], 29)}
        onSettleAllFinished={() => {}}
        whileAway={null}
        onCaughtUp={() => {}}
      />
    </div>,
    { router: "/" },
  );
  // The panel's real width; without index.css the variable falls back to the page's width.
  expect(screen.container.querySelector("section")!.getBoundingClientRect().width).toBe(280);
  return screen;
}

const rect = (element: Element) => element.getBoundingClientRect();
const whollyInside = (element: Element, container: Element) =>
  rect(element).top >= rect(container).top - 0.5 &&
  rect(element).bottom <= rect(container).bottom + 0.5;
const box = () => document.querySelector("section")!;
const systemRows = () => [...document.querySelectorAll("[data-system-row]")];
const systemList = () => document.querySelector('[aria-label="Blocked by the system"]')!;
/** The list scrolls its rows; it never squeezes one shorter than its text. */
const expectWholeSystemRows = () => {
  for (const row of systemRows()) expect(row.clientHeight).toBeGreaterThanOrEqual(row.scrollHeight);
};

it("keeps the threads waiting on an answer readable above many System items", async () => {
  await using screen = await renderShortBox({
    height: 330,
    answers: ["First", "Second", "Third", "Fourth"],
    holds: 27,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(whollyInside(screen.getByText("First").element(), tree)).toBe(true);
  // The next one starts in view, so the list reads as one to scroll.
  expect(rect(screen.getByText("Second").element()).top).toBeLessThan(rect(tree).bottom);
  // System items keeps its heading, batch action and one whole row, and nothing spills out.
  const toggle = screen.getByRole("button", { name: /^System items/ }).element();
  expect(rect(toggle).top).toBeGreaterThanOrEqual(rect(tree).bottom);
  expect(
    whollyInside(
      screen.getByRole("button", { name: "Retry all 27 held accounts" }).element(),
      box(),
    ),
  ).toBe(true);
  expect(whollyInside(systemRows()[0]!, systemList())).toBe(true);
  expectWholeSystemRows();
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
  // Collapsed, the group still shows its heading in full.
  await screen.getByRole("button", { name: /^System items/ }).click();
  expect(whollyInside(toggle, box())).toBe(true);
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
});

it("threads waiting on an answer keep their full height while System items can still give way", async () => {
  await using screen = await renderShortBox({
    height: 340,
    answers: ["First", "Second"],
    holds: 3,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(tree.scrollHeight).toBeLessThanOrEqual(tree.clientHeight);
  expect(rect(systemList()).height).toBeGreaterThan(44);
});

it("in a very short box keeps a thread's title and one whole system row, scrolling the rest", async () => {
  await using screen = await renderShortBox({
    height: 250,
    answers: ["First", "Second"],
    holds: 3,
    apiCreditFirst: true,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  // The first approval's title line (its top 32px) stays in view.
  expect(rect(tree).height).toBeGreaterThanOrEqual(32);
  expect(rect(screen.getByText("First").element()).top).toBeGreaterThanOrEqual(
    rect(tree).top - 0.5,
  );
  // A row with the API-credit cost note runs taller than the list's floor, but its icon and
  // Retry sit in the part that shows.
  const [first] = systemRows();
  expect(whollyInside(first!.querySelector("svg")!, systemList())).toBe(true);
  expect(whollyInside(first!.querySelector("button")!, systemList())).toBe(true);
  expectWholeSystemRows();
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
});

it("without threads waiting on an answer, finished threads give way to System items", async () => {
  await using screen = await renderShortBox({
    height: 330,
    finished: Array.from({ length: 30 }, (_, index) => `Finished ${index}`),
    holds: 3,
  });
  await expect.element(screen.getByText("Finished 0")).toBeInTheDocument();
  expect(systemRows()).toHaveLength(3);
  for (const row of systemRows()) expect(whollyInside(row, systemList())).toBe(true);
  expectWholeSystemRows();
  expect(box().scrollHeight).toBeLessThanOrEqual(box().clientHeight + 0.5);
});
