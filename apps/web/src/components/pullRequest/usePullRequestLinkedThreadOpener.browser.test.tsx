import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { usePullRequestLinkedThreadOpener } from "./usePullRequestLinkedThreadOpener";

import "~/index.css";

const { navigate, openCommandPalette } = vi.hoisted(() => ({
  navigate: vi.fn(),
  openCommandPalette: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => navigate) as never,
}));
vi.mock(import("~/commandPaletteBus"), async (original) => ({
  ...(await original()),
  openCommandPalette,
}));

const environmentId = "env-1" as EnvironmentId;
const url = "https://github.com/pingdotgg/t3code/pull/7";
const thread = (id: string) => ({
  id: id as ThreadId,
  projectId: "project-1" as never,
  title: id,
  archivedAt: null,
});

function Opener({ threads }: { threads: ReadonlyArray<ReturnType<typeof thread>> }) {
  const opener = usePullRequestLinkedThreadOpener({ environmentId, url, threads });
  return (
    <button type="button" onClick={opener.open}>
      Open {opener.count}
    </button>
  );
}

describe("usePullRequestLinkedThreadOpener", () => {
  it("goes straight to the one linked thread", async () => {
    navigate.mockClear();
    openCommandPalette.mockClear();
    await using screen = await render(<Opener threads={[thread("thread-a")]} />);
    await screen.getByRole("button", { name: "Open 1" }).click();
    expect(navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: "thread-a" },
    });
    expect(openCommandPalette).not.toHaveBeenCalled();
  });

  it("lists several linked threads as a picker in the command palette", async () => {
    navigate.mockClear();
    openCommandPalette.mockClear();
    const threads = [thread("thread-a"), thread("thread-b")];
    await using screen = await render(<Opener threads={threads} />);
    await screen.getByRole("button", { name: "Open 2" }).click();
    expect(navigate).not.toHaveBeenCalled();
    expect(openCommandPalette).toHaveBeenCalledWith({
      query: url,
      linkedThreads: { environmentId, threads },
    });
  });
});
