import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { useComposerDraftStore } from "~/composerDraftStore";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { placeLinkedPrompt } from "./linkedPrompt";

it("asks only about the newest linked prompt, whose chat is the one just opened (AB#21212)", async () => {
  const chat = (id: string) => scopeThreadRef(EnvironmentId.make("local"), ThreadId.make(id));
  const { getComposerDraft, setPrompt } = useComposerDraftStore.getState();
  await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
  for (const id of ["first", "second"]) {
    setPrompt(chat(id), `Draft of ${id}`);
    placeLinkedPrompt(chat(id), { text: `Link for ${id}`, hiddenCharacters: 0 });
  }

  await page.getByRole("button", { name: "Replace draft" }).click();

  await expect.element(page.getByText("Prompt added from a link")).toBeVisible();
  expect(getComposerDraft(chat("first"))?.prompt).toBe("Draft of first");
  expect(getComposerDraft(chat("second"))?.prompt).toBe("Link for second");
});
