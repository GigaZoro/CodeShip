import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const ENVIRONMENT_ID = vi.hoisted(() => "workstation");
const { updateSettings } = vi.hoisted(() => ({ updateSettings: vi.fn() }));

vi.mock(import("~/state/presentation"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const presentation = {
    entry: { target: { label: "workstation" } },
    connection: { phase: "connected" },
    serverConfig: {
      environment: { capabilities: { usagePriceOverrides: true, usageModelAliases: true } },
    },
  };
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(new Map([[ENVIRONMENT_ID, presentation]])) as never,
    },
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const settings = Atom.make({
    usagePriceOverrides: {
      "priced-model": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 4 },
    },
    usageModelAliases: { "my-preview": "gpt-4o" },
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (() => settings) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: ["settings:write"] }),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
    readEnvironmentScope: () => true,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => updateSettings) as never,
}));

import { UsagePriceOverrides } from "./UsagePriceOverrides";

const renderPrices = (initialModel?: string) =>
  render(
    <UsagePriceOverrides
      usage={[]}
      initialSelectedEnvironmentIds={null}
      initialModel={initialModel}
      onOpenChange={() => {}}
    />,
  );

describe("UsagePriceOverrides", () => {
  it("waits for a price before flagging an unpriced model's new row", async () => {
    await using _screen = await renderPrices("glm-5.3");
    const modelId = page.getByLabelText("New model ID");
    await expect.element(modelId).toHaveValue("glm-5.3");

    expect(page.getByRole("alert").elements()).toEqual([]);
    await expect.element(modelId).not.toHaveAttribute("aria-invalid");
    await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();

    await userEvent.type(page.getByLabelText("Input price for glm-5.3"), "2");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Output is required on workstation.");
    await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("asks for a model ID once a new row maps to a model", async () => {
    await using _screen = await renderPrices();
    await page.getByRole("button", { name: "Add model price" }).click();
    const modelId = page.getByLabelText("New model ID");
    await expect.element(modelId).toHaveValue("");

    expect(page.getByRole("alert").elements()).toEqual([]);
    await expect.element(modelId).not.toHaveAttribute("aria-invalid");

    await userEvent.type(page.getByLabelText("Map new model to model"), "gpt-4o");
    await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a model ID.");
    await expect.element(modelId).toHaveAttribute("aria-invalid", "true");
    await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("leaves no pending change when a mapping goes back to its saved model", async () => {
    await using _screen = await renderPrices();
    const mapTo = page.getByLabelText("Map my-preview to model");
    await userEvent.clear(mapTo);
    await userEvent.type(page.getByLabelText("Input price for my-preview"), "2");
    await userEvent.type(mapTo, "gpt-4o");

    await expect
      .element(page.getByRole("button", { name: "Discard changes" }))
      .not.toBeInTheDocument();
    expect(page.getByRole("alert").elements()).toEqual([]);
    await expect
      .element(page.getByRole("button", { name: "Apply to All environments" }))
      .toBeEnabled();
  });

  it("keeps typed prices when a priced model's new mapping is cleared", async () => {
    await using _screen = await renderPrices();
    const input = page.getByLabelText("Input price for priced-model");
    await userEvent.clear(input);
    await userEvent.type(input, "2");
    const mapTo = page.getByLabelText("Map priced-model to model");
    await userEvent.type(mapTo, "gpt-4o");
    await userEvent.clear(mapTo);

    await expect.element(input).toHaveValue("2");
    await expect.element(page.getByRole("button", { name: "Save changes" })).toBeEnabled();
  });

  it("moves keyboard focus to the dialog when Discard clears the changes", async () => {
    await using _screen = await renderPrices();
    const input = page.getByLabelText("Input price for priced-model");
    await userEvent.clear(input);
    await userEvent.type(input, "2");
    const discard = page.getByRole("button", { name: "Discard changes" });
    (discard.element() as HTMLButtonElement).focus();

    await userEvent.keyboard("{Enter}");

    await expect.element(discard).not.toBeInTheDocument();
    await expect.element(page.getByRole("dialog")).toHaveFocus();
  });

  it("keeps keyboard focus on Save while the prices save", async () => {
    const saved = Promise.withResolvers<{ _tag: "Success" }>();
    onTestFinished(() => saved.resolve({ _tag: "Success" }));
    updateSettings.mockReset().mockImplementation(() => saved.promise);
    await using _screen = await renderPrices();
    const input = page.getByLabelText("Input price for priced-model");
    await userEvent.clear(input);
    await userEvent.type(input, "2");
    const save = page.getByRole("button", { name: "Save changes" });
    await expect.element(save).toBeEnabled();
    (save.element() as HTMLButtonElement).focus();

    await userEvent.keyboard("{Enter}");
    const saving = page.getByRole("button", { name: "Saving…" });
    await expect.element(saving).toBeInTheDocument();

    await expect.element(saving).toHaveFocus();
    await expect.element(saving).toHaveAttribute("aria-busy", "true");
    await userEvent.keyboard("{Enter}");
    expect(updateSettings).toHaveBeenCalledTimes(1);
    await act(() => saved.resolve({ _tag: "Success" }));
    await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await expect.element(page.getByRole("dialog")).toHaveFocus();
  });
});
