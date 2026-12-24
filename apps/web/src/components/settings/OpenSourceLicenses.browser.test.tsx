import { RegistryProvider } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { SettingsTestWorkspace } from "./settingsTestWorkspace";
import { OpenSourceLicensesPanel } from "./OpenSourceLicenses";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

// Effect's fetch client keeps the first `fetch` it reads, so one stub serves every test here.
const manifest = vi.hoisted(() => {
  const state = { answer: (): Promise<Response> => Promise.reject(new Error("unset")) };
  const realFetch = globalThis.fetch.bind(globalThis);
  return {
    state,
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      (input instanceof Request ? input.url : String(input)).endsWith("/third-party-licenses.json")
        ? state.answer()
        : realFetch(input, init),
  };
});

it("Esc in the license search closes it without passing Escape to the workspace", async () => {
  const entry = {
    bundles: ["web"],
    kind: "package",
    license: "MIT",
    name: "react",
    noticeText: "MIT License",
    sourceUrl: null,
    version: "19.0.0",
  };
  manifest.state.answer = () =>
    Promise.resolve(Response.json({ schemaVersion: 1, entries: [entry] }));
  using _fetch = stubGlobal("fetch", manifest.fetch);
  await using _screen = await render(
    <SettingsTestWorkspace>
      <OpenSourceLicensesPanel />
    </SettingsTestWorkspace>,
    { router: "/settings/open-source-licenses" },
  );
  const settings = page.getByRole("region", { name: "Settings content" });
  const search = page.getByRole("searchbox", { name: "Search open-source licenses" });
  const openSearch = async () => {
    const button = page.getByRole("button", { name: "Search open-source licenses" });
    await expect.element(button).toBeVisible();
    (button.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(search).toHaveFocus();
  };
  await openSearch();
  await search.fill("react");
  // Escape that cancels an input method's word keeps the search.
  search
    .element()
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true }));
  await expect.element(search).toHaveValue("react");

  await userEvent.keyboard("{Escape}");

  await expect.element(settings).not.toHaveAttribute("data-unhandled-escape");
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(settings).toHaveFocus();

  await openSearch();
  await expect.element(search).toHaveValue("");
  await userEvent.keyboard("{Escape}");

  await expect.element(settings).not.toHaveAttribute("data-unhandled-escape");
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(settings).toHaveFocus();

  await userEvent.keyboard("{Escape}");

  await expect.element(settings).toHaveAttribute("data-unhandled-escape", "true");
});

it("keeps Try again and its focus while the licences load again", async () => {
  const answers: Array<PromiseWithResolvers<Response>> = [];
  manifest.state.answer = () => {
    const answer = Promise.withResolvers<Response>();
    answers.push(answer);
    return answer.promise;
  };
  using _fetch = stubGlobal("fetch", manifest.fetch);
  await using _screen = await render(
    // Its own registry, so the notices another test loaded are not reused.
    <RegistryProvider>
      <SettingsTestWorkspace>
        <OpenSourceLicensesPanel />
      </SettingsTestWorkspace>
    </RegistryProvider>,
    { router: "/settings/open-source-licenses" },
  );
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  answers[0]!.resolve(new Response("", { status: 500 }));
  const retry = page.getByRole("button", { name: "Try again" });
  await expect.element(retry).toBeVisible();
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(answers).toHaveLength(2));

  await expect.element(retry).toHaveAttribute("aria-disabled", "true");
  await expect.element(retry).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  answers[1]!.resolve(new Response("", { status: 500 }));

  await expect.element(retry).toHaveAttribute("aria-disabled", "false");
  await expect.element(retry).toHaveFocus();
  expect(answers).toHaveLength(2);
});
