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

const environmentId = "environment-mac" as EnvironmentId;

const state = vi.hoisted(() => ({
  retried: [] as string[],
  signInEntries: [] as ReadonlyArray<{ readonly step: { readonly id: string } }>,
  /** What the server does once an action succeeds: the blocker leaves its list. */
  lift: (_ids: ReadonlyArray<string>) => {},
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

vi.mock("../manualSteps/SignInAllDialog", () => ({
  default: (props: {
    entries: ReadonlyArray<{ readonly step: { readonly id: string } }>;
    onClose: () => void;
  }) => {
    state.signInEntries = props.entries;
    return (
      <div role="dialog" aria-label="Sign in walk">
        <button
          type="button"
          onClick={() => {
            state.lift(props.entries.map((entry) => entry.step.id));
            props.onClose();
          }}
        >
          Finish walk
        </button>
      </div>
    );
  },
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

const hold = (instanceId: string): OperatorUsageHold => ({
  environmentId,
  machine: "Mac",
  instanceId: instanceId as ProviderInstanceId,
  accountName: instanceId,
  hold: { instanceId: instanceId as ProviderInstanceId },
});

const manualStep = (threadId: string): ManualStep => ({
  threadId,
  title: `Step ${threadId}`,
  step: "Do it",
  kind: "hands-on",
  machine: "Mac",
  updatedAt: "2026-12-06T10:00:00.000Z",
  url: `https://thread.page/${threadId}`,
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
  readonly steps?: ReadonlyArray<ManualStep>;
}) {
  const [holds, setHolds] = useState(props.holds ?? []);
  const [signIns, setSignIns] = useState(props.detected ?? []);
  const selection = selectOperatorBlockers({
    threads: [],
    manualSteps: view(signIns, props.steps ?? []),
    usageHolds: holds,
  });
  useEffect(() => {
    state.retried.length = 0;
    state.lift = (ids) => {
      setHolds((current) => current.filter((entry) => !ids.includes(entry.instanceId)));
      setSignIns((current) => current.filter((entry) => !ids.includes(entry.step.id)));
    };
  }, []);
  return (
    <>
      <SidebarNeedsYouSystemGroup selection={selection} />
    </>
  );
}

it("Retry lifts a held account in place and keeps focus in the group", async () => {
  await using screen = await render(<Harness holds={[hold("codex"), hold("claude")]} />, {
    router: "/",
  });
  const group = screen.getByRole("group", { name: "System" });
  await expect
    .element(group.getByRole("button", { name: /^System/ }))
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

it("Sign in opens the sign-in walk for the row and the row leaves once it is signed in", async () => {
  await using screen = await render(
    <Harness
      detected={[
        detected("login-expired", "claude"),
        detected("mcp-needs-auth", "codex", "linear"),
      ]}
    />,
    { router: "/" },
  );
  const rows = screen.getByRole("list", { name: "Blocked by the system" });
  const signIn = rows.getByRole("button", { name: /^Sign in to Claude/ });
  await signIn.click();
  await expect.element(page.getByRole("dialog", { name: "Sign in walk" })).toBeVisible();
  expect(state.signInEntries.map((entry) => entry.step.id)).toEqual(["login-expired:claude"]);
  await page.getByRole("button", { name: "Finish walk" }).click();
  await expect
    .element(rows.getByRole("button", { name: /^Sign in to Claude/ }))
    .not.toBeInTheDocument();
  await expect.element(rows.getByRole("button", { name: /^Sign in to linear/ })).toBeVisible();
});

it("two sign-ins offer one batch action named for its target", async () => {
  await using screen = await render(
    <Harness detected={[detected("login-expired", "a"), detected("login-expired", "b")]} />,
    { router: "/" },
  );
  await screen.getByRole("button", { name: "Sign in to all 2 expired provider sign-ins" }).click();
  await expect.element(page.getByRole("dialog", { name: "Sign in walk" })).toBeVisible();
  expect(state.signInEntries.map((entry) => entry.step.id)).toEqual([
    "login-expired:a",
    "login-expired:b",
  ]);
});

it("collapses to three rows with a link for the rest, and the group folds with its button", async () => {
  await using screen = await render(<Harness steps={["a", "b", "c", "d", "e"].map(manualStep)} />, {
    router: "/",
  });
  const rows = screen.getByRole("list", { name: "Blocked by the system" });
  expect(rows.getByRole("listitem").elements()).toHaveLength(3);
  const more = screen.getByRole("link", { name: "and 2 more, open Manual steps" });
  await expect.element(more).toHaveAttribute("href", "/manual-steps");
  const toggle = screen.getByRole("button", { name: /^System/ });
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Step a")).not.toBeVisible();
});

it("sits below the approval rows in the Needs you box", async () => {
  const selection = selectOperatorBlockers({
    threads: ["approval"],
    manualSteps: view([detected("login-expired", "claude")], []),
    usageHolds: [],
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
      system={<SidebarNeedsYouSystemGroup selection={selection} />}
      systemCount={selection.blockers.length}
      finishedRows={[]}
      onSettleAllFinished={() => {}}
      whileAway={null}
      onCaughtUp={() => {}}
    />,
    { router: "/" },
  );
  const approval = screen.getByText("Approve the command").element();
  const system = screen.getByRole("group", { name: "System" }).element();
  expect(approval.compareDocumentPosition(system) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
