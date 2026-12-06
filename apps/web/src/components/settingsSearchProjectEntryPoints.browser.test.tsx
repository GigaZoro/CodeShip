import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import type { Project } from "../types";
import { useCommandPaletteSettingsItems } from "./CommandPaletteSettingsItems";
import { SettingsSidebarNav } from "./settings/SettingsSidebarNav";
import { SidebarProvider } from "./ui/sidebar";

const environmentId = EnvironmentId.make("local");
const seeded: Project = {
  id: ProjectId.make("only-project"),
  environmentId,
  title: "Only project",
  workspaceRoot: "/work/only-project",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};

vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [
    {
      id: "project-overview",
      title: "Project overview",
      to: "/projects",
      projectsSheet: "project",
    },
  ],
  useHasSecretProvidersEnvironment: () => false,
}));
vi.mock("./chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [seeded],
}));
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({ environments: [] }) as never,
  usePrimaryEnvironmentId: () => environmentId,
}));

function PaletteRows() {
  const items = useCommandPaletteSettingsItems(true);
  return (
    <>
      {items.map((item) =>
        item.kind === "action" ? (
          <button key={item.value} type="button" onClick={() => void item.run()}>
            {`Palette: ${item.title}`}
          </button>
        ) : null,
      )}
    </>
  );
}

// One seeded project: both ways to reach a per-project setting open that project's sheet.
it("opens the only project's sheet from the command palette", async () => {
  await using screen = await render(<PaletteRows />, { router: "/projects" });
  await userEvent.click(page.getByRole("button", { name: "Palette: Project overview" }));
  await vi.waitFor(() =>
    expect(screen.router?.state.location.search).toMatchObject({
      project: expect.stringContaining("only-project"),
    }),
  );
});

it("opens the only project's sheet from the settings search", async () => {
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await page.getByRole("combobox", { name: "Search settings" }).fill("overview");
  await userEvent.click(page.getByRole("option", { name: /Project overview/ }));
  await vi.waitFor(() =>
    expect(screen.router?.state.location.search).toMatchObject({
      project: expect.stringContaining("only-project"),
    }),
  );
});
