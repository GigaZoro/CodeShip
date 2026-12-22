import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn(async (_message: string) => false) }));

vi.mock(import("../localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: (() => ({ dialogs: { confirm } })) as never,
}));
vi.mock(import("../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
}));

import { inUkrainian } from "../../test/language";
import { render } from "../../test/render";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { makeThreadFixture } from "../test-fixtures";
import { useActiveThreadPaletteItems } from "./CommandPaletteThreadActions";

const shell = makeThreadFixture();
const sideChat = {
  ...shell,
  title: "Side chat",
  lineage: { ...shell.lineage, sideChat: true },
};

function ArchiveItem() {
  const items = useActiveThreadPaletteItems(sideChat);
  const archive = items.find((item) => item.value === "action:thread-archive");
  return (
    <button type="button" onClick={() => void archive?.run()}>
      Archive
    </button>
  );
}

it("asks before archiving a side chat by its name in the UI language", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, confirmThreadArchive: true });
  using _ukrainian = inUkrainian({
    "Side chat": "Бічний чат",
    'Archive thread "{title}"?': "Архівувати {title}?",
  });
  await using screen = await render(<ArchiveItem />, { router: "/" });
  await screen.getByRole("button", { name: "Archive" }).click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("Архівувати Бічний чат?"));
});
