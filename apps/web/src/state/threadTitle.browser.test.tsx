import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("./threads"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const thread = Atom.make({ title: "Side chat", lineage: { sideChat: true } });
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: (() => thread) as never,
    },
  };
});

import { inUkrainian } from "../../test/language";
import { render } from "../../test/render";
import { useThreadTitle } from "./entities";

const sideChat = {
  environmentId: EnvironmentId.make("environment:test"),
  threadId: ThreadId.make("side-chat"),
};

function OriginName() {
  return <output>{useThreadTitle(sideChat)}</output>;
}

it("names the side chat another chat came from in the UI language", async () => {
  using _ukrainian = inUkrainian({ "Side chat": "Бічний чат" });
  await using screen = await render(<OriginName />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Бічний чат");
});
