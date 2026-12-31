import type {
  DetectedManualStepEntry,
  ManualStepClass,
  ManualStepsView,
  MemoryStarvationEntry,
} from "@t3tools/client-runtime/state/manualSteps";
import {
  selectOperatorBlockers,
  type OperatorUsageHold,
} from "@t3tools/client-runtime/state/operator-blockers";
import type { WhileAwaySummary } from "@t3tools/client-runtime/state/needs-you-triage";
import type {
  DetectedManualStep,
  EnvironmentId,
  ManualStep,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { axeViolations } from "../../../test/axe";
import { afterObserverSteps } from "../../../test/observerSteps";
import { render } from "../../../test/render";
import { SidebarNeedsYouPanel } from "./SidebarNeedsYouPanel";
import { AutomationRepairRows, SidebarNeedsYouSystemGroup } from "./SidebarNeedsYouSystemGroup";
import { useSignInWalk } from "./useSignInWalk";

const environmentId = "environment-mac" as EnvironmentId;

const state = vi.hoisted(() => ({
  retried: [] as string[],
  /** Holds a retry until it settles, then answers that the account is still limited. */
  stillLimited: null as Promise<void> | null,
  refreshed: 0,
  /** The sign-ins the server lists as done once it is asked again. */
  signedIn: [] as string[],
  /** What the server does once an action succeeds: the blocker leaves its list. */
  lift: (_ids: ReadonlyArray<string>) => {},
  /** A blocker the server starts listing later. */
  add: (_entry: DetectedManualStepEntry) => {},
  /** Titles of the chats this client knows, by thread id. */
  chats: new Map<string, string>(),
}));

// The server answers each retry by lifting the hold, as it does for a real account.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (input: { input: { instanceId: string } }) => {
    state.retried.push(input.input.instanceId);
    if (state.stillLimited) {
      await state.stillLimited;
      return { _tag: "Success", value: { limitedUntil: null } };
    }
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
      checkApiCredit: {
        ...actual.serverEnvironment.checkApiCredit,
        permissionAtom: (id: EnvironmentId) => Atom.make(id === environmentId),
      },
    },
  };
});

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadTitle: (ref: { threadId: string } | null) =>
    ref === null ? null : (state.chats.get(ref.threadId) ?? null),
}));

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

const starvation = (machine: string): MemoryStarvationEntry => ({
  environmentId: `environment-${machine}` as EnvironmentId,
  machine,
  since: "2026-12-07T13:00:00.000Z",
  latestAt: "2026-12-07T14:05:00.000Z",
  shortage: { kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" },
  holder: { name: "fseventsd", pid: 282, bytes: 9907 * 1024 ** 2 },
});

const manualStep = (title: string): ManualStep => ({
  threadId: title,
  title,
  step: title,
  kind: "hands-on",
  machine: "Mac",
  updatedAt: "2026-12-20T09:00:00.000Z",
  url: "https://thread.page",
});

const view = (
  detectedEntries: ReadonlyArray<DetectedManualStepEntry>,
  steps: ReadonlyArray<ManualStep>,
  classes: ReadonlyArray<ManualStepClass> = [],
): ManualStepsView => ({
  status: "listed",
  groups: [{ machine: "Mac", steps, detected: detectedEntries }],
  classes,
  count: detectedEntries.length + steps.length + classes.length,
  reviewEnvironmentId: null,
  chatHosts: [],
  readFailures: [],
  coverage: { read: 0, total: 0, oldestReadAt: null },
});

/** Holds what the server would list, and drops a blocker once its action lifts it. */
function Harness(props: {
  readonly detected?: ReadonlyArray<DetectedManualStepEntry>;
  readonly holds?: ReadonlyArray<OperatorUsageHold>;
  readonly starvations?: ReadonlyArray<MemoryStarvationEntry>;
  readonly classes?: ReadonlyArray<ManualStepClass>;
  /** Shows the group inside a Needs you box as short as a small window makes it. */
  readonly box?: {
    readonly waiting: readonly string[];
    readonly finished?: readonly string[];
    readonly maxHeight?: number;
    readonly whileAway?: WhileAwaySummary;
  };
}) {
  const [holds, setHolds] = useState(props.holds ?? []);
  const [signIns, setSignIns] = useState(props.detected ?? []);
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: view(signIns, [], props.classes),
    memoryStarvations: props.starvations ?? [],
    usageHolds: holds,
    canRetryHold: () => true,
  });
  useEffect(() => {
    state.retried.length = 0;
    state.stillLimited = null;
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
      {props.box ? (
        <div
          className="flex flex-col"
          style={{ width: 280, maxHeight: props.box.maxHeight ?? 240 }}
        >
          <SidebarNeedsYouPanel
            rows={props.box.waiting.map(threadRow)}
            laterRows={[]}
            blockers={selection}
            onSignIn={walk.start}
            repairs={[]}
            onOpenRepair={() => {}}
            finishedRows={(props.box.finished ?? []).map(threadRow)}
            onSettleAllFinished={() => {}}
            whileAway={props.box.whileAway ?? null}
            onCaughtUp={() => {}}
          />
        </div>
      ) : (
        <SidebarNeedsYouSystemGroup selection={selection} onSignIn={walk.start} />
      )}
      {walk.dialog}
    </>
  );
}

const threadRow = (title: string): ReactNode => (
  <li key={title} role="none">
    <div role="treeitem" tabIndex={-1} aria-selected="false" data-sidebar-row={title}>
      {title}
    </div>
  </li>
);

const numbered = (label: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${label} ${index + 1}`);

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

it("keeps plan retries when a machine does not permit API credit checks", async () => {
  const holds = [hold("a", true), hold("b")].map((entry) => ({
    ...entry,
    environmentId: "plan-only" as EnvironmentId,
  }));
  await using screen = await render(<Harness holds={holds} />, { router: "/" });
  await expect.element(screen.getByRole("button", { name: "Try again: b (Mac)" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Check API credit: a (Mac)" }).query()).toBeNull();
});

it("an API-credit hold says a check can bill before the click and never joins Retry all", async () => {
  await using screen = await render(
    <Harness holds={[hold("a", true), hold("b", true), hold("c"), hold("d")]} />,
    { router: "/" },
  );
  const credit = screen.getByRole("button", { name: "Check API credit: a (Mac)" });
  await expect.element(credit).toHaveAccessibleDescription(/billed/);
  await screen.getByRole("button", { name: "Retry all 2 held accounts" }).click();
  await expect.poll(() => state.retried.toSorted()).toEqual(["c", "d"]);
});

it("a machine whose memory refuses every scheduled run names its largest process and links to the tasks", async () => {
  await using screen = await render(
    <Harness holds={[hold("codex")]} starvations={[starvation("Mac")]} />,
    { router: "/" },
  );
  const rows = systemRows();
  expect(rows.map((row) => row.getAttribute("data-ui-usage"))).toEqual([
    "system-blocker:memory-starved",
    "system-blocker:usage-hold",
  ]);
  const row = screen.getByRole("listitem").filter({ hasText: "Scheduled runs skipped for memory" });
  await expect.element(row.getByText(/\. Largest process: fseventsd, 9\.7 GiB\.$/)).toBeVisible();
  await expect
    .element(row.getByRole("link", { name: "Open scheduled tasks on Mac" }))
    .toHaveAttribute("href", "/scheduled-tasks");
  expect(await axeViolations(screen.container)).toEqual([]);
});

it("collapses to three rows, and and-more lists the rest in place with their actions", async () => {
  await using screen = await render(
    <Harness holds={["a", "b", "c", "d"].map((id) => hold(id))} />,
    { router: "/" },
  );
  expect(systemRows()).toHaveLength(3);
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
  await expect.element(screen.getByText("a Mac", { exact: true })).not.toBeVisible();
});

const chatStep = (threadId: string, overrides: Partial<ManualStep> = {}): ManualStep => ({
  ...manualStep(threadId),
  classKey: "sign-in",
  ...overrides,
});

/** Three steps of one cause; the oldest is the one a chat on the VPS waits for. */
const signInClass: ManualStepClass = {
  classKey: "sign-in",
  kind: "hands-on",
  machines: ["Luffy-VPS", "Mac"],
  steps: [
    chatStep("Sign in to Codex"),
    chatStep("Sign in to Cursor"),
    chatStep("Sign in to Claude", {
      machine: "Luffy-VPS",
      updatedAt: "2026-12-19T09:00:00.000Z",
      chat: { environmentId, threadId: "chat-1" as ThreadId },
    }),
  ],
};

const holdsOnFourMachines = ["Desktop", "Laptop", "Mac", "VPS"].map((machine) => ({
  ...hold("claude"),
  environmentId: `environment-${machine}` as EnvironmentId,
  machine,
}));

// regression: AB#23551 the box showed three of four held accounts, and "Sign in, 3 steps" behind them.
it("beside four held accounts names a step's machine and its waiting chat", async () => {
  state.chats = new Map([["chat-1", "Fix the nightly run"]]);
  await using screen = await render(
    <Harness holds={holdsOnFourMachines} classes={[signInClass]} />,
    { router: "/" },
  );
  expect(systemRows().map((row) => row.getAttribute("data-ui-usage"))).toEqual([
    "system-blocker:usage-hold",
    "system-blocker:usage-hold",
    "system-blocker:manual-step",
  ]);
  const row = screen.getByRole("listitem").filter({ hasText: "3 steps" });
  await expect.element(row.getByText("Luffy-VPS, Mac")).toBeVisible();
  await expect.element(row.getByText("3 steps · Sign in to Claude")).toBeVisible();
  await expect
    .element(row.getByRole("link", { name: "Open manual step: Sign in to Claude" }))
    .toHaveAttribute("href", "/manual-steps?step=Sign+in+to+Claude");
  await expect
    .element(row.getByRole("link", { name: "Open chat: Fix the nightly run" }))
    .toHaveAttribute("href", "/environment-mac/chat-1");
  expect(await axeViolations(screen.container)).toEqual([]);
  const inView = systemRows().map((element) => element.textContent);
  await screen.getByRole("button", { name: "and 2 more" }).click();
  expect(systemRows()).toHaveLength(5);
  // The rest joins below, so no row moves away from the pointer.
  expect(
    systemRows()
      .slice(0, 3)
      .map((element) => element.textContent),
  ).toEqual(inView);
});

// regression: AB#23551 one expired login among five machines did not say where to sign in.
it.each([
  { kind: "login-expired" as const, action: /^Sign in to .* again \(Luffy-VPS\)$/ },
  { kind: "mcp-needs-auth" as const, action: /^Sign in to linear for .* \(Luffy-VPS\)$/ },
])("a lone $kind row and its button name the machine", async ({ kind, action }) => {
  const entry = detected(kind, "claude", "linear");
  await using screen = await render(
    <Harness detected={[{ ...entry, step: { ...entry.step, machine: "Luffy-VPS" } }]} />,
    { router: "/" },
  );
  await expect.element(screen.getByText(/^Luffy-VPS: /)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: action })).toBeVisible();
});

it("offers no chat link while this client does not know the chat", async () => {
  state.chats = new Map();
  await using screen = await render(<Harness classes={[signInClass]} />, { router: "/" });
  await expect.element(screen.getByText("3 steps · Sign in to Claude")).toBeVisible();
  expect(screen.getByRole("link", { name: /^Open chat/ }).query()).toBeNull();
});

it("a short box keeps its threads in view and its system rows apart", async () => {
  await using screen = await render(
    <Harness
      box={{ waiting: ["Approve the command"] }}
      holds={numbered("API credits for account", 8).map((id) => hold(id, true))}
    />,
    { router: "/" },
  );
  await expect.element(screen.getByText("Approve the command")).toBeInViewport({ ratio: 1 });
  await screen.getByRole("button", { name: "and 5 more" }).click();
  await expect.poll(() => document.querySelectorAll("[data-system-row]").length).toBe(8);
  for (const row of document.querySelectorAll("[data-system-row]")) {
    expect(row.scrollHeight).toBeLessThanOrEqual(row.clientHeight);
  }
  const last = screen.getByRole("button", { name: /^Check API credit: API credits for account 8/ });
  last.element().scrollIntoView({ block: "nearest" });
  await expect.element(last).toBeInViewport({ ratio: 1 });
  const box = document.querySelector("section")!.getBoundingClientRect();
  expect(last.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(box.bottom);
});

it("finished threads never push a blocker out of view, and J and K cross it", async () => {
  await using screen = await render(
    <Harness
      box={{ waiting: ["Approve the command"], finished: numbered("Finished", 12) }}
      detected={[detected("login-expired", "claude")]}
    />,
    { router: "/" },
  );
  const approval = screen.getByRole("treeitem", { name: "Approve the command" });
  const blocker = screen
    .getByRole("list", { name: "Blocked by the system" })
    .getByRole("button", { name: /^Sign in/ });
  await expect.element(approval).toBeInViewport({ ratio: 1 });
  await expect.element(blocker).toBeInViewport({ ratio: 1 });
  expect(
    approval.element().compareDocumentPosition(blocker.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  (approval.element() as HTMLElement).focus();
  await userEvent.keyboard("j");
  const finished = screen.getByRole("treeitem", { name: "Finished, not seen (12)" });
  await expect.element(finished).toHaveFocus();
  await expect.element(finished).toBeInViewport({ ratio: 1 });
  await userEvent.keyboard("k");
  await expect.element(approval).toHaveFocus();
});

it("resolving blockers by keyboard keeps focus in the group, then on a thread in view", async () => {
  await using screen = await render(
    <Harness box={{ waiting: numbered("Approval", 12) }} holds={[hold("codex"), hold("claude")]} />,
    { router: "/" },
  );
  // A thread the keyboard visited earlier must not take focus back from the group.
  (screen.getByRole("treeitem", { name: "Approval 5" }).element() as HTMLElement).focus();
  (
    screen.getByRole("button", { name: "Try again: claude (Mac)" }).element() as HTMLElement
  ).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("button", { name: "Try again: codex (Mac)" }))
    .toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const first = screen.getByRole("treeitem", { name: "Approval 1", exact: true });
  await expect.element(first).toHaveFocus();
  await expect.element(first).toBeInViewport({ ratio: 1 });
});

it("resolving the last blocker by keyboard moves focus to the while-away strip when nothing else is left", async () => {
  await using screen = await render(
    <Harness
      box={{ waiting: [], whileAway: { finished: 0, recovered: 1 } }}
      holds={[hold("codex")]}
    />,
    { router: "/" },
  );
  (screen.getByRole("button", { name: "Try again: codex (Mac)" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("button", { name: "Caught up" })).toHaveFocus();
});

it("a blocker that arrives after the user left the group does not take focus", async () => {
  await using screen = await render(
    <>
      <p>Chat text</p>
      <Harness box={{ waiting: ["Approve the command"] }} holds={[hold("codex")]} />
    </>,
    { router: "/" },
  );
  const retry = screen.getByRole("button", { name: "Try again: codex (Mac)" });
  const arrive = async (server: string) => {
    await screen.getByText("Chat text").click();
    expect(document.activeElement).toBe(document.body);
    // Runs the effect that moves focus before the check below, not some time after it.
    flushSync(() => state.add(detected("mcp-needs-auth", server, server)));
    await expect
      .element(screen.getByRole("button", { name: new RegExp(`^Sign in to ${server}`) }))
      .toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  };
  (retry.element() as HTMLElement).focus();
  await arrive("linear");
  state.lift(["mcp-needs-auth:linear"]);
  await expect.poll(() => document.querySelectorAll("[data-system-row]").length).toBe(1);
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("treeitem", { name: "Approve the command" })).toHaveFocus();
  await arrive("notion");
});

it("a blocker that arrives after a retry that did not help leaves focus where the user went", async () => {
  await using screen = await render(
    <>
      <p>Chat text</p>
      <Harness holds={[hold("codex")]} />
    </>,
    { router: "/" },
  );
  const answer = Promise.withResolvers<void>();
  state.stillLimited = answer.promise;
  const retry = screen.getByRole("button", { name: "Try again: codex (Mac)" });
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  // The browser drops focus from the busy button, and it does not come back.
  await expect.element(retry).toBeDisabled();
  await expect.poll(() => document.activeElement).toBe(document.body);
  answer.resolve();
  await expect.element(retry).toBeEnabled();
  await screen.getByText("Chat text").click();
  flushSync(() => state.add(detected("mcp-needs-auth", "linear", "linear")));
  await expect.element(screen.getByRole("button", { name: /^Sign in to linear/ })).toBeVisible();
  expect(document.activeElement).toBe(document.body);
});

it("Tab reaches the finished threads when no thread waits", async () => {
  await using screen = await render(
    <Harness
      // Every row in view: axe cannot judge the contrast of a row its list scrolled partly away.
      box={{ waiting: [], finished: numbered("Finished", 2), maxHeight: 480 }}
      holds={[hold("api", true), hold("codex")]}
    />,
    { router: "/" },
  );
  // The rule counts "Settle all", a button inside this heading, as the heading's own text.
  const isSettleAllHeading = (rule: string, node: string) =>
    rule === "label-content-name-mismatch" &&
    node.includes('data-sidebar-row="needs-you:finished"');
  const violations = (await axeViolations(screen.container)).flatMap(({ id, nodes }) =>
    nodes.filter((node) => !isSettleAllHeading(id, node)).map((node) => `${id}: ${node}`),
  );
  expect(violations).toEqual([]);
  (screen.getByRole("button", { name: "Try again: codex (Mac)" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Tab}");
  await expect
    .element(screen.getByRole("treeitem", { name: "Finished, not seen (2)" }))
    .toHaveFocus();
  await userEvent.keyboard("j");
  await expect.element(screen.getByRole("treeitem", { name: "Finished 1" })).toHaveFocus();
});

it.each(["light", "dark"] as const)(
  "? lists the box's keys in the %s theme and hides them again while the row keeps focus",
  async (theme) => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    using _theme = { [Symbol.dispose]: () => document.documentElement.classList.remove("dark") };
    await using screen = await render(
      <Harness box={{ waiting: numbered("Waiting", 2), maxHeight: 480 }} />,
      { router: "/" },
    );
    const row = screen.getByRole("treeitem", { name: "Waiting 1" });
    (row.element() as HTMLElement).focus();
    await userEvent.keyboard("?");
    const keyList = screen.getByRole("paragraph");
    await expect.element(keyList).toBeVisible();
    await expect.element(keyList).toMatchTextContent(/A approve/);
    await expect.element(row).toHaveFocus();
    const violations = (await axeViolations(screen.container)).flatMap(({ id, nodes }) =>
      nodes.map((node) => `${id}: ${node}`),
    );
    expect(violations).toEqual([]);
    await userEvent.keyboard("?");
    await expect.element(keyList).not.toBeInTheDocument();
    await expect.element(row).toHaveFocus();
  },
);

it("offers ? for keys to screen readers too while the keyboard is in the box", async () => {
  await using screen = await render(
    <Harness box={{ waiting: numbered("Waiting", 2), maxHeight: 480 }} />,
    { router: "/" },
  );
  (screen.getByRole("treeitem", { name: "Waiting 1" }).element() as HTMLElement).focus();
  await userEvent.keyboard("j");
  const cue = screen.getByText("? for keys");
  await expect.element(cue).toBeVisible();
  expect(cue.element().closest("[aria-hidden]")).toBeNull();
  expect(await axeViolations(screen.container)).toEqual([]);
});

it("closes the key list once focus moves out of the box", async () => {
  await using screen = await render(
    <>
      <Harness box={{ waiting: numbered("Waiting", 2), maxHeight: 480 }} />
      <button type="button">Chat input</button>
    </>,
    { router: "/" },
  );
  const row = screen.getByRole("treeitem", { name: "Waiting 1" });
  (row.element() as HTMLElement).focus();
  await userEvent.keyboard("?");
  const keyList = screen.getByRole("paragraph");
  await expect.element(keyList).toBeVisible();
  await screen.getByRole("button", { name: "Chat input" }).click();
  (row.element() as HTMLElement).focus();
  await expect.element(keyList).not.toBeInTheDocument();
});

it("closes the key list once the user clicks outside the box on nothing that takes focus", async () => {
  await using screen = await render(
    <>
      <Harness box={{ waiting: numbered("Waiting", 2), maxHeight: 480 }} />
      <div>Chat text</div>
    </>,
    { router: "/" },
  );
  const row = screen.getByRole("treeitem", { name: "Waiting 1" });
  (row.element() as HTMLElement).focus();
  await userEvent.keyboard("?");
  const keyList = screen.getByRole("paragraph");
  await expect.element(keyList).toBeVisible();
  await screen.getByText("Chat text").click();
  expect(document.activeElement).toBe(document.body);
  (row.element() as HTMLElement).focus();
  await expect.element(keyList).not.toBeInTheDocument();
});

const fakeRows = (names: ReadonlyArray<string>, height: number) =>
  names.map((name) => (
    <li key={name} role="none">
      <div role="treeitem" aria-selected="false" style={{ height }}>
        {name}
      </div>
    </li>
  ));

const repairGroups = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    key: `failure-${index}`,
    reason: "failed" as const,
    detail:
      "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider settings.",
    threads: [{ id: `repair-${index}` as ThreadId, title: `Repair ${index}`, environmentId }],
  }));

/**
 * The box in the chat's details column, which caps it at 40% of the chat's height, or in a tight
 * 240px host to exercise its layout floors.
 */
async function renderShortBox(props: {
  readonly height: number;
  readonly width?: number | undefined;
  readonly answers?: ReadonlyArray<string>;
  readonly answerHeight?: number;
  readonly finished?: ReadonlyArray<string>;
  readonly holds: number;
  /** Puts an account that checks API credit first, so its row carries the cost note. */
  readonly apiCreditAccount?: string;
  readonly steps?: ReadonlyArray<ManualStep>;
  readonly classes?: ReadonlyArray<ManualStepClass>;
  readonly whileAway?: WhileAwaySummary;
  /** Failures automation gave up on, each its own cause with one chat. */
  readonly repairs?: number;
  readonly signIns?: number;
}) {
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps:
      props.steps === undefined && props.classes === undefined && props.signIns === undefined
        ? null
        : view(
            numbered("account", props.signIns ?? 0).map((account) =>
              detected("login-expired", account),
            ),
            props.steps ?? [],
            props.classes,
          ),
    memoryStarvations: [],
    usageHolds: Array.from({ length: props.holds }, (_, index) =>
      index === 0 && props.apiCreditAccount !== undefined
        ? hold(props.apiCreditAccount, true)
        : hold(`account-${index}`),
    ),
    canRetryHold: () => true,
  });
  const screen = await render(
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        maxHeight: props.height,
        width: props.width ?? "var(--thread-details-panel-width)",
      }}
    >
      <SidebarNeedsYouPanel
        // An approval row: title line, request line and its buttons.
        rows={fakeRows(props.answers ?? [], props.answerHeight ?? 56)}
        laterRows={[]}
        blockers={selection}
        onSignIn={() => {}}
        repairs={repairGroups(props.repairs ?? 0)}
        onOpenRepair={() => {}}
        finishedRows={fakeRows(props.finished ?? [], 29)}
        onSettleAllFinished={() => {}}
        whileAway={props.whileAway ?? null}
        onCaughtUp={() => {}}
      />
    </div>,
    { router: "/" },
  );
  // The panel's real width; without index.css the variable falls back to the page's width.
  expect(screen.container.querySelector("section")!.getBoundingClientRect().width).toBe(
    props.width ?? 280,
  );
  return screen;
}

const rect = (element: Element) => element.getBoundingClientRect();
const whollyInside = (element: Element, container: Element) =>
  rect(element).top >= rect(container).top - 0.5 &&
  rect(element).bottom <= rect(container).bottom + 0.5;
const box = () => document.querySelector("section")!;
const systemRows = () => [...document.querySelectorAll("[data-system-row]")];
/** Below the threads that wait, the one scroller for System items, repairs and finished threads. */
const restScroller = () =>
  [...box().querySelectorAll("div")].find(
    (element) => getComputedStyle(element).overflowY === "auto",
  )!;
/** The scroller scrolls rows; it never squeezes one shorter than its text. */
const expectWholeSystemRows = () => {
  for (const row of systemRows()) expect(row.clientHeight).toBeGreaterThanOrEqual(row.scrollHeight);
};
const scrolls = (element: Element) =>
  ["auto", "scroll"].includes(getComputedStyle(element).overflowY) &&
  element.scrollHeight > element.clientHeight + 0.5;
/** Two scrollers side by side and never one in another, so no scrollbar stands inside another. */
const expectNoNestedScrolling = () => {
  const all = [box(), ...box().querySelectorAll("*")];
  const nested = all.filter(
    (inner) =>
      scrolls(inner) &&
      all.some((outer) => outer !== inner && outer.contains(inner) && scrolls(outer)),
  );
  expect(nested).toEqual([]);
  expect(scrolls(box())).toBe(false);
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
  // System items keeps its heading and its first action, here the batch one, in view.
  const toggle = screen.getByRole("button", { name: /^System items/ }).element();
  expect(rect(toggle).top).toBeGreaterThanOrEqual(rect(tree).bottom);
  expect(whollyInside(toggle, restScroller())).toBe(true);
  expect(
    whollyInside(
      screen.getByRole("button", { name: "Retry all 27 held accounts" }).element(),
      restScroller(),
    ),
  ).toBe(true);
  expectWholeSystemRows();
  expectNoNestedScrolling();
  // Collapsed, the group still shows its heading in full.
  await screen.getByRole("button", { name: /^System items/ }).click();
  expect(whollyInside(toggle, box())).toBe(true);
  expectNoNestedScrolling();
});

it("at laptop height shows a whole approval with every other group present", async () => {
  // 40% of an 850px window, and an approval row as the app draws it.
  await using screen = await renderShortBox({
    height: 317,
    answers: ["First", "Second"],
    answerHeight: 78,
    finished: Array.from({ length: 12 }, (_, index) => `Finished ${index}`),
    holds: 6,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(whollyInside(screen.getByText("First").element(), tree)).toBe(true);
  expect(whollyInside(systemRows()[0]!, restScroller())).toBe(true);
  expectNoNestedScrolling();
});

it("threads waiting on an answer keep their full height while System items can still give way", async () => {
  await using screen = await renderShortBox({
    height: 340,
    answers: ["First", "Second"],
    holds: 3,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(tree.scrollHeight).toBeLessThanOrEqual(tree.clientHeight);
  expect(scrolls(restScroller())).toBe(true);
  expectNoNestedScrolling();
});

// regression: AB#14028 at the narrowest sidebar the cost note wrapped below the scroller's floor.
it.each([
  { host: "the details column", width: undefined },
  { host: "the narrowest sidebar", width: 190 },
])(
  "in a very short box at $host keeps a thread's title and one whole system row, scrolling the rest",
  async ({ width }) => {
    await using screen = await renderShortBox({
      height: 250,
      width,
      answers: ["First", "Second"],
      // One account of each kind, so no batch action stands before the first row.
      holds: 2,
      apiCreditAccount: "A company account that pays for API credits",
    });
    const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
    // The first approval's title line (its top 32px) stays in view.
    expect(rect(tree).height).toBeGreaterThanOrEqual(32);
    expect(rect(screen.getByText("First").element()).top).toBeGreaterThanOrEqual(
      rect(tree).top - 0.5,
    );
    // The scroller's floor ends below the first row as drawn, so the row with the API-credit cost
    // note shows whole: its Check and the note that the click can bill.
    const [first] = systemRows();
    expect(whollyInside(first!, restScroller())).toBe(true);
    expectWholeSystemRows();
    expectNoNestedScrolling();
  },
);

it.each([
  { host: "the details column", width: undefined },
  { host: "the narrowest sidebar", width: 190 },
])("in a very short box at $host shows a whole row of steps with both links", async ({ width }) => {
  state.chats = new Map([["chat-1", "Fix the nightly run"]]);
  await using screen = await renderShortBox({
    height: 250,
    width,
    answers: ["First", "Second"],
    holds: 0,
    classes: [signInClass],
  });
  const [row] = systemRows();
  expect(whollyInside(row!, restScroller())).toBe(true);
  for (const link of screen.getByRole("link", { name: /^Open/ }).elements()) {
    expect(whollyInside(link, row!)).toBe(true);
  }
  expectWholeSystemRows();
  expectNoNestedScrolling();
});

// regression: AB#14028 a taller row that became the first kept the scroller at the old row's floor.
it("in a short box makes room for System items' new first row when it is taller", async () => {
  await using screen = await render(
    <Harness
      detected={[detected("login-expired", "first")]}
      starvations={[starvation("Mac"), starvation("Studio")]}
      // Sorted after the two machines, the hold moves up as the sign-in leaves. Its name wraps
      // to two lines, as the sign-in's does, so the list keeps its height.
      holds={[hold("held account with a name long enough to wrap"), hold("paid", true)]}
      box={{ waiting: numbered("Waiting", 2), maxHeight: 200 }}
    />,
    { router: "/" },
  );
  // Settled first, so no measurement put off from the first frames sees the change below.
  await afterObserverSteps(box());
  const list = screen.getByRole("list", { name: "Blocked by the system" }).element();
  const height = rect(list).height;
  expect(whollyInside(systemRows()[0]!, restScroller())).toBe(true);
  state.lift(["login-expired:first"]);
  await vi.waitFor(() =>
    expect(systemRows()[0]!.getAttribute("data-ui-usage")).toBe("system-blocker:memory-starved"),
  );
  // The list keeps its height, so nothing it holds reports a resize.
  expect(rect(list).height).toBe(height);
  await vi.waitFor(() => expect(whollyInside(systemRows()[0]!, restScroller())).toBe(true));
});

it.each([
  { answers: [], height: 330 },
  { answers: ["First"], height: 420 },
])("finished threads scroll below System items with answers $answers", async (short) => {
  await using screen = await renderShortBox({
    ...short,
    finished: Array.from({ length: 30 }, (_, index) => `Finished ${index}`),
    holds: 3,
  });
  await expect.element(screen.getByText("Finished 0")).toBeInTheDocument();
  expect(systemRows()).toHaveLength(3);
  for (const row of systemRows()) expect(whollyInside(row, restScroller())).toBe(true);
  expectWholeSystemRows();
  expectNoNestedScrolling();
});

it("an inline action in the box is never larger than the text of its row", async () => {
  await using screen = await renderShortBox({
    height: 600,
    holds: 0,
    steps: ["First", "Second", "Third", "Fourth"].map((title) =>
      manualStep(`Link the ${title} machine`),
    ),
    whileAway: { finished: 1, recovered: 2 },
    finished: ["Done"],
  });
  const rowText = Number.parseFloat(
    getComputedStyle(screen.getByText("Link the First machine").element()).fontSize,
  );
  const actions = [...box().querySelectorAll<HTMLElement>('[data-slot="inline-button"]')];
  expect(actions.map((action) => action.textContent)).toEqual(
    expect.arrayContaining(["Open", "and 1 more", "Caught up", "Settle all"]),
  );
  for (const action of actions) {
    expect(Number.parseFloat(getComputedStyle(action).fontSize)).toBeLessThanOrEqual(rowText);
  }
});

it("at laptop height fits the while-away strip, repairs and every group without scrolling the box", async () => {
  // 40% of an 850px window with what the box held when the user came back to it.
  await using screen = await renderShortBox({
    height: 317,
    answers: numbered("Waiting", 7),
    answerHeight: 29,
    steps: numbered("Link a machine", 10).map(manualStep),
    holds: 0,
    repairs: 10,
    finished: ["Done"],
    whileAway: { finished: 1, recovered: 0 },
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(whollyInside(screen.getByText("Waiting 1").element(), tree)).toBe(true);
  expect(whollyInside(systemRows()[0]!.querySelector("a")!, restScroller())).toBe(true);
  expectNoNestedScrolling();
});

it.each([
  { host: "a tight 240×211 host", width: 240 as const, height: 211 },
  { host: "the details column of a laptop window", width: undefined, height: 315 },
])("fits batch actions and every group at $host without nested scrolling", async (host) => {
  await using screen = await renderShortBox({
    ...host,
    answers: numbered("Waiting", 7),
    answerHeight: 29,
    steps: numbered("Link a machine", 4).map(manualStep),
    signIns: 2,
    holds: 3,
    repairs: 10,
    finished: ["Done"],
    whileAway: { finished: 1, recovered: 2 },
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(whollyInside(screen.getByText("Waiting 1").element(), tree)).toBe(true);
  // The first batch action is the group's first action; the rest scroll with the rows.
  const [firstBatch] = screen
    .getByRole("button", { name: /^(Sign in to all|Retry all)/ })
    .elements();
  expect(whollyInside(firstBatch!, restScroller())).toBe(true);
  expectWholeSystemRows();
  expectNoNestedScrolling();
});

it("opens the right chat from a single collapsed repair cause", async () => {
  const onOpen = vi.fn();
  const threads = ["first", "second"].map((title) => ({
    id: title as ThreadId,
    title,
    environmentId,
  }));
  await using screen = await render(
    <AutomationRepairRows
      groups={[{ key: "failure", reason: "failed", detail: "Timed out", threads }]}
      onOpen={onOpen}
    />,
  );
  const row = screen.getByText("Timed out · 2 chats");
  await expect.element(row).toBeVisible();
  expect(screen.container.querySelector("details")?.open).toBe(false);
  await row.click();
  await screen.getByRole("button", { name: "second" }).click();
  expect(onOpen).toHaveBeenCalledWith({ threadId: "second", environmentId });
  expect(await axeViolations(screen.container)).toEqual([]);
});

it("scrolls many repair causes below the threads that wait, never pushing them out", async () => {
  await using screen = await renderShortBox({
    height: 317,
    answers: ["First", "Second"],
    holds: 0,
    repairs: 30,
  });
  const tree = screen.getByRole("tree", { name: "Threads needing you" }).element();
  expect(tree.scrollHeight).toBeLessThanOrEqual(tree.clientHeight);
  const heading = screen.getByRole("button", { name: /^Automation could not fix these problems/ });
  expect(whollyInside(heading.element(), box())).toBe(true);
  expect(scrolls(restScroller())).toBe(true);
  expectNoNestedScrolling();
});

it("collapses its causes to the heading and shows them again", async () => {
  const threads = [{ id: "first" as ThreadId, title: "first", environmentId }];
  await using screen = await render(
    <AutomationRepairRows
      groups={[{ key: "failure", reason: "failed", detail: "Timed out", threads }]}
      onOpen={() => {}}
    />,
  );
  const toggle = screen.getByRole("button", { name: /^Automation could not fix these problems/ });
  const cause = screen.getByText("Timed out · 1 chat");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(cause).toBeVisible();
  await toggle.click();
  await expect.element(cause).not.toBeVisible();
  await toggle.click();
  await expect.element(cause).toBeVisible();
});
