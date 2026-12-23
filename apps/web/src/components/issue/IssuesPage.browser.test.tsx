import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  search: undefined as Record<string, unknown> | undefined,
  listPending: false,
  refresh: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  useIssueList: (() => ({
    answers: [],
    isPending: state.listPending,
    error: null,
    refresh: state.refresh,
    reload: () => {},
    retry: () => {},
  })) as never,
}));

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";

import "~/index.css";

async function setup() {
  await page.viewport(1280, 800);
  state.navigate.mockReset();
  state.search = undefined;
  state.listPending = false;
  state.refresh.mockReset();
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

describe("IssuesPage", () => {
  it("removes one issue label without losing the open issue or the search", async () => {
    await setup();
    state.search = { ...selectedIssue, label: ["bug", "ui"], q: "map tiles" };
    await using screen = await render(<IssuesPage />);
    const remove = screen.getByRole("button", { name: "Remove filter Label: bug" });
    expect(remove.query()).toBeTruthy();
    await remove.click();
    expect(state.navigate).toHaveBeenCalledWith({
      search: { ...selectedIssue, label: ["ui"], q: "map tiles" },
    });
    expect(panelSurfaces()).toHaveLength(1);
  });

  it("gives an open issue the whole row when the list does not fit beside it", async () => {
    await setup();
    await page.viewport(800, 800);
    await using screen = await render(<IssuesPage />);
    const search = screen.getByRole("searchbox", { name: "Search issues", includeHidden: true });
    await expect.element(search).toBeInTheDocument();
    expect(search.element().closest("[inert]")).not.toBeNull();
    const panel = screen.container.querySelector('[data-workspace-area="panel"]')!;
    await expect.poll(() => panel.getBoundingClientRect().left).toBe(0);
    expect(panel.getBoundingClientRect().width).toBe(800);

    await screen.getByRole("button", { name: "Toggle right panel" }).click();
    await expect.poll(() => search.element().closest("[inert]")).toBeNull();
    await expect.element(search).toBeVisible();

    await page.viewport(1280, 800);
    await screen.getByRole("button", { name: "Toggle right panel" }).click();
    expect(search.element().closest("[inert]")).toBeNull();
    await expect.element(search).toBeVisible();
  });

  it("keeps Refresh focusable, without a second request, while the list loads", async () => {
    await setup();
    state.listPending = true;
    await using screen = await render(<IssuesPage />);
    const refresh = screen.getByRole("button", { name: "Refresh issues" });
    await refresh.click({ force: true });
    await expect.element(refresh).toHaveFocus();
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it("closes the active issue tab on the right panel close shortcut", async () => {
    await setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _screen = await render(<IssuesPage />);
    expect(panelSurfaces()).toHaveLength(1);

    await act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(panelSurfaces()).toEqual([]);
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith({ search: { who: "all", status: "open" } });
  });
});
